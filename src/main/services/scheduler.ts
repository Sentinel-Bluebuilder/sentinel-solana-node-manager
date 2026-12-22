import { log } from './logger';
import { inLane } from './rpc-gateway';
import { POLL_DEFAULTS, POLL_JOBS, TIMER_JOBS, type PollJob, type PollKey } from '../../shared/poll';

/**
 * The only timers that lead to chain reads. One tick a second looks which job is due; the paces come from the
 * settings at that moment, so a change works at once. Jobs due at nearly the same time run together, and then
 * their account reads share one call (account-cache.ts).
 */

export interface JobRun {
  name: PollJob;
  at: number;
  ms: number;
  ok: boolean;
  error?: string;
}

interface Job {
  name: PollJob;
  run: () => Promise<unknown>;
  last: number;
  /** ±10 %, drawn anew for every round, so many apps never ask in step. */
  stretch: number;
  busy: boolean;
}

const TICK_MS = 1_000;
/** Without mouse or keyboard for this long nobody looks at the window, even when it is open. */
export const AWAY_SEC = 300;
/** A job this close to its turn joins one that runs now. */
const JOIN_MS = 15_000;

let paces: Record<PollKey, number> = { ...POLL_DEFAULTS };
let hidden = false;
let pinned: boolean | undefined;
let idleSec: () => number = () => 0;
let online: () => boolean = () => true;
let timer: NodeJS.Timeout | undefined;
const jobs = new Map<PollJob, Job>();
const listeners = new Set<(r: JobRun) => void>();

const draw = (): number => 0.9 + Math.random() * 0.2;

/** Take over the paces of the settings. Fields that are missing keep their default. */
export function setPaces(s: Partial<Record<PollKey, number>>): void {
  paces = { ...POLL_DEFAULTS, ...Object.fromEntries(Object.entries(s).filter(([k, v]) => k in POLL_DEFAULTS && Number.isFinite(v))) } as Record<PollKey, number>;
}

export const paceMs = (job: PollJob): number => paces[POLL_JOBS[job].key] * 1000;

/** How long until a job runs again. The node check goes on at its own pace when hidden: its chain part slows down (chainAgeMs). */
export function everyMs(job: PollJob): number {
  return isHidden() && job !== 'nodes' ? Math.max(paceMs(job), paceMs('hidden')) : paceMs(job);
}

/** How old a node's chain values may be for the node check itself: read every round, or at the hidden pace. */
export function chainAgeMs(): number {
  return isHidden() ? Math.max(paceMs('nodes'), paceMs('hidden')) - 5_000 : paceMs('nodes') * 0.5;
}

/** How old they may be for anyone else who looks: the last round counts, with room for a late one. */
export const viewAgeMs = (job: 'wallet' | 'nodes'): number => Math.max(everyMs(job), job === 'nodes' ? chainAgeMs() : 0) * 1.25 + 5_000;

export function registerJob(name: PollJob, run: () => Promise<unknown>, firstAfterMs = 5_000): void {
  // Registered again (the background started again): a new record would not know a run is still going, and start a second.
  const known = jobs.get(name);
  if (known) {
    known.run = run;
    return;
  }
  jobs.set(name, { name, run, last: Date.now() - everyMs(name) + firstAfterMs, stretch: 1, busy: false });
}

async function start(j: Job, now: number): Promise<JobRun> {
  j.busy = true;
  j.last = now;
  j.stretch = draw();
  let error: string | undefined;
  try {
    await inLane('background', j.run);
  } catch (err) {
    error = (err as Error).message;
    log.debug('background job failed', { job: j.name, err: error });
  } finally {
    j.busy = false;
  }
  const r: JobRun = { name: j.name, at: now, ms: Date.now() - now, ok: error === undefined, ...(error ? { error } : {}) };
  for (const l of listeners) l(r);
  return r;
}

function tick(): void {
  if (!online()) return;
  const now = Date.now();
  // The clock was set back (a wrong start-up time corrected, say): without this nothing would run until it caught up.
  for (const j of jobs.values()) j.last = Math.min(j.last, now);
  const left = (j: Job): number => j.last + everyMs(j.name) * j.stretch - now;
  const idle = [...jobs.values()].filter((j) => !j.busy);
  if (!idle.some((j) => left(j) <= 0)) return;
  for (const j of idle) if (left(j) <= Math.min(JOIN_MS, everyMs(j.name) * 0.2)) void start(j, now);
}

export function startScheduler(opts: { online?: () => boolean; idleSec?: () => number } = {}): void {
  if (opts.online) online = opts.online;
  if (opts.idleSec) idleSec = opts.idleSec;
  timer ??= setInterval(tick, TICK_MS);
}

export function stopScheduler(): void {
  clearInterval(timer);
  timer = undefined;
}

/** The quit: nothing new starts (not even `poll.run`), and the wait returns once running jobs end, or after `capMs`. */
let closed = false;
export async function closeScheduler(capMs: number): Promise<void> {
  closed = true;
  stopScheduler();
  const until = Date.now() + capMs;
  while ([...jobs.values()].some((j) => j.busy)) {
    if (Date.now() >= until) {
      log.info('quit: background jobs still running, going on', { jobs: [...jobs.values()].filter((j) => j.busy).map((j) => j.name) });
      return;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** The window went to the tray or came back. Coming back runs what is overdue on the next tick. */
export function setHidden(now: boolean): void {
  hidden = now;
}
/** Nobody looks: the window is hidden, or the person has been away from the computer. The first movement ends it. */
export const isHidden = (): boolean => pinned ?? (hidden || idleSec() >= AWAY_SEC);
/** Keep one of the two states, whatever the window and the person do, until called with undefined. */
export function pinHidden(state: boolean | undefined): void {
  pinned = state;
}

/** Run a job now and wait for it. */
export async function runJob(name: PollJob): Promise<JobRun> {
  const j = jobs.get(name);
  if (closed) throw new Error('The app is quitting.');
  if (!j) throw new Error(`"${name}" does not run on a timer. Timers: ${TIMER_JOBS.join(', ')}.`);
  if (j.busy) throw new Error(`"${name}" is running right now.`);
  return start(j, Date.now());
}

export function onJobRun(fn: (r: JobRun) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export const timerJobs = (): Array<{ name: PollJob; everyMs: number; last: number }> => [...jobs.values()].map((j) => ({ name: j.name, everyMs: everyMs(j.name), last: j.last }));

// ─── Proof that the paces are kept (`poll.watch`) ───

export interface PaceResult {
  name: PollJob;
  everySec: number;
  runs: number;
  shortestGapSec: number | null;
  ok: boolean;
  why: string;
}

/** Did each job keep its pace in this window: never early beyond the jitter and joining, and not missing? */
export function checkPaces(due: ReadonlyArray<{ name: PollJob; everyMs: number }>, runs: readonly JobRun[], windowMs: number): PaceResult[] {
  return due.map(({ name, everyMs: every }) => {
    const at = runs.filter((r) => r.name === name).map((r) => r.at).sort((a, b) => a - b);
    const gaps = at.slice(1).map((t, i) => t - at[i]);
    const shortest = gaps.length ? Math.min(...gaps) : null;
    const base = { name, everySec: every / 1000, runs: at.length, shortestGapSec: shortest === null ? null : Math.round(shortest / 100) / 10 };
    const least = every * 0.9 - Math.min(JOIN_MS, every * 0.2) - TICK_MS;
    if (shortest !== null && shortest < least) return { ...base, ok: false, why: 'ran too early' };
    const expected = Math.floor(windowMs / (every * 1.1 + 2 * TICK_MS));
    if (at.length < expected) return { ...base, ok: false, why: `ran ${at.length} times, expected at least ${expected}` };
    return { ...base, ok: true, why: at.length ? 'on pace' : 'not due yet' };
  });
}

export function resetSchedulerForTests(): void {
  stopScheduler();
  closed = false;
  jobs.clear();
  listeners.clear();
  paces = { ...POLL_DEFAULTS };
  hidden = false;
  pinned = undefined;
  idleSec = () => 0;
  online = () => true;
}

import type { AppSettings } from './types';

// ─── Background reads: one table for the settings file, the scheduler, the command line and the Settings page ───
// Seconds. The limits keep a person from using up an RPC plan, or from looking at figures that are hours old.

/**
 * `timer`   runs by itself, also when no page needs it
 * `page`    read only while a page shows it, and not again before it is this old
 * `hidden`  the pace of the timers while the window is hidden or nobody has touched the computer for 5 minutes
 */
export type PollKind = 'timer' | 'page' | 'hidden';

export const POLL_JOBS = {
  wallet: { key: 'walletRefreshIntervalSec', kind: 'timer', def: 60, min: 10, max: 600 },
  nodes: { key: 'nodeRefreshIntervalSec', kind: 'timer', def: 60, min: 15, max: 600 },
  hidden: { key: 'hiddenRefreshIntervalSec', kind: 'hidden', def: 300, min: 60, max: 3600 },
  leases: { key: 'leaseRefreshIntervalSec', kind: 'page', def: 60, min: 60, max: 3600 },
  scan: { key: 'scanIntervalSec', kind: 'page', def: 600, min: 60, max: 7200 },
  network: { key: 'networkRefreshIntervalSec', kind: 'page', def: 300, min: 60, max: 3600 },
  settle: { key: 'leaseEndIntervalSec', kind: 'page', def: 600, min: 60, max: 3600 },
  rpc: { key: 'rpcCheckIntervalSec', kind: 'page', def: 60, min: 15, max: 3600 },
} as const satisfies Record<string, { key: keyof AppSettings; kind: PollKind; def: number; min: number; max: number }>;

export type PollJob = keyof typeof POLL_JOBS;
export type PollKey = (typeof POLL_JOBS)[PollJob]['key'];
export const POLL_JOB_NAMES = Object.keys(POLL_JOBS) as PollJob[];
export const TIMER_JOBS = POLL_JOB_NAMES.filter((j) => POLL_JOBS[j].kind === 'timer');

export const POLL_DEFAULTS = Object.fromEntries(POLL_JOB_NAMES.map((j) => [POLL_JOBS[j].key, POLL_JOBS[j].def])) as Record<PollKey, number>;

/** The job a settings field belongs to. */
export const pollJobOf = (key: string): PollJob | undefined => POLL_JOB_NAMES.find((j) => POLL_JOBS[j].key === key);

/** A whole number of seconds inside the job's limits, or null when it is not one. */
export function validPoll(job: string, value: unknown): number | null {
  if (!Object.prototype.hasOwnProperty.call(POLL_JOBS, job)) return null;
  const n = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isInteger(n)) return null;
  const { min, max } = POLL_JOBS[job as PollJob];
  return n >= min && n <= max ? n : null;
}

/** The paces while nobody looks at the window: never faster than the `hidden` one. */
export function awayPaces(s: Pick<AppSettings, PollKey>): Pick<AppSettings, PollKey> {
  const least = s.hiddenRefreshIntervalSec;
  return { ...s, walletRefreshIntervalSec: Math.max(s.walletRefreshIntervalSec, least), nodeRefreshIntervalSec: Math.max(s.nodeRefreshIntervalSec, least) };
}

/** The app's own RPC calls a day (the nodes' are not in it) with these settings and the window in use on a page without leases. One call reads up to 100 accounts. */
export function callsPerDay(s: Pick<AppSettings, PollKey>, nodes: number): number {
  const day = 86_400;
  const perSweep = nodes > 0 ? Math.ceil((nodes * 3) / 100) : 0;
  const wallet = day / s.walletRefreshIntervalSec;
  const sweeps = (day / s.nodeRefreshIntervalSec) * perSweep;
  // Run together they share their calls (scheduler.ts), so the wallet only adds the rounds without a node check.
  return Math.round(nodes > 0 ? Math.max(0, wallet - day / s.nodeRefreshIntervalSec) + sweeps : wallet);
}

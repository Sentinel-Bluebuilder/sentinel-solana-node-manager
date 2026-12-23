import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { Connection } from '@solana/web3.js';
import { log } from './logger';
import { rpcHostOf } from './validate';
import type { RpcDay, RpcLane, RpcUsage } from '../../shared/rpc-usage';

export type { RpcDay, RpcLane, RpcServerUsage, RpcUsage } from '../../shared/rpc-usage';

/**
 * The one door to every Solana RPC server. Each server has one long-lived Connection, and the limits sit in its
 * `fetch`, so the calls web3.js makes by itself are limited and counted too. No other file creates a Connection.
 *
 *   limits    a token bucket per server and per method, below what the server allows
 *   lanes     a payment goes before a person's click, which goes before background refresh
 *   resting   a server that is busy, out of credits or down is left alone for a while; callers use the next one
 *   deadlines a call that timed out is cancelled, and waiting in the queue does not count against its time
 *   counting  calls, credits and refusals per server and method, for Settings and the command line
 */

// ─── Lanes ───

const LANES: readonly RpcLane[] = ['transaction', 'user', 'background'];
const laneOf = new AsyncLocalStorage<RpcLane>();
export const currentLane = (): RpcLane => laneOf.getStore() ?? 'user';
/** Run `fn`, and everything it starts, in a lane. */
export const inLane = <T>(lane: RpcLane, fn: () => T): T => laneOf.run(lane, fn);

// ─── Deadlines ───

interface CallClock {
  signal: AbortSignal;
  pause: () => void;
  resume: () => void;
}
const clockOf = new AsyncLocalStorage<CallClock>();

// ─── Clock ───
// Never goes back: a computer clock set back 1 h left a resting server resting for that hour, and stretched every
// deadline by it (same as A16-3 in cli-registry). Date.now-based so the tests' fake Date still drives it; a step back
// is absorbed into `clockShift`, a step forward only shortens waits.
let clockLast = Date.now();
let clockShift = 0;
export function clockNow(): number {
  const t = Date.now();
  if (t < clockLast) clockShift += clockLast - t;
  clockLast = t;
  return t + clockShift;
}
/** A clockNow() time as wall-clock time, for what the window shows. */
const wallOf = (t: number): number => t - clockShift;

/** Reject after `ms` of work and cancel the request. Time spent waiting for a free slot does not count. */
export function withDeadline<T>(op: () => Promise<T>, ms: number, error: () => Error): Promise<T> {
  const abort = new AbortController();
  return new Promise<T>((resolve, reject) => {
    let left = ms;
    let since = 0;
    let timer: NodeJS.Timeout | undefined;
    let waiting = 0;
    const arm = (): void => {
      since = clockNow();
      timer = setTimeout(() => {
        reject(error());
        abort.abort();
      }, left);
    };
    const stop = (): void => clearTimeout(timer);
    const clock: CallClock = {
      signal: abort.signal,
      pause: () => {
        if (waiting++ === 0) {
          stop();
          left -= clockNow() - since;
        }
      },
      resume: () => {
        if (--waiting === 0) arm();
      },
    };
    arm();
    clockOf.run(clock, op).then(
      (v) => {
        stop();
        resolve(v);
      },
      (err: unknown) => {
        stop();
        reject(err as Error);
      },
    );
  });
}

/** Work that is not part of the call itself, like finding a server that answers, does not use up its time. */
export async function outsideDeadline<T>(fn: () => Promise<T>): Promise<T> {
  const clock = clockOf.getStore();
  clock?.pause();
  try {
    return await fn();
  } finally {
    clock?.resume();
  }
}

// ─── Limits ───

interface Limits {
  perSecond: number;
  burst: number;
  /** Per method: calls a second and burst. `*` is every other method. */
  methods: Record<string, { perSecond: number; burst: number }>;
}

const PUBLIC_RPC = /^api\.(devnet|testnet|mainnet-beta)\.solana\.com$/i;
/**
 * The public servers count calls per method over the last 10 seconds, refused ones too, and name the limit in every
 * answer (`x-ratelimit-method-limit`). It is 10 for what this app asks most, not the 40 of the documentation.
 */
const perMethod = (inTenSeconds: number): { perSecond: number; burst: number } => {
  const n = Math.min(inTenSeconds, 40) * 0.9; // the rest is for the nodes on this computer, which share the address
  const burst = Math.max(1, Math.floor(n * 0.4));
  return { perSecond: (n - burst) / 10, burst };
};
/** solana.com documents 100 calls in 10 s per address. */
const PUBLIC_LIMITS: Limits = {
  perSecond: 6,
  burst: 12,
  methods: { '*': perMethod(20), getTransaction: perMethod(10), getSignaturesForAddress: perMethod(10), getSignatureStatuses: perMethod(10), getProgramAccounts: perMethod(10) },
};
/** The smallest plans of the providers: Helius free allows 10 calls, 5 scans and 1 send a second. */
const PROVIDER_LIMITS: Limits = { perSecond: 7, burst: 3, methods: { getProgramAccounts: { perSecond: 2, burst: 2 }, sendTransaction: { perSecond: 1, burst: 1 } } };
const IN_FLIGHT_MAX = 8;
/** Background work leaves room for someone who is waiting. */
const IN_FLIGHT_BACKGROUND = 5;
const BACKGROUND_WAIT_MAX_MS = 45_000;

let chosenPerSecond = 0;
/** 0 = automatic. Applies to each server by itself; the public one keeps its own limit when that is lower. */
export function setMaxPerSecond(n: number | undefined): void {
  const next = Number.isFinite(n) && n! > 0 ? Math.round(n!) : 0;
  if (next === chosenPerSecond) return;
  chosenPerSecond = next;
  for (const s of servers.values()) s.applyLimits();
}

function limitsFor(host: string): Limits {
  const base = PUBLIC_RPC.test(host) ? PUBLIC_LIMITS : PROVIDER_LIMITS;
  if (!chosenPerSecond) return base;
  if (base === PUBLIC_LIMITS) return { ...base, perSecond: Math.min(chosenPerSecond, base.perSecond), burst: Math.min(chosenPerSecond, base.perSecond) < base.perSecond ? 1 : base.burst };
  return { perSecond: chosenPerSecond, burst: 1, methods: {} };
}

class Bucket {
  private tokens: number;
  private at = clockNow();
  constructor(private perSecond: number, private burst: number) {
    this.tokens = burst;
  }
  private fill(factor: number): void {
    const now = clockNow();
    this.tokens = Math.min(this.burst, this.tokens + (Math.max(0, now - this.at) / 1000) * this.perSecond * factor);
    this.at = now;
  }
  /** Milliseconds until one call may go; 0 = now. */
  wait(factor: number): number {
    this.fill(factor);
    return this.tokens >= 0.999 ? 0 : Math.ceil(((1 - this.tokens) / (this.perSecond * factor)) * 1000);
  }
  left(): number {
    this.fill(1);
    return this.tokens;
  }
  take(): void {
    this.tokens -= 1;
  }
  /** The server says how many calls are left; others may share its limit. */
  atMost(left: number): void {
    this.fill(1);
    this.tokens = Math.min(this.tokens, left);
  }
  /** One call after `ms`, then the normal pace: nothing is saved up meanwhile. */
  hold(ms: number): void {
    this.tokens = Math.min(this.tokens, 0.999 - (ms / 1000) * this.perSecond);
    this.at = clockNow();
  }
}

// ─── Errors ───

/** The server, not the chain, is the problem: another server may well answer. */
export class RpcServerError extends Error {
  constructor(message: string, readonly kind: 'busy' | 'credits' | 'down' | 'behind' | 'not-rpc' | 'skipped') {
    super(message);
    this.name = 'RpcServerError';
  }
}

const OUT_OF_CREDITS = /max usage reached|credits? (?:exhausted|exceeded)|quota (?:exceeded|exhausted)|usage limit/i;
const REFUSED_CODES = [429, -32029, -32429];
/** Solana's own codes for "this server does not have that yet": another one may, and it will in a moment. */
const BEHIND_CODES = [-32004, -32005, -32014, -32016];
/** A failed simulation: its text holds program output, which can say anything. */
const SIMULATION_FAILED = -32002;

/** The error in an answer that came with "200 OK": some servers also send their limits that way. */
function answerError(text: string): { code: number; message: string } | undefined {
  if (text.length > 20_000 || !text.includes('"error"')) return undefined;
  try {
    const { error } = JSON.parse(text) as { error?: { code?: unknown; message?: unknown } };
    return error ? { code: Number(error.code), message: String(error.message ?? '') } : undefined;
  } catch (err) {
    log.debug('RPC answer is not JSON', { err: (err as Error).message });
    return undefined;
  }
}

// ─── Servers ───

const REST_DOWN_MS = 30_000;
const REST_DOWN_MAX_MS = 5 * 60_000;
const REST_CREDITS_MS = 10 * 60_000;
const REST_BEHIND_MS = 3_000;
const REST_BUSY_MAX_MS = 60_000;
/** How long a pace that was refused is remembered. */
const REFUSED_PACE_MS = 30 * 60_000;
const jitter = (ms: number): number => Math.round(ms * (0.85 + Math.random() * 0.3));

interface Waiter {
  method: string;
  lane: RpcLane;
  since: number;
  go: () => void;
  fail: (err: Error) => void;
}



const today = (): string => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const emptyDay = (): RpcDay => ({ day: today(), calls: 0, refused: 0, failed: 0, credits: 0, methods: Object.create(null), lanes: { transaction: 0, user: 0, background: 0 } });
/** Helius price list: a program scan costs 10 credits, the other calls this app makes cost 1. */
export const creditsOf = (method: string): number => (method === 'getProgramAccounts' ? 10 : 1);

class Server {
  readonly host: string;
  readonly connection: Connection;
  /** The genesis hash this server answered, kept until the settings change. */
  genesis?: string;
  restUntil = 0;
  restKind?: 'busy' | 'credits' | 'down' | 'behind';
  restReason?: string;
  lastOkAt = 0;
  lastLatencyMs?: number;
  day = emptyDay();
  private strikes = 0;
  /** 1 = full speed; halved at every refusal, back up slowly. */
  private factor = 1;
  private factorAt = clockNow();
  /** The speed it refused a while ago is not tried again soon: 1 = nothing known. */
  private ceiling = 1;
  private ceilingUntil = 0;
  private total!: Bucket;
  private methods = new Map<string, Bucket>();
  /** Calls in 10 s per method, as the server named them. */
  private readonly told = new Map<string, number>();
  /** Methods that are used up, and until when they are left alone. */
  private readonly paused = new Map<string, number>();
  private limits!: Limits;
  private inFlight = 0;
  private readonly queues: Record<RpcLane, Waiter[]> = { transaction: [], user: [], background: [] };
  private timer?: NodeJS.Timeout;

  constructor(readonly url: string) {
    this.host = rpcHostOf(url);
    this.applyLimits();
    this.connection = new Connection(url, { commitment: 'confirmed', disableRetryOnRateLimit: true, fetch: ((input: unknown, init: RequestInit) => this.fetch(init)) as never });
  }

  applyLimits(): void {
    this.limits = limitsFor(this.host);
    this.total = new Bucket(this.limits.perSecond, this.limits.burst);
    this.methods.clear();
  }

  resting(now = clockNow()): boolean {
    return this.restUntil > now;
  }

  rest(kind: 'busy' | 'credits' | 'down' | 'behind', ms: number, why: string): void {
    const until = clockNow() + ms;
    if (until <= this.restUntil) return;
    this.restUntil = until;
    this.restKind = kind;
    this.restReason = why;
    log.info('RPC server rests', { host: this.host, seconds: Math.round(ms / 1000), why });
    if (!otherReady(this)) return;
    // Reads that wait here are better off on the next server; a payment stays with the server it started on.
    for (const lane of ['user', 'background'] as const) {
      for (const w of this.queues[lane].splice(0)) w.fail(new RpcServerError(`${this.host} rests: ${why}.`, kind));
    }
  }

  private count(method: string, what: 'refused' | 'failed' | 'calls', lane?: RpcLane): void {
    if (this.day.day !== today()) this.day = emptyDay();
    const m = (this.day.methods[method] ??= { calls: 0, refused: 0, failed: 0 });
    m[what] += 1;
    this.day[what] += 1;
    if (what === 'calls') {
      this.day.credits += creditsOf(method);
      this.day.lanes[lane!] += 1;
    }
  }

  private bucket(method: string): Bucket | undefined {
    const told = this.told.get(method);
    const limit = told ? perMethod(told) : (this.limits.methods[method] ?? this.limits.methods['*']);
    if (!limit) return undefined;
    let b = this.methods.get(method);
    if (!b) this.methods.set(method, (b = new Bucket(limit.perSecond, limit.burst)));
    return b;
  }

  /** Take over the limit the public server names for a method, and how much of it is left. */
  private learn(method: string, headers: Headers): void {
    const limit = Number(headers.get('x-ratelimit-method-limit') ?? NaN);
    const left = Number(headers.get('x-ratelimit-method-remaining') ?? NaN);
    // Nothing left although this app keeps to its share: a node uses the same limit. Let some of it come back.
    if (left <= 0) this.pause(method, 5_000);
    if (!PUBLIC_RPC.test(this.host)) return; // another provider may count over another time
    if (!(limit >= 1) || !Number.isFinite(left)) return;
    if (this.told.get(method) !== limit) {
      const before = this.bucket(method)?.left() ?? 0;
      this.told.set(method, limit);
      this.methods.delete(method);
      this.bucket(method)?.atMost(Math.max(0, before)); // what went out already still counts
    }
    this.bucket(method)?.atMost(Math.max(0, left));
  }

  private pause(method: string, ms: number): void {
    this.paused.set(method, Math.max(this.paused.get(method) ?? 0, clockNow() + ms));
    this.bucket(method)?.hold(ms);
  }

  /** Milliseconds until this call may go. Infinity: a running one has to finish first. */
  private waitFor(w: Waiter): number {
    if (this.inFlight >= (w.lane === 'background' ? IN_FLIGHT_BACKGROUND : w.lane === 'user' ? IN_FLIGHT_MAX : IN_FLIGHT_MAX + 4)) return Infinity;
    // Longer than any rest: this computer's clock was set back since, so the rest is over.
    const left = (until: number): number => (until - clockNow() > REST_BUSY_MAX_MS ? 0 : Math.max(0, until - clockNow()));
    const busy = this.restKind === 'busy' ? left(this.restUntil) : 0;
    const paused = left(this.paused.get(w.method) ?? 0);
    return Math.max(busy, paused, this.total.wait(this.factor), this.bucket(w.method)?.wait(this.factor) ?? 0);
  }

  private pump(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.factor < 1 && clockNow() - this.factorAt > 20_000) {
      this.factor = Math.min(clockNow() < this.ceilingUntil ? this.ceiling : 1, this.factor * 1.25);
      this.factorAt = clockNow();
    }
    let next = Infinity;
    for (const lane of LANES) {
      const queue = this.queues[lane];
      for (let i = 0; i < queue.length; ) {
        const w = queue[i];
        if (lane === 'background' && clockNow() - w.since > BACKGROUND_WAIT_MAX_MS) {
          queue.splice(i, 1);
          w.fail(new RpcServerError(`Skipped: too many calls to ${this.host} are waiting.`, 'skipped'));
          continue;
        }
        const ms = this.waitFor(w);
        if (ms > 0) {
          next = Math.min(next, ms);
          i += 1;
          continue;
        }
        queue.splice(i, 1);
        this.total.take();
        this.bucket(w.method)?.take();
        this.inFlight += 1;
        w.go();
      }
      // A waiting payment keeps its place: nothing from a later lane takes the token it waits for.
      if (lane === 'transaction' && queue.length) break;
    }
    const waiting = LANES.some((l) => this.queues[l].length);
    if (waiting) this.timer = setTimeout(() => this.pump(), Math.min(1000, Math.max(5, next)));
  }

  private slot(method: string, lane: RpcLane, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      const w: Waiter = { method, lane, since: clockNow(), go: resolve, fail: reject };
      signal?.addEventListener('abort', () => {
        const i = this.queues[lane].indexOf(w);
        if (i >= 0) {
          this.queues[lane].splice(i, 1);
          reject(new Error('cancelled'));
        }
      }, { once: true });
      this.queues[lane].push(w);
      this.pump();
    });
  }

  private async fetch(init: RequestInit): Promise<Response> {
    const method = /"method":"(\w+)"/.exec(String(init.body))?.[1] ?? 'unknown';
    const lane = currentLane();
    const clock = clockOf.getStore();
    if (this.resting() && this.restKind === 'credits') throw new RpcServerError(`${this.host} has no calls left on its plan.`, 'credits');
    // A person may try a server that was down a moment ago; background work leaves it alone.
    if (this.resting() && this.restKind === 'down' && lane === 'background') throw new RpcServerError(`${this.host} did not answer a moment ago.`, 'down');
    if (this.resting() && this.restKind === 'busy' && lane !== 'transaction' && otherReady(this)) throw new RpcServerError(`${this.host} asked for fewer calls.`, 'busy');
    clock?.pause();
    try {
      await this.slot(method, lane, clock?.signal);
    } finally {
      clock?.resume();
    }
    const started = clockNow();
    this.count(method, 'calls', lane);
    try {
      const { agent: _unused, ...rest } = init as RequestInit & { agent?: unknown };
      const res = await globalThis.fetch(this.url, { ...rest, signal: clock?.signal });
      return await this.judge(res, method, started);
    } catch (err) {
      if (err instanceof RpcServerError) throw err;
      this.down(method, clock?.signal.aborted ? 'it did not answer in time' : 'it could not be reached');
      const cause = (err as { cause?: { code?: string } }).cause?.code;
      throw new RpcServerError(`${this.host}: fetch failed${cause ? ` (${cause})` : ''}`, 'down');
    } finally {
      this.inFlight -= 1;
      this.pump();
    }
  }

  private down(method: string, why: string): void {
    this.count(method, 'failed');
    this.strikes += 1;
    // One miss is noise when the server answered just before.
    if (this.strikes === 1 && clockNow() - this.lastOkAt < 60_000) return;
    this.rest('down', jitter(Math.min(REST_DOWN_MAX_MS, REST_DOWN_MS * 2 ** Math.max(0, this.strikes - 2))), why);
  }

  /** Slow down and rest: the server asked for fewer calls, or its plan is used up. */
  private refused(method: string, text: string, headers: Headers): never {
    const retryAfter = headers.get('retry-after');
    this.count(method, 'refused');
    if (OUT_OF_CREDITS.test(text)) {
      this.rest('credits', REST_CREDITS_MS, 'its plan has no calls left');
      throw new RpcServerError(`429 Too Many Requests: ${this.host} has no calls left on its plan.`, 'credits');
    }
    const onlyThis = Number(headers.get('x-ratelimit-method-remaining') ?? 1) <= 0 && Number(headers.get('x-ratelimit-rps-remaining') ?? 0) > 0;
    if (onlyThis && !otherReady(this)) {
      // One method is used up: the others, and a payment above all, go on.
      log.info('RPC server pauses one method', { host: this.host, method });
      this.pause(method, Math.min(REST_BUSY_MAX_MS, jitter(retryAfterMs(retryAfter) ?? 10_000)));
      throw new RpcServerError(`429 Too Many Requests: ${this.host} asked for fewer calls.`, 'busy');
    }
    this.ceiling = Math.max(0.2, this.factor * 0.7);
    this.ceilingUntil = clockNow() + REFUSED_PACE_MS;
    this.factor = Math.max(0.2, this.factor / 2);
    this.factorAt = clockNow();
    this.rest('busy', Math.min(REST_BUSY_MAX_MS, jitter(retryAfterMs(retryAfter) ?? 2_000)), 'it asked for fewer calls');
    throw new RpcServerError(`429 Too Many Requests: ${this.host} asked for fewer calls.`, 'busy');
  }

  private async judge(res: Response, method: string, started: number): Promise<Response> {
    this.learn(method, res.headers);
    if (res.ok) {
      if (/text\/html/i.test(res.headers.get('content-type') ?? '')) {
        this.strikes = Math.max(this.strikes, 2);
        this.down(method, 'it answers with a web page');
        throw new RpcServerError(`${this.host} answered with a web page. Is it a Solana RPC address?`, 'not-rpc');
      }
      const text = await res.text();
      const error = answerError(text);
      if (error && (REFUSED_CODES.includes(error.code) || (error.code !== SIMULATION_FAILED && /rate.?limit|too many requests/i.test(error.message)))) {
        this.refused(method, error.message, res.headers);
      }
      this.strikes = 0;
      if (this.restKind === 'down' || !this.resting()) {
        this.restUntil = 0;
        this.restKind = undefined;
        this.restReason = undefined;
      }
      this.lastOkAt = clockNow();
      this.lastLatencyMs = clockNow() - started;
      if (error && BEHIND_CODES.includes(error.code)) {
        // It works, it only trails the network: not a failure, and over in a moment.
        this.rest('behind', REST_BEHIND_MS, 'it is a moment behind the network');
        throw new RpcServerError(`${this.host} is a moment behind the network: ${error.message}`, 'behind');
      }
      return new Response(text, { status: res.status, headers: { 'content-type': 'application/json' } });
    }
    if (res.status === 429) this.refused(method, await res.text(), res.headers);
    if (res.status >= 500) {
      this.down(method, `it answered ${res.status}`);
      throw new RpcServerError(`${res.status} ${res.statusText}: ${this.host} could not answer.`, 'down');
    }
    // Some servers refuse program scans only: that says nothing about their other calls.
    if ([401, 403, 404, 405].includes(res.status) && method !== 'getProgramAccounts') {
      this.strikes = Math.max(this.strikes, 2);
      this.down(method, `it answered ${res.status}`);
      throw new RpcServerError(`${this.host} answered ${res.status} ${res.statusText}. Check the address and its key.`, 'not-rpc');
    }
    return res;
  }
}

/** `Retry-After` as milliseconds: a number of seconds or a date. */
export function retryAfterMs(value: string | null, now = Date.now() /* wall: an HTTP date */): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const at = Date.parse(value);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}

const servers = new Map<string, Server>();

export function serverFor(url: string): Server {
  let s = servers.get(url);
  if (!s) servers.set(url, (s = new Server(url)));
  return s;
}

/** The servers in Settings now; what is known about others is dropped. */
export function useServers(urls: readonly string[]): void {
  for (const url of servers.keys()) if (!urls.includes(url)) servers.delete(url);
  for (const url of urls) serverFor(url);
}

/** Whether a read could go to another server right now. */
function otherReady(than: Server): boolean {
  return [...servers.values()].some((s) => s !== than && !s.resting());
}
export const anyServerReady = (): boolean => [...servers.values()].some((s) => !s.resting());

/** Usable servers in the given order, then the resting ones, the soonest back first. */
export function byReadiness(urls: readonly string[]): Server[] {
  const all = urls.map(serverFor);
  const now = clockNow();
  return [...all.filter((s) => !s.resting(now)), ...all.filter((s) => s.resting(now)).sort((a, b) => a.restUntil - b.restUntil)];
}

/** Forget what was learned about the servers (the list or a key changed, or a person asked to check again). */
export function forgetServers(): void {
  for (const s of servers.values()) {
    s.genesis = undefined;
    s.restUntil = 0;
    s.restKind = undefined;
    s.restReason = undefined;
  }
}

// ─── Our own transactions ───

type Landed = (accounts: readonly string[], slot: number) => void;
const landedListeners = new Set<Landed>();
export const onLanded = (fn: Landed): void => void landedListeners.add(fn);
/** A transaction of this app landed in `slot` and may have changed these accounts. */
export function noteLanded(accounts: readonly string[], slot: number): void {
  for (const fn of landedListeners) fn(accounts, slot);
}

// ─── Usage ───

let cacheHits = 0;
export function countCacheHit(n = 1): void {
  cacheHits += n;
}


/** Calls per server today. Hosts only: an address can hold a key. */
export function rpcUsage(urls?: readonly string[]): RpcUsage {
  const list = urls ? urls.map(serverFor) : [...servers.values()];
  return {
    fromMemory: cacheHits,
    servers: list.map((s) => ({
      ...(s.day.day === today() ? s.day : emptyDay()),
      host: s.host,
      ...(s.resting() ? { resting: { until: wallOf(s.restUntil), kind: s.restKind ?? 'down', why: s.restReason ?? '' } } : {}),
      lastOkAt: s.lastOkAt ? wallOf(s.lastOkAt) : undefined,
      latencyMs: s.lastLatencyMs,
    })),
  };
}

// Two API keys at the same host can have different counters. Keep the URL off disk.
const usageKey = (url: string): string => 'endpoint:' + createHash('sha256').update(url).digest('hex');

export function restoreUsage(days: Record<string, RpcDay>, urls: readonly string[]): void {
  const restoredHosts = new Set<string>();
  for (const url of new Set(urls)) {
    const s = serverFor(url);
    const old = days[usageKey(url)] ?? (!restoredHosts.has(s.host) ? days[s.host] : undefined);
    if (old?.day !== today() || typeof old.calls !== 'number') continue;
    restoredHosts.add(s.host);
    if (s.day.day !== old.day) s.day = emptyDay();
    const now = s.day;
    now.calls += old.calls;
    now.refused += old.refused ?? 0;
    now.failed += old.failed ?? 0;
    now.credits += old.credits ?? 0;
    for (const lane of LANES) now.lanes[lane] += old.lanes?.[lane] ?? 0;
    for (const [name, counts] of Object.entries(old.methods ?? {})) {
      const m = now.methods[name] ??= { calls: 0, refused: 0, failed: 0 };
      m.calls += counts.calls;
      m.failed += counts.failed ?? 0;
      m.refused += counts.refused ?? 0;
    }
  }
}
export const usageSnapshot = (): Record<string, RpcDay> => Object.fromEntries([...servers.values()].map(s => [usageKey(s.url), s.day]));

/** Tests start from nothing. */
export function resetGatewayForTests(): void {
  servers.clear();
  chosenPerSecond = 0;
  cacheHits = 0;
}

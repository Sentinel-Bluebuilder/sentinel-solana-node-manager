import type { EarningsBar, EarningsBucket, EarningsRange, NodeDeployTarget } from './types';

// ─── Usage ledger: one session reading → bytes and seconds per quarter hour ───
// A node reports running totals per session. Only the rise above what is already on record is filed,
// so reading a session twice adds nothing, and time the app was closed is caught up by the next reading.
// All times here are whole seconds since 1970, as the node reports them.

/** How a session is paid. 'unknown': a peer-to-peer session on a node image that does not report it. */
export type PaidBy = 'subscription' | 'gb' | 'hour' | 'unknown';
export const PAID_BY: readonly PaidBy[] = ['subscription', 'gb', 'hour', 'unknown'];

/** Protocol of a session the node did not name. */
export const NO_PROTOCOL = '';

export const USAGE_SLOT_S = 15 * 60;
/** Bytes that may have been served over a longer time than this are marked: their bar is an approximation. */
export const USAGE_GAP_S = 30 * 60;

export interface SessionReading {
  id: string;
  paidBy: PaidBy;
  protocol: string;
  startedAt: number;
  /** When the node last saved this session. */
  updatedAt: number;
  closed: boolean;
  /** Received by the node: what the user uploaded. */
  rx: number;
  /** Sent by the node: what the user downloaded. */
  tx: number;
  /** Connected time as the node saved it. Current only once the session is closed. */
  seconds: number;
}

export interface SessionRecord {
  id: string;
  paidBy: PaidBy;
  protocol: string;
  startedAt: number;
  /** Connected time is on record from `startedAt` up to here. */
  timeTo: number;
  rx: number;
  tx: number;
  /** When the app last read the session (this computer's clock). */
  readAt: number;
  closed: boolean;
}

export interface UsageEntry {
  /** Start of the quarter hour. */
  slot: number;
  rx: number;
  tx: number;
  /** Can be negative: a session that ended before the time already on record gives the surplus back. */
  seconds: number;
  started: number;
  gap: boolean;
}

export const usageSlot = (at: number): number => Math.floor(at / USAGE_SLOT_S) * USAGE_SLOT_S;

/**
 * Longest connected time one session can add. The times come from the node: a hacked or broken one that reports
 * a session of 30,000 years would otherwise fill the memory with quarter hours, or never finish (OpenHack 2026-12-19).
 */
export const MAX_SESSION_S = 366 * 86_400;

/** Seconds of [from, to) in each quarter hour. */
export function splitTime(from: number, to: number): Array<{ slot: number; seconds: number }> {
  const parts: Array<{ slot: number; seconds: number }> = [];
  for (let at = from; at < to; ) {
    const slot = usageSlot(at);
    const end = Math.min(to, slot + USAGE_SLOT_S);
    parts.push({ slot, seconds: end - at });
    at = end;
  }
  return parts;
}

/** The payment type of a daemon session: `credential` on every image, `basis` from node image 0.3.10 on. */
export function paidByOf(credential: string, basis: number | undefined, stream = false): PaidBy {
  if (credential === 'ticket') return 'subscription';
  if (credential !== 'channel') return 'unknown';
  if (stream || basis === 2) return 'hour';
  return basis === 1 ? 'gb' : 'unknown';
}

/**
 * File one reading, taken at `now`. `entries` is what to add to the ledger, one per quarter hour.
 *
 * While a session is open its saved `seconds` can be old (the node saves it only when traffic moves,
 * unless the session is paid per hour), so open sessions are timed from their start to `now`. Once it
 * is closed the node's own figure is final.
 */
export function fileSession(before: SessionRecord | undefined, reading: SessionReading, now: number): { record: SessionRecord; entries: UsageEntry[] } {
  const { startedAt } = before ?? reading;
  // Closed and read as closed before: nothing can change any more.
  if (before?.closed) return { record: { ...before, ...label(before, reading) }, entries: [] };

  const slots = new Map<number, UsageEntry>();
  const at = (slot: number): UsageEntry => {
    let e = slots.get(slot);
    if (!e) slots.set(slot, (e = { slot, rx: 0, tx: 0, seconds: 0, started: 0, gap: false }));
    return e;
  };

  if (!before) at(usageSlot(startedAt)).started = 1;

  const timeFrom = before?.timeTo ?? startedAt;
  const latestEnd = startedAt + MAX_SESSION_S;
  const end = reading.closed ? Math.min(startedAt + Math.max(0, reading.seconds), latestEnd) : Math.max(timeFrom, Math.min(now, latestEnd));
  for (const p of splitTime(timeFrom, end)) at(p.slot).seconds += p.seconds;
  // Ended before the time on record (the two computers' clocks differ): take the surplus out again.
  for (const p of splitTime(end, timeFrom)) at(p.slot).seconds -= p.seconds;

  const rx = Math.max(0, reading.rx - (before?.rx ?? 0));
  const tx = Math.max(0, reading.tx - (before?.tx ?? 0));
  if (rx > 0 || tx > 0) {
    // The node's last save is the latest moment these bytes can have moved; a clock ahead of ours is held to now,
    // and a close that was saved late to the end of the session.
    const latest = reading.closed ? Math.min(end, Math.max(now, startedAt)) : Math.max(now, startedAt);
    const moved = Math.max(startedAt, Math.min(reading.updatedAt || now, latest));
    const e = at(usageSlot(moved));
    e.rx += rx;
    e.tx += tx;
    e.gap = moved - (before ? before.readAt : startedAt) > USAGE_GAP_S;
  }

  return {
    record: {
      id: reading.id,
      ...label(before, reading),
      startedAt,
      timeTo: end,
      rx: Math.max(before?.rx ?? 0, reading.rx),
      tx: Math.max(before?.tx ?? 0, reading.tx),
      readAt: now,
      closed: reading.closed,
    },
    entries: [...slots.values()].filter((e) => e.rx || e.tx || e.seconds || e.started).sort((a, b) => a.slot - b.slot),
  };
}

/** A known payment type or protocol replaces an unknown one and is never replaced by one. */
function label(before: SessionRecord | undefined, reading: SessionReading): Pick<SessionRecord, 'paidBy' | 'protocol'> {
  return {
    paidBy: before && before.paidBy !== 'unknown' ? before.paidBy : reading.paidBy,
    protocol: before?.protocol || reading.protocol,
  };
}

// ─── What the page, the node page and the CLI ask for ───

export const USAGE_SPLITS = ['payment', 'protocol', 'node', 'hosting', 'country', 'direction', 'none'] as const;
export type UsageSplit = (typeof USAGE_SPLITS)[number];
export const USAGE_MEASURES = ['data', 'time'] as const;
/** What the chart draws: bytes served or connected seconds. */
export type UsageMeasure = (typeof USAGE_MEASURES)[number];

/** Empty or missing = everything. Several values of one kind widen the result, different kinds narrow it. */
export interface UsageFilter {
  paidBy?: PaidBy[];
  protocol?: string[];
  hosting?: Array<'cloud' | 'local' | 'unknown'>;
  country?: string[];
  nodeId?: string[];
}

export interface UsageTotals {
  /** Received by the node (uploaded by users), bytes. */
  rx: number;
  /** Sent by the node (downloaded by users), bytes. */
  tx: number;
  /** Connected time of all sessions added up. */
  seconds: number;
  /** Sessions that were open at some time in the range; in the record by month and day, those that started. */
  sessions: number;
}

export const NO_USAGE: Readonly<UsageTotals> = { rx: 0, tx: 0, seconds: 0, sessions: 0 };

export const addUsage = (a: UsageTotals, b: UsageTotals): UsageTotals => ({
  rx: a.rx + b.rx,
  tx: a.tx + b.tx,
  seconds: a.seconds + b.seconds,
  sessions: a.sessions + b.sessions,
});

export const usageBytes = (u: Pick<UsageTotals, 'rx' | 'tx'>): number => u.rx + u.tx;

export const USAGE_EXPORTS = ['usage', 'users', 'sessions', 'months'] as const;
export type UsageExport = (typeof USAGE_EXPORTS)[number];

export interface UsageQuery {
  range: EarningsRange;
  split: UsageSplit;
  measure: UsageMeasure;
  filter: UsageFilter;
}

/**
 * The people behind the sessions of a range. One user = one wallet, however many sessions, nodes and
 * payment types it used. Sessions whose user the node did not name are counted on their own, never as users.
 */
export interface UsagePeople {
  users: number;
  /** First session on record, on any node, started in the range. `users` = `fresh` + `returning`. */
  fresh: number;
  returning: number;
  /** Sessions of the range that do not say who the user is. */
  unnamed: number;
  /** Users with a session open at the last reading of its node, and open sessions without a name. */
  now: number;
  nowUnnamed: number;
  /** All sessions open at the last reading, named or not. */
  nowSessions: number;
  /** Nodes whose sessions were read a short time ago. 0 = nobody can say who is connected now. */
  nowNodes: number;
  /** Users of the period before; undefined when it was not on record in full. */
  previous?: number;
  /** Sessions of the period before that do not say who the user is. */
  previousUnnamed?: number;
  /** Users per payment type. A user of two types counts in both, so these can add up to more than `users`. */
  byPayment: Record<PaidBy, number>;
  /** Users per hour, day or week: [returning, new]. A new user is new only in the first bar, so the new ones add up to `fresh`. */
  bars: EarningsBar[];
}

export const USER_SORTS = ['data', 'time', 'sessions', 'nodes', 'first', 'last'] as const;
export type UserSort = (typeof USER_SORTS)[number];

export interface UsageUserRow extends UsageTotals {
  /** Wallet address. */
  user: string;
  nodes: number;
  paidBy: PaidBy[];
  /** Start of the first session on record, on any node. */
  firstAt: number;
  lastAt: number;
  /** A session of this user is open now. */
  connected: boolean;
}

/** Users of a range with the totals of their sessions from start to end, as in the session list. */
export interface UsageUsers {
  total: number;
  rows: UsageUserRow[];
  /** The sessions without a name, added up. */
  unnamed: UsageTotals;
}

export interface UsageUserPage {
  limit: number;
  offset: number;
  sort?: UserSort;
  /** Smallest or oldest first. */
  up?: boolean;
  /** Part of a wallet address. */
  search?: string;
}

export interface UsageSummary extends UsageTotals {
  range: EarningsRange;
  start: number;
  end: number;
  bucket: EarningsBucket;
  measure: UsageMeasure;
  split: UsageSplit;
  keys: string[];
  /** Bytes or seconds, one value per key. */
  bars: EarningsBar[];
  /** Bytes from before this ledger existed: their direction was not recorded. They are part of every byte total. */
  mixed: number;
  /** Bytes or seconds (the measure) of the period before; undefined when it was not on record in full. */
  previous?: number;
  byPayment: Record<PaidBy, UsageTotals & { mixed: number }>;
  /** Every protocol with use in the range, the largest (by the measure) first; '' = not reported. */
  byProtocol: Array<{ protocol: string; bytes: number; seconds: number }>;
  people: UsagePeople;
  /** Bytes or seconds by local hour of day. */
  hours: number[];
  /** Hours reserved by providers, in seconds. Not cut by payment type or protocol. */
  leasedSeconds: number;
  leaseProviders: number;
  firstAt?: number;
  updatedAt?: number;
  coversRange: boolean;
  /** Nodes whose session list was cut off at some point: their totals may be low. */
  incompleteNodes: number;
}

export interface UsageNodeRow extends UsageTotals {
  nodeId: string;
  moniker: string;
  country?: string;
  target?: NodeDeployTarget;
  host?: string;
  removedAt?: number;
  mixed: number;
  byPayment: Record<PaidBy, { bytes: number; seconds: number }>;
  trend: number[];
  lastUsedAt?: number;
  leasedSeconds: number;
  /** Distinct users in the range, and the sessions that do not name theirs. */
  users: number;
  unnamed: number;
  incomplete: boolean;
  /** When the node last answered with its sessions. */
  readAt?: number;
}

export const SESSION_SORTS = ['started','time','data'] as const;
export type SessionSort = typeof SESSION_SORTS[number];
export interface SessionOptions {user?:string; search?:string; sort?:SessionSort; up?:boolean}
export interface UsageTableSelection {sort?:SessionSort|UserSort; search?:string; up?:boolean}

export interface UsageSessionRow {
  channel?:string;
  nodeId: string;
  moniker: string;
  id: string;
  paidBy: PaidBy;
  protocol: string;
  user?: string;
  provider?: string;
  lease?: string;
  startedAt: number;
  /** Undefined while the session is open. */
  endedAt?: number;
  /** The node stopped listing this session, or was removed, before its end was read: `endedAt` is when it was last seen. */
  lost: boolean;
  rx: number;
  tx: number;
  seconds: number;
  closeReason?: string;
}

export interface UsageMonth extends UsageTotals {
  month: string;
  mixed: number;
  byPayment: Record<PaidBy, { bytes: number; seconds: number }>;
  nodes: number;
}

/** A session is open while the node calls it active. "closing" is settled already: its totals no longer change. */
export const sessionIsOpen = (status: unknown): boolean => String(status ?? '').toLowerCase() === 'active';

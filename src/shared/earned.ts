// ─── Total earned by a node ───
// The chain keeps only what a node holds now, and that drops to zero at each withdrawal. The total is the
// sum of the increases between the saved readings. All amounts are base units.

export interface EarnedState {
  total: number;
  /** Last reading above zero. */
  last: number;
  /** A zero was read since `last`: a withdrawal, or a reading that failed. */
  zeroSince: boolean;
}

export const NO_EARNINGS: EarnedState = { total: 0, last: 0, zeroSince: false };

export function addReading(s: EarnedState, revenue: number): EarnedState {
  if (!(revenue > 0)) return { ...s, zeroSince: true };
  // Same or higher: only the difference is new, also after a zero (a failed reading saves zero).
  if (revenue >= s.last) return { total: s.total + revenue - s.last, last: revenue, zeroSince: false };
  // Lower after a zero: withdrawn, then earned again. Lower without one: part was withdrawn.
  return { total: s.total + (s.zeroSince ? revenue : 0), last: revenue, zeroSince: false };
}

// ─── Earnings ledger ───
// Each reading's increase is filed under the quarter hour it was read in. A quarter hour, so the
// amounts group into local hours and days in every time zone (offsets of 30 and 45 minutes included).

export const SLOT_MS = 15 * 60_000;
/** A reading this much later than the one before it also covers time the app was not reading. */
export const GAP_MS = 2 * 60 * 60_000;

export interface LedgerState extends EarnedState {
  /** Time of the last reading taken (epoch ms); 0 before the first. */
  lastAt: number;
  /** Last reading of the node's protocol-fee counter (base units); -1 before the first. */
  fees: number;
}

export const NO_LEDGER: LedgerState = { ...NO_EARNINGS, lastAt: 0, fees: -1 };

/** What else was read with the revenue. Both are optional: without them a drop in revenue counts as nothing earned. */
export interface ReadingHint {
  /** The node's protocol-fee counter (base units). It rises with every payment and is not touched by a withdrawal. */
  fees?: number;
  /** The program's fee rate in basis points. */
  feeBps?: number;
}

/**
 * The least the node can have earned since the last reading, worked out from the rise of its fee
 * counter. The program takes floor(pay × rate) of each payment, so net ≥ fee × (1 − rate) / rate.
 * Undefined when the counter was not read, or fell (the protocol collected its fees).
 */
export function earnedFromFees(before: number, hint: ReadingHint): number | undefined {
  const { fees, feeBps } = hint;
  if (fees === undefined || feeBps === undefined || !(feeBps > 0) || feeBps >= 10_000 || before < 0 || fees < before) return undefined;
  return Math.floor(((fees - before) * (10_000 - feeBps)) / feeBps);
}

export interface LedgerEntry {
  /** Start of the quarter hour (epoch ms). */
  slot: number;
  /** Base units earned since the reading before. */
  earned: number;
  /** The amount was earned over a longer time than this slot: the reading before is old or missing. */
  gap: boolean;
}

export const slotOf = (ts: number): number => Math.floor(ts / SLOT_MS) * SLOT_MS;

type Filed = { state: LedgerState; entry?: LedgerEntry };

function filed(s: LedgerState, next: EarnedState, ts: number, fees: number): Filed {
  const earned = next.total - s.total;
  const state: LedgerState = { ...next, lastAt: Math.max(s.lastAt, ts), fees };
  if (!(earned > 0)) return { state };
  return { state, entry: { slot: slotOf(ts), earned, gap: s.lastAt === 0 || ts - s.lastAt > GAP_MS } };
}

/**
 * File a sample saved before the ledger existed. Those samples stored a failed read as zero, so a
 * zero is not trusted (addReading). Used only by the one-time import.
 */
export function fileSample(s: LedgerState, ts: number, revenue: number): Filed {
  return filed(s, addReading(s, revenue), ts, s.fees);
}

/**
 * File one reading of the node's revenue (base units), taken from the chain now. A failed read is
 * never filed, so a zero here is a real zero. `entry` is undefined when nothing new was earned.
 *
 * Revenue falls only when it is withdrawn. A withdrawal made by this app is filed with
 * fileWithdrawal first, so the fall is already in `last`. A fall that is not on record (withdrawn
 * elsewhere) is settled with the fee counter when it was read, and counts as nothing otherwise.
 */
export function fileReading(s: LedgerState, ts: number, revenue: number, hint: ReadingHint = {}): Filed {
  const fees = hint.fees ?? s.fees;
  // A state built from old samples: its last zero may have been a failed read.
  if (s.zeroSince) return filed(s, addReading(s, revenue), ts, fees);
  const least = earnedFromFees(s.fees, hint);
  const rise = Math.max(0, revenue - s.last);
  // Never more than the node holds now: what was withdrawn elsewhere and re-earned is at most that.
  const earned = least === undefined ? rise : Math.max(rise, Math.min(revenue, least));
  return filed(s, { total: s.total + earned, last: revenue, zeroSince: false }, ts, fees);
}

/**
 * This app withdrew the node's revenue. The program pays out all of it and sets it to zero, so the
 * next reading starts from zero, whatever amount the app had read just before.
 */
export function fileWithdrawal(s: LedgerState): LedgerState {
  return s.zeroSince ? s : { ...s, last: 0 };
}

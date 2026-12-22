import type { EarningsBar, EarningsBucket, EarningsRange } from './types';

// ─── Time ranges and chart bars of the Earnings page ───
// Everything here is local time: a day is the user's day, not a UTC day.

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const RANGE_MS: Record<Exclude<EarningsRange, 'all'>, number> = {
  '24h': DAY,
  '7d': 7 * DAY,
  '30d': 30 * DAY,
  '90d': 90 * DAY,
};

export interface TimeWindow {
  start: number;
  end: number;
}

/** The time a range covers, ending now. 'all' starts at the first reading on record (or now, when there is none). */
export function rangeWindow(range: EarningsRange, now: number, firstAt?: number): TimeWindow {
  if (range === 'all') return { start: Math.min(firstAt ?? now, now), end: now };
  return { start: now - RANGE_MS[range], end: now };
}

/** The same length of time just before the range; undefined for 'all', which has nothing before it. */
export function previousWindow(range: EarningsRange, now: number): TimeWindow | undefined {
  if (range === 'all') return undefined;
  return { start: now - 2 * RANGE_MS[range], end: now - RANGE_MS[range] };
}

/** Bar width: hours for a day, days up to about four months, weeks beyond. */
export function bucketFor(window: TimeWindow): EarningsBucket {
  const span = window.end - window.start;
  if (span <= 2 * DAY) return 'hour';
  return span <= 120 * DAY ? 'day' : 'week';
}

/**
 * Days of a range that are on record: the whole range, or from the first reading when that is later.
 * Averages divide by this, so a node first read two days ago is not averaged over thirty.
 */
export function daysOnRecord(start: number, end: number, firstAt?: number): number {
  return Math.max(1, (end - Math.max(start, firstAt ?? start)) / DAY);
}

/** Start of the local hour, day or week (Monday) that holds `ts`. */
export function bucketStart(ts: number, bucket: EarningsBucket): number {
  const d = new Date(ts);
  if (bucket === 'hour') {
    // From the zone's offset at that moment: setMinutes(0) picks the first of the two 01:00 when clocks go back.
    const local = ts - d.getTimezoneOffset() * 60_000;
    return ts - (((local % HOUR) + HOUR) % HOUR);
  }
  d.setHours(0, 0, 0, 0);
  if (bucket === 'week') {
    d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
    // Where clocks change at midnight, the day before may start at 01:00: ask for its first moment again.
    d.setHours(0, 0, 0, 0);
  }
  return d.getTime();
}

/** Start of the bucket after the one starting at `start`. Calendar steps, so a 23 or 25 hour day stays one day. */
export function nextBucket(start: number, bucket: EarningsBucket): number {
  const d = new Date(start);
  if (bucket === 'hour') {
    // Back on the full hour after a clock change of half an hour.
    const next = bucketStart(start + HOUR, 'hour');
    return next > start ? next : start + HOUR;
  }
  d.setDate(d.getDate() + (bucket === 'week' ? 7 : 1));
  // A day that began at 01:00 (clocks changed at midnight) is followed by one that begins at 00:00.
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

export interface SeriesPoint {
  /** Time of the amount (epoch ms): the start of its ledger slot. */
  ts: number;
  key: string;
  amount: number;
  gap: boolean;
}

/** Every bar of the window, empty ones included, with one value per key. Points outside the window or with an unknown key are left out. */
export function buildBars(points: readonly SeriesPoint[], keys: readonly string[], window: TimeWindow, bucket: EarningsBucket): EarningsBar[] {
  const bars: EarningsBar[] = [];
  for (let start = bucketStart(window.start, bucket); start < window.end; start = nextBucket(start, bucket)) {
    const bar: EarningsBar = { start, end: nextBucket(start, bucket), values: keys.map(() => 0), gap: false };
    bars.push(bar);
  }
  const column = new Map(keys.map((k, i) => [k, i]));
  /** The bars follow each other without a hole, so the last one that starts at or before `ts` holds it. */
  const barAt = (ts: number): EarningsBar | undefined => {
    let low = 0;
    let high = bars.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if (bars[mid].start <= ts) low = mid;
      else high = mid - 1;
    }
    return bars[low];
  };
  for (const p of points) {
    if (p.ts < window.start || p.ts >= window.end) continue;
    const bar = barAt(p.ts);
    const at = column.get(p.key);
    if (!bar || at === undefined) continue;
    bar.values[at] += p.amount;
    if (p.gap) bar.gap = true;
  }
  return bars;
}

export const OTHER_KEY = 'other';

/** The `n` largest keys, largest first; the rest fold into 'other'. Ties keep the order of the name. */
export function topKeys(totals: ReadonlyMap<string, number>, n = 3): { keys: string[]; fold: (key: string) => string } {
  const sorted = [...totals.entries()].filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const top = sorted.slice(0, n).map(([k]) => k);
  const kept = new Set(top);
  const keys = sorted.length > n ? [...top, OTHER_KEY] : top;
  return { keys, fold: (key) => (kept.has(key) ? key : OTHER_KEY) };
}

/** Change against the period before, as a fraction (0.25 = a quarter more); undefined when there is nothing to compare with. */
export function changeAgainst(now: number, before: number | undefined): number | undefined {
  if (before === undefined || !(before > 0)) return undefined;
  return (now - before) / before;
}

/** What users paid for a net amount: the program keeps `feeBps` of every payment. */
export function grossOf(net: number, feeBps: number): number {
  return feeBps >= 10_000 ? net : (net * 10_000) / (10_000 - feeBps);
}

import { describe, expect, it } from 'vitest';
import { NO_LEDGER, SLOT_MS, fileReading, slotOf, type LedgerState } from '../../src/shared/earned';
import { bucketFor, bucketStart, buildBars, changeAgainst, grossOf, nextBucket, previousWindow, rangeWindow, topKeys } from '../../src/shared/earnings-range';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const at = (y: number, m: number, d: number, h = 0, min = 0) => new Date(y, m - 1, d, h, min).getTime();

/** File readings in order; returns the entries and the final state. */
function file(readings: Array<[ts: number, revenue: number]>) {
  let state: LedgerState = NO_LEDGER;
  const entries = [];
  for (const [ts, revenue] of readings) {
    const r = fileReading(state, ts, revenue);
    state = r.state;
    if (r.entry) entries.push(r.entry);
  }
  return { state, entries };
}

describe('filing readings in the ledger', () => {
  const t0 = at(2026, 12, 1, 10, 7);

  it('files an increase under the quarter hour it was read in', () => {
    const { entries, state } = file([[t0, 0], [t0 + 60_000, 500]]);
    expect(entries).toEqual([{ slot: slotOf(t0 + 60_000), earned: 500, gap: false }]);
    expect(slotOf(t0) % SLOT_MS).toBe(0);
    expect(state.total).toBe(500);
  });

  it('files nothing when the revenue did not grow', () => {
    expect(file([[t0, 500], [t0 + 60_000, 500]]).entries).toHaveLength(1);
  });

  it('marks what the node already held at the first reading as a gap', () => {
    expect(file([[t0, 900]]).entries).toEqual([{ slot: slotOf(t0), earned: 900, gap: true }]);
  });

  it('marks an increase read after the app was closed for hours as a gap', () => {
    const { entries } = file([[t0, 100], [t0 + 9 * HOUR, 400]]);
    expect(entries[1]).toEqual({ slot: slotOf(t0 + 9 * HOUR), earned: 300, gap: true });
  });

  it('keeps the total through a withdrawal and counts what is earned after it', () => {
    const { state, entries } = file([[t0, 700], [t0 + 60_000, 0], [t0 + 120_000, 100]]);
    expect(state.total).toBe(800);
    expect(entries.map((e) => e.earned)).toEqual([700, 100]);
  });

  it('adds up to the total whatever the readings were', () => {
    const { state, entries } = file([[t0, 5], [t0 + 1, 0], [t0 + 2, 5], [t0 + 3, 9], [t0 + 4, 2], [t0 + 5, 0], [t0 + 6, 4]]);
    expect(entries.reduce((sum, e) => sum + e.earned, 0)).toBe(state.total);
  });
});

describe('ranges', () => {
  const now = at(2026, 12, 13, 15, 20);

  it('covers the time back from now', () => {
    expect(rangeWindow('7d', now)).toEqual({ start: now - 7 * DAY, end: now });
  });

  it('starts "all" at the first reading, or now when there is none', () => {
    expect(rangeWindow('all', now, now - 40 * DAY).start).toBe(now - 40 * DAY);
    expect(rangeWindow('all', now)).toEqual({ start: now, end: now });
  });

  it('compares with the same length of time before, except for "all"', () => {
    expect(previousWindow('30d', now)).toEqual({ start: now - 60 * DAY, end: now - 30 * DAY });
    expect(previousWindow('all', now)).toBeUndefined();
  });

  it('draws hours for a day, days for months and weeks beyond', () => {
    expect(bucketFor(rangeWindow('24h', now))).toBe('hour');
    expect(bucketFor(rangeWindow('7d', now))).toBe('day');
    expect(bucketFor(rangeWindow('90d', now))).toBe('day');
    expect(bucketFor({ start: now - 200 * DAY, end: now })).toBe('week');
  });

  it('starts a day at local midnight and a week on Monday', () => {
    expect(bucketStart(now, 'day')).toBe(at(2026, 12, 13));
    expect(bucketStart(now, 'hour')).toBe(at(2026, 12, 13, 15));
    // 13 December 2026 is a Sunday: its week began on Monday the 7th.
    expect(bucketStart(now, 'week')).toBe(at(2026, 12, 7));
    expect(new Date(bucketStart(now, 'week')).getDay()).toBe(1);
  });

  it('steps by calendar days, so a day of 23 or 25 hours is still one bar', () => {
    for (let d = at(2026, 1, 1); d < at(2027, 1, 1); d = nextBucket(d, 'day')) {
      const next = new Date(nextBucket(d, 'day'));
      expect(next.getHours()).toBe(0);
      expect(next.getTime()).toBeGreaterThan(d);
    }
  });
});

describe('chart bars', () => {
  const now = at(2026, 12, 13, 15, 20);
  const window = rangeWindow('7d', now);

  it('has a bar for every day of the range, empty ones included', () => {
    const bars = buildBars([], ['cloud', 'local'], window, 'day');
    expect(bars).toHaveLength(8); // seven days back from mid-afternoon touches eight calendar days
    expect(bars[0].start).toBe(at(2026, 12, 6));
    expect(bars.at(-1)?.start).toBe(at(2026, 12, 13));
    expect(bars.every((b) => b.values.join() === '0,0' && !b.gap)).toBe(true);
  });

  it('puts an amount in the day it was read, by local time, under its series', () => {
    const bars = buildBars(
      [
        { ts: at(2026, 12, 12, 23, 45), key: 'local', amount: 2, gap: false },
        { ts: at(2026, 12, 13, 0, 0), key: 'local', amount: 3, gap: true },
        { ts: at(2026, 12, 13, 9, 30), key: 'cloud', amount: 5, gap: false },
      ],
      ['cloud', 'local'],
      window,
      'day',
    );
    expect(bars.at(-2)).toMatchObject({ values: [0, 2], gap: false });
    expect(bars.at(-1)).toMatchObject({ values: [5, 3], gap: true });
  });

  it('leaves out amounts outside the range or of an unknown series', () => {
    const bars = buildBars(
      [
        { ts: window.start - 1, key: 'cloud', amount: 9, gap: false },
        { ts: now, key: 'cloud', amount: 9, gap: false },
        { ts: now - HOUR, key: 'elsewhere', amount: 9, gap: false },
      ],
      ['cloud'],
      window,
      'day',
    );
    expect(bars.reduce((sum, b) => sum + b.values[0], 0)).toBe(0);
  });

  it('keeps the largest three series and folds the rest into "other"', () => {
    const { keys, fold } = topKeys(new Map([['DE', 5], ['US', 9], ['FR', 1], ['IN', 7], ['BR', 0]]));
    expect(keys).toEqual(['US', 'IN', 'DE', 'other']);
    expect(fold('FR')).toBe('other');
    expect(fold('IN')).toBe('IN');
    expect(topKeys(new Map([['DE', 5], ['US', 9]])).keys).toEqual(['US', 'DE']);
  });
});

describe('figures', () => {
  it('gives the change against the period before, or nothing to compare with', () => {
    expect(changeAgainst(125, 100)).toBeCloseTo(0.25);
    expect(changeAgainst(50, 100)).toBeCloseTo(-0.5);
    expect(changeAgainst(50, 0)).toBeUndefined();
    expect(changeAgainst(50, undefined)).toBeUndefined();
  });

  it('works back from the net amount to what users paid', () => {
    expect(grossOf(98, 200)).toBeCloseTo(100);
    expect(grossOf(98, 0)).toBe(98);
  });
});

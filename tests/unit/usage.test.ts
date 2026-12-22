import { describe, expect, it } from 'vitest';
import { MAX_SESSION_S, USAGE_SLOT_S, fileSession, paidByOf, splitTime, type SessionReading, type SessionRecord, type UsageEntry } from '../../src/shared/usage';

const T0 = 1_797_000_600; // five minutes into a quarter hour
const MIN = 60;

const reading = (over: Partial<SessionReading> = {}): SessionReading => ({
  id: 's1', paidBy: 'gb', protocol: 'wireguard', startedAt: T0, updatedAt: T0, closed: false, rx: 0, tx: 0, seconds: 0, ...over,
});

/** File readings in order and add everything up. */
function run(steps: Array<[SessionReading, number]>): { record: SessionRecord; entries: UsageEntry[]; sum: { rx: number; tx: number; seconds: number; started: number } } {
  let record: SessionRecord | undefined;
  const entries: UsageEntry[] = [];
  for (const [r, now] of steps) {
    const filed = fileSession(record, r, now);
    record = filed.record;
    entries.push(...filed.entries);
  }
  const sum = { rx: 0, tx: 0, seconds: 0, started: 0 };
  for (const e of entries) {
    sum.rx += e.rx;
    sum.tx += e.tx;
    sum.seconds += e.seconds;
    sum.started += e.started;
  }
  return { record: record!, entries, sum };
}

describe('paidByOf', () => {
  it('names each payment type, and never guesses', () => {
    expect(paidByOf('ticket', undefined)).toBe('subscription');
    expect(paidByOf('ticket', 1)).toBe('subscription');
    expect(paidByOf('channel', 1)).toBe('gb');
    expect(paidByOf('channel', 2)).toBe('hour');
    expect(paidByOf('channel', undefined, true)).toBe('hour');
    expect(paidByOf('channel', undefined)).toBe('unknown');
    expect(paidByOf('channel', 0)).toBe('unknown');
    expect(paidByOf('', 1)).toBe('unknown');
  });
});

describe('splitTime', () => {
  it('cuts at quarter hours and loses no second', () => {
    const parts = splitTime(T0, T0 + 40 * MIN);
    expect(parts.map((p) => p.seconds)).toEqual([10 * MIN, 15 * MIN, 15 * MIN]);
    expect(parts.every((p) => p.slot % USAGE_SLOT_S === 0)).toBe(true);
    expect(splitTime(T0, T0)).toEqual([]);
    expect(splitTime(T0 + 1, T0)).toEqual([]);
  });
});

describe('fileSession', () => {
  it('files only the rise, and the same reading twice adds nothing', () => {
    const a = reading({ rx: 100, tx: 1000, updatedAt: T0 + 60 });
    const b = reading({ rx: 150, tx: 5000, updatedAt: T0 + 120 });
    const { sum } = run([[a, T0 + 60], [a, T0 + 60], [b, T0 + 120], [b, T0 + 120]]);
    expect(sum).toEqual({ rx: 150, tx: 5000, seconds: 120, started: 1 });
  });

  it('keeps counting time on an idle session whose saved seconds are old', () => {
    const idle = reading({ tx: 10, seconds: 5, updatedAt: T0 + 5 });
    expect(run([[idle, T0 + 60], [idle, T0 + 600]]).sum.seconds).toBe(600);
  });

  it('a lower reading changes nothing', () => {
    const { sum, record } = run([[reading({ rx: 500, tx: 900 }), T0 + 60], [reading({ rx: 1, tx: 2 }), T0 + 120]]);
    expect([sum.rx, sum.tx]).toEqual([500, 900]);
    expect([record.rx, record.tx]).toEqual([500, 900]);
  });

  it('takes the final bytes and time once when the session closes', () => {
    const open = reading({ rx: 10, tx: 100, updatedAt: T0 + 60 });
    const closed = reading({ rx: 12, tx: 130, seconds: 90, updatedAt: T0 + 90, closed: true });
    const { sum, record } = run([[open, T0 + 60], [closed, T0 + 120], [closed, T0 + 9000]]);
    expect(sum).toEqual({ rx: 12, tx: 130, seconds: 90, started: 1 });
    expect(record.closed).toBe(true);
  });

  it('gives surplus time back when the node says the session ended earlier', () => {
    const open = reading();
    const closed = reading({ seconds: 20 * MIN, closed: true });
    const { sum, entries } = run([[open, T0 + 30 * MIN], [closed, T0 + 31 * MIN]]);
    expect(sum.seconds).toBe(20 * MIN);
    const bySlot = new Map<number, number>();
    for (const e of entries) bySlot.set(e.slot, (bySlot.get(e.slot) ?? 0) + e.seconds);
    expect([...bySlot.values()].every((s) => s >= 0)).toBe(true);
  });

  it('catches up a session that opened and closed while the app was off, and marks its bytes', () => {
    const closed = reading({ rx: 7, tx: 70, seconds: 3600, updatedAt: T0 + 3600, closed: true });
    const { sum, entries } = run([[closed, T0 + 86_400]]);
    expect(sum).toEqual({ rx: 7, tx: 70, seconds: 3600, started: 1 });
    expect(entries.filter((e) => e.rx > 0).map((e) => e.gap)).toEqual([true]);
  });

  it('does not mark bytes read on time', () => {
    const { entries } = run([[reading({ tx: 5, updatedAt: T0 + 60 }), T0 + 60], [reading({ tx: 9, updatedAt: T0 + 120 }), T0 + 120]]);
    expect(entries.some((e) => e.gap)).toBe(false);
  });

  it('a node clock ahead of this computer files nothing in the future', () => {
    const { entries } = run([[reading({ startedAt: T0, updatedAt: T0 + 7200, tx: 5 }), T0 + 60]]);
    expect(Math.max(...entries.map((e) => e.slot))).toBeLessThanOrEqual(T0 + 60);
  });

  it('a payment type learned later replaces an unknown one, also after the session closed, and is then kept', () => {
    const old = reading({ paidBy: 'unknown', protocol: '', tx: 5, seconds: 60, closed: true });
    const known = { ...old, paidBy: 'hour' as const, protocol: 'xray' };
    const { record, sum } = run([[old, T0 + 60], [known, T0 + 120], [old, T0 + 180]]);
    expect([record.paidBy, record.protocol]).toEqual(['hour', 'xray']);
    expect(sum.tx).toBe(5);
  });
});

// Times come from the node. Without a limit these ran out of memory or never ended (OpenHack 2026-12-19).
describe('impossible times from a node', () => {
  it.each([1e12, 1e17, Number.MAX_VALUE])('a closed session of %d seconds is filed up to the limit', (seconds) => {
    const { sum, record } = run([[reading({ closed: true, seconds }), T0 + MIN]]);
    expect(sum.seconds).toBe(MAX_SESSION_S);
    expect(record.timeTo).toBe(T0 + MAX_SESSION_S);
  });

  it('an open session said to have started in 1970 is filed up to the limit, once', () => {
    const old = reading({ startedAt: 1 });
    expect(run([[old, T0], [old, T0 + MIN]]).sum.seconds).toBe(MAX_SESSION_S);
  });
});

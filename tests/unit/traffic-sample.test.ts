import { describe, expect, it } from 'vitest';
import { observedTransfer, type TrafficReading } from '../../src/main/services/traffic-sample';

function reading(ts: number, rows: Array<[string, number, number, number]>, startedAt = 'first'): TrafficReading {
  return { ts, startedAt, sessions: new Map(rows.map(([id, received, sent, createdMs]) => [id, { received, sent, createdMs }])) };
}

describe('observed node transfer', () => {
  const before = reading(10000, [['a', 30, 40, 5000], ['gone', 1000, 2000, 1000]]);
  it('counts increments and newly opened sessions, including ones already closed by the second poll', () => {
    const after = reading(20000, [['a', 32, 49, 5000], ['new', 10, 20, 13000], ['old', 500, 600, 2000]]);
    expect(observedTransfer(before, after, 30000)).toEqual({ received: 12, sent: 29 });
  });
  it('rebaselines reset counters without adding the previous lifetime total', () => {
    const reset = reading(20000, [['a', 4, 5, 5000]]);
    expect(observedTransfer(before, reset, 30000)).toEqual({ received: 0, sent: 0 });
    expect(observedTransfer(reset, reading(30000, [['a', 7, 9, 5000]]), 30000)).toEqual({ received: 3, sent: 4 });
  });
  it('distinguishes missing intervals from measured idle intervals', () => {
    expect(observedTransfer(undefined, before, 30000)).toBeUndefined();
    expect(observedTransfer(before, reading(50000, []), 30000)).toBeUndefined();
    expect(observedTransfer(before, reading(20000, [], 'restarted'), 30000)).toBeUndefined();
    expect(observedTransfer(before, reading(20000, []), 30000)).toEqual({ received: 0, sent: 0 });
  });
});

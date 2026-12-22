import { afterEach, describe, expect, it, vi } from 'vitest';
import { bondLockedAt, configUsable, steadyFromWall, steadyNow, UNLOCK_MARGIN_MS } from '../../src/main/services/node-checks';

// ─── The node manager's small decisions (round 3: W4 config check, T5 steady clock, T6 bond unlock) ───

const GOOD = 'owner = "abc"\nmoniker = "n1"\n\n[sessions]\nmax = 10\n\n[prices]\ngigabyte = 1\n';

describe('a node config the daemon can start from', () => {
  it('a whole config is usable', () => expect(configUsable(GOOD)).toBe(true));
  it('an empty file is not', () => expect(configUsable('')).toBe(false));
  it('each of owner, [sessions] and [prices] is needed', () => {
    expect(configUsable(GOOD.replace('owner = "abc"\n', ''))).toBe(false);
    expect(configUsable(GOOD.replace('[sessions]\n', ''))).toBe(false);
    expect(configUsable(GOOD.replace('[prices]\n', ''))).toBe(false);
  });
  it('only the sections the app writes (a file patched from empty) is not usable', () =>
    expect(configUsable('[prices]\ngigabyte = 1\n\n[rpc]\nurl = "x"\n')).toBe(false));
  it('the keys count only at the start of a line, as the daemon writes them', () => {
    expect(configUsable(GOOD.replace('owner = "abc"', '# owner = "abc"'))).toBe(false);
    expect(configUsable(GOOD.replace('[sessions]', '# [sessions]'))).toBe(false);
    expect(configUsable(GOOD.replace('[prices]', 'x = "[prices]"'))).toBe(false);
  });
  it('spaces around = are the daemon\'s choice', () => expect(configUsable(GOOD.replace('owner = ', 'owner='))).toBe(true));
});

describe('a saved start time on the steady clock', () => {
  afterEach(() => vi.useRealTimers());

  it('nothing saved, or something unreadable, gives nothing', () => {
    expect(steadyFromWall(undefined)).toBeUndefined();
    expect(steadyFromWall('not a time')).toBeUndefined();
  });
  it('a start 4 minutes ago lies 4 minutes back on the steady clock', () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance'], now: new Date('2026-12-15T12:00:00Z') });
    vi.advanceTimersByTime(3_600_000);
    const at = steadyFromWall(new Date(Date.now() - 240_000).toISOString())!;
    expect(steadyNow() - at).toBe(240_000);
  });
  it('a start in the future (the clock went back) counts as just now, never as long ago', () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance'], now: new Date('2026-12-15T12:00:00Z') });
    vi.advanceTimersByTime(3_600_000);
    const at = steadyFromWall(new Date(Date.now() + 3 * 3_600_000).toISOString())!;
    expect(steadyNow() - at).toBe(0);
  });
});

describe('when a returning bond unlocks', () => {
  const T = Date.parse('2026-12-15T12:00:00Z');

  it('no unlock time saved: nothing to wait for', () => expect(bondLockedAt({}, T)).toBe(false));
  it('by the chain\'s time when it is saved, whatever the local time says', () => {
    const node = { unbondsAtChain: T / 1000, unbondsAt: new Date(T + 3 * 3_600_000).toISOString() };
    expect(bondLockedAt(node, T + UNLOCK_MARGIN_MS + 1)).toBe(false);
  });
  it('an older record has only the local time', () => {
    expect(bondLockedAt({ unbondsAt: new Date(T).toISOString() }, T)).toBe(true);
    expect(bondLockedAt({ unbondsAt: new Date(T).toISOString() }, T + UNLOCK_MARGIN_MS + 1)).toBe(false);
  });
  it('waits the margin after the unlock, and not a moment more', () => {
    const node = { unbondsAtChain: T / 1000 };
    expect(bondLockedAt(node, T - 1)).toBe(true);
    expect(bondLockedAt(node, T + UNLOCK_MARGIN_MS - 1)).toBe(true);
    expect(bondLockedAt(node, T + UNLOCK_MARGIN_MS)).toBe(false);
  });
  it('an unlock at time 0 on chain is still an unlock time', () => expect(bondLockedAt({ unbondsAtChain: 0 }, 0)).toBe(true));
});

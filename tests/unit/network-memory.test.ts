import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OutsideCheck } from '../../src/shared/network';

// What the app remembers of the outside checks: per port, and never "closed" for good.

const s = vi.hoisted(() => ({ ask: vi.fn(), states: {} as Record<number, string> }));
vi.mock('../../src/main/services/logger', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('../../src/main/services/docker', () => ({ dockerHealth: async () => ({ reachable: true }) }));
vi.mock('../../src/main/services/geoip', () => ({ resolveOwnNetwork: async () => ({ ip: '203.0.113.9' }) }));
vi.mock('../../src/main/services/nodes', () => ({ getNode: async () => undefined }));
vi.mock('../../src/main/services/router-ports', () => ({ readRouter: async () => ({ wanIp: '203.0.113.9' }) }));
vi.mock('../../src/main/services/host-liveness', () => ({ tcpProbe: async () => ({ state: 'open', ms: 5 }), withTimeout: (p: Promise<unknown>) => p }));
vi.mock('../../src/main/services/outside-check', () => ({ checkFromOutside: s.ask }));

const MIN = 60_000;
let net: typeof import('../../src/main/services/network-check');
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.resetModules();
  s.states = {};
  s.ask.mockReset().mockImplementation(async (host: string, port: number): Promise<OutsideCheck> =>
    ({ host, port, state: (s.states[port] ?? 'unknown') as OutsideCheck['state'], from: [], tried: ['x'], at: new Date().toISOString() }));
  net = await import('../../src/main/services/network-check');
  await net.networkStatus();
});
afterEach(() => vi.useRealTimers());
const settle = () => new Promise((r) => setTimeout(r, 50));
const at = '203.0.113.9';

describe('outside checks are remembered', () => {
  it('per port: an open port does not turn a closed one green, nor the other way round', async () => {
    s.states = { 20000: 'closed', 20010: 'open' };
    await net.checkOwnPort(20000);
    await net.checkOwnPort(20010);
    expect([net.usersBlockedAt(at, 20000), net.usersBlockedAt(at, 20010)]).toEqual([true, false]);
    expect((await net.networkStatus()).verdict.code).toBe('reachable');
  });

  it('closed is asked again by the node checks after ten minutes, and goes away once the router is right', async () => {
    s.states = { 20000: 'closed' };
    await net.checkOwnPort(20000);
    s.states = { 20000: 'open' };
    vi.advanceTimersByTime(9 * MIN);
    expect(net.usersBlockedAt(at, 20000)).toBe(true);
    await settle();
    expect(s.ask).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(2 * MIN);
    net.usersBlockedAt(at, 20000);
    net.usersBlockedAt(at, 20000);
    await settle();
    expect(s.ask, 'one question, however many nodes ask').toHaveBeenCalledTimes(2);
    expect(net.usersBlockedAt(at, 20000)).toBe(false);
  });

  it('nobody there: closed is asked again once an hour, not every ten minutes (measure lane eff1)', async () => {
    const scheduler = await import('../../src/main/services/scheduler');
    s.states = { 20000: 'closed' };
    await net.checkOwnPort(20000);
    scheduler.setHidden(true);
    try {
      for (let m = 1; m <= 59; m++) {
        vi.advanceTimersByTime(MIN);
        net.usersBlockedAt(at, 20000); // the node checks, every minute
        await settle();
      }
      expect(s.ask, 'was 6: every ten minutes').toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(2 * MIN);
      net.usersBlockedAt(at, 20000);
      await settle();
      expect(s.ask).toHaveBeenCalledTimes(2);
    } finally {
      scheduler.setHidden(false);
    }
    // Back: the ten minutes again.
    vi.advanceTimersByTime(11 * MIN);
    net.usersBlockedAt(at, 20000);
    await settle();
    expect(s.ask).toHaveBeenCalledTimes(3);
  });

  it('closed is asked again before a page or a deploy repeats it', async () => {
    s.states = { 20000: 'closed' };
    await net.checkOwnPort(20000);
    expect((await net.networkStatus()).outside?.state).toBe('closed');
    s.states = {};
    vi.advanceTimersByTime(11 * MIN);
    expect((await net.networkStatus()).outside?.state).toBe('unknown');
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// ─── Mocks: everything background.ts starts, so only its own order and timers are tested ───

const h = vi.hoisted(() => ({
  settings: { rpcUrls: ['https://rpc.example'], rpcMaxPerSecond: 5 } as Record<string, unknown>,
  settingsGate: null as null | Promise<void>,
  snapshot: { calls: 1 } as Record<string, unknown>,
  writes: [] as string[],
  writeGates: [] as Array<Promise<void>>,
}));

vi.mock('electron', () => ({ app: { getPath: () => 'C:/nowhere' } }));
vi.mock('../../src/main/services/logger', () => ({ log: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() } }));
vi.mock('../../src/main/services/account-cache', () => ({ clearAccounts: vi.fn() }));
vi.mock('../../src/main/services/solana-client', () => ({ invalidateHealthCache: vi.fn() }));
vi.mock('../../src/main/services/wallet', () => ({ refreshWalletBalance: vi.fn(async () => undefined) }));
vi.mock('../../src/main/services/past-withdrawals', () => ({ readPastWithdrawals: vi.fn(async () => undefined) }));
vi.mock('../../src/main/services/node-manager', () => ({ startPoller: vi.fn(), stopPoller: vi.fn() }));
vi.mock('../../src/main/services/scheduler', () => ({ registerJob: vi.fn(), setPaces: vi.fn(), startScheduler: vi.fn() }));
vi.mock('../../src/main/services/settings', () => ({
  getSettings: vi.fn(async () => {
    if (h.settingsGate) await h.settingsGate;
    return h.settings;
  }),
  onSettingsChanged: vi.fn(() => () => undefined),
}));
vi.mock('../../src/main/services/rpc-gateway', () => ({
  restoreUsage: vi.fn(),
  rpcUsage: vi.fn(),
  setMaxPerSecond: vi.fn(),
  usageSnapshot: vi.fn(() => ({ ...h.snapshot })),
}));
vi.mock('node:fs/promises', () => ({ default: { readFile: vi.fn(async () => '{}') } }));
vi.mock('../../src/main/services/atomic-file', () => ({
  writeWholeFile: vi.fn(async (_file: string, text: string) => {
    const gate = h.writeGates.shift();
    if (gate) await gate;
    h.writes.push(text);
  }),
}));

type Bg = typeof import('../../src/main/services/background');
let bg: Bg;
const nm = await import('../../src/main/services/node-manager');
const sched = await import('../../src/main/services/scheduler');
const gw = await import('../../src/main/services/rpc-gateway');

beforeEach(async () => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  h.settingsGate = null;
  h.snapshot = { calls: 1 };
  h.writes = [];
  h.writeGates = [];
  vi.resetModules();
  bg = await import('../../src/main/services/background');
});
afterEach(() => {
  bg.stopBackground();
  vi.useRealTimers();
});

describe('background start and quit', () => {
  it('starts nothing when quit began while it was still reading the settings', async () => {
    let open!: () => void;
    h.settingsGate = new Promise<void>((r) => (open = r));
    const starting = bg.startBackground();
    bg.stopBackground(); // before-quit
    open();
    await starting;
    expect(nm.startPoller).not.toHaveBeenCalled();
    expect(sched.startScheduler).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('starts nothing once quit has begun', async () => {
    bg.stopBackground();
    await bg.startBackground();
    expect(nm.startPoller).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a second start does not count the calls of earlier today twice', async () => {
    await Promise.all([bg.startBackground(), bg.startBackground()]);
    expect(gw.restoreUsage).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);
  });

  it('the save at quit is the one that stays, even when the minute save before it is slow', async () => {
    let slowDone!: () => void;
    h.writeGates.push(new Promise<void>((r) => (slowDone = r)));
    await bg.startBackground();
    h.snapshot = { calls: 2 };
    await vi.advanceTimersByTimeAsync(60_000); // the minute timer starts a slow write of { calls: 2 }
    bg.stopBackground();
    h.snapshot = { calls: 3 };
    const quitSave = bg.saveUsage();
    await vi.advanceTimersByTimeAsync(0);
    slowDone();
    await quitSave;
    await vi.advanceTimersByTimeAsync(0);
    expect(JSON.parse(h.writes.at(-1)!)).toEqual({ calls: 3 });
  });
});

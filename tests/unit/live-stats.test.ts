import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// ─── The System page's live readings stop while nobody is there (data efficiency pass 3) ───
// Mac eff5 50885717713, away phase: the window was left on the System page with Live on; for 25 minutes without input
// the sampler read the CPU every second and sent 1,497 readings (277 KB) to a screen nobody looked at.

const sent = vi.hoisted(() => [] as string[]);
vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [{ isDestroyed: () => false, webContents: { isDestroyed: () => false, send: (channel: string) => sent.push(channel) } }] },
  powerMonitor: { getSystemIdleTime: () => 0 },
}));
vi.mock('../../src/main/services/logger', () => ({ log: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() } }));
vi.mock('../../src/main/services/free-memory', () => ({ freeMemoryBytes: () => 1_000_000_000 }));

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetModules();
  sent.length = 0;
});
afterEach(() => vi.useRealTimers());

describe('live system readings', () => {
  it('one a second while someone is there, none while away, and again within 2 s of the return', async () => {
    const live = await import('../../src/main/services/live-stats');
    const scheduler = await import('../../src/main/services/scheduler');
    live.startLiveStats(1);
    await vi.advanceTimersByTimeAsync(5_000);
    const there = sent.length;
    expect(there).toBeGreaterThanOrEqual(5);
    scheduler.setHidden(true); // away: the same state the background jobs slow down for
    sent.length = 0;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sent).toEqual([]);
    scheduler.setHidden(false);
    await vi.advanceTimersByTimeAsync(2_000); // one second to measure the CPU again, then a real reading
    expect(sent.length).toBe(1);
    live.stopLiveStats(1);
  });
});

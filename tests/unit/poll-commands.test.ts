import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { POLL_DEFAULTS } from '../../src/shared/poll';

let saved: Record<string, unknown> = {};
vi.mock('../../src/main/services/logger', () => ({ log: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() } }));
vi.mock('../../src/main/services/node-manager', () => ({ listNodes: async () => [] }));
vi.mock('../../src/main/services/settings', () => ({
  getSettings: async () => ({ ...POLL_DEFAULTS, ...saved }),
  updateSettings: async (p: Record<string, unknown>) => ({ ...POLL_DEFAULTS, ...(saved = { ...saved, ...p }) }),
}));
const s = await import('../../src/main/services/scheduler');
const { pollSet, pollWatch } = await import('../../src/main/services/poll-commands');

beforeEach(() => {
  vi.useFakeTimers();
  s.resetSchedulerForTests();
  saved = {};
});
afterEach(() => {
  s.resetSchedulerForTests();
  vi.useRealTimers();
});

it('sets several jobs at once, or none when one is wrong', async () => {
  await pollSet(['wallet=20', 'nodes=30']);
  expect(saved).toEqual({ walletRefreshIntervalSec: 20, nodeRefreshIntervalSec: 30 });
  await expect(pollSet(['wallet=40', 'nodes=1'])).rejects.toThrow('nodes must be');
  expect(saved.walletRefreshIntervalSec).toBe(20);
});

it('watching as a hidden window compares with the hidden pace, and the window is visible again afterwards', async () => {
  s.setPaces({ walletRefreshIntervalSec: 20, hiddenRefreshIntervalSec: 100 });
  s.registerJob('wallet', async () => undefined);
  s.startScheduler();
  const watch = pollWatch(350, true);
  await vi.advanceTimersByTimeAsync(351_000);
  const { jobs } = await watch;
  expect(jobs[0]).toMatchObject({ everySec: 100, ok: true });
  expect(jobs[0].runs).toBeLessThanOrEqual(5);
  expect(s.isHidden()).toBe(false);
});

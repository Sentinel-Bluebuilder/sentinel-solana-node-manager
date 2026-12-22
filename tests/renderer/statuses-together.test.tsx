import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NodeLiveStatus } from '../../src/shared/types';

// W47: with 100 nodes every status drew the page again, twice, and My Nodes stood still.
describe('many node statuses at once', () => {
  beforeEach(() => vi.resetModules());
  afterEach(() => vi.unstubAllGlobals());

  it('are drawn together, and each is in the list when its own refresh is done', async () => {
    const status = vi.fn(async (id: string) => ({ id }) as unknown as NodeLiveStatus);
    (globalThis as unknown as { window: { api: unknown } }).window.api = { nodes: { status } };
    const { useApp } = await import('../../src/renderer/src/store/app');
    useApp.setState({ wallet: { address: 'a' } as never });
    let drawn = 0;
    const stop = useApp.subscribe(() => (drawn += 1));
    const ids = Array.from({ length: 200 }, (_, i) => `n${i}`);
    await Promise.all(ids.map(async (id) => {
      await useApp.getState().refreshStatus(id);
      expect(useApp.getState().liveStatuses[id]).toEqual({ id });
    }));
    stop();
    expect(Object.keys(useApp.getState().liveStatuses)).toHaveLength(200);
    expect(drawn).toBeLessThanOrEqual(3);
  });

  it('that arrive after a logout stay out', async () => {
    (globalThis as unknown as { window: { api: unknown } }).window.api = { nodes: { status: async (id: string) => ({ id }) } };
    const { useApp } = await import('../../src/renderer/src/store/app');
    useApp.setState({ wallet: { address: 'a' } as never });
    await useApp.getState().refreshStatus('first');
    const late = useApp.getState().refreshStatus('late');
    useApp.setState({ wallet: null, liveStatuses: {} });
    await late;
    expect(useApp.getState().liveStatuses).toEqual({});
  });
});

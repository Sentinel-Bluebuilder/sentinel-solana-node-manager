import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppSettings } from '../../src/shared/types';

const initial = {
  rpcUrls: ['https://one.example'], priorityFeeMicroLamports: 0, nodeImageSource: 'prebuilt', upstreamDir: '', dockerSocket: '',
  seenOnboarding: true, minimizeToTrayOnClose: true, stopNodesOnQuit: false, stopCliServerOnQuit: true,
  walletRefreshIntervalSec: 60, nodeRefreshIntervalSec: 60,
} as unknown as AppSettings;

async function setup() {
  vi.resetModules();
  const set = vi.fn(async (patch: Partial<AppSettings>) => ({ ...initial, ...patch }));
  const deep: unknown = new Proxy(() => undefined, { get: () => deep, apply: () => Promise.resolve([]) });
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: new Proxy({ security: { status: async () => ({ on: false, locked: false }), onChanged: () => () => undefined }, settings: { get: async () => initial, set, chainHealth: async () => [], rpcUsage: async () => null, nodesOnOldRpc: async () => ({ nodes: 0 }) } } as Record<string, unknown>, {
      get: (o, k: string) => o[k] ?? deep,
    }),
  });
  const { useApp } = await import('../../src/renderer/src/store/app');
  const { Settings } = await import('../../src/renderer/src/screens/Settings');
  useApp.setState({ settings: initial, chainHealth: [], route: { name: 'settings', section: 'app' } });
  const view = render(<Settings />);
  return { set, useApp, Settings, view };
}
const firstSwitch = () => screen.getAllByRole('switch')[0];

describe('Settings while something else changes the settings', () => {
  beforeEach(() => vi.useRealTimers());
  afterEach(() => cleanup());

  it('saves only the edited field, so a change from the command line stays', async () => {
    const { set, useApp } = await setup();
    const el = firstSwitch();
    fireEvent.click(el);
    act(() => useApp.setState({ settings: { ...initial, rpcUrls: ['https://two.example'], nodeRefreshIntervalSec: 77 } }));
    expect(screen.getByDisplayValue('https://two.example')).toBeTruthy();
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: /Save/ })));
    expect(set).toHaveBeenCalledTimes(1);
    expect(Object.keys(set.mock.calls[0][0])).toHaveLength(1);
    expect(set.mock.calls[0][0]).not.toHaveProperty('rpcUrls');
  });

  it('keeps an edit over a visit to another screen, on top of settings changed meanwhile', async () => {
    const { set, useApp, Settings, view } = await setup();
    const before = firstSwitch().getAttribute('aria-checked');
    fireEvent.click(firstSwitch());
    view.unmount();
    act(() => useApp.setState({ settings: { ...initial, rpcUrls: ['https://two.example'] } }));
    render(<Settings />);
    expect(firstSwitch().getAttribute('aria-checked')).not.toBe(before);
    expect(screen.getByDisplayValue('https://two.example')).toBeTruthy();
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: /Save/ })));
    expect(Object.keys(set.mock.calls[0][0])).toHaveLength(1);
  });
});

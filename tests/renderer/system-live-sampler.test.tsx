import { act, cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

// The 1 s system sampler (live-stats.ts) is one main-process reading and one push to the page every second. It must
// run only while the System page is shown in a window someone can see: before, bootstrap started it for the whole
// run, also hours in the tray.

async function setup() {
  vi.resetModules();
  const start = vi.fn(async () => ({ ok: true }));
  const stop = vi.fn(async () => ({ ok: true }));
  const deep: unknown = new Proxy(() => undefined, { get: () => deep, apply: () => Promise.resolve([]) });
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: new Proxy({ system: new Proxy({ startLiveStats: start, stopLiveStats: stop, onLiveStats: () => () => undefined }, { get: (o, k: string) => (o as Record<string, unknown>)[k] ?? deep }) } as Record<string, unknown>, {
      get: (o, k: string) => o[k] ?? deep,
    }),
  });
  const { useApp } = await import('../../src/renderer/src/store/app');
  const { System } = await import('../../src/renderer/src/screens/System');
  return { start, stop, useApp, System };
}

const setHidden = (hidden: boolean) => {
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
  document.dispatchEvent(new Event('visibilitychange'));
};

describe('live system readings', () => {
  afterEach(() => {
    cleanup();
    setHidden(false);
  });

  it('are not started by the app start, only by the System page', async () => {
    const { start, useApp } = await setup();
    await act(async () => void (await useApp.getState().bootstrap().catch(() => undefined)));
    expect(start).not.toHaveBeenCalled();
  });

  it('stop when the page is left', async () => {
    const { start, stop, System } = await setup();
    const view = render(<System />);
    expect(start).toHaveBeenCalledTimes(1);
    view.unmount();
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('stop while the window is hidden and start again when it shows', async () => {
    const { start, stop, System } = await setup();
    render(<System />);
    act(() => setHidden(true));
    expect(stop).toHaveBeenCalledTimes(1);
    act(() => setHidden(false));
    expect(start).toHaveBeenCalledTimes(2);
  });

  it('do not run with Live switched off', async () => {
    const { start, useApp, System } = await setup();
    useApp.setState({ systemLive: false });
    render(<System />);
    expect(start).not.toHaveBeenCalled();
  });
});

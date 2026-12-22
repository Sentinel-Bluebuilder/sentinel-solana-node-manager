import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { WalletHistory } from '../../src/renderer/src/screens/WalletHistory';
import { parseView } from '../../src/renderer/src/lib/usage-view';

// Every failure the screens turn into a fallback must leave a trace with its cause (no silent catch).

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('wallet activity says why the saved page size and the activity read failed', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('storage blocked'); });
  vi.stubGlobal('api', { events: { list: vi.fn().mockRejectedValue(new Error('ipc closed')), onChanged: () => () => undefined } });
  render(<WalletHistory />);
  await vi.waitFor(() => expect(warn).toHaveBeenCalledWith('[wallet] activity read failed', 'ipc closed'));
  // The page size is read by the shared pager, which names the key and passes the error itself.
  expect(warn).toHaveBeenCalledWith('wallet.activity.pageSize: saved page size unavailable', expect.objectContaining({ message: 'storage blocked' }));
  expect(screen.queryByText('No records for these dates and filters.')).toBeNull();
});

it('the theme falls back to dark and says why', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.stubGlobal('localStorage', { getItem: () => { throw new Error('storage blocked'); } });
  document.documentElement.removeAttribute('data-theme');
  vi.resetModules();
  const { useTheme } = await import('../../src/renderer/src/lib/theme');
  function Probe() { return <span>{useTheme()[0]}</span>; }
  render(<Probe />);
  expect(screen.getByText('dark')).toBeTruthy();
  expect(warn).toHaveBeenCalledWith('[theme] localStorage unavailable; using the dark theme', 'storage blocked');
});

it('a damaged saved usage view names the parse error', () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  parseView('{"measure":');
  expect(warn).toHaveBeenCalledWith('usage: the saved view is damaged, using the default', expect.stringMatching(/JSON/));
});

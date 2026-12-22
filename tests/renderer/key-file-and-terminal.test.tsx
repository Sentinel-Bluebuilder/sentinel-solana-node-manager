import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useApp } from '../../src/renderer/src/store/app';
import { CLI } from '../../src/renderer/src/screens/CLI';
import { NodeDetails } from '../../src/renderer/src/screens/NodeDetails';
import type { DeployedNode, WalletState } from '../../src/shared/types';

// Coverage-map gaps closed (12-22): nodes.exportKeyFile and cli.openPowerShell had no test at all.

const ME = '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin';
const OTHER = '4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T';

/** Every window.api call answers; `over` replaces the ones a test is about. */
function api(over: Record<string, unknown>) {
  const group = (name: string) => new Proxy({}, {
    get: (_t, method: string) => {
      if (over[`${name}.${method}`]) return over[`${name}.${method}`];
      if (/^on[A-Z]/.test(method)) return () => () => undefined;
      if (name === 'usage' || name === 'earnings') return vi.fn().mockRejectedValue(new Error('not read'));
      return vi.fn().mockResolvedValue(/list|history|savedLogins|commands/i.test(method) ? [] : { ok: true });
    },
  });
  return new Proxy({}, { get: (_t, name: string) => (name === 'simulation' ? { active: false } : name === 'platform' ? 'linux' : group(name)) });
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function mountNode(exportKeyFile: ReturnType<typeof vi.fn>) {
  const pushToast = vi.fn();
  vi.stubGlobal('api', api({ 'nodes.exportKeyFile': exportKeyFile }));
  const node = {
    id: 'n1', name: 'alpha', moniker: 'alpha', target: 'remote', host: '203.0.113.9', status: 'online', createdAt: new Date().toISOString(),
    operatorAddress: OTHER, nodePda: OTHER, balanceDVPN: 0, balanceSOL: 0.05, registeredOnChain: true, serviceType: 'wireguard', port: 41000,
    gigabytePriceDVPN: 0.002, hourlyPriceDVPN: 0.001, keySource: { kind: 'wallet', wallet: ME, index: 3 },
  } as unknown as DeployedNode;
  useApp.setState({
    route: { name: 'node-details', id: 'n1' } as never, nodes: [node], wallet: { address: ME, balanceDVPN: 1, balanceSOL: 1 } as WalletState,
    history: [], liveStatuses: {}, refreshStatus: vi.fn().mockResolvedValue({}), refreshNodes: vi.fn().mockResolvedValue(undefined),
    toasts: [], confirmPrompt: null, pushToast,
  });
  render(<><div id="node-workspace-toolbar" /><NodeDetails id="n1" /></>);
  return pushToast;
}

it.each([
  ['saved', { ok: true, path: '/home/u/alpha.json' }, { title: 'Key file saved', body: '/home/u/alpha.json', tone: 'success' }],
  ['refused', { ok: false, cancelled: false, error: 'folder is read-only' }, { title: 'Could not save the key file', body: 'folder is read-only', tone: 'error' }],
])('Node key → Save key file, %s: the toast says so', async (_case, answer, toast) => {
  const exportKeyFile = vi.fn().mockResolvedValue(answer);
  const pushToast = mountNode(exportKeyFile);
  fireEvent.click(screen.getAllByRole('button', { name: /Node key/ })[0]);
  fireEvent.click(await screen.findByRole('button', { name: /Save key file/ }));
  await vi.waitFor(() => expect(pushToast).toHaveBeenCalledWith(expect.objectContaining(toast)));
  expect(exportKeyFile).toHaveBeenCalledWith('n1');
});

it('Save key file: cancelled in the save dialog shows nothing; a thrown error is named', async () => {
  const exportKeyFile = vi.fn().mockResolvedValueOnce({ ok: false, cancelled: true }).mockRejectedValueOnce(new Error('ipc closed'));
  const pushToast = mountNode(exportKeyFile);
  fireEvent.click(screen.getAllByRole('button', { name: /Node key/ })[0]);
  const save = await screen.findByRole('button', { name: /Save key file/ });
  fireEvent.click(save);
  await vi.waitFor(() => expect(exportKeyFile).toHaveBeenCalledTimes(1));
  await new Promise((r) => setTimeout(r, 20));
  expect(pushToast).not.toHaveBeenCalled();
  fireEvent.click(save);
  await vi.waitFor(() => expect(pushToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Could not save the key file', body: 'ipc closed', tone: 'error' })));
});

function mountCli(openPowerShell: ReturnType<typeof vi.fn>) {
  const pushToast = vi.fn();
  vi.stubGlobal('api', api({ 'cli.openPowerShell': openPowerShell }));
  useApp.setState({ cliServerState: { status: 'running' } as never, pushToast, toasts: [] });
  render(<CLI />);
  return pushToast;
}

it('Copy terminal command: the command goes to the clipboard and the toast shows it', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
  const pushToast = mountCli(vi.fn().mockResolvedValue({ ok: true, command: 'snm-cli --connect 127.0.0.1:5000' }));
  fireEvent.click(await screen.findByRole('button', { name: /Copy terminal command/ }));
  await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith('snm-cli --connect 127.0.0.1:5000'));
  expect(pushToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Copied. Paste it into your terminal.', tone: 'success' }));
});

it('Copy terminal command refused by the main process: "Could not copy the terminal command" with the reason', async () => {
  const pushToast = mountCli(vi.fn().mockResolvedValue({ ok: false, error: 'no terminal found' }));
  fireEvent.click(await screen.findByRole('button', { name: /Copy terminal command/ }));
  await vi.waitFor(() => expect(pushToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Could not copy the terminal command', body: 'no terminal found', tone: 'error' })));
});

it('Copy terminal command with the clipboard refused: "Could not copy"', async () => {
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: vi.fn().mockRejectedValue(new Error('not focused')) }, configurable: true });
  const pushToast = mountCli(vi.fn().mockResolvedValue({ ok: true, command: 'x' }));
  fireEvent.click(await screen.findByRole('button', { name: /Copy terminal command/ }));
  await vi.waitFor(() => expect(pushToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Could not copy', body: 'not focused', tone: 'error' })));
});

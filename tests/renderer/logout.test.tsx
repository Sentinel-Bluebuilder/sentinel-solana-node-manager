import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import App from '../../src/renderer/src/App';
import { useApp, type Route } from '../../src/renderer/src/store/app';
import { useBatch } from '../../src/renderer/src/store/batch';
import { readRelay, useNetwork } from '../../src/renderer/src/store/network';
import type { RelayStatus } from '../../src/shared/network';
import type { AppEvent, CliStreamEvent, DeployProgress, DeployedNode, EarningsSummary, NodeLiveStatus, WalletState } from '../../src/shared/types';

// Exercise both logout entry points through the bootstrapped application.

const ADDRESS = '42tTD4uQeZ1PAeq4bUCCfPUzsZFRWnW4knCbyp9F1gBh';
const wallet = { address: ADDRESS, balanceDVPN: 5, balanceSOL: 1, balanceReadAt: 1, createdAt: null, hasMnemonic: true, secretKind: 'mnemonic' } as unknown as WalletState;
const node = { id: 'n1', name: 'secret-node', moniker: 'secret-node', target: 'local', status: 'online', port: 7777, operatorAddress: ADDRESS } as unknown as DeployedNode;
const event = { id: 'e1', kind: 'node-online', title: 'secret-event', subtitle: '', timestamp: '2026-12-14T00:00:00Z' } as unknown as AppEvent;
const settings = {
    rpcUrls: ['https://one.test', 'https://two.test'], priorityFeeMicroLamports: 1000, nodeImageSource: 'prebuilt', upstreamDir: '', dockerSocket: '', seenOnboarding: true,
    minimizeToTrayOnClose: true, stopNodesOnQuit: false, stopCliServerOnQuit: true, walletRefreshIntervalSec: 30, nodeRefreshIntervalSec: 60,

};

// The app subscribes once per module load, so the pushes of the main process are kept here.
const push: Record<string, Set<(arg: never) => void>> = {};
const on = (name: string) => (cb: (arg: never) => void) => {
  (push[name] ??= new Set()).add(cb);
  return () => push[name].delete(cb);
};
const list = vi.fn();
const events = vi.fn();
const logout = vi.fn();
const nodeStatus = vi.fn();
const nodeHistory = vi.fn();
const relayStatus = vi.fn();
const earningsSummary = vi.fn(async ({ range }: Pick<EarningsSummary, 'range'>): Promise<EarningsSummary> => ({
  range, start: 0, end: 1, bucket: 'day', keys: ['p2p', 'subscription'], bars: [], earned: 0,
  byType: { p2p: 0, subscription: 0, unsorted: 0 }, previousEarned: 0, bytes: 0, paid: 0, payouts: 0, lifetime: 0,
  hours: Array<number>(24).fill(0), coversRange: true,
}));
const emptyRelay: RelayStatus = { relay: null, state: 'none', nodeIds: [], otherNodes: 0 };
let connected: WalletState | null = wallet;

// Anything a page asks for that is not listed here stays unanswered: only the shell is under test.
const open = (known: Record<string, unknown>) =>
  new Proxy(known, { get: (o, k: string) => (k in o ? o[k] : k.startsWith('on') ? () => () => undefined : () => new Promise(() => undefined)) });

const api = open({
  platform: 'win32',
  wallet: open({
    get: async () => connected ?? { address: null, balanceDVPN: 0, balanceSOL: 0, createdAt: null, hasMnemonic: false },
    refreshBalance: async () => connected, logout, onChanged: on('wallet'),
  }),
  nodes: open({ list, status: nodeStatus, history: nodeHistory, onChanged: on('nodes'), onLiveStatus: on('live') }),
  events: open({ list: () => connected ? events() : Promise.resolve([]), onChanged: on('events') }),
  settings: open({ get: async () => settings, chainHealth: async () => [] }),
  deploy: open({ status: async () => [], onProgress: on('progress') }),
  system: open({ startLiveStats: async () => undefined }),
  updater: open({ status: async () => ({ phase: 'idle' }) }),
  cli: open({ status: async () => null, onStream: on('cli') }),
  network: open({}),
  relay: open({ status: relayStatus }),
  earnings: open({ summary: earningsSummary, nodes: async () => [], payouts: async () => [] }),
  usage: open({}),
  inspect: open({ state: async () => ({ on: false }) }),
  security: open({}),
});

const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 20)); });
const send = (name: string, arg: unknown) => act(async () => {
  if (name === 'wallet') connected = arg as WalletState | null;
  for (const cb of [...push[name]]) cb(arg as never);
});
const s = () => useApp.getState();

const ROUTES: Route[] = [
  { name: 'overview' }, { name: 'nodes' }, { name: 'node-details', id: 'n1' }, { name: 'deploy-local' }, { name: 'deploy-ssh' },
  { name: 'deploy-ssh-batch' }, { name: 'progress', jobId: 'j', moniker: 'm' }, { name: 'usage' }, { name: 'earnings' }, { name: 'wallet' },
  { name: 'manage-docker' }, { name: 'cli' }, { name: 'activity' }, { name: 'on-chain-specs' }, { name: 'system' },
];

function expectWalletCleared() {
  expect(s()).toMatchObject({ wallet: null, nodes: [], events: [], liveStatuses: {}, nodeHistory: {}, cliHistory: [], route: { name: 'help' } });
  expect(s().cliOutput.filter((e) => e.text !== '')).toEqual([]);
  expect(document.body.textContent).not.toContain('secret-toast');
  expect(document.body.textContent).not.toContain(ADDRESS.slice(0, 10));
  const nav = screen.getAllByRole('navigation').flatMap((n) => [...n.querySelectorAll('button')].map((b) => b.textContent));
  for (const label of ['Overview', 'My Nodes', 'Activity', 'Deploy locally', 'Deploy via SSH', 'Manage Docker', 'Usage', 'Earnings', 'Wallet', 'CLI', 'On-Chain Specs', 'System', 'Settings', 'Help']) {
    expect(nav.some((item) => item?.includes(label)), label).toBe(true);
  }
  expect(screen.queryByTitle('Refresh balance')).toBeNull();
  expect(screen.getByRole('button', { name: 'Wallet setup' }).getAttribute('title')).toBe('Create or restore a wallet');
}

beforeEach(async () => {
  connected = wallet;
  earningsSummary.mockClear();
  list.mockReset().mockResolvedValue([node]);
  events.mockReset().mockResolvedValue([event]);
  nodeStatus.mockReset().mockResolvedValue({});
  nodeHistory.mockReset().mockResolvedValue([]);
  relayStatus.mockReset().mockResolvedValue(emptyRelay);
  logout.mockReset().mockImplementation(async () => { connected = null; });
  (window as unknown as { api: unknown }).api = api;
  Object.assign(HTMLElement.prototype, { showPopover: () => undefined, hidePopover: () => undefined });
  render(<App />);
  await settle();
  // Logged in, on a page that needs no more than the shell, with data everywhere.
  await send('wallet', wallet);
  await act(async () => { await s().refreshNodes(); });
  await settle();
  act(() => {
    s().navigate({ name: 'help' });
    s().pushCliHistory('nodes.list secret');
    s().appendCliOutput({ kind: 'ok', text: 'secret-reply' });
    s().pushToast({ title: 'secret-toast' });
    useApp.setState({ nodeHistory: { n1: [] } });
    useBatch.getState().updateRow(useBatch.getState().rows[0].id, { host: 'secret-host', passwordOverride: 'secret' });
  });
  await send('live', { wallet: ADDRESS, nodeId: 'n1', status: {} as NodeLiveStatus });
  await waitFor(() => expect(s().liveStatuses).toHaveProperty('n1'));
});
afterEach(() => cleanup());

it('goes from the earnings table to the node report and workspace, then clears both scopes on logout', async () => {
  act(() => s().navigate({ name: 'earnings', tab: 'nodes', range: '7d' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Earnings: secret-node' }));
  await screen.findByRole('heading', { name: 'secret-node' });
  expect(earningsSummary).toHaveBeenLastCalledWith(expect.objectContaining({ nodeId: 'n1', range: '7d' }));
  fireEvent.click(screen.getByRole('button', { name: 'Open node' }));
  expect(s().route).toMatchObject({ name: 'node-details', id: 'n1', reports: { range: '7d' } });
  fireEvent.click(screen.getByRole('button', { name: 'Back', exact: true }));
  expect(s().route).toMatchObject({ name: 'earnings', nodeId: 'n1', range: '7d' });
  await send('wallet', null);
  expect(s().route).toEqual({ name: 'earnings' });
  expect(s().history).toEqual([]);
  expect(screen.queryByRole('heading', { name: 'secret-node' })).toBeNull();
});

describe('logging out', () => {
  it('has the data on screen before (control)', () => {
    expect(s().nodes).toEqual([node]);
    expect(s().events).toEqual([event]);
    expect(Object.keys(s().liveStatuses)).toEqual(['n1']);
    expect(document.body.textContent).toContain('secret-toast');
    expect(screen.getAllByRole('button', { name: /My Nodes/ }).length).toBeGreaterThan(0);
    expect(screen.getByTitle('Refresh balance')).toBeTruthy();
  });

  it('from the window: clears the wallet and keeps the current screen', async () => {
    await act(async () => { await s().logoutWallet(); });
    expect(logout).toHaveBeenCalledOnce();
    expectWalletCleared();
    expect(JSON.stringify(useBatch.getState().rows)).not.toContain('secret');
  });

  it('from the command line: the push alone does the same', async () => {
    await send('wallet', null);
    expectWalletCleared();
  });

  it('allows every route and opens Servers while logged out', async () => {
    await send('wallet', null);
    act(() => {
      for (const route of ROUTES) {
        s().navigate(route);
        expect(s().route, route.name).toEqual(route);
      }
      s().navigate({ name: 'settings', section: 'servers' });
    });
    expect(s().route.name).toBe('settings');
    expect(screen.getByRole('button', { name: 'Servers' }).getAttribute('aria-pressed')).toBe('true');
  });

  it('keeps report and inventory headers visible after logout', async () => {
    act(() => s().navigate({ name: 'earnings' }));
    await send('wallet', null);
    expect(await screen.findByRole('heading', { name: 'Earnings over time' })).toBeTruthy();
    const leaders = within(screen.getByRole('table', { name: 'Top nodes (tDVPN)' }));
    expect(leaders.getByRole('columnheader', { name: 'Node' })).toBeTruthy();
    expect(leaders.getByRole('cell', { name: 'No nodes yet.' })).toBeTruthy();
    expect(screen.queryByText('secret-node')).toBeNull();

    act(() => s().navigate({ name: 'nodes' }));
    expect(screen.getByRole('group', { name: 'Time range' })).toBeTruthy();
    expect(screen.getByRole('group', { name: 'Fleet actions' })).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Recover nodes' }).disabled).toBe(true);
    expect(screen.getByRole('columnheader', { name: 'Moniker' })).toBeTruthy();
  });

  it('keeps the Activity page and its search in place while removing the records', async () => {
    act(() => s().navigate({ name: 'activity' }));
    await screen.findByText('secret-event');
    await send('wallet', null);
    expect(s().route).toEqual({ name: 'activity' });
    expect(screen.getByRole('heading', { name: 'Activity' })).toBeTruthy();
    expect(screen.getByRole('textbox', { name: 'Search activity' })).toBeTruthy();
    await screen.findByText('No activity yet');
    expect(screen.queryByText('secret-event')).toBeNull();
  });

  it('shows empty node and deployment details on a stale route without loading private data', async () => {
    await send('wallet', null);
    nodeStatus.mockClear();
    nodeHistory.mockClear();
    act(() => s().navigate({ name: 'node-details', id: 'n1' }));
    expect(screen.getAllByText('No wallet yet').length).toBeGreaterThan(0);
    const nodeTabs = within(screen.getByRole('navigation', { name: 'Node pages' }));
    for (const tab of ['Earnings', 'Usage', 'Network', 'Activity', 'Wallet', 'Settings', 'Overview']) {
      fireEvent.click(nodeTabs.getByRole('button', { name: tab }));
      expect(nodeTabs.getByRole('button', { name: tab }).getAttribute('aria-current')).toBe('page');
      expect(screen.queryByText('secret-node')).toBeNull();
    }
    expect(nodeStatus).not.toHaveBeenCalled();
    expect(nodeHistory).not.toHaveBeenCalled();

    act(() => s().navigate({ name: 'progress', jobId: 'j', moniker: 'secret-job' }));
    expect(screen.getByRole('heading', { name: 'Deployment log' })).toBeTruthy();
    expect(screen.queryByText('secret-job')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull();
  });

  it('drops late node, activity and CLI updates while signed out', async () => {
    await send('wallet', null);
    list.mockClear();
    events.mockClear();
    await send('nodes', undefined);
    await send('events', event);
    await send('live', { nodeId: 'n1', status: {} });
    await send('cli', { seq: 1e9, kind: 'ok', source: 'shell', text: 'secret-late' } as unknown as CliStreamEvent);
    await settle();
    expect(list).not.toHaveBeenCalled();
    expect(events).not.toHaveBeenCalled();
    expectWalletCleared();
  });

  it('a node list read for the wallet before does not replace the one read after logout', async () => {
    let answer: (n: DeployedNode[]) => void = () => undefined;
    list.mockReturnValueOnce(new Promise((r) => (answer = r)));
    const reading = s().refreshNodes();
    await send('wallet', null);
    await act(async () => { answer([node]); await reading; });
    expect(s().nodes).toEqual([]);
  });

  it('a delayed read cannot overwrite the same wallet after it reconnects', async () => {
    let answer: (nodes: DeployedNode[]) => void = () => undefined;
    list.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    const reading = s().refreshNodes();
    await send('wallet', null);
    await send('wallet', wallet);
    await settle();
    expect(s().nodes).toEqual([node]);
    await act(async () => { answer([]); await reading; });
    expect(s().nodes).toEqual([node]);
  });

  it('another wallet starts with its own nodes only, also without a logout in between', async () => {
    const theirs = { ...node, id: 'n2', moniker: 'their-node' } as DeployedNode;
    act(() => s().navigate({ name: 'node-details', id: 'n1' }));
    let answer: (n: DeployedNode[]) => void = () => undefined;
    list.mockReturnValueOnce(new Promise((r) => (answer = r)));
    events.mockResolvedValue([]);
    await send('wallet', { ...wallet, address: 'DY9g3WFiaof3tgvWQH1RE2VbNajunrBHjb5jde3D584k' });
    // Before the answer is there: nothing of the first wallet is left on screen.
    expect(s()).toMatchObject({ nodes: [], events: [], liveStatuses: {}, nodeHistory: {}, route: { name: 'nodes' } });
    await act(async () => { answer([theirs]); });
    await waitFor(() => expect(s().liveStatuses.n2).toBeDefined());
    expect(s().nodes).toEqual([theirs]);
    const ownStatus = s().liveStatuses.n2;
    await send('live', { wallet: ADDRESS, nodeId: 'n2', status: { logTail: ['previous wallet log'] } });
    await send('progress', { jobId: 'unowned', nodeId: 'n2', phase: 'done', log: 'previous wallet log' });
    await settle();
    expect(s().liveStatuses.n2).toBe(ownStatus);
    expect(s().progress).toBeNull();
  });

  it('clears shared relay data and discards an earlier wallet’s relay response', async () => {
    const previous: RelayStatus = { ...emptyRelay, nodeIds: ['n1'] };
    useNetwork.setState({ relay: previous });
    let respond!: (relay: RelayStatus) => void;
    relayStatus.mockReturnValueOnce(new Promise<RelayStatus>((resolve) => { respond = resolve; }));
    const pending = readRelay();
    await send('wallet', null);
    expect(useNetwork.getState().relay).toBeNull();
    await act(async () => { respond(previous); await pending; });
    expect(useNetwork.getState().relay).toBeNull();
  });

  it('answers an open question with no', async () => {
    let answer: Promise<boolean> = Promise.resolve(true);
    act(() => { answer = s().confirm({ title: 'Remove secret-node?' }); });
    await send('wallet', null);
    expect(await answer).toBe(false);
    expectWalletCleared();
  });

  it('does not show a finished deploy while signed out', async () => {
    await send('wallet', null);
    const done = { jobId: 'late', nodeId: 'n1', phase: 'done', percent: 100, message: 'secret-done', mnemonicForBackup: 'secret phrase' } as unknown as DeployProgress;
    await send('progress', done);
    expect(s().route).toEqual({ name: 'help' });
    expect(document.body.textContent).not.toContain('secret phrase');
    expect(s().progress).toBeNull();
  });

  it('keeps a just-verified node online when an older deployment placeholder arrives', async () => {
    const checkedAt = Date.now();
    await send('progress', { jobId: 'ready', nodeId: 'n1', wallet: ADDRESS, phase: 'done', percent: 100,
      message: 'Node is online', log: '', verification: { checkedAt, listedAt: new Date(checkedAt).toISOString(), publicReachable: true } });
    expect(s().liveStatuses.n1).toMatchObject({ checkedAt, answers: true, reachable: true, chainStatus: 'listed' });
    await send('live', { wallet: ADDRESS, nodeId: 'n1', status: { nodeId: 'n1', checkedAt: checkedAt - 1, deploying: true, reachable: false } });
    await settle();
    expect(s().liveStatuses.n1).toMatchObject({ checkedAt, reachable: true });
  });

  it('discards an open recovery phrase dialog and its job when the wallet changes', async () => {
    const phrase = 'previouswalletword recovery words';
    act(() => s().setProgress({ jobId: 'finished', nodeId: 'n1', wallet: ADDRESS, phase: 'done', percent: 100, message: '', log: '', mnemonicForBackup: phrase }));
    act(() => s().requestSeedShow('finished'));
    fireEvent.click(await screen.findByRole('button', { name: 'Reveal' }));
    expect(screen.getByText('previouswalletword', { exact: true })).toBeTruthy();

    await send('wallet', null);
    await send('wallet', { ...wallet, address: 'DY9g3WFiaof3tgvWQH1RE2VbNajunrBHjb5jde3D584k' });
    expect(screen.queryByRole('button', { name: 'Reveal' })).toBeNull();
    expect(screen.queryByText('previouswalletword', { exact: true })).toBeNull();
    expect(s()).toMatchObject({ progress: null, seedAck: {}, seedShowRequested: null });
  });

  it('offers wallet setup from the top bar and stays there after connecting a wallet', async () => {
    await send('wallet', null);
    fireEvent.click(screen.getByRole('button', { name: 'Wallet setup' }));
    expect(s().route).toEqual({ name: 'wallet-setup' });
    await send('wallet', wallet);
    await settle();
    expect(s().nodes).toEqual([node]);
    expect(s().events).toEqual([event]);
    expect(s().route).toEqual({ name: 'wallet-setup' }); // a new wallet's phrase is still being shown there
    act(() => s().navigate({ name: 'help' }));
    expect(screen.getAllByRole('button', { name: /My Nodes/ }).length).toBeGreaterThan(0);
  });
});

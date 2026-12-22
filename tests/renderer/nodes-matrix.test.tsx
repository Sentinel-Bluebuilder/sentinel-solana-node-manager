import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Nodes } from '../../src/renderer/src/screens/Nodes';
import { Progress } from '../../src/renderer/src/screens/Progress';
import { SeedPhraseModal } from '../../src/renderer/src/components/SeedPhraseModal';
import { ReconnectServersModal } from '../../src/renderer/src/components/ReconnectServersModal';
import { useApp } from '../../src/renderer/src/store/app';
import type { DeployedNode, DeployProgress, NodeLiveStatus, RecoveryServerView } from '../../src/shared/types';
import { sampleRecovery } from '../../tools/report-simulation/recovery';

// Rows D11, D12, E1, E2, E4, E5, E6 and E8 of memory/TEST-MATRIX.md.

const real = useApp.getState();
const connectedWallet = { address: 'w', balanceDVPN: 0, createdAt: null, hasMnemonic: true };
const navigate = vi.fn();
const unhandled = vi.fn();
const api = {
  nodes: {} as Record<string, ReturnType<typeof vi.fn>>,
  deploy: { cancel: vi.fn(), status: vi.fn() },
  system: { report: vi.fn() },
};
// Public test data, never funded.
const PHRASE = 'electric monitor gentle copper nerve ordinary solution echo twenty brick cement bench';

beforeEach(() => {
  window.localStorage.clear();
  navigate.mockReset();
  unhandled.mockReset();
  process.on('unhandledRejection', unhandled);
  api.nodes = {
    discovered: vi.fn().mockResolvedValue([]), recoveryServers: vi.fn().mockResolvedValue([]), discover: vi.fn().mockResolvedValue({ found: [], scannedTxs: 9, alreadyManaged: 0, fundedOnly: 0 }),
    start: vi.fn().mockResolvedValue(undefined), stop: vi.fn().mockResolvedValue(undefined), remove: vi.fn().mockResolvedValue(undefined), adoptHost: vi.fn(),
    exportMnemonic: vi.fn().mockResolvedValue({ ok: true, path: 'C:/x.txt' }),
  };
  api.deploy.cancel = vi.fn().mockResolvedValue(true);
  api.deploy.status = vi.fn().mockResolvedValue(null);
  api.system.report = vi.fn().mockResolvedValue({ dockerReachable: true });
  (globalThis as unknown as { window: { api: unknown } }).window.api = api;
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: vi.fn().mockResolvedValue(undefined) }, writable: true, configurable: true });
  Object.assign(HTMLElement.prototype, { showPopover: () => undefined, hidePopover: () => undefined });
  Object.assign(HTMLDialogElement.prototype, {
    showModal(this: HTMLDialogElement) { this.open = true; },
    close(this: HTMLDialogElement) { this.open = false; },
  });
  useApp.setState({ ...real, navigate, refreshStatus: vi.fn().mockResolvedValue(undefined), refreshNodes: vi.fn().mockResolvedValue(undefined), reapStuckNodes: vi.fn().mockResolvedValue(undefined), nodes: [], liveStatuses: {}, toasts: [], confirmPrompt: null, progress: null, deployLogs: {}, seedAck: {} }, true);
});
afterEach(async () => {
  vi.useRealTimers();
  cleanup();
  await new Promise((r) => setTimeout(r, 0));
  process.off('unhandledRejection', unhandled);
});
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 10)); });
const click = (name: RegExp | string) => fireEvent.click(screen.getByRole('button', { name }));
const openNodeActions = () => click(/^Node actions \(/);
const toasts = () => useApp.getState().toasts.map((x) => `${x.tone} ${x.title} ${x.body ?? ''}`);

const node = (id: string, over: Partial<DeployedNode> = {}) => ({
  id, name: id, moniker: id, target: 'remote', host: `host-${id}`, status: 'online', createdAt: '2026-12-01T00:00:00.000Z', operatorAddress: 'op', nodePda: 'pda', balanceDVPN: 0, registeredOnChain: true, serviceType: 'wireguard', port: 41000,
  gigabytePriceDVPN: 1, hourlyPriceDVPN: 1, ...over,
}) as unknown as DeployedNode;
const live = (nodes: DeployedNode[], over: Partial<NodeLiveStatus> = {}) => Object.fromEntries(nodes.map((n) => [n.id, { nodeId: n.id, reachable: true, answers: true, sessions: 0, bytesIn: 0, bytesOut: 0, uptimeMs: 1, logTail: [], activeSubscriptions: [], linkedPlans: [], ...over } as unknown as NodeLiveStatus]));
async function list(nodes: DeployedNode[], statuses = live(nodes)) {
  useApp.setState({ nodes, liveStatuses: statuses });
  render(<Nodes />);
  await settle();
}
const rows = () => within(screen.getByRole('table')).getAllByRole('row').slice(1);

describe('E1: place × protocol', () => {
  const types = ['wireguard', 'amneziawg', 'v2ray', 'xray', 'openvpn', 'hysteria2'];
  // Each protocol once on this computer and once on a server, and one node with all of them.
  const all = [...types.flatMap((x, i) => [node(`l${i}`, { target: 'local', serviceType: x } as never), node(`r${i}`, { serviceType: x } as never)]), node('multi', { serviceTypes: types } as never)];
  it.each((['All', 'Local', 'SSH'] as const).flatMap((place) => ['all', ...types].map((p) => [place, p] as const)))('%s, %s', async (place, protocol) => {
    await list(all);
    click('50');
    fireEvent.click(within(screen.getByRole('group', { name: 'Filter by hosting' })).getByRole('button', { name: new RegExp(`^${place}`) }));
    fireEvent.change(screen.getByRole('combobox', { name: 'Protocol' }), { target: { value: protocol } });
    const want = all.filter((n) => (place === 'All' || (place === 'Local') === (n.target === 'local')) && (protocol === 'all' || (n.serviceTypes ?? [n.serviceType]).includes(protocol as never)));
    expect(rows()).toHaveLength(want.length);
    for (const n of want) expect(screen.getByText(n.moniker)).toBeTruthy();
  });
  it.each([false, true])('the three deploy buttons of an empty list (connected: %s)', async (connected) => {
    if (connected) useApp.setState({ wallet: connectedWallet, nodesRead: true });
    await list([]);
    expect(within(screen.getByRole('table')).getAllByRole('columnheader').map((th) => th.textContent)).toEqual([
      'Moniker', 'Location', 'Hosting', 'Address', 'Status', 'Protocols', 'Withdrawable', 'Created',
    ]);
    for (const [name, route] of [[/Deploy locally/, 'deploy-local'], [/Deploy via SSH/, 'deploy-ssh'], [/Batch deploy/, 'deploy-ssh-batch']] as const) {
      click(name);
      expect(navigate).toHaveBeenLastCalledWith({ name: route });
    }
  });
});

it('keeps the same table and page-size setting through loading, failure and a confirmed empty list', async () => {
  useApp.setState({ wallet: connectedWallet, nodesRead: false });
  await list([]);
  const table = screen.getByRole('table');
  const sizes = screen.getByRole('group', { name: 'Rows per page' });
  expect(within(table).getByText('Loading')).toBeTruthy();
  expect((screen.getByRole('button', { name: 'Next page' }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(within(sizes).getByRole('button', { name: '25' }));
  act(() => useApp.setState({ nodesReadFailed: true }));
  expect(within(table).getByRole('alert').textContent).toContain('The node list could not be read');
  expect(within(table).queryByText('No nodes deployed yet')).toBeNull();
  act(() => useApp.setState({ nodesRead: true, nodesReadFailed: false }));
  expect(within(table).getByText('No nodes deployed yet')).toBeTruthy();
  expect(screen.getByText('No results')).toBeTruthy();
  expect(within(sizes).getByRole('button', { name: '25' }).getAttribute('aria-pressed')).toBe('true');
  expect(localStorage.getItem('nodes.pageSize')).toBe('25');
});

it('opens managed nodes from the first page when recovery matches fill several pages', async () => {
  useApp.setState({ wallet: { address: 'w', balanceDVPN: 0, createdAt: null, hasMnemonic: true } });
  api.nodes.discovered.mockResolvedValue(Array.from({ length: 21 }, (_, index) => ({
    operatorAddress: 'recovery-' + index, moniker: 'Recovery ' + index, host: 'recovery.example',
    fundedAt: '2026-12-01T00:00:00.000Z',
  })));
  await list([node('managed-local', { target: 'local' }), node('managed-ssh')]);

  expect(rows()).toHaveLength(10);
  const opener = within(rows()[0]).getByRole('button', { name: 'managed-local' });
  opener.focus();
  await userEvent.keyboard('{Enter}');
  fireEvent.click(within(rows()[1]).getAllByRole('cell')[3]);
  expect(navigate.mock.calls).toEqual([
    [{ name: 'node-details', id: 'managed-local' }],
    [{ name: 'node-details', id: 'managed-ssh' }],
  ]);
  expect(within(rows()[2]).getByText('View only')).toBeTruthy();
  expect(within(rows()[2]).queryByRole('button')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Review recovery' })).toBeNull();
  openNodeActions();
  expect(screen.getByRole('button', { name: 'Review recovery' })).toBeTruthy();
  fireEvent.click(within(screen.getByRole('dialog', { name: 'Node actions' })).getByRole('button', { name: 'Close' }));

  click('Next page');
  expect(rows()).toHaveLength(10);
  expect(within(rows()[0]).getByText('Recovery 8')).toBeTruthy();
  click('Next page');
  expect(rows()).toHaveLength(3);
  expect(within(rows()[2]).getByText('Recovery 20')).toBeTruthy();
});

it('uses one-word labels and keeps the details in the Status column', async () => {
  await list([
    node('closing', { removalStage: 'close' }),
    node('waiting', { removalStage: 'unbonding', unbondsAt: new Date(Date.now() + 25 * 60_000).toISOString() }),
    node('returning', { removalStage: 'sweep' }),
  ]);
  const badges = rows().map(row => row.querySelector('.nd-status .chip'));
  expect(badges.map(badge => badge?.querySelector('.row-text')?.textContent)).toEqual(['Closing', 'Unbonding', 'Refunding']);
  expect(badges[0]?.getAttribute('title')).toContain('Step 3 of 3');
  expect(badges[1]?.getAttribute('title')).toContain('Bond unlocks in 25m');
  expect(badges[2]?.getAttribute('title')).toContain('Returning funds to your wallet');
});

it('shows the withdrawable amount alone for a node being removed', async () => {
  const closing = node('closing', { removalStage: 'close', balanceDVPN: 2 });
  await list([closing], live([closing], { revenueDVPN: 3 }));
  const amount = within(rows()[0]).getByRole('cell', { name: '5.00 tDVPN' });
  expect(amount.getAttribute('title')).toContain('2.00 on the node key, 3.00 revenue on chain');
  expect(amount.getAttribute('title')).not.toContain('bond');
});

describe('E2: Start all and Stop all', () => {
  const mixed = () => [node('a', { target: 'local' } as never), node('b'), node('c', { status: 'offline', target: 'local' } as never), node('d', { status: 'offline' } as never), node('e', { status: 'offline', removalStage: 'close' } as never)];
  it.each([['Stop all', 'stop', ['a', 'b']], ['Start all', 'start', ['c', 'd']]] as const)('%s: yes, no, and only the right nodes', async (name, call, want) => {
    await list(mixed());
    click(new RegExp(name));
    act(() => useApp.getState().resolveConfirm(false));
    await settle();
    expect(api.nodes[call]).not.toHaveBeenCalled();
    click(new RegExp(name));
    act(() => useApp.getState().resolveConfirm(true));
    await settle();
    expect(api.nodes[call].mock.calls.map((c) => c[0]).sort()).toEqual(want);
    expect(toasts().at(-1)).toMatch(/^success .*2 nodes/);
  });
  it.each([['Stop all', 'stop', 'b'], ['Start all', 'start', 'd']] as const)('%s: one fails: the others go on, the count is right and the failed one is named', async (name, call, bad) => {
    await list(mixed().map((n) => ({ ...n, moniker: `node-${n.id}` })));
    api.nodes[call].mockImplementation(async (id: string) => { if (id === bad) throw new Error('no answer'); });
    click(new RegExp(name));
    act(() => useApp.getState().resolveConfirm(true));
    await settle();
    expect(api.nodes[call]).toHaveBeenCalledTimes(2);
    expect(toasts().at(-1)).toMatch(/1, 1 failed/);
    expect(toasts().at(-1)).toContain(`node-${bad}`);
  });
  it('with Docker off, Start all still starts the nodes on servers', async () => {
    api.system.report.mockResolvedValue({ dockerReachable: false });
    await list(mixed());
    click(/Start all/);
    act(() => useApp.getState().resolveConfirm(true));
    await settle();
    expect(toasts().some((x) => /Docker is not running/.test(x))).toBe(true);
    expect(api.nodes.start.mock.calls).toEqual([['d']]);
  });
  it('are off when there is nothing to do', async () => {
    await list([node('e', { status: 'offline', removalStage: 'close' } as never)]);
    expect((screen.getByRole('button', { name: /Start all/ }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: /Stop all/ }) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe('E4 and E5: find, remove and clear', () => {
  it.each([true, false])('opens the same wallet-recovery banner and dialog in both modes (sample: %s)', async sample => {
    const match = { operatorAddress: 'sample-operator', moniker: 'Toronto 129', host: '198.51.100.44', fundedAt: new Date().toISOString() };
    const result = { host: match.host, outcome: 'reconnected', message: '', adopted: [match.moniker], alreadyListed: [], skipped: [] };
    const connectServer = vi.fn().mockResolvedValue(result);
    Object.defineProperty(window, 'api', { configurable: true, writable: true, value: { ...api, simulation: { active: sample, connectServer } } });
    useApp.setState({ wallet: { address: 'w', balanceDVPN: 0, createdAt: null, hasMnemonic: true } });
    api.nodes.discovered.mockResolvedValue([match]);
    api.nodes.recoveryServers.mockResolvedValue([{ host: match.host, port: 2222, discovered: 1, listedWaiting: 0, connected: false }]);
    api.nodes.adoptHost.mockResolvedValue(result);
    await list([]);
    openNodeActions();
    const banner = within(screen.getByRole('region', { name: 'Nodes to reconnect' }));
    expect(banner.getByRole('heading', { name: 'Node recovery' })).toBeTruthy();
    expect(banner.getByText('Toronto 129')).toBeTruthy();
    expect(banner.queryByText('198.51.100.44:2222')).toBeNull();
    expect(screen.queryByRole('dialog', { name: 'Restore access to your nodes' })).toBeNull();
    fireEvent.click(banner.getByRole('button', { name: 'Review recovery' }));
    const dialog = within(screen.getByRole('dialog', { name: 'Restore access to your nodes' }));
    expect(dialog.getByText(match.moniker)).toBeTruthy();
    expect(dialog.getByLabelText('Server address')).toHaveProperty('value', match.host);
    expect(dialog.getByLabelText('Port')).toHaveProperty('value', '2222');
    if (sample) {
      const preview = within(dialog.getByRole('table', { name: 'SSH connection' }));
      expect(preview.getByRole('rowheader', { name: match.host })).toBeTruthy();
      expect(preview.getByRole('cell', { name: '2222' })).toBeTruthy();
      expect(preview.getByRole('cell', { name: '1' })).toBeTruthy();
    }
    if (!sample) fireEvent.change(dialog.getByLabelText('Password'), { target: { value: 'pw' } });
    api.nodes.discovered.mockResolvedValue([]);
    fireEvent.click(dialog.getByRole('button', { name: 'Connect' }));
    expect(await dialog.findByText('Access restored to Toronto 129.')).toBeTruthy();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Node actions (0)', hidden: true })).toBeTruthy());
    if (sample) expect(connectServer).toHaveBeenCalledWith(match.host, 2222);
    else expect(api.nodes.adoptHost).toHaveBeenCalledWith(expect.objectContaining({ host: match.host, port: 2222 }), { remember: true });
  });

  it('shows all three seeded Simulation warnings together in Node actions', async () => {
    useApp.setState({ wallet: { address: 'w', balanceDVPN: 0, createdAt: null, hasMnemonic: true } });
    const hosts = [2, 3, 4, 5, 6, 7, 8, 2, 2, 3];
    const nodes = hosts.map((host, i) => node(`sample-${i}`, {
      host: `192.0.2.${host}`, sshPort: host === 2 ? 2222 : 22, operatorAddress: `operator-${i}`,
    }));
    const identity = (value: string) => value;
    const fleet = sampleRecovery('normal', Date.now(), identity, identity, {
      nodes, statuses: new Map(Object.entries(live(nodes))), overrides: new Map(), changed: vi.fn(),
    });
    api.nodes.discovered.mockResolvedValue(fleet.discovered());
    api.nodes.recoveryServers.mockResolvedValue(fleet.servers());
    Object.defineProperty(window, 'api', { configurable: true, writable: true, value: {
      ...api, simulation: { active: true, connectServer: fleet.connect },
    } });
    await list(fleet.displayed(), Object.fromEntries(nodes.map(node => [node.id, fleet.statusAt(node.id)!])));

    click('Node actions (3)');
    const dialog = within(screen.getByRole('dialog', { name: 'Node actions' }));
    const login = within(dialog.getByRole('region', { name: 'Servers that need a login' }));
    const wallet = within(dialog.getByRole('region', { name: 'Nodes to reconnect' }));
    const offline = within(dialog.getByRole('region', { name: 'Servers that are off' }));
    expect(login.getByText('5 nodes: 192.0.2.2:2222, 192.0.2.3')).toBeTruthy();
    expect(login.getByRole('button', { name: 'Connect multiple servers' })).toBeTruthy();
    expect(wallet.getByText('51')).toBeTruthy();
    expect(wallet.getByText('24')).toBeTruthy();
    expect(offline.getByRole('heading', { name: '4 servers are off' })).toBeTruthy();
    expect(offline.getByText('192.0.2.4, 192.0.2.5, 192.0.2.6, +1')).toBeTruthy();

    fireEvent.click(offline.getByRole('button', { name: 'Dismiss' }));
    expect(dialog.queryByRole('region', { name: 'Servers that are off' })).toBeNull();
    expect(dialog.getByRole('region', { name: 'Servers that need a login' })).toBeTruthy();
    expect(dialog.getByRole('region', { name: 'Nodes to reconnect' })).toBeTruthy();

    fireEvent.click(login.getByRole('button', { name: 'Connect multiple servers' }));
    const reconnect = within(screen.getByRole('dialog', { name: 'Reconnect servers' }));
    const first = within(reconnect.getByRole('checkbox', { name: 'Select 192.0.2.2:2222' }).closest('li')!);
    const second = within(reconnect.getByRole('checkbox', { name: 'Select 192.0.2.3' }).closest('li')!);
    for (const name of ['sample-0', 'sample-7']) expect(first.getByText(name)).toBeTruthy();
    for (const name of ['sample-1', 'sample-9']) expect(second.getByText(name)).toBeTruthy();
    fireEvent.click(first.getByRole('button', { name: 'Show 1 more' }));
    const details = within(screen.getByRole('dialog', { name: 'Nodes' }));
    for (const name of ['sample-0', 'sample-7', 'sample-8']) expect(details.getByText(name)).toBeTruthy();
    expect(reconnect.queryByRole('checkbox', { name: 'Select 192.0.2.4' })).toBeNull();
  });

  it('uses one endpoint for several nodes and preselects all endpoints for fleet recovery', async () => {
    useApp.setState({ wallet: { address: 'w', balanceDVPN: 0, createdAt: null, hasMnemonic: true } });
    const toronto = { host: '198.51.100.44', port: 22, discovered: 2, listedWaiting: 0, connected: false };
    const frankfurt = { host: '198.51.100.58', port: 2222, discovered: 1, listedWaiting: 0, connected: false };
    const found = [toronto.host, toronto.host, frankfurt.host].map((host, i) => ({ operatorAddress: `operator-${i}`, moniker: `Node ${i}`, host, fundedAt: new Date().toISOString() }));
    api.nodes.discovered.mockResolvedValue(found.slice(0, 2));
    api.nodes.recoveryServers.mockResolvedValue([toronto]);
    await list([]);
    openNodeActions();
    const banner = within(screen.getByRole('region', { name: 'Nodes to reconnect' }));
    const trigger = banner.getByRole('button', { name: 'Review recovery' });
    expect(banner.queryByText(toronto.host)).toBeNull();
    expect(within(screen.getByRole('table')).queryByRole('button', { name: 'Connect server' })).toBeNull();
    trigger.focus();
    fireEvent.click(trigger);
    const singlePanel = screen.getByRole('dialog', { name: 'Restore access to your nodes' });
    const single = within(singlePanel);
    expect(document.activeElement).toBe(singlePanel);
    expect(single.getByText('Node 0')).toBeTruthy();
    expect(single.getByText('Node 1')).toBeTruthy();
    fireEvent.click(single.getByRole('button', { name: 'Cancel' }));
    expect(document.activeElement).toBe(screen.getByRole('button', { name: /^Node actions/ }));
    openNodeActions();

    api.nodes.discovered.mockResolvedValue(found);
    const existing = { host: '198.51.100.79', port: 22, discovered: 0, listedWaiting: 1, connected: false };
    api.nodes.recoveryServers.mockResolvedValue([toronto, frankfurt, existing]);
    act(() => useApp.setState({ nodes: [node('connected')] }));
    await waitFor(() => expect(banner.getByText('Nodes').nextElementSibling?.textContent).toBe('3'));
    expect(banner.getByText('Servers').nextElementSibling?.textContent).toBe('2');
    fireEvent.click(banner.getByRole('button', { name: 'Review recovery' }));
    const bulk = within(screen.getByRole('dialog', { name: 'Restore access to your nodes' }));
    const torontoSelect = bulk.getByRole('checkbox', { name: `Select ${toronto.host}` });
    const frankfurtSelect = bulk.getByRole('checkbox', { name: `Select ${frankfurt.host}:2222` });
    expect(torontoSelect).toHaveProperty('checked', true);
    expect(frankfurtSelect).toHaveProperty('checked', true);
    expect(bulk.queryByRole('checkbox', { name: `Select ${existing.host}` })).toBeNull();
    expect(within(torontoSelect.closest('li')!).getByText('Node 1')).toBeTruthy();
    expect(within(frankfurtSelect.closest('li')!).getByText('Node 2')).toBeTruthy();

    const result = { message: '', alreadyListed: [], skipped: [] };
    api.nodes.adoptHost
      .mockResolvedValueOnce({ ...result, host: toronto.host, outcome: 'reconnected', adopted: ['Node 0', 'Node 1'] })
      .mockResolvedValueOnce({ ...result, host: frankfurt.host, outcome: 'wrong-login', adopted: [] })
      .mockResolvedValueOnce({ ...result, host: frankfurt.host, outcome: 'reconnected', adopted: ['Node 2'] });
    fireEvent.change(bulk.getByLabelText('Password'), { target: { value: 'first-login' } });
    fireEvent.click(bulk.getByRole('button', { name: 'Reconnect 2 servers' }));
    api.nodes.discovered.mockResolvedValue(found.slice(2));
    await bulk.findByRole('button', { name: 'Try again 1 server' });
    const torontoResult = within(torontoSelect.closest('li')!);
    const frankfurtResult = within(frankfurtSelect.closest('li')!);
    expect(torontoResult.getByText('Node 0')).toBeTruthy();
    expect(torontoResult.getByText('Reconnected')).toBeTruthy();
    expect(frankfurtResult.getByText('Node 2')).toBeTruthy();
    expect(frankfurtResult.getByText('Wrong login')).toBeTruthy();
    expect(torontoSelect).toHaveProperty('disabled', true);

    fireEvent.change(bulk.getByLabelText('Password'), { target: { value: 'second-login' } });
    fireEvent.click(bulk.getByRole('button', { name: 'Try again 1 server' }));
    await bulk.findByRole('button', { name: 'Done' });
    expect(api.nodes.adoptHost.mock.calls.map(([creds]) => [creds.host, creds.port, creds.password])).toEqual([
      [toronto.host, 22, 'first-login'], [frankfurt.host, 2222, 'first-login'], [frankfurt.host, 2222, 'second-login'],
    ]);
  });

  it('groups unknown nodes and lets the user add several servers with different ports', async () => {
    useApp.setState({ wallet: { address: 'w', balanceDVPN: 0, createdAt: null, hasMnemonic: true } });
    api.nodes.discovered.mockResolvedValue(['Oslo 201', 'Oslo 202'].map((moniker, index) => ({
      operatorAddress: `oslo-${index}`, moniker, fundedAt: new Date().toISOString(),
    })));
    await list([]);
    openNodeActions();
    click('Review recovery');
    const panel = within(screen.getByRole('dialog', { name: 'Restore access to your nodes' }));
    const group = within(panel.getByText('Server address needed').closest('li')!);
    expect(group.getByText('Oslo 201')).toBeTruthy();
    expect(group.getByText('Oslo 202')).toBeTruthy();
    const address = panel.getByLabelText('Add a server');
    expect(address).toHaveProperty('value', '');
    fireEvent.change(address, { target: { value: '198.51.100.44' } });
    fireEvent.change(panel.getByLabelText('Port'), { target: { value: '2222' } });
    fireEvent.click(panel.getByRole('button', { name: 'Add' }));
    fireEvent.change(address, { target: { value: '198.51.100.44' } });
    fireEvent.click(panel.getByRole('button', { name: 'Add' }));
    expect(panel.getByRole('checkbox', { name: 'Select 198.51.100.44:2222' })).toHaveProperty('checked', true);
    expect(panel.getByRole('checkbox', { name: 'Select 198.51.100.44' })).toHaveProperty('checked', true);
  });

  it.each([[0, /No missing nodes found/], [1, /Found 1 node from/], [3, /Found 3 nodes from/]])('Recover nodes: %i found', async (n, says) => {
    useApp.setState({ wallet: connectedWallet });
    api.nodes.discover.mockResolvedValue({ found: Array(n).fill({}), scannedTxs: 9, alreadyManaged: 1, fundedOnly: 0 });
    await list([node('a')]);
    click(/Recover nodes$/);
    await settle();
    expect(toasts().at(-1)).toMatch(says);
  });
  it('Recover nodes with the RPC down says so, and can be tried again', async () => {
    useApp.setState({ wallet: connectedWallet });
    api.nodes.discover.mockRejectedValueOnce(new Error('RPC down'));
    await list([node('a')]);
    click(/Recover nodes$/);
    await settle();
    expect(toasts().at(-1)).toMatch(/^error .*RPC down/);
    click(/Recover nodes$/);
    await settle();
    expect(api.nodes.discover).toHaveBeenCalledTimes(2);
  });
  it('a server that is off: one quiet line, gone once dismissed, said again at its next outage', async () => {
    const nodes = [node('a'), node('b')];
    const off = { ...live([nodes[0]]), ...live([nodes[1]], { answers: false, reachable: false, serverDown: true } as never) };
    await list(nodes, off);
    const line = () => screen.queryByRole('region', { name: 'Servers that are off' });
    expect(line()).toBeNull();
    openNodeActions();
    expect(line()?.textContent).toMatch(/1 server is off/);
    expect(screen.queryByRole('button', { name: /^Remove/ })).toBeNull();
    fireEvent.click(within(line() as HTMLElement).getByRole('button', { name: 'Dismiss' }));
    expect(line()).toBeNull();
    // A new reading of the same outage says nothing.
    act(() => useApp.setState({ liveStatuses: { ...off } as never }));
    expect(line()).toBeNull();
    act(() => useApp.setState({ liveStatuses: live(nodes) as never }));
    act(() => useApp.setState({ liveStatuses: off as never }));
    expect(line()).toBeTruthy();
  });
  it.each([true, false])('Clear stuck: answer %s', async (yes) => {
    await list([node('a', { target: 'local', status: 'loading', registeredOnChain: false } as never), node('b')]);
    click(/Clear stuck \(1\)/);
    act(() => useApp.getState().resolveConfirm(yes));
    await settle();
    expect(useApp.getState().reapStuckNodes).toHaveBeenCalledTimes(yes ? 1 : 0);
  });
  it.each([['image-build', null], ['error', 1]])('Clear stuck while the deploy is at %s', async (phase, offered) => {
    useApp.setState({ progress: { jobId: 'j', nodeId: 'a', phase, percent: 20, message: '', log: '' } as never });
    await list([node('a', { target: 'local', status: 'loading', registeredOnChain: false } as never), node('b')]);
    expect(screen.queryAllByText(/Clear stuck/)).toHaveLength(offered ?? 0);
    act(() => useApp.setState({ progress: null }));
  });
});

describe('E8: long lists', () => {
  it.each([1, 100, 1000])('%i nodes: one page is drawn, quickly', async (n) => {
    const started = performance.now();
    await list(Array.from({ length: n }, (_, i) => node(`n${i}`)));
    expect(rows()).toHaveLength(Math.min(10, n));
    expect(performance.now() - started).toBeLessThan(3000);
  });
});

describe('E6: Reconnect servers', () => {
  const server = (host: string, port = 22) => ({ host, port, listedWaiting: 1, discovered: 0, connected: false }) as unknown as RecoveryServerView;
  const ok = (host: string) => ({ host, outcome: 'reconnected', message: 'ok', adopted: [], alreadyListed: [], skipped: [] });
  const onFinished = vi.fn();
  const onClose = vi.fn();
  const open = async (hosts = [server('h1', 2201), server('h2')]) => {
    onFinished.mockReset(); onClose.mockReset();
    render(<ReconnectServersModal open servers={hosts} onClose={onClose} onFinished={onFinished} />);
    await settle();
  };
  const run = async () => { fireEvent.submit(document.getElementById('reconnect-servers-form') as HTMLFormElement); await settle(); };
  const key = async (body = 'BEGIN OPENSSH PRIVATE KEY', name = 'id') => {
    click('SSH key file');
    fireEvent.change(document.querySelector('input[type=file]') as HTMLInputElement, { target: { files: [new File([body], name)] } });
    await settle();
  };

  it.each([true, false])('opens the full panel from Connect multiple servers (sample: %s)', async sample => {
    useApp.setState({ wallet: connectedWallet });
    const toronto = { ...server('198.51.100.44'), listedWaiting: 2 };
    const frankfurt = server('198.51.100.58', 2222);
    const sydney = server('203.0.113.65');
    const other = server('192.0.2.80');
    api.nodes.recoveryServers.mockResolvedValue([toronto, frankfurt, sydney, other]);
    const connectServer = vi.fn(async (host: string) => ok(host));
    api.nodes.adoptHost.mockImplementation(async ({ host }: { host: string }) => ok(host));
    Object.defineProperty(window, 'api', { configurable: true, writable: true, value: { ...api, simulation: { active: sample, connectServer } } });
    await list([
      node('Toronto 129', { ...toronto, sshPort: toronto.port, operatorAddress: 'operator-129', country: 'CA' }),
      node('Toronto 130', { ...toronto, sshPort: toronto.port, operatorAddress: 'operator-130', country: 'CA' }),
      node('Frankfurt 131', { ...frankfurt, sshPort: frankfurt.port, operatorAddress: 'operator-131', country: 'DE' }),
    ]);
    openNodeActions();
    click('Connect multiple servers');
    const panel = within(screen.getByRole('dialog', { name: 'Reconnect servers' }));
    expect(panel.getByRole('heading', { name: 'Servers and nodes' })).toBeTruthy();
    expect(panel.getByRole('heading', { name: 'SSH connection' })).toBeTruthy();
    const torontoRow = within(panel.getByRole('checkbox', { name: 'Select 198.51.100.44' }).closest('li')!);
    expect(torontoRow.getByText('Canada')).toBeTruthy();
    expect(torontoRow.getByText('Toronto 129')).toBeTruthy();
    expect(torontoRow.getByText('Toronto 130')).toBeTruthy();
    expect(panel.getByText('Frankfurt 131')).toBeTruthy();
    if (sample) expect(within(panel.getByRole('table', { name: 'SSH connection' })).getByRole('cell', { name: '2222' })).toBeTruthy();
    else fireEvent.change(panel.getByLabelText('Password'), { target: { value: 'pw' } });
    fireEvent.click(panel.getByRole('button', { name: 'Reconnect 4 servers' }));
    await panel.findByRole('button', { name: 'Done' });
    if (sample) expect(connectServer).toHaveBeenCalledWith(frankfurt.host, 2222);
    else expect(api.nodes.adoptHost).toHaveBeenCalledWith(expect.objectContaining({ host: frankfurt.host, port: 2222 }), { remember: true });
  });

  it.each([false, true])('keeps the login action scoped to its managed servers (multiple: %s)', async multiple => {
    const recoveryHost = '198.51.100.44';
    const host = '192.0.2.80';
    const recoveryMatch = { operatorAddress: 'recovery-operator', moniker: 'Toronto 129', host: recoveryHost, fundedAt: new Date().toISOString() };
    api.nodes.discovered.mockResolvedValue([recoveryMatch]);
    api.nodes.recoveryServers.mockResolvedValue([
      { ...server(recoveryHost), listedWaiting: 0, discovered: 1 },
      server(host, 2222),
      ...(multiple ? [server(host)] : []),
    ]);
    useApp.setState({ wallet: { address: 'w', balanceDVPN: 0, createdAt: null, hasMnemonic: true } });
    const managed = [node('local-fleet-1', { host, sshPort: 2222 }), ...(multiple ? [node('local-fleet-2', { host })] : [])];
    await list(managed, live(managed, { sshDisconnected: true }));
    expect(screen.getByRole('button', { name: 'Node actions (2)' })).toBeTruthy();
    openNodeActions();
    const walletRecovery = screen.getByRole('region', { name: 'Nodes to reconnect' });
    const login = screen.getByRole('region', { name: 'Servers that need a login' });
    expect(walletRecovery.parentElement).toBe(login.parentElement);
    fireEvent.click(within(login).getByRole('button', { name: multiple ? 'Connect multiple servers' : 'Connect server' }));
    const dialog = within(screen.getByRole('dialog', { name: multiple ? 'Reconnect servers' : 'Connect server' }));
    expect(dialog.queryByText(recoveryHost)).toBeNull();
    if (multiple) {
      expect(dialog.getByRole('checkbox', { name: 'Select 192.0.2.80:2222' })).toHaveProperty('checked', true);
      expect(dialog.getByRole('checkbox', { name: 'Select 192.0.2.80' })).toHaveProperty('checked', true);
    } else {
      expect(dialog.getByLabelText('Server address')).toHaveProperty('value', host);
      expect(dialog.getByLabelText('Port')).toHaveProperty('value', '2222');
    }
    fireEvent.click(dialog.getByRole('button', { name: 'Cancel' }));

    openNodeActions();
    fireEvent.click(within(walletRecovery).getByRole('button', { name: 'Review recovery' }));
    const recovery = within(screen.getByRole('dialog', { name: 'Restore access to your nodes' }));
    expect(recovery.getByLabelText('Server address')).toHaveProperty('value', recoveryHost);
  });

  it('pages the server list and preserves selections outside the search', async () => {
    const hosts = Array.from({ length: 26 }, (_, i) => server(`server-${i + 1}.example`));
    await open(hosts);
    expect(screen.getByText('1–12 of 26')).toBeTruthy();
    expect(screen.queryByRole('checkbox', { name: 'Select server-13.example' })).toBeNull();
    click('Next page');
    expect(screen.getByText('13–24 of 26')).toBeTruthy();
    const search = screen.getByRole('searchbox');
    fireEvent.change(search, { target: { value: 'server-26' } });
    expect(screen.queryByRole('checkbox', { name: 'Select server-13.example' })).toBeNull();
    expect(screen.getByRole('checkbox', { name: 'Select server-26.example' })).toBeTruthy();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select matching servers' }));
    expect(screen.getByText('25 servers selected')).toBeTruthy();
    fireEvent.change(search, { target: { value: 'absent' } });
    expect(screen.getByText('No matching servers or nodes.')).toBeTruthy();
    click('Clear search');
    expect(screen.getByText('1–12 of 26')).toBeTruthy();
    expect((screen.getByRole('checkbox', { name: 'Select server-1.example' }) as HTMLInputElement).checked).toBe(true);
    fireEvent.change(search, { target: { value: 'server-26' } });
    expect((screen.getByRole('checkbox', { name: 'Select server-26.example' }) as HTMLInputElement).checked).toBe(false);
  });

  it('opens a separate node list before restoring access and finds names outside the preview', async () => {
    const nodes = Array.from({ length: 8 }, (_, i) => ({ operatorAddress: `operator-${i}`, moniker: `London ${i + 1}`, country: 'GB', fundedAt: '', fundTx: '' }));
    onClose.mockClear();
    render(<ReconnectServersModal open servers={[server('h1'), server('h2')]}
      recoveryTargets={[{ host: 'h1', port: 22, nodes }, { host: 'h2', port: 22, nodes: [] }]}
      onClose={onClose} onFinished={onFinished} />);
    await settle();
    expect(screen.getByText('London 2')).toBeTruthy();
    expect(screen.queryByText('London 3')).toBeNull();
    const more = screen.getByRole('button', { name: 'Show 6 more' });
    const card = more.closest('li')!;
    fireEvent.click(more);
    const dialog = screen.getByRole('dialog', { name: 'Nodes' });
    expect(within(dialog).getByText('London 8')).toBeTruthy();
    const preview = card.querySelector<HTMLElement>('.reconnect-node-groups > .reconnect-node-list')!;
    expect(within(preview).getByText('London 2')).toBeTruthy();
    expect((screen.getByRole('checkbox', { name: 'Select h1' }) as HTMLInputElement).checked).toBe(true);
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(more);
    expect(screen.queryByText('London 8')).toBeNull();
    const search = screen.getByRole('searchbox');
    fireEvent.change(search, { target: { value: 'London 8' } });
    expect(screen.getByText('London 8')).toBeTruthy();
    expect(screen.queryByText('London 1')).toBeNull();
    expect(screen.queryByRole('checkbox', { name: 'Select h2' })).toBeNull();
    fireEvent.change(search, { target: { value: 'United Kingdom' } });
    expect(screen.getByText('United Kingdom')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Show 6 more' })).toBeTruthy();
  });

  it('pages the selected SSH endpoints independently in Simulation', async () => {
    Object.defineProperty(window, 'api', { configurable: true, writable: true, value: { ...api, simulation: { active: true } } });
    await open(Array.from({ length: 24 }, (_, i) => server(`server-${i + 1}.example`)));
    const table = within(screen.getByRole('table', { name: 'SSH connection' }));
    expect(table.getAllByRole('row')).toHaveLength(13);
    const connectionPages = within(screen.getByRole('navigation', { name: 'SSH connection' }));
    fireEvent.click(connectionPages.getByRole('button', { name: 'Next page' }));
    expect(table.getByRole('rowheader', { name: 'server-24.example' })).toBeTruthy();
    expect(screen.getByRole('checkbox', { name: 'Select server-1.example' })).toBeTruthy();
    expect(screen.queryByRole('checkbox', { name: 'Select server-24.example' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Reconnect 24 servers' })).toBeTruthy();
  });

  it.each((['password', 'key', 'key with passphrase'] as const).flatMap((how) => [true, false].flatMap((remember) => ['', '2222'].map((port) => [how, remember, port] as const))))('%s, remember %s, port "%s"', async (how, remember, port) => {
    api.nodes.adoptHost.mockImplementation(async (c: { host: string }) => ok(c.host));
    await open();
    if (how === 'password') fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'pw' } });
    else {
      fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'typed first' } });
      await key();
      if (how !== 'key') fireEvent.change(screen.getByLabelText('Key passphrase (if any)'), { target: { value: 'pp' } });
    }
    if (!remember) fireEvent.click(screen.getByRole('checkbox', { name: /Remember login/ }));
    if (port) fireEvent.change(screen.getByLabelText('Port'), { target: { value: port } });
    await run();
    const login = how === 'password' ? { password: 'pw' } : { privateKey: 'BEGIN OPENSSH PRIVATE KEY', ...(how === 'key' ? {} : { passphrase: 'pp' }) };
    expect(api.nodes.adoptHost.mock.calls).toEqual([
      [{ host: 'h1', port: port ? 2222 : 2201, username: 'root', ...login }, { remember }],
      [{ host: 'h2', port: port ? 2222 : 22, username: 'root', ...login }, { remember }],
    ]);
    expect(onFinished).toHaveBeenCalledTimes(1);
  });

  it('uses just one endpoint when sharing a login is turned off', async () => {
    api.nodes.adoptHost.mockImplementation(async (c: { host: string }) => ok(c.host));
    await open([server('host', 22), server('host', 2222)]);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Use this login for every selected server' }));
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'pw' } });
    await run();
    expect(api.nodes.adoptHost).toHaveBeenCalledTimes(1);
    expect(api.nodes.adoptHost.mock.calls[0][0]).toMatchObject({ host: 'host', port: 22 });
  });

  it('opens a targeted form and warns about the pending removal on that port', async () => {
    const endpoints = [server('host'), { ...server('host', 2222), pendingRemoval: true }];
    render(<ReconnectServersModal open servers={endpoints} initialHost="host" initialPort={2222} onClose={onClose} onFinished={onFinished} />);
    await settle();
    expect(screen.getByRole('note').textContent).toMatch(/resume pending removal/);
    expect(screen.queryByRole('checkbox', { name: /every selected/ })).toBeNull();
    fireEvent.change(screen.getByLabelText('Port'), { target: { value: '22' } });
    expect(screen.queryByRole('note')).toBeNull();
  });

  it('a failed server says why, and only that one is tried again', async () => {
    api.nodes.adoptHost.mockImplementation(async (c: { host: string }) => (c.host === 'h1' ? { ...ok('h1'), outcome: 'wrong-login', message: 'Login refused' } : ok(c.host)));
    await open();
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'pw' } });
    await run();
    expect(screen.getByText('Login refused')).toBeTruthy();
    expect(screen.getAllByText(/1 reconnected, 1 need attention/).length).toBeGreaterThan(0);
    api.nodes.adoptHost.mockClear();
    await run();
    expect(api.nodes.adoptHost.mock.calls.map((c) => c[0].host)).toEqual(['h1']);
  });

  it('only trusts the endpoint that was checked in Simulation, then allows a retry', async () => {
    const connectServer = vi.fn().mockResolvedValueOnce({ ...ok('h1'), outcome: 'host-key-changed', message: '' }).mockResolvedValueOnce(ok('h1'));
    const forgetHostKey = vi.fn().mockResolvedValue({ ok: true });
    Object.defineProperty(window, 'api', { configurable: true, writable: true,
      value: { ...api, simulation: { active: true, connectServer }, ssh: { forgetHostKey } } });
    await open([server('h1', 2201)]);
    await run();
    fireEvent.change(screen.getByLabelText('Port'), { target: { value: '2222' } });
    click('Trust new key');
    act(() => useApp.getState().resolveConfirm(false));
    expect(forgetHostKey).not.toHaveBeenCalled();
    click('Trust new key');
    act(() => useApp.getState().resolveConfirm(true));
    await settle();
    expect(forgetHostKey).toHaveBeenCalledWith({ host: 'h1', port: 2201 });
    fireEvent.change(screen.getByLabelText('Port'), { target: { value: '' } });
    await run();
    expect(connectServer.mock.calls).toEqual([['h1', 2201], ['h1', 2201]]);
    expect(api.nodes.adoptHost).not.toHaveBeenCalled();
  });

  it('Stop ends the run after the server being checked; the others stay ticked and untried (W32)', async () => {
    let answer = (_: unknown) => undefined as void;
    api.nodes.adoptHost.mockImplementation(() => new Promise((r) => { answer = r as typeof answer; }));
    await open();
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'pw' } });
    await run();
    expect(screen.getByText(/2 waiting/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    expect((screen.getByRole('button', { name: 'Stopping' }) as HTMLButtonElement).disabled).toBe(true);
    await act(async () => answer(ok('h1')));
    await settle();
    expect(api.nodes.adoptHost.mock.calls.map((call) => call[0].host)).toEqual(['h1']);
    expect(onFinished).toHaveBeenCalledTimes(1);
    api.nodes.adoptHost.mockClear().mockImplementation(async (login: { host: string }) => ok(login.host));
    await run();
    expect(api.nodes.adoptHost.mock.calls.map((call) => call[0].host)).toEqual(['h2']);
  });

  it.each([['bad address', 'a b', 2], ['two dots', 'a..b', 2], ['a good one', ' 203.0.113.7 ', 3], ['one already listed', 'H1', 2]])('add a server: %s', async (_what, typed, count) => {
    await open();
    const box = screen.getByLabelText('Add a server');
    fireEvent.change(box, { target: { value: typed } });
    fireEvent.keyDown(box, { key: 'Enter' });
    await settle();
    expect(screen.getAllByRole('checkbox', { name: /^Select / })).toHaveLength(count);
  });

  it.each([['a public key', 'ssh-ed25519 AAAA'], ['a file that is too large', `PRIVATE KEY${'x'.repeat(33 * 1024)}`]])('refuses %s', async (_what, body) => {
    await open();
    await key(body);
    await run();
    expect(api.nodes.adoptHost).not.toHaveBeenCalled();
  });

  it('does not close while it runs, and forgets the password on closing', async () => {
    let answer = (_x: unknown) => undefined as void;
    api.nodes.adoptHost.mockImplementation(() => new Promise((r) => { answer = r; }));
    const one = [server('h1')];
    const view = render(<ReconnectServersModal open servers={one} onClose={onClose} onFinished={onFinished} />);
    onClose.mockReset();
    await settle();
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'pw' } });
    await run();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => answer(ok('h1')));
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
    view.rerender(<ReconnectServersModal open={false} servers={one} onClose={onClose} onFinished={onFinished} />);
    view.rerender(<ReconnectServersModal open servers={one} onClose={onClose} onFinished={onFinished} />);
    await settle();
    expect((screen.getByLabelText('Password') as HTMLInputElement).value).toBe('');
  });
});

describe('D11: the progress screen', () => {
  const frame = (over: Partial<DeployProgress>) => ({ jobId: 'A', nodeId: 'node-a', phase: 'fund', percent: 40, message: 'm', log: 'l', ...over }) as DeployProgress;
  const phases = ['docker-check', 'preflight', 'image-build', 'fund', 'keygen', 'configure', 'starting', 'verifying'] as const;
  const show = (progress: DeployProgress | null, log: string[] = ['x']) => {
    useApp.setState({
      wallet: { address: 'w', balanceDVPN: 0, createdAt: null, hasMnemonic: true },
      progress, deployLogs: { A: log }, nodes: [node('node-a', { moniker: 'alpha' }), node('node-b', { moniker: 'bravo' })],
    });
    render(<Progress jobId="A" moniker="alpha" origin="local" />);
  };
  it('displays only reported progress, and reaching 100 requires a completed frame', () => {
    show(frame({ phase: 'verifying', percent: 99.9, message: 'Checking that users can connect' }));
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('99');
    act(() => useApp.setState({ progress: frame({ phase: 'done', percent: 100, message: 'Node is listed', verification: { checkedAt: Date.now(), listedAt: new Date().toISOString() } }) }));
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('100');
    expect(screen.getByText('Listed', { exact: true })).toBeTruthy();
    expect(screen.queryByText('Online', { exact: true })).toBeNull();
  });
  it('checks the requested job when no frame is present and leaves the loading state on an empty reply', async () => {
    show(null, []);
    await screen.findByRole('button', { name: 'Retry' });
    expect(api.deploy.status).toHaveBeenCalledWith('A');
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull();
  });
  it.each(phases)('Cancel during %s', async (phase) => {
    show(frame({ phase }));
    click(/Cancel/);
    await settle();
    expect(api.deploy.cancel.mock.calls).toEqual([['A']]);
    expect(navigate).toHaveBeenCalledWith({ name: 'nodes' });
  });
  it('a Cancel that fails says so', async () => {
    api.deploy.cancel.mockRejectedValue(new Error('no answer'));
    show(frame({}));
    click(/Cancel/);
    // Not settle(): the progress ring keeps moving while a deploy runs, so act() would never end.
    await waitFor(() => expect(toasts().some((x) => /^error/.test(x))).toBe(true));
    expect(navigate).not.toHaveBeenCalled();
    expect(unhandled).not.toHaveBeenCalled();
  });
  it.each(['error', 'cancelled'] as const)('after %s: Back, and nothing else', (phase) => {
    show(frame({ phase }));
    expect(screen.queryByRole('button', { name: /Open node|Cancel$/ })).toBeNull();
    click(/Back/);
    expect(navigate).toHaveBeenCalledWith({ name: 'nodes' });
  });
  it('done: not left before the phrase is saved, then opens the node', () => {
    show(frame({ phase: 'done', mnemonicForBackup: PHRASE }));
    click(/Open node/);
    expect(navigate).not.toHaveBeenCalled();
    act(() => useApp.setState({ seedAck: { A: true } }));
    click(/Open node/);
    expect(navigate).toHaveBeenCalledWith({ name: 'node-details', id: 'node-a' });
  });
  it('done, while another deploy is running: opens its own node and leaves the other deploy alone', () => {
    const other = frame({ jobId: 'B', nodeId: 'node-b', phase: 'fund' });
    show(other, ['alpha is listed on Solana devnet (wireguard).']);
    click(/Open node/);
    expect(navigate).toHaveBeenCalledWith({ name: 'node-details', id: 'node-a' });
    expect(useApp.getState().progress?.jobId).toBe('B');
  });
});

describe('D12: the recovery phrase of a new node', () => {
  let draws = 0;
  const open = async (byItself = false) => {
    draws = 0;
    vi.useFakeTimers();
    useApp.setState({ wallet: { address: 'w', balanceDVPN: 0, createdAt: null, hasMnemonic: true }, progress: { jobId: 'A', nodeId: 'node-a', phase: 'done', percent: 100, message: '', log: '', get mnemonicForBackup() {
      // Read on every draw. A window that redraws for ever must fail here, not hang the test run.
      if (++draws > 300) throw new Error('the phrase window redraws without end');
      return PHRASE;
    } } as DeployProgress });
    render(<SeedPhraseModal />);
    expect(screen.queryByRole('dialog')).toBeNull();
    if (byItself) act(() => { vi.advanceTimersByTime(3400); });
    else act(() => useApp.getState().requestSeedShow('A'));
    vi.useRealTimers();
  };
  const button = (name: RegExp) => screen.getByRole('button', { name }) as HTMLButtonElement;

  it('opens by itself about three seconds after the deploy', async () => {
    await open(true);
    expect(screen.queryByRole('dialog')).toBeTruthy();
  });
  it('is hidden first; reveal, copy, hide', async () => {
    await open();
    expect(document.body.textContent).not.toContain('electric');
    expect([button(/Copy$/).disabled, button(/Export to file/).disabled]).toEqual([true, true]);
    click(/Reveal$/);
    expect(document.body.textContent).toContain('electric');
    click(/Copy$/);
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(PHRASE);
    click(/Hide$/);
    expect(document.body.textContent).not.toContain('electric');
  });
  it.each([['saved', { ok: true, path: 'C:/x.txt' }, /^success .*C:\/x.txt/], ['cancelled', { ok: false, cancelled: true }, null], ['refused', { ok: false, error: 'disk full' }, /^error .*disk full/]] as const)('export %s', async (_how, answer, says) => {
    api.nodes.exportMnemonic.mockResolvedValue(answer);
    await open();
    click(/Reveal$/);
    click(/Export to file/);
    await settle();
    expect(api.nodes.exportMnemonic.mock.calls).toEqual([['node-a', PHRASE]]);
    if (says) expect(toasts().at(-1)).toMatch(says);
    else expect(toasts()).toEqual([]);
  });
  it('Continue only with the box ticked, and it does not come back', async () => {
    await open();
    expect(button(/Continue/).disabled).toBe(true);
    fireEvent.click(screen.getByRole('checkbox'));
    click(/Continue/);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });
});

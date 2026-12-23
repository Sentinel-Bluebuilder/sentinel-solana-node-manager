import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { SolanaNodePanel } from '../../src/renderer/src/components/SolanaNodePanel';
import { ChainHostCard } from '../../src/renderer/src/components/ChainHostCard';
import { SavedLoginsCard } from '../../src/renderer/src/components/SavedLoginsCard';
import { WalletHistory } from '../../src/renderer/src/screens/WalletHistory';
import { ManageDocker } from '../../src/renderer/src/screens/ManageDocker';
import { ConfirmModal } from '../../src/renderer/src/components/ConfirmModal';
import { useApp } from '../../src/renderer/src/store/app';
import type { DeployedNode, NodeLiveStatus } from '../../src/shared/types';

// Rows G7 to G9 (screen part), H4, I5, I6, J1 and J2 of memory/TEST-MATRIX.md.

const real = useApp.getState();
const navigate = vi.fn();
const unhandled = vi.fn();
type Spies = Record<string, ReturnType<typeof vi.fn>>;
let api: { platform: string; nodes: Spies; docker: Spies; deploy: Spies; events: Spies; system: Spies; image: Spies };

const overview = (over = {}) => ({
  reachable: true, version: '28', os: 'linux', arch: 'x64', totalMemoryMb: 8192, ncpu: 8, desktop: { installed: true, startable: true },
  containers: { total: 1, running: 1, paused: 0, stopped: 0 }, images: { count: 1, sizeBytes: 5 },
  sentinelContainers: [{ id: 'c1', name: 'node-1', image: 'i', state: 'running', status: 'Up', createdUnix: 1, ports: [] }],
  sentinelImages: [], ...over,
});
const off = (over = {}) => overview({ reachable: false, sentinelContainers: [], ...over });

beforeEach(() => {
  window.localStorage.clear();
  navigate.mockReset();
  unhandled.mockReset();
  process.on('unhandledRejection', unhandled);
  const ok = () => vi.fn().mockResolvedValue({ ok: true });
  api = {
    platform: 'win32',
    deploy: { capabilities: vi.fn().mockResolvedValue({ multiProtocol: false, imageTag: '' }) },
    nodes: {
      sshConnected: vi.fn().mockResolvedValue(true), forgetServer: ok(), retryRemoval: ok(), withdrawBond: ok(), redeem: ok(), relist: ok(), publishSpecs: ok(),
      setProtocol: ok(), setProtocols: ok(), reconnect: vi.fn().mockResolvedValue({ ok: true, nodes: ['n'] }),
      inspect: vi.fn().mockResolvedValue({ reachable: true, discoverable: true, tlsPinMatches: true }),
      test: vi.fn().mockResolvedValue({ ok: true, downloadedBytes: 1e6, steps: ['step one'] }),
      chainHost: vi.fn().mockResolvedValue(null), setChainHost: vi.fn().mockResolvedValue({ ok: true, label: 'root@h1' }),
      savedLogins: vi.fn().mockResolvedValue([]), forgetLogin: vi.fn().mockResolvedValue(undefined),
    },
    docker: {
      diskSpace: vi.fn().mockResolvedValue({ images: { bytes: 5000000, reclaimable: 0 } }),
      overview: vi.fn().mockResolvedValue(overview()), start: vi.fn().mockResolvedValue({ started: true }),
      forceQuit: vi.fn().mockResolvedValue({ quit: true, steps: [{ name: 'a', ok: true }] }),
      stopAllSentinel: vi.fn().mockResolvedValue({ stopped: 1, failed: 0 }), prune: vi.fn().mockResolvedValue({ removed: 2, reclaimedBytes: 9 }),
      openSettings: ok(),
    },
    events: { list: vi.fn().mockResolvedValue([]), onChanged: vi.fn().mockReturnValue(() => undefined) },
    system: { report: vi.fn().mockResolvedValue({ dockerReachable: true }) },
    image: { status: vi.fn().mockResolvedValue({ exists: true }) },
  };
  (globalThis as unknown as { window: { api: unknown } }).window.api = api;
  Object.assign(HTMLElement.prototype, { showPopover: () => undefined, hidePopover: () => undefined });
  useApp.setState({ ...real, navigate, refreshStatus: vi.fn().mockResolvedValue(undefined), refreshNodes: vi.fn().mockResolvedValue(undefined), nodes: [], liveStatuses: {}, toasts: [], confirmPrompt: null }, true);
});
afterEach(async () => {
  cleanup();
  await new Promise((r) => setTimeout(r, 0));
  process.off('unhandledRejection', unhandled);
});
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 10)); });
const button = (name: RegExp | string) => screen.getByRole('button', { name }) as HTMLButtonElement;
const press = async (name: RegExp | string) => { fireEvent.click(button(name)); await settle(); };
const answer = async (yes: boolean) => { act(() => useApp.getState().resolveConfirm(yes)); await settle(); };
const toasts = () => useApp.getState().toasts.map((x) => `${x.tone} ${x.title} ${x.body ?? ''}`);
/** The person is told, and no error is lost in the background. */
const told = () => {
  expect(unhandled).not.toHaveBeenCalled();
  expect([...toasts(), ...screen.queryAllByRole('alert').map((x) => `error ${x.textContent}`)].some((x) => /^error .*boom/.test(x))).toBe(true);
};

const node = (over = {}) => ({
  id: 'n1', name: 'n1', moniker: 'alpha', target: 'remote', host: 'h1', sshUser: 'root', sshPort: 2201, status: 'online', createdAt: '2026-12-01T00:00:00.000Z', operatorAddress: 'op', nodePda: 'pda11111111111111111', balanceDVPN: 0, registeredOnChain: true, serviceType: 'wireguard', port: 41000, ...over,
}) as unknown as DeployedNode;
const live = (over = {}) => ({ nodeId: 'n1', reachable: true, answers: true, chainStatus: 'active', activeSubscriptions: [], linkedPlans: [], logTail: [], ...over }) as unknown as NodeLiveStatus;
const panel = async (n = node(), s: NodeLiveStatus | null = live()) => { render(<SolanaNodePanel node={n} status={s} />); await settle(); };

it.each([false, true])('warns before applying changed protocols (multi-protocol: %s)', async multiProtocol => {
  api.deploy.capabilities.mockResolvedValue({ multiProtocol, imageTag: 'node-manager/dvpnd:prebuilt-0.3.14' });
  let finishRefresh!: () => void;
  const refreshNodes = vi.fn(() => new Promise<void>(resolve => { finishRefresh = resolve; }));
  useApp.setState({ refreshNodes });
  const n = node(multiProtocol ? { serviceTypes: ['wireguard', 'amneziawg'] } : {});
  const view = (record: DeployedNode) => <><SolanaNodePanel node={record} status={live({ chainProtocols: ['v2ray'], openLeases: 2 })} view="protocols" /><ConfirmModal /></>;
  const { rerender } = render(view(n));
  await settle();
  expect(screen.queryByText(/Solana currently lists V2Ray/)).toBeNull();
  expect(screen.queryByText(/active provider leases/)).toBeNull();
  const apply = 'Apply protocols';
  const cancel = screen.getByRole('button', { name: 'Cancel' }) as HTMLButtonElement;
  expect(button(apply).disabled).toBe(true);
  expect(cancel.disabled).toBe(true);
  const selection = multiProtocol ? 'checkbox' : 'radio';
  await act(async () => fireEvent.click(screen.getByRole(selection, { name: /OpenVPN/i })));
  expect(button(apply).disabled).toBe(false);
  expect(cancel.disabled).toBe(false);
  const operation = multiProtocol ? api.nodes.setProtocols : api.nodes.setProtocol;
  await press(apply);
  const dialog = within(screen.getByRole('alertdialog', { name: 'Change VPN protocols?' }));
  expect(dialog.getByText(/will restart and disconnect active sessions/)).toBeTruthy();
  expect(dialog.getByText(/2 active provider leases/)).toBeTruthy();
  expect(dialog.getByText(/Solana currently lists V2Ray/)).toBeTruthy();
  expect(button(apply).disabled).toBe(true);
  if (multiProtocol) expect(dialog.getByText(/node image will update to version 0.3.14/)).toBeTruthy();
  expect(operation).not.toHaveBeenCalled();
  fireEvent.click(dialog.getByRole('button', { name: 'Cancel' }));
  await settle();
  expect(operation).not.toHaveBeenCalled();
  await press(apply);
  fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Apply and restart' }));
  await settle();
  expect(operation.mock.calls).toEqual([[multiProtocol
    ? { nodeId: 'n1', serviceTypes: ['wireguard', 'amneziawg', 'openvpn'] } : { nodeId: 'n1', serviceType: 'openvpn' }]]);
  expect(refreshNodes).toHaveBeenCalledTimes(1);
  expect(button(apply).disabled).toBe(true);
  rerender(view(multiProtocol ? { ...n, serviceTypes: ['wireguard', 'amneziawg', 'openvpn'] } : { ...n, serviceType: 'openvpn' }));
  await act(async () => finishRefresh());
  await waitFor(() => expect(button(apply).hasAttribute('aria-busy')).toBe(false));
  expect(button(apply).disabled).toBe(true);
});

it('only enables Apply for changes to the selected protocols or the main protocol', async () => {
  api.deploy.capabilities.mockResolvedValue({ multiProtocol: true, imageTag: 'node-manager/dvpnd:prebuilt-0.3.14' });
  const n = node({ serviceTypes: ['wireguard', 'amneziawg', 'openvpn'] });
  render(<SolanaNodePanel node={n} status={live()} view="overview" />);
  await settle();
  const apply = button('Apply protocols');
  const amnezia = screen.getByRole('checkbox', { name: 'AmneziaWG' });
  const main = screen.getByRole('combobox', { name: 'Main protocol' }) as HTMLSelectElement;
  expect(apply.disabled).toBe(true);
  fireEvent.click(amnezia);
  expect(apply.disabled).toBe(false);
  fireEvent.click(amnezia);
  expect(apply.disabled).toBe(true);
  fireEvent.change(main, { target: { value: 'openvpn' } });
  expect(apply.disabled).toBe(false);
  fireEvent.click(button('Cancel'));
  expect(main.value).toBe('wireguard');
  expect(apply.disabled).toBe(true);
  expect(api.nodes.setProtocols).not.toHaveBeenCalled();
});

describe('node actions', () => {
  const actions = [['Redeem now', 'redeem'], ['Re-list', 'relist'], ['Publish specs', 'publishSpecs']] as const;
  it.each(actions)('%s: works, is refused, fails', async (name, call) => {
    await panel();
    await press(name);
    expect(toasts().at(-1)).toMatch(/^success/);
    api.nodes[call].mockResolvedValueOnce({ ok: false, error: 'boom refused' });
    await press(name);
    expect(toasts().at(-1)).toMatch(/^error .*boom refused/);
    api.nodes[call].mockRejectedValueOnce(new Error('boom'));
    await press(name);
    expect(toasts().at(-1)).toMatch(/^error .*boom/);
    expect(api.nodes[call]).toHaveBeenCalledTimes(3);
    expect(button(name).disabled).toBe(false);
  });
  it('one action at a time', async () => {
    api.nodes.redeem.mockReturnValue(new Promise(() => undefined));
    await panel();
    await press('Redeem now');
    for (const name of ['Test node', 'Test from here', 'Re-list', 'Inspect', 'Publish specs']) expect(button(name).disabled).toBe(true);
  });
  it.each([['Test node', undefined], ['Test from here', { clientOn: 'here' }]] as const)('%s: declined costs nothing, accepted runs once', async (name, how) => {
    await panel();
    await press(name);
    expect(useApp.getState().confirmPrompt?.body).toContain('0.2 tDVPN');
    await answer(false);
    expect(api.nodes.test).not.toHaveBeenCalled();
    await press(name);
    await answer(true);
    expect(api.nodes.test.mock.calls).toEqual([how ? ['n1', how] : ['n1']]);
    expect(screen.getByText('step one')).toBeTruthy();
  });
  it('a node on this computer has no outside test', async () => {
    await panel(node({ target: 'local' }));
    expect(screen.queryByRole('button', { name: 'Test from here' })).toBeNull();
  });
  it('a node closed on chain offers no chain action', async () => {
    await panel(node(), live({ chainStatus: 'not-found' }));
    for (const name of ['Redeem now', 'Re-list', 'Test node']) expect(screen.queryByRole('button', { name })).toBeNull();
  });
});

describe('a server that needs a login', () => {
  beforeEach(() => { api.nodes.sshConnected.mockResolvedValue(false); });
  it('reconnects a sample node through the same credential-free dialog', async () => {
    const connectServer = vi.fn().mockImplementation(async (host: string) => {
      api.nodes.sshConnected.mockResolvedValue(true);
      return { host, outcome: 'reconnected', message: '', adopted: [], alreadyListed: ['alpha'], skipped: [] };
    });
    Object.assign(window.api, { simulation: { active: true, connectServer } });
    const sampleNode = node({ simulationState: 'sshLogin' });
    const refresh = useApp.getState().refreshNodes;
    useApp.setState({ nodes: [sampleNode] });
    const view = render(<SolanaNodePanel node={sampleNode} status={live({ sshDisconnected: true })} view="general" />);
    await settle();
    expect(screen.queryByLabelText('SSH private key')).toBeNull();
    await press('Connect server');
    const dialog = within(screen.getByRole('dialog', { name: 'Connect server' }));
    expect((dialog.getByLabelText('Port') as HTMLInputElement).value).toBe('2201');
    expect(dialog.queryByLabelText('Password')).toBeNull();
    fireEvent.click(dialog.getByRole('button', { name: 'Connect', exact: true }));
    await settle();
    view.rerender(<SolanaNodePanel node={{ ...sampleNode, simulationState: 'online' }} status={live()} view="general" />);
    expect(connectServer).toHaveBeenCalledWith('h1', 2201);
    expect(api.nodes.reconnect).not.toHaveBeenCalled();
    expect(refresh).toHaveBeenCalled();
    expect(dialog.getByRole('status').textContent).toBe('Access restored to alpha.');
    expect(dialog.getByRole('button', { name: 'Done' })).toBeTruthy();
  });
  it.each(['key', 'password'] as const)('reconnects with a %s', async (how) => {
    await panel();
    expect(button('Reconnect').disabled).toBe(true);
    fireEvent.change(screen.getByLabelText(how === 'key' ? 'SSH private key' : 'Password'), { target: { value: 'x' } });
    await press('Reconnect');
    expect(api.nodes.reconnect.mock.calls).toEqual([[{ host: 'h1', port: 2201, username: 'root', privateKey: how === 'key' ? 'x' : undefined, password: how === 'key' ? undefined : 'x' }]]);
    expect(toasts().at(-1)).toMatch(/^success/);
  });
  it('a reconnect that breaks off is told', async () => {
    api.nodes.reconnect.mockRejectedValue(new Error('boom'));
    await panel();
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'x' } });
    await press('Reconnect');
    told();
  });
});

describe('removal stages', () => {
  it.each(['redeem', 'stop', 'delist', 'close', 'unbonding', 'withdraw-bond', 'sweep'])('%s: shows the stage, and Retry after an error', async (removalStage) => {
    await panel(node({ removalStage, removalError: { at: '2026-12-13T10:00:00.000Z', message: 'boom' } }));
    expect(screen.getByRole('alert').textContent).toContain('boom');
    await press('Retry now');
    expect(api.nodes.retryRemoval.mock.calls).toEqual([['n1']]);
    expect(screen.queryByRole('button', { name: 'Redeem now' })).toBeNull();
  });
  it('a Retry that breaks off is told', async () => {
    api.nodes.retryRemoval.mockRejectedValue(new Error('boom'));
    await panel(node({ removalStage: 'close', removalError: { at: '2026-12-13T10:00:00.000Z', message: 'first' } }));
    await press('Retry now');
    told();
    expect(button('Retry now').disabled).toBe(false);
  });
  it('without Docker: start it, or use a server', async () => {
    await panel(node({ removalStage: 'close', removalError: { at: '2026-12-13T10:00:00.000Z', message: 'Docker is not running' } }));
    await press(/Start Docker Desktop/);
    expect(api.docker.start).toHaveBeenCalledTimes(1);
    await press(/Use a server instead/);
    expect(navigate).toHaveBeenCalledWith({ name: 'settings', section: 'servers' });
  });
  it('a Docker start that breaks off is told', async () => {
    api.docker.start.mockRejectedValue(new Error('boom'));
    await panel(node({ removalStage: 'close', removalError: { at: '2026-12-13T10:00:00.000Z', message: 'Docker is not running' } }));
    await press(/Start Docker Desktop/);
    told();
  });
  it.each([[60_000, true], [-1000, false]])('Withdraw bond, due in %i ms', async (ms, disabled) => {
    await panel(node({ removalStage: 'unbonding', unbondsAt: new Date(Date.now() + ms).toISOString() }));
    expect(button(/Withdraw bond/).disabled).toBe(disabled);
    if (disabled) return;
    await press(/Withdraw bond/);
    expect(api.nodes.withdrawBond.mock.calls).toEqual([['n1']]);
  });
  it.each([true, false])('Skip server cleanup: answer %s', async (yes) => {
    await panel(node({ removalStage: 'sweep', pendingHostCleanup: { reason: 'no answer' } }));
    await press(/Skip server cleanup/);
    expect(useApp.getState().confirmPrompt?.tone).toBe('danger');
    expect(useApp.getState().confirmPrompt?.title).toBe('Skip server cleanup?');
    expect(useApp.getState().confirmPrompt?.body).toMatch(/node files and firewall rules stay on the server/);
    await answer(yes);
    expect(api.nodes.forgetServer).toHaveBeenCalledTimes(yes ? 1 : 0);
  });
  it.each(['redeem', 'stop', 'close', 'withdraw-bond'])('%s can continue removal without the server', async (removalStage) => {
    const removalError = { at: '2026-12-13T10:00:00.000Z', message: 'does not answer over SSH' };
    api.nodes.forgetServer.mockResolvedValue({ ok: true, continues: true });
    await panel(node({ removalStage, removalError }));
    await press(/Continue without the server/);
    expect(useApp.getState().confirmPrompt?.title).toBe('Continue removal without the server?');
    expect(useApp.getState().confirmPrompt?.body).toMatch(/bond and remaining funds return.*Uncollected payments are lost/);
    await answer(true);
    expect(api.nodes.forgetServer).toHaveBeenCalledTimes(1);
    cleanup();
    await panel(node({ removalStage, removalError, serverGone: true }));
    expect(screen.queryByText(/^Continue without the server$/)).toBeNull();
  });
  it('Skipping server cleanup fails and shows the error', async () => {
    api.nodes.forgetServer.mockRejectedValue(new Error('boom'));
    await panel(node({ removalStage: 'sweep', pendingHostCleanup: { reason: 'no answer' } }));
    await press(/Skip server cleanup/);
    await answer(true);
    told();
  });
});

describe('I5: chain-call server', () => {
  const open = async () => { render(<ChainHostCard />); await settle(); };
  const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
  it.each((['Key', 'Password'] as const).flatMap((how) => ['22', '2222'].map((port) => [how, port] as const)))('connects by %s on port %s, and drops the secret', async (how, port) => {
    await open();
    await press(new RegExp(`${how}$`));
    expect(button('Connect').disabled).toBe(true);
    type('Server address', ' h1 ');
    type('SSH port', port);
    type(how === 'Key' ? 'SSH private key' : 'SSH password', 'secret');
    await press('Connect');
    expect(api.nodes.setChainHost.mock.calls).toEqual([[{ host: 'h1', port: Number(port), username: 'root', privateKey: how === 'Key' ? 'secret' : undefined, password: how === 'Key' ? undefined : 'secret' }]]);
    expect(screen.getByText('root@h1')).toBeTruthy();
    api.nodes.setChainHost.mockResolvedValue({ ok: true, label: null });
    await press('Forget');
    expect((screen.getByLabelText(how === 'Key' ? 'SSH private key' : 'SSH password') as HTMLInputElement).value).toBe('');
  });
  it.each(['refused', 'thrown'])('a bad login (%s) is told and can be corrected', async (how) => {
    if (how === 'refused') api.nodes.setChainHost.mockResolvedValue({ ok: false, error: 'boom' });
    else api.nodes.setChainHost.mockRejectedValue(new Error('boom'));
    await open();
    type('Server address', 'h1');
    type('SSH private key', 'secret');
    await press('Connect');
    told();
    expect(button('Connect').disabled).toBe(false);
  });
  it('Forget that breaks off is told', async () => {
    api.nodes.chainHost.mockResolvedValue('root@h1');
    api.nodes.setChainHost.mockRejectedValue(new Error('boom'));
    await open();
    await press('Forget');
    told();
  });
});

describe('I6: saved logins', () => {
  const logins = [{ host: 'h1', port: 22, username: 'root', method: 'key' }, { host: 'h1', port: 2222, username: 'root', method: 'password' }];
  const fleet = (size: number) => Array.from({ length: size }, (_, index) => ({ ...logins[0]!, host: `server-${index + 1}.example` }));
  it('forgets exactly the chosen one', async () => {
    api.nodes.savedLogins.mockResolvedValueOnce(logins).mockResolvedValue([logins[0]]);
    render(<SavedLoginsCard />);
    await settle();
    const heading = screen.getByRole('heading', { name: 'Saved server logins' });
    expect(within(heading).getByText('2')).toBeTruthy();
    const address = screen.getByText('root@h1:2222');
    expect(address.classList.contains('row-text')).toBe(true);
    expect(address.tabIndex).toBe(0);
    fireEvent.click(screen.getByRole('button', { name: 'Forget', description: 'root@h1:2222' }));
    await settle();
    expect(api.nodes.forgetLogin.mock.calls).toEqual([['h1', 2222]]);
    expect(screen.getAllByRole('button', { name: 'Forget' })).toHaveLength(1);
    expect(within(heading).getByText('1')).toBeTruthy();
  });
  it('pages through 24 logins and remembers the selected size', async () => {
    api.nodes.savedLogins.mockResolvedValue(fleet(24));
    const card = render(<SavedLoginsCard />);
    await screen.findByText('1–12 of 24');
    expect(button('Previous page').disabled).toBe(true);
    expect(screen.getAllByRole('listitem')).toHaveLength(12);
    expect(screen.queryByText('root@server-24.example')).toBeNull();

    fireEvent.click(button('Next page'));
    expect(screen.getByText('13–24 of 24')).toBeTruthy();
    expect(screen.getByText('root@server-24.example')).toBeTruthy();
    expect(screen.queryByText('root@server-1.example')).toBeNull();
    expect(button('Next page').disabled).toBe(true);
    fireEvent.click(button('Previous page'));
    expect(screen.getByText('root@server-1.example')).toBeTruthy();

    fireEvent.change(screen.getByRole('combobox', { name: 'Rows per page' }), { target: { value: '24' } });
    expect(screen.getAllByRole('listitem')).toHaveLength(24);
    card.unmount();
    render(<SavedLoginsCard />);
    await screen.findByText('root@server-24.example');
    expect((screen.getByRole('combobox', { name: 'Rows per page' }) as HTMLSelectElement).value).toBe('24');
  });
  it('returns to the previous page when forgetting the last login on a page', async () => {
    api.nodes.savedLogins.mockResolvedValueOnce(fleet(13)).mockResolvedValue(fleet(12));
    render(<SavedLoginsCard />);
    await screen.findByText('1–12 of 13');
    fireEvent.click(button('Next page'));
    fireEvent.click(screen.getByRole('button', { name: 'Forget', description: 'root@server-13.example' }));
    await screen.findByText('root@server-1.example');
    expect(api.nodes.forgetLogin.mock.calls).toEqual([['server-13.example', 22]]);
    expect(screen.getAllByRole('listitem')).toHaveLength(12);
    expect(button('Next page').disabled).toBe(true);
  });
  it('a refusal keeps it in the list', async () => {
    api.nodes.savedLogins.mockResolvedValue(logins);
    api.nodes.forgetLogin.mockRejectedValue(new Error('boom'));
    render(<SavedLoginsCard />);
    await settle();
    fireEvent.click(screen.getAllByRole('button', { name: 'Forget' })[0]!);
    await settle();
    told();
    expect(screen.getAllByRole('button', { name: 'Forget' })).toHaveLength(2);
  });
  it('a list that cannot be read is not shown as "No saved logins"', async () => {
    api.nodes.savedLogins.mockRejectedValue(new Error('boom'));
    render(<SavedLoginsCard />);
    await settle();
    expect(screen.queryByText('No saved logins.')).toBeNull();
  });
});

describe('H4: wallet activity', () => {
  const event = (i: number, over = {}) => ({ id: `e${i}`, kind: 'withdraw-sent', title: `Event ${i}`, timestamp: new Date(1.79e12 - i * 1000).toISOString(), amountDVPN: -1.5, txHash: `sig${i}aaaaaaaaaaaa`, relatedNodeId: i % 2 ? 'n1' : 'n2', ...over });
  const rows = () => within(screen.getByRole('table')).getAllByRole('row').slice(1);
  it.each([undefined, 'n1'])('keeps the wallet history headers when empty (node %s)', async (nodeId) => {
    api.events.list.mockResolvedValue([]);
    render(<WalletHistory nodeId={nodeId} />);
    const table = within(screen.getByRole('table', { name: 'Wallet activity' }));
    expect(table.getByText('Loading activity')).toBeTruthy();
    expect((await table.findByText('No wallet activity recorded yet.')).closest('td')?.colSpan).toBe(4);
    expect(table.getAllByRole('columnheader').map((cell) => cell.textContent)).toEqual(['Activity', 'Date & time', 'Amount', 'Transaction']);
    expect(screen.getByText('0 events')).toBeTruthy();
    const pages = within(screen.getByRole('navigation', { name: 'Wallet activity pages' }));
    expect(pages.getByText('No results')).toBeTruthy();
    expect(pages.getByRole('group', { name: 'Rows per page' })).toBeTruthy();
    expect((pages.getByRole('button', { name: 'Previous page' }) as HTMLButtonElement).disabled).toBe(true);
    expect((pages.getByRole('button', { name: 'Next page' }) as HTMLButtonElement).disabled).toBe(true);
  });
  it.each([10, 25, 50, 100])('%i a page: every event exactly once', async (size) => {
    api.events.list.mockResolvedValue(Array.from({ length: 103 }, (_, i) => event(i)));
    render(<WalletHistory />);
    await settle();
    fireEvent.click(button(String(size)));
    const seen: string[] = [];
    for (;;) {
      seen.push(...within(screen.getByRole('table')).getAllByRole('heading').map((x) => x.textContent ?? ''));
      if (button('Next page').disabled) break;
      fireEvent.click(button('Next page'));
    }
    expect(seen).toEqual(Array.from({ length: 103 }, (_, i) => `Event ${i}`));
  });
  it.each([['sent', {}, '-1.50', true], ['received', { kind: 'funds-swept', amountDVPN: 2 }, '+2.00', true], ['tiny', { amountDVPN: 0.000001, kind: 'bond-withdrawn' }, '+0.000001', true], ['failed', { kind: 'withdraw-failed', txHash: undefined }, 'Failed', false]] as const)('%s', async (_what, over, shows, link) => {
    api.events.list.mockResolvedValue([event(1, over)]);
    render(<WalletHistory />);
    await settle();
    expect(rows()[0]!.textContent).toContain(shows);
    expect(screen.queryByRole('link')?.getAttribute('href') ?? null).toBe(link ? 'https://explorer.solana.com/tx/sig1aaaaaaaaaaaa?cluster=devnet' : null);
  });
  it('one node only, and other kinds are left out', async () => {
    api.events.list.mockResolvedValue([event(1), event(2), event(3, { kind: 'node-online' })]);
    render(<WalletHistory nodeId="n1" />);
    await settle();
    expect(rows()).toHaveLength(1);
  });
  it('a failed read is told, and Retry reads again', async () => {
    api.events.list.mockRejectedValueOnce(new Error('boom')).mockResolvedValue([event(1)]);
    render(<WalletHistory />);
    await settle();
    expect(screen.queryByText(/No wallet activity/)).toBeNull();
    await press('Retry');
    expect(rows()).toHaveLength(1);
  });
});

describe('J: Docker', () => {
  const open = async (o: unknown = overview()) => { api.docker.overview.mockResolvedValue(o); render(<ManageDocker />); await settle(); };
  it.each([
    ['Exited (0) 40 hours ago', 'Stopped', '40h ago'],
    ['Exited (137) About an hour ago', 'Stopped with errors', '1h ago'],
    ['Exited (0) Less than a second ago', 'Stopped', 'just now'],
    ['Exited (0)', 'Stopped', ''],
  ])('summarizes the container status %s and keeps the full reading on hover', async (status, label, age) => {
    await open(overview({ sentinelContainers: [{ ...overview().sentinelContainers[0], state: 'exited', status }] }));
    const table = within(screen.getByRole('table', { name: 'Node containers' }));
    const cell = table.getByTitle(status);
    expect(within(cell).getByText(label)).toBeTruthy();
    expect(cell.querySelector('small')?.textContent ?? '').toBe(age);
  });

  it('shows only storage sizes and clears reclaimable details when storage is unavailable', async () => {
    await open();
    const storage = () => within(screen.getByRole('region', { name: 'Docker storage' }));
    const values = () => storage().getAllByRole('definition').map(value => value.textContent);
    expect(values()).toEqual(['5.00 MB', '—', '—', '—']);
    expect(storage().getByTitle('Reclaimable 0 B').textContent).toBe('5.00 MB');

    api.docker.diskSpace.mockRejectedValue(new Error('Storage unavailable'));
    await press('Refresh');
    expect(storage().getByRole('status').textContent).toBe('Not available');
    expect(values()).toEqual(['—', '—', '—', '—']);
    expect(storage().queryByTitle(/Reclaimable/)).toBeNull();
  });

  it.each([[8, '8 cores'], [1, '1 core'], [undefined, '—']])('shows a compact engine summary for %s CPU cores', async (ncpu, cpu) => {
    await open(overview({ totalMemoryMb: 7987, ncpu }));
    const summary = within(screen.getByRole('heading', { name: 'Docker is running' }).closest('section')!);
    expect(summary.getAllByRole('term').map(label => label.textContent)).toEqual([
      'Nodes running', 'Containers running', 'Engine memory', 'Engine CPU',
    ]);
    expect(summary.getAllByRole('definition').map(value => value.textContent)).toEqual(['1', '1', '7.80 GiB', cpu]); // 7987 MiB, in 1024s as on System
    expect(summary.queryByText(/Engine 28|of 1 on this computer|of 1 in Docker|Logical cores/i)).toBeNull();
  });

  it('paginates each inventory independently and clamps the page after a refresh', async () => {
    const sentinelContainers = Array.from({ length: 13 }, (_, i) => ({
      ...overview().sentinelContainers[0]!, id: `c${i}`, name: `node-${i}`, createdUnix: i,
      publishedPorts: ['20010/udp', '443 → 4443/tcp'],
    }));
    const sentinelImages = Array.from({ length: 12 }, (_, i) => ({
      id: `i${i}`, tag: `node-manager/dvpnd:tag-${i}`, sizeBytes: 123, containerCount: 0, createdUnix: i,
    }));
    await open(overview({ sentinelContainers, sentinelImages }));
    const containers = within(screen.getByRole('table', { name: 'Node containers' }));
    const images = within(screen.getByRole('table', { name: 'Node images' }));
    const containerPages = within(screen.getByRole('navigation', { name: 'Node containers' }));
    const imagePages = within(screen.getByRole('navigation', { name: 'Node images' }));
    expect(containers.getAllByRole('columnheader').map(cell => cell.textContent)).toEqual(['Container', 'Status', 'Published ports']);
    expect(images.getAllByRole('columnheader').map(cell => cell.textContent)).toEqual(['Tag', 'Containers', 'Size']);
    expect(containers.getAllByRole('rowheader')).toHaveLength(10);
    expect(containers.getAllByRole('rowheader')[0]?.textContent).toContain('node-12');
    const portLists = containers.getAllByRole('list');
    expect(portLists).toHaveLength(10);
    for (const ports of portLists) {
      expect(within(ports).getAllByRole('listitem').map(port => port.textContent)).toEqual(['20010/udp', '443 → 4443/tcp']);
    }
    expect(images.getAllByRole('rowheader')).toHaveLength(10);

    fireEvent.click(containerPages.getByRole('button', { name: 'Next page' }));
    expect(within(screen.getByRole('table', { name: 'Node containers' })).getAllByRole('rowheader')).toHaveLength(3);
    expect(containerPages.getByText('Page 2 of 2')).toBeTruthy();
    fireEvent.change(imagePages.getByRole('combobox', { name: 'Rows per page' }), { target: { value: '25' } });
    expect(within(screen.getByRole('table', { name: 'Node images' })).getAllByRole('rowheader')).toHaveLength(12);
    expect(window.localStorage.getItem('docker-images-page-size')).toBe('25');
    expect(containerPages.getByText('Page 2 of 2')).toBeTruthy();

    api.docker.overview.mockResolvedValue(overview({ sentinelContainers: sentinelContainers.slice(0, 1), sentinelImages }));
    await press('Refresh');
    expect(within(screen.getByRole('table', { name: 'Node containers' })).getAllByRole('rowheader')).toHaveLength(1);
    expect(containerPages.getByText('Page 1 of 1')).toBeTruthy();
    expect((containerPages.getByRole('button', { name: 'Next page' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('keeps inventory headers and an empty state for an empty Docker engine', async () => {
    await open(overview({ sentinelContainers: [] }));
    for (const name of ['Node containers', 'Node images']) {
      const table = within(screen.getByRole('table', { name }));
      expect(table.getAllByRole('columnheader')).toHaveLength(3);
      expect(table.getByRole('cell', { name: /^No node/ })).toBeTruthy();
      const pages = within(screen.getByRole('navigation', { name }));
      expect(pages.getByRole('combobox', { name: 'Rows per page' })).toBeTruthy();
      expect((pages.getByRole('button', { name: 'Next page' }) as HTMLButtonElement).disabled).toBe(true);
    }
  });

  const acts = [[/Force-quit/, 'forceQuit'], [/^.*Stop all/, 'stopAllSentinel'], [/Clean up/, 'prune']] as const;
  it.each(acts.flatMap(([name, call]) => (['no', 'yes', 'fails'] as const).map((how) => [call, how, name] as const)))('%s: %s', async (call, how, name) => {
    if (how === 'fails') api.docker[call].mockRejectedValue(new Error('boom'));
    await open();
    await press(name);
    await answer(how !== 'no');
    expect(api.docker[call]).toHaveBeenCalledTimes(how === 'no' ? 0 : 1);
    if (how === 'fails') told();
    if (how === 'yes') expect(toasts().at(-1)).toMatch(/^success/);
  });
  it('offers Force-quit directly when Docker Desktop is offline and asks before calling it', async () => {
    await open(off({ reason: 'desktop-not-running' }));
    await press('Force-quit Docker');
    expect(useApp.getState().confirmPrompt?.title).toBe('Force-quit Docker Desktop?');
    expect(api.docker.forceQuit).not.toHaveBeenCalled();
    await answer(false);
    expect(api.docker.forceQuit).not.toHaveBeenCalled();
  });
  it('hides Force-quit when Docker Desktop is absent', async () => {
    await open(overview({ desktop: { installed: false, startable: false } }));
    expect(screen.queryByRole('button', { name: 'Force-quit Docker' })).toBeNull();
  });
  it('partly failed: told as a warning', async () => {
    api.docker.stopAllSentinel.mockResolvedValue({ stopped: 1, failed: 2 });
    await open();
    await press(/Stop all/);
    await answer(true);
    expect(toasts().at(-1)).toMatch(/^warn .*2 failed/);
  });
  it.each(['refused', 'thrown'])('Docker settings do not open (%s): told', async (how) => {
    if (how === 'refused') api.docker.openSettings.mockResolvedValue({ ok: false, error: 'boom' });
    else api.docker.openSettings.mockRejectedValue(new Error('boom'));
    await open();
    await press(/Docker Desktop|Change|settings/i);
    expect(unhandled).not.toHaveBeenCalled();
    expect(toasts().at(-1)).toMatch(/boom/);
  });
  it.each([
    ['missing', { reason: 'desktop-not-installed', desktop: { installed: false } }, 'link', /Install Docker Desktop/],
    ['stopped', { reason: 'desktop-not-running' }, 'button', /Start Docker Desktop/],
    ['no permission', { error: 'EACCES' }, 'button', /Check again/],
    ['hanging', { error: 'timed out' }, 'button', /Check again/],
    ['something else', { error: 'strange' }, 'button', /Check again/],
  ] as const)('Docker %s: the right way out', async (_what, over, role, name) => {
    await open(off(over));
    expect(screen.getByRole(role, { name })).toBeTruthy();
  });
  it('a wrong socket leads to Settings', async () => {
    useApp.setState({ settings: { dockerSocket: '/bad.sock' } as never });
    await open(off({ error: 'ENOENT' }));
    await press(/Open Settings/);
    expect(navigate).toHaveBeenCalledWith({ name: 'settings' });
  });
  it('start fails, then works', async () => {
    api.docker.start.mockResolvedValueOnce({ started: false, error: 'boom' });
    await open(off({ reason: 'desktop-not-running' }));
    await press(/Start Docker Desktop/);
    expect(button('Technical details').getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('region', { name: 'Technical details' })).toBeNull();
    await press('Technical details');
    expect(button('Technical details').getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByRole('region', { name: 'Technical details' }).textContent).toBe('boom');
    await press('Technical details');
    expect(screen.queryByRole('region', { name: 'Technical details' })).toBeNull();
    await press(/Try again/);
    expect(button(/Starting/).disabled).toBe(true);
    api.docker.overview.mockResolvedValue(overview());
    await press(/Refresh/);
    expect(screen.getByText('Docker is running')).toBeTruthy();
  });
  const signedInWallet = { address: 'test-wallet', balanceDVPN: 0, createdAt: null, hasMnemonic: false };
  it('shows a local zero only after a successful read for the signed-in wallet', async () => {
    await open(off({ reason: 'desktop-not-running' }));
    const title = () => screen.queryByRole('heading', { name: /Local nodes/ });
    expect(title()).toBeNull();
    act(() => useApp.setState({ wallet: signedInWallet, nodesRead: false }));
    expect(title()).toBeNull();
    act(() => useApp.setState({ nodesRead: true, nodesReadFailed: true }));
    expect(title()).toBeNull();
    act(() => useApp.setState({ nodesReadFailed: false }));
    expect(screen.getByText('This wallet has no local nodes.')).toBeTruthy();
    act(() => useApp.setState({ wallet: null }));
    expect(title()).toBeNull();
  });
  it('opens the node and the node list', async () => {
    useApp.setState({ wallet: signedInWallet, nodesRead: true, nodes: [node({ target: 'local' })] });
    await open(off({ reason: 'desktop-not-running' }));
    await press(/alpha/);
    expect(navigate).toHaveBeenLastCalledWith({ name: 'node-details', id: 'n1' });
    await press(/My Nodes/);
    expect(navigate).toHaveBeenLastCalledWith({ name: 'nodes' });
  });
});

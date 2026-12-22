import de from '../../src/renderer/src/i18n/locales/de.json';
import { createTranslator } from '../../src/renderer/src/i18n/translate';
import { plainError } from '../../src/main/services/ssh-failure';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Sidebar } from '../../src/renderer/src/components/Sidebar';
import { Network } from '../../src/renderer/src/screens/Network';
import { useApp } from '../../src/renderer/src/store/app';
import { useNetwork } from '../../src/renderer/src/store/network';

// The Network page and its sign in the sidebar, on every verdict.

const facts = { checkedAt: '', online: true, dns: ['1.1.1.1'], route: [], ownRoute: [], publicIp: '203.0.113.9', localIp: '192.168.1.5', missing: [] };
const net = { status: vi.fn(), checkPort: vi.fn(), checkNode: vi.fn(), openPorts: vi.fn() };
const relay = { status: vi.fn(), recheck: vi.fn(), repair: vi.fn(), remove: vi.fn(), checkServer: vi.fn(), onProgress: () => () => undefined };
const real = useApp.getState();
const verdict = (code: string) => ({ facts, verdict: { code, sure: true, title: `title ${code}`, body: 'body' } });
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 10)); });

beforeEach(() => {
  for (const f of [net.status, net.checkPort, net.checkNode, net.openPorts, relay.status, relay.recheck, relay.repair, relay.remove, relay.checkServer]) f.mockReset();
  relay.status.mockResolvedValue({ relay: null, state: 'none', nodeIds: [], otherNodes: 0 });
  (globalThis as unknown as { window: { api: unknown } }).window.api = { platform: 'win32', network: net, relay, nodes: { savedLogins: async () => [{ host: '203.0.113.7', port: 22, username: 'root' }] } };
  useNetwork.setState({ status: null, relay: null });
  useApp.setState({ ...real, pushToast: vi.fn(), navigate: vi.fn(), nodes: [], nodesRead: true, wallet: { address: 'w' } as never }, true);
});
afterEach(cleanup);

const sign = () => screen.queryByRole('img', { name: 'Users cannot reach this computer' });

describe('the sidebar', () => {
  it('has Network right below Manage Docker, and System above On-Chain Specs', async () => {
    net.status.mockResolvedValue(verdict('ports'));
    render(<Sidebar />);
    await settle();
    const names = screen.getAllByRole('button').map((b) => b.textContent ?? '');
    expect(names.findIndex((n) => /Network$/.test(n))).toBe(names.findIndex((n) => /Manage Docker$/.test(n)) + 1);
    expect(names.findIndex((n) => /On-Chain Specs$/.test(n))).toBe(names.findIndex((n) => /System$/.test(n)) + 1);
  });

  it.each([['carrier', true], ['ports', false], ['unknown', false], ['reachable', false], ['two-routers', false], ['offline', false]])('%s: red triangle %s', async (code, shown) => {
    net.status.mockResolvedValue(verdict(code));
    render(<Sidebar />);
    await settle();
    expect(!!sign()).toBe(shown);
    if (shown) expect(sign()!.textContent).toBe('warning');
  });

  it('shows no sign while a relay carries the nodes, and shows it when the relay is down', async () => {
    net.status.mockResolvedValue(verdict('carrier'));
    relay.status.mockResolvedValue({ relay: {}, state: 'working', nodeIds: [], otherNodes: 0 });
    render(<Sidebar />);
    await settle();
    expect(sign()).toBeNull();
    act(() => useNetwork.setState({ relay: { relay: null, state: 'no-tunnel', nodeIds: [], otherNodes: 0 } }));
    expect(sign()).toBeTruthy();
  });
});

describe('at the start of the app', () => {
  it.each([['carrier', 'local', true, 1], ['ports', 'local', false, 0], ['carrier', 'remote', false, 0], ['carrier', 'local', false, 0]])('%s with a %s node, users blocked %s: %i message', async (code, target, usersBlocked, times) => {
    const pushToast = vi.fn();
    useApp.setState({ pushToast, nodes: [{ id: 'a', target, status: 'online' }] as never, liveStatuses: { a: { usersBlocked } } as never });
    net.status.mockResolvedValue(verdict(code));
    render(<Sidebar />);
    await settle();
    act(() => useNetwork.setState({ status: null }));
    act(() => useNetwork.setState({ status: verdict(code) as never }));
    expect(pushToast).toHaveBeenCalledTimes(times);
  });
});

describe('the sidebar and the node checks', () => {
  it('follows a relay that goes and comes back, without opening the Network page', async () => {
    net.status.mockResolvedValue(verdict('carrier'));
    const is = (state: string) => relay.status.mockResolvedValue({ relay: {}, state, nodeIds: ['a'], otherNodes: 0 });
    is('working');
    render(<Sidebar />);
    await settle();
    expect(sign()).toBeNull();
    is('no-tunnel');
    act(() => useApp.setState({ liveStatuses: { a: { relayDown: true } } as never }));
    await settle();
    expect(sign()).toBeTruthy();
    is('working');
    act(() => useApp.setState({ liveStatuses: { a: {} } as never }));
    await settle();
    expect(sign()).toBeNull();
  });
});

describe('the Network page', () => {
  it('switches the whole page to a reachable example and restores the live view', async () => {
    net.status.mockResolvedValue(verdict('carrier'));
    useApp.setState({ nodes: [{ id: 'lab', moniker: 'office-node', target: 'local', port: 21000 }] as never });
    render(<Network />);
    await settle();
    const ports = within(screen.getByRole('region', { name: 'Node ports' }));
    fireEvent.change(ports.getByRole('searchbox'), { target: { value: 'office' } });
    fireEvent.click(screen.getByRole('button', { name: 'Preview reachable connection' }));
    const heading = screen.getByRole('heading', { name: 'Public port reachable' });
    const banner = within(heading.closest('section')!);
    expect(banner.getByText('203.0.113.42')).toBeTruthy();
    expect(banner.getByText('TCP 20000')).toBeTruthy();
    expect(screen.queryByText('Incoming stops here')).toBeNull();
    expect(screen.getByText('Example ISP')).toBeTruthy();
    expect(screen.getByText(/^A relay is optional here/)).toBeTruthy();
    expect(ports.getAllByText('Port open')).toHaveLength(2);
    expect(ports.queryByText('office-node')).toBeNull();
    expect(ports.getAllByRole('button', { name: 'Test public port' }).every(b => (b as HTMLButtonElement).disabled)).toBe(true);
    expect(screen.getByRole('button', { name: 'Set up a relay' })).toHaveProperty('disabled', true);
    expect(useNetwork.getState().status?.verdict.code).toBe('carrier');
    fireEvent.click(screen.getByRole('button', { name: 'Exit preview' }));
    expect(screen.getByRole('heading', { name: 'title carrier' })).toBeTruthy();
    expect(screen.getByText('Incoming stops here')).toBeTruthy();
    expect(ports.getByRole('searchbox')).toHaveProperty('value', 'office');
    expect(ports.getByText('office-node')).toBeTruthy();
    expect(ports.queryByText('Port open')).toBeNull();
    expect(net.checkNode).not.toHaveBeenCalled();
  });

  it('shows the verdict first and fills the details in after it', async () => {
    let full: (v: unknown) => void = () => undefined;
    net.status.mockImplementation((_fresh: boolean, all?: boolean) => (all ? new Promise((r) => { full = r; }) : Promise.resolve(verdict('ports'))));
    render(<Network />);
    await settle();
    expect(screen.getByText('title ports')).toBeTruthy();
    expect(screen.getAllByText('Reading').length).toBeGreaterThan(3);
    await act(async () => full({ ...verdict('ports'), facts: { ...facts, details: { udp: 'same', docker: true, ipv6Works: false, firewall: { name: 'ufw', on: true } } } }));
    await settle();
    expect(screen.getByText('ufw, on')).toBeTruthy();
    expect(screen.queryAllByText('Reading')).toHaveLength(0);
  });

  it('lists nodes on servers apart, and says what a closed one needs', async () => {
    net.status.mockResolvedValue(verdict('ports'));
    net.checkNode.mockResolvedValue({ host: '198.51.101.7', port: 41000, state: 'closed', from: [], tried: ['Tokyo, JP'], at: '' });
    useApp.setState({ nodes: [{ id: 'a', moniker: 'here', target: 'local', port: 20000 }, { id: 'b', moniker: 'far', target: 'remote', host: '198.51.101.7', port: 41000 }] as never });
    render(<Network />);
    await settle();
    expect(screen.getByText('Servers')).toBeTruthy();
    const row = within(screen.getByText('far').closest('li')!);
    fireEvent.click(row.getByRole('button', { name: 'Test public port' }));
    await settle();
    expect(net.checkNode).toHaveBeenCalledWith('b');
    expect(row.getByText('Port unreachable')).toBeTruthy();
    expect(row.getByText(/Allow TCP and UDP ports 41000-41004/)).toBeTruthy();
  });

  it('keeps the node ports and page size visible when network status cannot be read', async () => {
    net.status.mockRejectedValue(new Error('Public address unavailable'));
    useApp.setState({ nodesRead: false, nodesReadFailed: true });
    render(<Network />);
    await screen.findByText('The network could not be read');
    const ports = within(screen.getByRole('region', { name: 'Node ports' }));
    expect(ports.getByText('The node list could not be read')).toBeTruthy();
    expect(ports.getByRole('combobox', { name: 'Rows per page' })).toBeTruthy();
    expect(ports.getByRole('button', { name: 'Next page' })).toHaveProperty('disabled', true);
  });

  it('pages through 15 nodes, including port 65535, and keeps each check on its own row', async () => {
    net.status.mockResolvedValue(verdict('ports'));
    net.checkNode.mockResolvedValue({ host: '203.0.113.15', port: 65531, state: 'closed', from: [], tried: ['Tokyo, JP'], at: '' });
    const nodes = Array.from({ length: 15 }, (_, index) => ({
      id: `node-${index + 1}`, moniker: `Node ${index + 1}`, target: index < 3 ? 'local' : 'remote',
      host: `203.0.113.${index + 1}`, port: index === 14 ? 65531 : 20000 + index * 10,
    }));
    useApp.setState({ nodes: nodes as never });
    render(<Network />);
    const card = within(await screen.findByRole('region', { name: 'Node ports' }));
    const visibleNodes = () => card.getAllByRole('listitem').map((row) => within(row).getByText(/^Node \d+$/).textContent);
    const next = card.getByRole('button', { name: 'Next page' });
    const previous = card.getByRole('button', { name: 'Previous page' });

    expect(visibleNodes()).toEqual(['Node 1', 'Node 2', 'Node 3', 'Node 4', 'Node 5']);
    expect(previous).toHaveProperty('disabled', true);
    fireEvent.click(next);
    expect(visibleNodes()).toEqual(['Node 6', 'Node 7', 'Node 8', 'Node 9', 'Node 10']);
    fireEvent.click(next);
    expect(visibleNodes()).toEqual(['Node 11', 'Node 12', 'Node 13', 'Node 14', 'Node 15']);
    expect(next).toHaveProperty('disabled', true);

    const lastNode = () => within(card.getByText('Node 15').closest('li')!);
    expect(lastNode().getByText(/65531-65535/)).toBeTruthy();
    fireEvent.click(lastNode().getByRole('button', { name: 'Test public port' }));
    expect(await lastNode().findByText('Port unreachable')).toBeTruthy();
    expect(net.checkNode.mock.calls).toEqual([['node-15']]);
    fireEvent.click(previous);
    expect(card.queryByText('Port unreachable')).toBeNull();
    fireEvent.click(next);
    expect(lastNode().getByText('Port unreachable')).toBeTruthy();

    const search = card.getByRole('searchbox', { name: 'Search nodes' });
    for (const query of ['NODE 15', '203.0.113.15', '65533']) {
      fireEvent.change(search, { target: { value: query } });
      expect(visibleNodes()).toEqual(['Node 15']);
      expect(lastNode().getByText('Port unreachable')).toBeTruthy();
    }
    fireEvent.change(search, { target: { value: 'missing' } });
    expect(card.getByRole('status').textContent).toBe('No nodes match.');
    expect(card.queryByRole('listitem')).toBeNull();
    fireEvent.change(search, { target: { value: '' } });
    expect(visibleNodes()).toEqual(['Node 1', 'Node 2', 'Node 3', 'Node 4', 'Node 5']);

    act(() => useApp.setState({ nodes: nodes.slice(0, 5) as never }));
    expect(visibleNodes()).toEqual(['Node 1', 'Node 2', 'Node 3', 'Node 4', 'Node 5']);
    expect(card.getByRole('button', { name: 'Next page' })).toHaveProperty('disabled', true);
    const size = card.getByRole('combobox', { name: 'Rows per page' });
    expect(size).toHaveProperty('value', '5');
    fireEvent.change(size, { target: { value: '10' } });
    act(() => useApp.setState({ nodes: nodes as never }));
    expect(visibleNodes()).toHaveLength(10);
    fireEvent.click(next);
    expect(visibleNodes()).toHaveLength(5);
    fireEvent.change(size, { target: { value: '5' } });
    expect(visibleNodes()[0]).toBe('Node 1');
    expect(screen.getByRole('heading', { name: 'How the relay works', level: 3 }).closest('details')).toBeNull();
  });

  it('shows an inconclusive port test with the reason', async () => {
    net.status.mockResolvedValue(verdict('ports'));
    net.checkPort.mockResolvedValue({ host: '', port: 20000, state: 'unknown', from: [], tried: ['Tokyo, JP'], error: 'Nobody got through, but no node answers.', at: '' });
    render(<Network />);
    await settle();
    const ports = screen.getByRole('region', { name: 'Node ports' });
    fireEvent.click(within(ports).getByRole('button', { name: 'Test public port' }));
    await settle();
    const details = screen.getByRole('region', { name: 'Connection' });
    expect(within(details).getByRole('region', { name: 'Way to the internet' })).toBeTruthy();
    expect(details.compareDocumentPosition(ports) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(ports).getByText('0')).toBeTruthy();
    expect(within(ports).getByText('No nodes yet.')).toBeTruthy();
    expect(within(ports).getByText('Inconclusive')).toBeTruthy();
    expect(screen.getByText(/no node answers/)).toBeTruthy();
  });

  it('a node whose relay is down is not shown as carried by it', async () => {
    net.status.mockResolvedValue(verdict('carrier'));
    const node = { id: 'a', moniker: 'here', target: 'local', port: 20000, remoteUrl: '203.0.113.7' };
    useApp.setState({ nodes: [node] as never });
    const on = { relay: { publicIp: '203.0.113.7', ranges: [{ first: 20000, last: 20100 }] }, nodeIds: ['a'], otherNodes: 0 };
    relay.status.mockResolvedValue({ ...on, state: 'working' });
    render(<Network />);
    await settle();
    expect(screen.getByText('Through the relay')).toBeTruthy();
    act(() => useNetwork.setState({ relay: { ...on, state: 'no-tunnel' } as never }));
    expect(screen.queryByText('Through the relay')).toBeNull();
    expect(screen.getByText('Relay not connected')).toBeTruthy();
  });

  it('says so when the reading fails', async () => {
    net.status.mockRejectedValue(new Error('disk'));
    render(<Network />);
    await settle();
    expect(screen.getByText('disk')).toBeTruthy();
  });
});

describe('a relay that fails', () => {
  const info = { publicIp: '203.0.113.7', host: '203.0.113.7', sshPort: 22, username: 'root', ranges: [{ first: 20000, last: 20100 }], setupAt: '' };
  const on = { relay: info, state: 'working', nodeIds: ['a'], otherNodes: 0 };
  const open = { ok: true, tunnel: true, tcpBlocked: [], udpBlocked: [] };
  const toasts = () => (useApp.getState().pushToast as ReturnType<typeof vi.fn>).mock.calls.map(([x]) => x as { tone: string; body?: string });
  const firewallBox = () => screen.queryByText(/firewall of your server provider/);
  const inCard = async (name: string) => {
    fireEvent.click(within(screen.getByRole('region', { name: 'Relay' })).getByRole('button', { name }));
    await settle();
  };
  const inWindow = (name: string) => within(screen.getByRole('dialog')).getByRole('button', { name });

  beforeEach(() => {
    net.status.mockResolvedValue(verdict('carrier'));
    relay.status.mockResolvedValue(on);
    relay.checkServer.mockResolvedValue({ ok: true, checks: [] });
  });

  it('offers no new relay while the status is not read yet', async () => {
    useApp.setState({ relay: null } as never);
    relay.status.mockReturnValue(new Promise(() => undefined));
    render(<Network />);
    await settle();
    const card = within(screen.getByRole('region', { name: 'Relay' }));
    expect(card.getByText('Checking')).toBeTruthy();
    expect(card.queryByRole('button', { name: 'Set up a relay' })).toBeNull();
  });

  it('says a refused login in one language', () => {
    const text = createTranslator(de)(plainError(new Error('All configured authentication methods failed')));
    expect(text).toMatch(/^Der Server hat .* nicht akzeptiert/);
  });

  it('scrolls to the error of a login', async () => {
    const scrolled: string[] = [];
    Element.prototype.scrollIntoView = function () { scrolled.push(this.textContent ?? ''); };
    relay.checkServer.mockRejectedValue(new Error('Wrong login'));
    render(<Network />);
    await settle();
    await inCard('Repair');
    fireEvent.click(inWindow('Check the server'));
    await settle();
    expect(scrolled).toContain('Wrong login');
  });

  const repair = async (result: unknown) => {
    relay.repair.mockResolvedValue(result);
    render(<Network />);
    await settle();
    await inCard('Repair');
    fireEvent.click(inWindow('Check the server'));
    await settle();
    fireEvent.click(inWindow('Repair'));
    await settle();
  };

  it('says the reason when no port is blocked', async () => {
    await repair({ ok: false, relay: info, ports: open, error: 'The relay is up, but node "n" does not answer through it. Press Repair, or restart the node.' });
    expect(screen.getByRole('alert').textContent).toContain('node "n" does not answer');
    expect(firewallBox()).toBeNull();
  });

  it('says the reason when there is no port check at all, and offers Repair', async () => {
    await repair({ ok: false, relay: info, error: 'The relay on the server is not running. Press Repair to set it up again.' });
    expect(screen.getByRole('alert').textContent).toContain('not running');
    expect(firewallBox()).toBeNull();
    expect(inWindow('Repair')).toHaveProperty('disabled', false);
  });

  it.each([
    ['a port', { ...open, ok: false, udpBlocked: [20000] }],
    ['the tunnel', { ok: false, tunnel: false, tcpBlocked: [], udpBlocked: [51820] }],
  ])('shows the firewall box when %s is blocked', async (_what, ports) => {
    await repair({ ok: false, relay: info, ports, error: 'closed' });
    expect(firewallBox()).toBeTruthy();
    expect(inWindow('Check again')).toBeTruthy();
  });

  it('asks for the login only when it is missing', async () => {
    render(<Network />);
    await settle();
    relay.recheck.mockRejectedValue(new Error('The relay setup is still running. Wait for it to finish.'));
    await inCard('Check');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(toasts().at(-1)?.body).toContain('still running');
    relay.recheck.mockRejectedValue(new Error('Enter the login of the relay server 203.0.113.7 again: it is not saved on this computer.'));
    await inCard('Check');
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('offers to remove it only here when the server is the obstacle, and not otherwise', async () => {
    useApp.setState({ confirm: vi.fn(async () => true) });
    render(<Network />);
    await settle();
    relay.remove.mockResolvedValue({ ok: false, moved: 0, serverCleaned: false, error: 'Docker is not running. Start Docker, then remove the relay again.' });
    await inCard('Remove');
    expect(relay.remove.mock.calls).toEqual([[{ forgetServer: false }]]);
    expect(toasts().at(-1)?.body).toContain('Docker is not running');

    relay.remove.mockReset();
    relay.remove.mockResolvedValueOnce({ ok: false, moved: 0, serverCleaned: false, serverFailed: true, error: 'no answer' })
      .mockResolvedValueOnce({ ok: true, moved: 0, serverCleaned: false, error: 'Not every node has its address back. "n": busy' });
    await inCard('Remove');
    expect(relay.remove.mock.calls).toEqual([[{ forgetServer: false }], [{ forgetServer: true }]]);
    // It ended, but a node kept the old address: that must not look like plain success.
    expect(toasts().at(-1)).toMatchObject({ tone: 'warn', body: 'Not every node has its address back. "n": busy' });
  });

  it('takes the server over from another computer only after the warning, also in a repair', async () => {
    relay.checkServer.mockResolvedValue({ ok: true, checks: [], otherRelay: true });
    await repair({ ok: true, relay: info, ports: open });
    expect(relay.repair.mock.calls[0][1]).toEqual({ replace: true });
    cleanup();
    relay.repair.mockClear();
    relay.checkServer.mockResolvedValue({ ok: true, checks: [], otherRelay: false });
    await repair({ ok: true, relay: info, ports: open });
    expect(relay.repair.mock.calls[0][1]?.replace).toBeFalsy();
  });

  it('says that the saved settings are damaged, with the way into a new setup', async () => {
    relay.status.mockResolvedValue({ relay: null, state: 'damaged', nodeIds: [], otherNodes: 0 });
    render(<Network />);
    await settle();
    expect(screen.getByText('Settings damaged')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toContain('Set up the relay again with the same server');
    fireEvent.click(within(screen.getByRole('region', { name: 'Relay' })).getByRole('button', { name: 'Set up a relay' }));
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('tells a closed port apart from a lost connection', async () => {
    useApp.setState({ nodes: [{ id: 'a', moniker: 'here', target: 'local', port: 20000, remoteUrl: '203.0.113.7' }] as never });
    relay.status.mockResolvedValue({ ...on, state: 'ports-closed' });
    render(<Network />);
    await settle();
    expect(screen.getByText('Ports closed')).toBeTruthy();
    expect(screen.getByText('Relay ports closed')).toBeTruthy();
    expect(screen.queryByText('Not connected')).toBeNull();
  });
});

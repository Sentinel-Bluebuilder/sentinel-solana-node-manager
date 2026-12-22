import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DeployedNode, NodeLiveStatus } from '../../src/shared/types';
import type { NetworkFacts, NodeNetwork, OutsideCheck, RelayStatus } from '../../src/shared/network';
import { NodeNetworkPanel } from '../../src/renderer/src/components/NodeNetworkPanel';
import { useApp } from '../../src/renderer/src/store/app';
import { useNetwork } from '../../src/renderer/src/store/network';

const IP = '203.0.113.9';
const facts = (over: Partial<NetworkFacts> = {}): NetworkFacts => ({
  checkedAt: '', online: true, localIp: '10.0.0.2', gateway: '10.0.0.1', publicIp: IP, provider: 'Example Cloud', asn: 64500, city: 'Frankfurt', country: 'DE', latencyMs: 2,
  adapter: { name: 'ens4', kind: 'other', mtu: 1460 }, dns: ['10.0.0.3'], route: [], ownRoute: [], missing: [],
  details: { docker: true, udp: 'same', ipv6Works: false, firewall: { name: 'UFW', on: true } }, ...over,
});
const server = (over: Partial<NodeNetwork> = {}): NodeNetwork => ({ place: 'server', address: IP, code: 'unknown', facts: facts(), ...over });
const answer = (over: Partial<OutsideCheck> = {}): OutsideCheck => ({ host: IP, port: 20000, state: 'open', from: ['Frankfurt, DE'], tried: ['Frankfurt, DE'], at: '', ...over });
const noRelay: RelayStatus = { relay: null, state: 'none', nodeIds: [], otherNodes: 0 };

function mount(node: Partial<DeployedNode>, network: NodeNetwork | Error, relay: RelayStatus = noRelay) {
  const api = {
    node: vi.fn(() => (network instanceof Error ? Promise.reject(network) : Promise.resolve(network))),
    checkNode: vi.fn().mockResolvedValue(answer()),
  };
  const sshConnected = vi.fn().mockResolvedValue(false);
  const status = () => Promise.resolve({ facts: facts(), verdict: { code: 'ports', sure: true, title: '', body: '' } });
  (window as unknown as { api: unknown }).api = { network: { ...api, status }, nodes: { sshConnected, recoveryServers: () => Promise.resolve([]) }, relay: { status: () => Promise.resolve(relay) } };
  const element = () => <NodeNetworkPanel node={{ id: 'n1', moniker: 'alpha', target: 'remote', host: IP, port: 20000, portCount: 5, ...node } as DeployedNode} />;
  const { rerender } = render(element());
  return { api, sshConnected, nodeChanged: () => rerender(element()), card: screen };
}
const field = (card: typeof screen, label: string) => card.getAllByText(label).find((e) => e.tagName === 'DT')?.nextElementSibling?.textContent;
const FIELDS = ['Connection', 'Link speed', 'Largest packet (MTU)', 'Delay to the internet', 'DNS servers', 'IPv6', 'Outgoing UDP', 'Firewall'];

afterEach(() => {
  cleanup();
  useNetwork.setState({ status: null, relay: null, checks: {} });
  useApp.setState({ liveStatuses: {} });
});

describe('the Network tab of a node', () => {
  it('shows a cloud node the way the Network page shows this computer', async () => {
    const { card } = mount({}, server());
    const path = within(await card.findByRole('region', { name: 'Way to the internet' }));
    expect(path.getByText('Server')).toBeTruthy();
    expect(path.getByText('Example Cloud, DE')).toBeTruthy();
    expect(path.queryByText('This computer')).toBeNull();
    expect(path.queryByText('Router')).toBeNull();
    expect(card.getByText('Directly to the server')).toBeTruthy();
    expect(Object.fromEntries(FIELDS.map((l) => [l, field(card, l)]))).toEqual({
      Connection: 'ens4', 'Link speed': 'Not known', 'Largest packet (MTU)': '1460 B', 'Delay to the internet': '2 ms',
      'DNS servers': '10.0.0.3', IPv6: 'None', 'Outgoing UDP': 'Works', Firewall: 'UFW, on',
    });
    expect(card.queryByText('Wi-Fi signal')).toBeNull();
    expect(card.getByText('Ports 20000-20004, TCP and UDP')).toBeTruthy();
    expect(field(card, 'Provider')).toBe('Example Cloud');
    expect(field(card, 'Location')).toBe('Frankfurt, Germany');
    expect(field(card, 'Network number (ASN)')).toBe('AS64500');
    expect(card.getByRole('heading', { name: 'Public port not tested' })).toBeTruthy();
  });

  it('checks the node’s port from outside and keeps the answer for the Network page', async () => {
    const { api, card } = mount({}, server());
    await card.findByText('Example Cloud, DE');
    expect(card.queryByText('Reachable')).toBeNull();
    await userEvent.click(within(card.getByRole('region', { name: 'Node ports' })).getByRole('button', { name: 'Test public port' }));
    expect(api.checkNode).toHaveBeenCalledWith('n1');
    expect(await card.findByText('Port open')).toBeTruthy();
    expect(card.getByText('Reachable')).toBeTruthy();
    expect(card.getByRole('heading', { name: 'Public port reachable' })).toBeTruthy();
    expect(useNetwork.getState().checks.n1.state).toBe('open');
  });

  it('says which firewall to open when a cloud node is closed', async () => {
    useNetwork.setState({ checks: { n1: answer({ state: 'closed', from: [] }) } });
    const { card } = mount({}, server());
    expect(await card.findByText('Port unreachable')).toBeTruthy();
    const alert = within(card.getByRole('alert'));
    expect(alert.getByRole('heading', { name: 'Public port unreachable' })).toBeTruthy();
    expect(alert.getByText('Allow TCP and UDP ports 20000-20004 in your server provider’s firewall.')).toBeTruthy();
  });

  it('distinguishes an inconclusive test from a port that has never been tested', async () => {
    useNetwork.setState({ checks: { n1: answer({ state: 'unknown', from: [] }) } });
    const { card } = mount({}, server());
    expect(await card.findByRole('heading', { name: 'Port test inconclusive' })).toBeTruthy();
    expect(card.getByText('Inconclusive')).toBeTruthy();
    expect(card.queryByRole('heading', { name: 'Public port not tested' })).toBeNull();
  });

  it('drops an answer for an address the node no longer has', async () => {
    useNetwork.setState({ checks: { n1: answer({ host: '198.51.100.1' }) } });
    const { card } = mount({}, server());
    await card.findByText('Example Cloud, DE');
    expect(card.queryByText('Port open')).toBeNull();
  });

  it('forgets an open port once the node is down, but not a newer answer', async () => {
    const at = (ms: number) => answer({ at: new Date(ms).toISOString() });
    useApp.setState({ liveStatuses: { n1: { nodeId: 'n1', answers: false, checkedAt: 2_000_000 } as NodeLiveStatus } });
    useNetwork.setState({ checks: { n1: at(1_000_000) } });
    const { card } = mount({}, server());
    await card.findByText('Example Cloud, DE');
    expect(card.queryByText('Reachable')).toBeNull();
    act(() => useNetwork.setState({ checks: { n1: at(3_000_000) } }));
    expect(card.getByText('Reachable')).toBeTruthy();
  });

  it('offers reconnection in the Connection card when there is no login', async () => {
    const { card } = mount({}, server({ problem: { code: 'login' }, facts: facts({ adapter: undefined, details: undefined, localIp: undefined, latencyMs: undefined, dns: [] }) }));
    const connection = within(card.getByRole('region', { name: 'Connection' }));
    const reconnect = await connection.findByRole('button', { name: /Reconnect server/ });
    expect(card.queryByRole('alert')).toBeNull();
    expect(card.getByText('Example Cloud, DE')).toBeTruthy();
    expect(FIELDS.map((label) => field(card, label))).toEqual(FIELDS.map(() => 'Not known'));
    expect(within(card.getByRole('region', { name: 'Node ports' })).getByRole('button', { name: 'Test public port' })).toBeTruthy();
    await userEvent.click(reconnect);
    // The window opens with this server selected, also when the app does not list it.
    expect(within(await card.findByRole('dialog')).getByRole('button', { name: 'Connect' })).toBeTruthy();
  });

  it('reads the server as soon as it is reconnected', async () => {
    const { api, card, sshConnected, nodeChanged } = mount({}, server({ problem: { code: 'login' } }));
    await card.findByRole('button', { name: /Reconnect server/ });
    expect(api.node).toHaveBeenCalledTimes(1);
    sshConnected.mockResolvedValue(true);
    api.node.mockResolvedValue(server());
    nodeChanged();
    await waitFor(() => expect(card.queryByRole('button', { name: /Reconnect server/ })).toBeNull());
    expect(api.node).toHaveBeenCalledTimes(2);
  });

  it('shows this computer’s network for a local node', async () => {
    const { card } = mount({ target: 'local', host: undefined, remoteUrl: IP }, {
      place: 'here', address: IP, code: 'ports', facts: facts({ adapter: { name: 'Ethernet', kind: 'wired', speedMbps: 1000 } }),
    });
    const path = within(await card.findByRole('region', { name: 'Way to the internet' }));
    expect(path.getByText('This computer')).toBeTruthy();
    expect(path.getByText('Router')).toBeTruthy();
    expect(await card.findByText('Directly, once the router’s ports are open')).toBeTruthy();
    expect(field(card, 'Link speed')).toBe('1.00 Gbit/s');
    expect(field(card, 'Wi-Fi signal')).toBe('—');
  });

  it('puts the relay in the way of a local node behind one', async () => {
    const relayIp = '198.51.100.77';
    const relay = { relay: { publicIp: relayIp, ranges: [] }, state: 'working', nodeIds: ['n1'], otherNodes: 0 } as unknown as RelayStatus;
    const { card } = mount({ target: 'local', host: undefined, remoteUrl: relayIp }, { place: 'here', address: relayIp, code: 'carrier', facts: facts() }, relay);
    const path = within(await card.findByRole('region', { name: 'Way to the internet' }));
    await waitFor(() => expect(path.getByText('Relay')).toBeTruthy());
    expect(path.getByText(relayIp)).toBeTruthy();
    // The provider blocks this connection, but the users of this node do not come in that way.
    expect(path.queryByText('Incoming stops here')).toBeNull();
  });

  it('says so when nothing could be read, and reads again on request', async () => {
    const { api, card } = mount({}, new Error('busy'));
    const warning = within(await card.findByRole('alert'));
    expect(warning.getByText('busy')).toBeTruthy();
    // Nothing moves: the path and all fields are there, with the address the node is known by.
    expect(FIELDS.map((label) => field(card, label))).toEqual(FIELDS.map(() => 'Not known'));
    expect(card.getByRole('region', { name: 'Way to the internet' }).textContent).toContain(IP);
    api.node.mockResolvedValue(server());
    await userEvent.click(warning.getByRole('button', { name: 'Try again' }));
    expect(api.node).toHaveBeenLastCalledWith('n1', true);
    expect(await card.findByText('Example Cloud, DE')).toBeTruthy();
    expect(card.queryByRole('alert')).toBeNull();
  });
});

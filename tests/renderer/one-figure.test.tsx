import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, within } from '@testing-library/react';
import { HEALTH_BADGE_LABELS, Nodes } from '../../src/renderer/src/screens/Nodes';
import { NodeDetails } from '../../src/renderer/src/screens/NodeDetails';
import { Overview } from '../../src/renderer/src/screens/Overview';
import { Wallet } from '../../src/renderer/src/screens/Wallet';
import { useApp } from '../../src/renderer/src/store/app';
import { nodeHealth } from '../../src/shared/node-health';
import type { DeployedNode, NodeLiveStatus, WalletState } from '../../src/shared/types';

// Rows O4 and O6 of memory/TEST-MATRIX.md: the same thing reads the same on every screen.

const real = useApp.getState();
const ADDRESS = '4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T';
const api = () => new Proxy({ platform: 'win32' } as Record<string, unknown>, {
  get: (own, group: string) => own[group] ?? new Proxy({}, {
    get: (_t, method: string) => {
      if (/^on[A-Z]/.test(method)) return () => () => undefined;
      if (`${group}.${method}` === 'network.node') return vi.fn().mockResolvedValue({ code: 'unknown', facts: { online: true, checkedAt: '', dns: [], route: [], ownRoute: [], missing: [] } });
      if (`${group}.${method}` === 'earnings.summary' || group === 'usage') return vi.fn().mockRejectedValue(new Error('not read'));
      return vi.fn().mockResolvedValue(/list|history|discovered|servers|savedLogins/i.test(method) ? [] : { ok: true, nodes: [] });
    },
  }),
});
const node = (id: string, over: Partial<DeployedNode> = {}) => ({
  id, name: id, moniker: `name-${id}`, target: 'remote', host: `host-${id}`, status: 'online', createdAt: '2026-12-01T00:00:00.000Z', startedAt: '2026-12-01T00:00:00.000Z', operatorAddress: ADDRESS, nodePda: ADDRESS,
  balanceDVPN: 0, balanceSOL: 0.05, registeredOnChain: true, serviceType: 'wireguard', port: 41000, gigabytePriceDVPN: 0.002, hourlyPriceDVPN: 0.001, ...over,
}) as unknown as DeployedNode;
const live = (id: string, over: Partial<NodeLiveStatus> = {}) => ({
  nodeId: id, reachable: true, answers: true, chainStatus: 'listed', listingExpiresAt: new Date(Date.now() + 3_600_000).toISOString(), sessions: 0, bytesIn: 0, bytesOut: 0, uptimeMs: 60_000, logTail: [], activeSubscriptions: [], linkedPlans: [], ...over,
}) as unknown as NodeLiveStatus;

beforeEach(() => {
  window.localStorage.clear();
  (globalThis as unknown as { window: { api: unknown } }).window.api = api();
  Object.assign(HTMLElement.prototype, { showPopover: () => undefined, hidePopover: () => undefined });
  useApp.setState({ ...real, navigate: vi.fn(), refreshStatus: vi.fn().mockResolvedValue(undefined), refreshNodes: vi.fn().mockResolvedValue(undefined), refreshWallet: vi.fn().mockResolvedValue(undefined), toasts: [], confirmPrompt: null, wallet: { address: ADDRESS, balanceDVPN: 5, balanceSOL: 1 } as WalletState }, true);
});
afterEach(async () => {
  cleanup();
  await new Promise((r) => setTimeout(r, 0));
});
const show = async (page: React.ReactElement) => {
  cleanup();
  render(page);
  await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
  return document.body.textContent ?? '';
};

describe('O6: one node state on every screen', () => {
  const states: [string, Partial<DeployedNode>, Partial<NodeLiveStatus>][] = [
    ['online', {}, {}], ['listing not read', {}, { chainStatus: undefined }], ['listing ended', {}, { listingExpiresAt: '2026-12-01T00:00:00.000Z' }], ['delisted', {}, { chainStatus: 'delisted' }],
    ['stopped', { status: 'offline' }, { answers: false, reachable: false }], ['closed on chain', {}, { chainStatus: 'not-found', answers: false, reachable: false }],
    ['closed on chain, stopped', { status: 'offline' }, { chainStatus: 'not-found', answers: false, reachable: false }], ['server down', { status: 'error' }, { answers: false, reachable: false, serverDown: true }],
    ['node down', { status: 'error' }, { answers: false, reachable: false }], ['deploy failed', { status: 'error', registeredOnChain: false }, { answers: false, reachable: false, chainStatus: 'not-opened' }],
  ];
  it.each(states)('%s', async (_what, n, s) => {
    const one = node('a', n);
    const status = live('a', s);
    const health = nodeHealth(one, status);
    useApp.setState({ nodes: [one], liveStatuses: { a: status } });
    await show(<Nodes />);
    // My Nodes shows a shorter word for some states (docs/ALERTS.md); it must be the one that belongs to this state.
    const badge = HEALTH_BADGE_LABELS[health.label] ?? health.label;
    expect(within(within(screen.getByRole('table')).getAllByRole('row')[1]!).getAllByText(badge).length, 'My Nodes').toBeGreaterThan(0);
    expect(await show(<NodeDetails id="a" />), 'node page').toContain(health.label);
    expect(await show(<Overview />), 'Overview').toContain(`${health.state === 'online' ? 1 : 0}/1`);
  });
  it.each([['stopped', { status: 'offline' }, { answers: false, reachable: false }], ['server down', { status: 'error' }, { answers: false, reachable: false, serverDown: true }]] as const)('%s: no running uptime', async (_what, n, s) => {
    useApp.setState({ nodes: [node('a', n as Partial<DeployedNode>)], liveStatuses: { a: live('a', { ...s, uptimeMs: 86_400_000 }) } });
    await show(<NodeDetails id="a" />);
    expect(screen.getByText('Uptime').parentElement?.querySelector('.stat-value')?.textContent).toBe('—');
  });
  it('uptime follows the container, also when the time is lost or starts again while the page is open', async () => {
    const shown = () => screen.getByText('Uptime').parentElement?.querySelector('.stat-value')?.textContent;
    const set = async (uptimeMs: number) => {
      await act(async () => { useApp.setState({ liveStatuses: { a: live('a', { uptimeMs }) } }); });
      await act(async () => { await new Promise((r) => setTimeout(r, 1_100)); });
    };
    useApp.setState({ nodes: [node('a')], liveStatuses: { a: live('a', { uptimeMs: 0 }) } });
    await show(<NodeDetails id="a" />);
    expect(shown(), 'not read').toBe('—');
    await set(2 * 86_400_000);
    const long = shown();
    expect(long, 'read').not.toBe('—');
    await set(120_000);
    expect(shown(), 'restarted').not.toBe(long);
    await set(0);
    expect(shown(), 'lost').toBe('—');
  });
  it.each([['prices', { chainPrices: { perGb: 0.009, perHour: 0.001, leasePerHour: 0.001 } }, '0.009'], ['nothing', { chainPrices: { perGb: 0.002, perHour: 0.001, leasePerHour: 0.001 } }, null]] as const)('chain differs in %s', async (_what, s, says) => {
    useApp.setState({ nodes: [node('a')], liveStatuses: { a: live('a', s as Partial<NodeLiveStatus>) } });
    await show(<NodeDetails id="a" />);
    const text = document.body.textContent ?? '';
    if (says) expect(text).toContain(says);
    else expect(text).not.toContain('On chain: ');
  });
});

describe('O6: protocols on chain against the saved ones', () => {
  const text = 'The node applies its protocols at its next start.';
  it.each([
    ['the same set in another order', ['xray', 'wireguard'], ['wireguard', 'xray'], null],
    ['one more on chain', ['wireguard'], ['wireguard', 'xray'], 'On chain: wireguard, xray.'],
    ['one less on chain', ['wireguard', 'xray'], ['wireguard'], 'On chain: wireguard.'],
    ['as many, but others', ['wireguard', 'xray'], ['wireguard', 'openvpn'], 'On chain: wireguard, openvpn.'],
    ['none on chain', ['wireguard'], [], 'On chain: —.'],
    ['not read', ['wireguard'], undefined, null],
    ['an older node with one protocol saved', undefined, ['wireguard'], null],
  ] as const)('%s', async (_what, saved, chain, says) => {
    useApp.setState({ nodes: [node('a', { serviceTypes: saved } as unknown as Partial<DeployedNode>)], liveStatuses: { a: live('a', { chainProtocols: chain } as unknown as Partial<NodeLiveStatus>) } });
    await show(<NodeDetails id="a" />);
    const page = document.body.textContent ?? '';
    expect(page.includes(text)).toBe(says !== null);
    if (says) expect(page).toContain(`${says} ${text}`);
  });
});

describe('O4: one amount on every screen', () => {
  it.each([[[0.25, 0.5], [0, 0.07]], [[0, 2.45], [0.1, 0.2]], [[0, 0], [0, 0]]])('waiting on two nodes: %j and %j', async (a, b) => {
    const nodes = [node('a', { balanceDVPN: a[0] }), node('b', { balanceDVPN: b[0] })];
    useApp.setState({ nodes, liveStatuses: { a: live('a', { revenueDVPN: a[1] }), b: live('b', { revenueDVPN: b[1] }) } });
    const sum = (x: number[]) => String(Number((x[0]! + x[1]!).toFixed(6)));
    const total = String(Number((a[0]! + a[1]! + b[0]! + b[1]!).toFixed(6)));
    await show(<Nodes />);
    const rows = within(screen.getByRole('table')).getAllByRole('row').slice(1);
    for (const [id, x] of [['a', a], ['b', b]] as const) {
      const row = rows.find((r) => r.textContent?.includes(`name-${id}`))!;
      expect(row.textContent, `My Nodes ${id}`).toContain(sum(x));
      expect(await show(<NodeDetails id={id} />), `node page ${id}`).toContain(sum(x));
    }
    if (Number(total) > 0) {
      await show(<Nodes />);
      expect(screen.getByRole('button', { name: /Claim all/ }).textContent, 'Claim all').toContain(total);
    }
    expect(await show(<Wallet />), 'Wallet').toContain(total);
  });
});

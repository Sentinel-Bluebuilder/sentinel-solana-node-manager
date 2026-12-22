import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import type { DeployedNode, NodeLiveStatus, WalletState } from '../../src/shared/types';
import type { LeaseRow, LeaseState, SubscriptionsView } from '../../src/shared/payments';
import { Earnings } from '../../src/renderer/src/screens/Earnings';
import { NodeDetails } from '../../src/renderer/src/screens/NodeDetails';
import { forgetKeptAnswers } from '../../src/renderer/src/screens/earnings-tabs/parts';
import { useApp } from '../../src/renderer/src/store/app';

/** docs/ALERTS.md: what is only off reads grey, and the advice fits the state that shows it. */

const real = useApp.getState();
const KEY = 'CrLMRqPf6S1uo3WkF2WJLV4YgPUc4uVQGFrFKnQF8MMH';
const PROVIDER = 'AvgbyeBMw2hZ7VLyUgMaGCy4Xan7mmwDGmfactH64YrG';
const NOW = Date.now();

const node = (over: Partial<DeployedNode> = {}) => ({
  id: 'n1', name: 'paris-1', moniker: 'paris-1', target: 'remote', host: '192.0.2.4', status: 'error', port: 41000, serviceType: 'wireguard',
  createdAt: '2026-12-01T00:00:00.000Z', startedAt: '2026-12-01T00:00:00.000Z', operatorAddress: KEY, nodePda: KEY, registeredOnChain: true,
  balanceDVPN: 0, balanceSOL: 0.05, gigabytePriceDVPN: 0.002, hourlyPriceDVPN: 0.001, ...over,
}) as unknown as DeployedNode;
const live = (over: Partial<NodeLiveStatus> = {}) => ({
  nodeId: 'n1', reachable: false, answers: false, sessions: 0, bytesIn: 0, bytesOut: 0, uptimeMs: 0, logTail: [], activeSubscriptions: [], linkedPlans: [], ...over,
}) as unknown as NodeLiveStatus;

const view = (state: LeaseState): SubscriptionsView => {
  const lease: LeaseRow = { address: 'lease1', nodeId: 'n1', moniker: 'paris-1', provider: PROVIDER, state, perHour: 0.1, measured: false, openedAt: NOW, earned: 3, perDay: 0, next30Days: 0, funded: 1.5, fundedUntil: NOW };
  return { providers: [{ address: PROVIDER, answered: true, plans: [], leases: [lease], next30Days: 0 }], unleased: [], next30Days: 0, funded: 1.5, paying: 0, readAt: NOW, stale: false, reading: false };
};

/** Any call the screen makes that a test does not care about stays unanswered. */
const anyApi = (known: Record<string, unknown>): unknown => new Proxy(known, {
  get: (target, name) => (name in target ? target[name as string] : new Proxy({}, {
    get: (_t, call) => (String(call).startsWith('on') ? () => () => undefined : () => new Promise(() => undefined)),
  })),
});

beforeEach(() => {
  window.localStorage.clear();
  forgetKeptAnswers();
  Object.assign(HTMLElement.prototype, { showPopover: () => undefined, hidePopover: () => undefined });
  useApp.setState({ ...real, navigate: vi.fn(), refreshStatus: vi.fn().mockResolvedValue(undefined), refreshNodes: vi.fn().mockResolvedValue(undefined), refreshWallet: vi.fn().mockResolvedValue(undefined), toasts: [], wallet: { address: KEY, balanceDVPN: 5, balanceSOL: 1 } as WalletState }, true);
});
afterEach(cleanup);

async function leaseChip(state: LeaseState, n: DeployedNode, status?: NodeLiveStatus): Promise<HTMLElement> {
  const summary = { range: '30d', start: NOW - 1e6, end: NOW, bucket: 'day', keys: ['subscription'], bars: [], earned: 3, byType: { p2p: 0, subscription: 3, unsorted: 0 }, bytes: 0, paid: 1, payouts: 0, lifetime: 3, firstAt: NOW - 1e6, feeBps: 200, updatedAt: NOW, hours: Array.from({ length: 24 }, () => 0), coversRange: true };
  (globalThis as unknown as { window: { api: unknown } }).window.api = {
    earnings: {
      summary: vi.fn().mockResolvedValue(summary), nodes: vi.fn().mockResolvedValue([]), payouts: vi.fn().mockResolvedValue([]), months: vi.fn().mockResolvedValue([]),
      payments: vi.fn().mockResolvedValue({ rows: [], total: 0 }), subscriptions: vi.fn().mockResolvedValue(view(state)),
    },
    events: { onChanged: () => () => undefined },
    nodes: { list: vi.fn().mockResolvedValue([n]), status: vi.fn().mockRejectedValue(new Error('offline')) },
  };
  useApp.setState({ nodes: [n], liveStatuses: status ? { n1: status } : {} });
  const { container } = render(<Earnings report={{ name: 'earnings', tab: 'subscriptions', range: '30d' }} />);
  return vi.waitFor(() => {
    const chip = [...container.querySelectorAll<HTMLElement>('.chip[title]')][0];
    if (!chip) throw new Error('no lease state on screen yet');
    return chip;
  });
}

describe('a lease that pays nothing says why', () => {
  it.each<[string, LeaseState, DeployedNode, NodeLiveStatus | undefined, string, string]>([
    ['stopped by the owner', 'node-stopped', node({ status: 'offline' }), undefined, 'Node stopped', 'chip-muted'],
    ['being removed', 'node-removing', node({ removalStage: 'stop' }), undefined, 'Removing', 'chip-muted'],
    ['server off', 'node-down', node(), live({ serverDown: true }), 'Server off', 'chip-muted'],
    ['Docker off', 'node-down', node({ target: 'local' }), live({ error: 'Docker is not running' }), 'Waiting for Docker', 'chip-muted'],
    ['a real failure', 'node-down', node(), live(), 'Node not online', 'chip-danger'],
  ])('%s', async (_what, state, n, status, label, tone) => {
    const chip = await leaseChip(state, n, status);
    expect(chip.textContent).toBe(label);
    expect(chip.className).toContain(tone);
    // Starting it again only helps a node its owner stopped.
    expect(/Start it/.test(chip.title)).toBe(state === 'node-stopped');
  });
});

describe('node page', () => {
  const open = async (n: DeployedNode, status: NodeLiveStatus) => {
    (globalThis as unknown as { window: { api: unknown } }).window.api = anyApi({});
    useApp.setState({ nodes: [n], liveStatuses: { n1: status } });
    render(<NodeDetails id="n1" />);
    await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
  };

  it.each([['Status check', true], ['Key cleanup', false]] as const)('%s: says it is retried only when it is', async (what, retried) => {
    await open(node({ lastError: { at: Date.parse('2026-12-03T10:00:00Z'), what, message: 'no answer' } } as Partial<DeployedNode>), live());
    expect(screen.getAllByRole('alert').some((el) => el.textContent?.includes(`${what} failed`))).toBe(true);
    // The line or its details: the retry only where there is one, and the day, so an old error does not look new.
    const page = document.body.innerHTML;
    expect(page).toContain(`${what} failed at Dec 3, 2026`);
    expect(/keeps retrying/.test(page)).toBe(retried);
  });

  it('a server that is off is explained, not an alert', async () => {
    await open(node(), live({ serverDown: true }));
    expect(screen.getByRole('button', { name: /Server unreachable/ })).toBeTruthy();
    expect(screen.queryAllByRole('alert')).toEqual([]);
  });
});

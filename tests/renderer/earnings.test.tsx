import { act, fireEvent } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { forgetKeptAnswers } from '../../src/renderer/src/screens/earnings-tabs/parts';

// The tabs keep their last answer between visits; each test starts without one.
beforeEach(() => forgetKeptAnswers());
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { LeaseRow, SubscriptionsView } from '../../src/shared/payments';
import type { DeployedNode, EarningsMonth, EarningsNodeRow, EarningsSummary, NodeLiveStatus, Payout, ReceiptFeeReport, ReceiptVerification } from '../../src/shared/types';
import { Earnings } from '../../src/renderer/src/screens/Earnings';
import { Topbar } from '../../src/renderer/src/components/Topbar';
import { useApp, type Route } from '../../src/renderer/src/store/app';

/**
 * The Earnings page: every state it can be in, the money figures, and the node table at fleet size.
 * The ledger is behind window.api.earnings; the "now" figures come from the live statuses in the store.
 */

const NOW = Date.now();
const DAY = 86_400_000;

function summary(over: Partial<EarningsSummary> = {}): EarningsSummary {
  return {
    range: '30d',
    start: NOW - 30 * DAY,
    end: NOW,
    bucket: 'day',
    keys: ['cloud', 'local'],
    bars: [
      { start: NOW - 2 * DAY, end: NOW - DAY, values: [3, 1], gap: false },
      { start: NOW - DAY, end: NOW, values: [5, 1], gap: true },
    ],
    earned: 10,
    byType: { p2p: 7, subscription: 3, unsorted: 0 },
    previousEarned: 8,
    bytes: 5e9,
    paid: 4,
    payouts: 2,
    lifetime: 25,
    firstAt: NOW - 60 * DAY,
    feeBps: 200,
    updatedAt: NOW - 60_000,
    hours: Array.from({ length: 24 }, (_, h) => (h === 14 ? 6 : h === 9 ? 4 : 0)),
    coversRange: true,
    ...over,
  };
}

function node(i: number, over: Partial<DeployedNode> = {}): DeployedNode {
  return {
    id: `node-${i}`,
    name: `node-${i}`,
    moniker: `node-${String(i).padStart(4, '0')}`,
    target: i % 4 === 0 ? 'local' : 'remote',
    host: i % 4 === 0 ? undefined : `10.0.${Math.floor(i / 250)}.${i % 250}`,
    status: 'online',
    createdAt: new Date(NOW - 70 * DAY).toISOString(),
    operatorAddress: '1111111111111111111111111111111',
    balanceDVPN: 0,
    balanceSOL: 0,
    registeredOnChain: true,
    country: i % 2 ? 'DE' : 'SG',
    ...over,
  } as DeployedNode;
}

const row = (n: DeployedNode, earned: number, over: Partial<EarningsNodeRow> = {}): EarningsNodeRow => ({
  nodeId: n.id,
  moniker: n.moniker,
  country: n.country,
  target: n.target,
  host: n.host,
  earned,
  p2p: earned * 0.7,
  subscription: earned * 0.3,
  bytes: earned * 5e8,
  lifetime: earned * 2,
  trend: Array.from({ length: 12 }, (_, i) => (earned * (i + 1)) / 78),
  ...over,
});

interface Fixture {
  summary?: EarningsSummary | Error;
  feeReport?: ReceiptFeeReport | Error;
  rows?: EarningsNodeRow[];
  payouts?: Payout[];
  months?: EarningsMonth[];
  nodes?: DeployedNode[];
  statuses?: Record<string, Partial<NodeLiveStatus>>;
  subscriptions?: SubscriptionsView;
  report?: Extract<Route, { name: 'earnings' }>;
  followRoute?: boolean;
}

const withdraw = vi.fn();

function RoutedEarnings() {
  const route = useApp(state => state.route);
  return route.name === 'earnings' ? <><Topbar /><main key={route.nodeId ?? ''}><Earnings report={route} /></main></> : null;
}

function mount(f: Fixture = {}) {
  const earnings = {
    summary: vi.fn(() => (f.summary instanceof Error ? Promise.reject(f.summary) : Promise.resolve(f.summary ?? summary()))),
    nodes: vi.fn().mockResolvedValue(f.rows ?? []),
    payouts: vi.fn().mockResolvedValue(f.payouts ?? []),
    months: vi.fn().mockResolvedValue(f.months ?? []),
    payments: vi.fn().mockResolvedValue({ rows: [], total: 0 }),
    subscriptions: vi.fn().mockResolvedValue(f.subscriptions ?? { providers: [], unleased: [], paying: 0, funded: 0, next30Days: 0 }),
    fees: f.feeReport === undefined ? undefined : vi.fn(() => f.feeReport instanceof Error
      ? Promise.reject(f.feeReport) : Promise.resolve(f.feeReport)),
    verifyReceipts: vi.fn(),
    cancelReceiptCheck: vi.fn().mockResolvedValue(undefined),
    onReceiptCheckProgress: vi.fn().mockReturnValue(() => undefined),
    exportCsv: vi.fn().mockResolvedValue({ ok: true, path: '/tmp/earnings.csv' }),
  };
  withdraw.mockReset().mockResolvedValue({ ok: true, txHash: 'sig' });
  (globalThis as unknown as { window: { api: unknown } }).window.api = {
    earnings,
    history:async()=>({columns:['month','earned_tdvpn','closing_tdvpn'],rows:(f.months??[]).map(m=>[m.month,m.earned,m.closing])}),
    exportReportTable:earnings.exportCsv,
    events: { onChanged: () => () => undefined },
    nodes: { withdraw, list: vi.fn().mockResolvedValue(f.nodes ?? []), status: vi.fn().mockRejectedValue(new Error('offline')), onLiveStatus: () => () => undefined },
  };
  useApp.setState({
    wallet: { address: 'w', balanceDVPN: 0, createdAt: null, hasMnemonic: true },
    route: f.report ?? { name: 'earnings' },
    history: [],
    nodes: f.nodes ?? [],
    liveStatuses: (f.statuses ?? {}) as Record<string, NodeLiveStatus>,
    refreshStatus: vi.fn().mockResolvedValue({}),
    refreshNodes: vi.fn().mockResolvedValue(undefined),
    toasts: [],
    confirmPrompt: null,
  });
  render(f.followRoute ? <RoutedEarnings /> : <Earnings report={f.report} />);
  return earnings;
}

/** The figure cell of the summary strip with this label. */
const figure = (label: RegExp) => screen.getByText(label, { selector: '.er-label' }).closest('.er-kpi') as HTMLElement;
const nodesCard=()=>{const nav=screen.getByRole('navigation',{name:'Earnings'});const button=within(nav).getByRole('button',{name:'Nodes'});if(!button.hasAttribute('aria-current'))fireEvent.click(button);return screen.getByRole('region',{name:'Earnings by node'})};
const bodyRows = (card: HTMLElement) => within(card).getAllByRole('row').slice(1);
async function selectEarningsTab(name: string) {
  const nav = await screen.findByRole('navigation', { name: 'Earnings' });
  const button = within(nav).getByRole('button', { name });
  if (!button.hasAttribute('aria-current')) await userEvent.click(button);
}
async function paymentReceipts() {
  await selectEarningsTab('Fees');
  return screen.findByRole('region', { name: 'Fees summary' });
}

async function receiptCheck() {
  await paymentReceipts();
  await userEvent.click(screen.getByRole('button', { name: 'Check records against Solana', expanded: false }));
  return screen.findByRole('dialog', { name: 'Check records against Solana' });
}

beforeEach(() => window.localStorage.clear());
afterEach(cleanup);

describe('Earnings page states', () => {
  it('uses the ledger time for node and payout reads when the screen clock runs ahead', async () => {
    const end = Date.now() - 10_000;
    const api = mount({ summary: summary({ end }) });
    await waitFor(() => expect(api.payouts).toHaveBeenCalledWith('30d', undefined, end));
    expect(api.summary).toHaveBeenCalledWith(expect.objectContaining({ range: '30d' }));
    expect(api.nodes).toHaveBeenCalledWith('30d', end);
  });

  it('asks for a first node when there is nothing on record', async () => {
    mount({ summary: summary({ earned: 0, previousEarned: undefined, lifetime: 0, paid: 0, payouts: 0, bytes: 0, bars: [], firstAt: undefined }) });
    expect(await screen.findByText('No earnings yet')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Deploy node' }));
    expect(useApp.getState().route.name).toBe('deploy-local');
  });

  it('offers a retry when the ledger cannot be read, and no figures', async () => {
    const api = mount({ summary: new Error('disk') });
    expect(await screen.findByText('The earnings could not be read')).toBeTruthy();
    expect(screen.queryByText('Earnings by node')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(api.summary).toHaveBeenCalledTimes(2);
  });

  it('says nothing was earned in the range without hiding the nodes', async () => {
    const n = node(1);
    mount({ nodes: [n], rows: [row(n, 0)], summary: summary({ earned: 0, previousEarned: 0, bars: [], bytes: 0 }) });
    expect((await screen.findAllByText('Nothing was earned in this range.')).length).toBeGreaterThan(0);
    expect(within(nodesCard()).getByText(n.moniker)).toBeTruthy();
  });

  it('keeps a removed node in the table, with its earnings and no action', async () => {
    const gone = node(7);
    mount({ nodes: [], rows: [row(gone, 3, { removedAt: NOW - 5 * DAY })] });
    const card = await waitFor(nodesCard);
    const line = within(card).getByText(gone.moniker).closest('tr') as HTMLElement;
    expect(within(line).getByText('Removed')).toBeTruthy();
    expect(within(line).getByText('3.00')).toBeTruthy();
    expect(within(line).queryByRole('button', { name: /^Withdraw/ })).toBeNull();
    await userEvent.click(within(line).getByRole('button', { name: `Earnings: ${gone.moniker}` }));
    expect(useApp.getState().route).toMatchObject({ name: 'earnings', nodeId: gone.id, tab: 'all' });
  });

  it('opens a managed node from the row and keeps withdrawal on its own confirmation', async () => {
    const n = node(2, { balanceDVPN: 1 });
    mount({ nodes: [n], rows: [row(n, 3)], report: { name: 'earnings', tab: 'nodes', range: '30d' } });
    const card = await waitFor(nodesCard);
    const claim = await within(card).findByRole('button', { name: /^Withdraw .* to your wallet$/ });
    await userEvent.click(claim);
    expect(useApp.getState().route.name).toBe('earnings');
    expect(useApp.getState().confirmPrompt?.title).toBe('Withdraw rewards from 1 node?');
    expect(withdraw).not.toHaveBeenCalled();
    await act(async () => useApp.getState().resolveConfirm(false));
    await userEvent.click(within(card).getByRole('button', { name: `Earnings: ${n.moniker}` }));
    expect(useApp.getState().route).toMatchObject({ name: 'earnings', nodeId: n.id, tab: 'all', range: '30d' });
  });

  it('opens a scoped report from the fleet list and returns to the same search, sort and page', async () => {
    const nodes = Array.from({ length: 16 }, (_, i) => node(i + 1, { target: 'remote' }));
    const api = mount({ nodes, rows: nodes.map(n => row(n, 3)), followRoute: true,
      report: { name: 'earnings', tab: 'nodes', range: '30d' } });
    const card = await screen.findByRole('region', { name: 'Earnings by node' });
    const list = within(card);
    await userEvent.click(list.getByRole('button', { name: /^Cloud/ }));
    fireEvent.change(list.getByRole('textbox', { name: 'Search nodes' }), { target: { value: 'node-00' } });
    await userEvent.click(list.getByRole('button', { name: 'Node' }));
    await userEvent.click(list.getByRole('button', { name: 'Next page' }));
    const chosen = nodes[10];
    card.querySelector<HTMLElement>('.er-inventory-scroll')!.scrollTop = 18;
    await userEvent.click(list.getByRole('button', { name: `Earnings: ${chosen.moniker}` }));
    await screen.findByRole('heading', { name: chosen.moniker });
    expect(api.summary).toHaveBeenLastCalledWith(expect.objectContaining({ nodeId: chosen.id, range: '30d' }));
    await waitFor(() => expect(api.nodes).toHaveBeenLastCalledWith('30d', NOW, chosen.id));
    expect(useApp.getState().history.at(-1)).toMatchObject({
      name: 'earnings', tab: 'nodes', range: '30d',
      list: { filter: 'cloud', search: 'node-00', sort: { key: 'moniker', down: false }, page: 1, scroll: 18 },
    });
    await userEvent.click(screen.getByRole('button', { name: 'Earnings', exact: true }));
    const returnedCard = await screen.findByRole('region', { name: 'Earnings by node' });
    const returned = within(returnedCard);
    expect(returned.getByRole('textbox', { name: 'Search nodes' })).toHaveProperty('value', 'node-00');
    expect(returned.getByRole('columnheader', { name: 'Node' }).getAttribute('aria-sort')).toBe('ascending');
    expect(returned.getByRole('button', { name: 'Previous page' })).toHaveProperty('disabled', false);
    expect(returnedCard.querySelector('.er-inventory-scroll')?.scrollTop).toBe(18);
    expect(returned.getByRole('button', { name: `Earnings: ${chosen.moniker}` })).toBeTruthy();
  });

  it('keeps an unavailable archived node scoped when retrying its report', async () => {
    const gone = node(7);
    const api = mount({ rows: [row(gone, 3, { removedAt: NOW - DAY })], followRoute: true,
      report: { name: 'earnings', tab: 'nodes', range: '30d' } });
    const link = await screen.findByRole('button', { name: `Earnings: ${gone.moniker}` });
    api.summary.mockRejectedValueOnce(new Error('ledger unavailable'));
    await userEvent.click(link);
    await screen.findByText('The earnings could not be read');
    expect(screen.getByRole('heading', { name: gone.moniker })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Open node' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await screen.findByText('Removed');
    expect(api.summary).toHaveBeenLastCalledWith(expect.objectContaining({ nodeId: gone.id, range: '30d' }));
  });
});

describe('Earnings figures', () => {
  it('uses the displayed node country for provider flags and shows a fallback for unknown countries', async () => {
    const managed = node(1, { moniker: 'Mumbai node', country: 'IN' });
    const lease = (nodeId: string, moniker: string, country?: string): LeaseRow => ({
      address: `lease-${nodeId}`, provider: `provider-${nodeId}`, nodeId, moniker, country,
      state: 'paying', perHour: 1, measured: false, openedAt: NOW - DAY, earned: 4, perDay: 24, next30Days: 720, funded: 720,
    });
    const leases = [lease(managed.id, managed.moniker, 'SG'), lease('archived', 'Archived node', 'BR'), lease('unknown', 'Unknown node')];
    mount({ nodes: [managed], followRoute: true, report: { name: 'earnings', tab: 'subscriptions', range: '30d' }, subscriptions: {
      providers: leases.map((item) => ({ address: item.provider, next30Days: item.next30Days, leases: [item], plans: [] })),
      unleased: [], paying: 3, funded: 2160, next30Days: 2160,
    } });
    await selectEarningsTab('Subscriptions');
    const table = (await screen.findByRole('columnheader', { name: 'Your nodes' })).closest('table')!;
    const flagFor = (name: string) => within(table).getByText(name).parentElement?.querySelector('.er-provider-node-flag');
    expect(flagFor('Mumbai node')?.getAttribute('src')).toMatch(/\/in\.svg(?:\?|$)/);
    expect(flagFor('Archived node')?.getAttribute('src')).toMatch(/\/br\.svg(?:\?|$)/);
    expect(flagFor('Unknown node')?.classList.contains('country-flag-unknown')).toBe(true);
    await userEvent.click(within(screen.getByRole('group', { name: 'Subscriptions' })).getByRole('button', { name: 'By node' }));
    await userEvent.click(screen.getByRole('button', { name: 'Open Archived node' }));
    await screen.findByRole('heading', { name: 'Archived node' });
    expect(useApp.getState().route).toMatchObject({ name: 'earnings', tab: 'subscriptions', nodeId: 'archived', range: '30d', subscriptionTable: 'node' });
    expect(screen.queryByRole('button', { name: 'Open node' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Earnings', exact: true }));
    const byNode = within(await screen.findByRole('group', { name: 'Subscriptions' })).getByRole('button', { name: 'By node' });
    expect(byNode.getAttribute('aria-pressed')).toBe('true');
  });

  it('shows the earliest recorded lease in the first provider column and leaves unknown dates empty', async () => {
    const managed = node(1);
    const newer: LeaseRow = {
      address: 'lease-new', nodeId: managed.id, moniker: managed.moniker, provider: 'provider-with-leases',
      state: 'paying', perHour: 1, measured: false, openedAt: NOW - DAY, earned: 4, perDay: 24, next30Days: 720, funded: 720,
    };
    const first: LeaseRow = { ...newer, address: 'lease-first', state: 'ended', openedAt: NOW - 30 * DAY };
    mount({ nodes: [managed], subscriptions: {
      providers: [
        { address: newer.provider, next30Days: 720, leases: [newer, first], plans: [] },
        { address: 'provider-without-dates', next30Days: 0, leases: [], plans: [] },
      ],
      unleased: [], paying: 1, funded: 720, next30Days: 720,
    } });
    await selectEarningsTab('Subscriptions');
    const table = screen.getByRole('columnheader', { name: 'First lease' }).closest('table')!;
    expect(table.querySelector('thead th')?.textContent).toBe('First lease');
    const rows = table.querySelectorAll('tbody > tr.er-provider');
    expect(rows[0].firstElementChild?.querySelector('time')?.getAttribute('datetime')).toBe(new Date(first.openedAt).toISOString());
    expect(rows[1].firstElementChild?.textContent).toBe('—');
    await userEvent.click(within(rows[0]).getByRole('button', { name: 'Details' }));
    expect(table.querySelector('#er-provider-detail')?.getAttribute('colspan')).toBe('6');
  });

  it('keeps per-GB and hourly earnings separate when some direct receipts lack billing terms', async () => {
    const amounts = [0.067412, 0.061810, 0.055582, 0.049723, 0.047936];
    const nodes = amounts.map((_, i) => node(i + 1));
    const recent = node(6);
    mount({
      nodes: [...nodes, recent],
      rows: [
        ...nodes.map((n, i) => row(n, amounts[i], { p2p: amounts[i], subscription: 0 })),
        row(recent, 0.010751, { p2p: 0.004380, subscription: 0.006371, directBilling: { gb: 0.004380, hour: 0 } }),
      ],
      summary: summary({ earned: 0.293214, byType: { p2p: 0.286843, subscription: 0.006371, unsorted: 0 } }),
    });
    const card = await screen.findByRole('region', { name: 'Earnings by payment type' });
    expect(within(card).getAllByRole('rowheader').map(header => header.textContent)).toEqual(['Subscriptions', 'P2P (per GB)', 'P2P (hourly)']);
    expect(within(within(card).getByRole('row', { name: /P2P \(per GB\)/ })).getAllByRole('cell')[0]?.textContent).toBe('< 0.01');
    expect(within(within(card).getByRole('row', { name: /P2P \(hourly\)/ })).getAllByRole('cell').map(cell => cell.textContent)).toEqual(['—', '—']);
    expect(within(card).getByText('Billing method not reported for 0.28 tDVPN in direct payments.')).toBeTruthy();
    expect(within(card).queryByText(/Payment types are known/)).toBeNull();

    await selectEarningsTab('Direct payments');
    const direct = await screen.findByRole('region', { name: 'Earnings by payment type' });
    expect(within(direct).getAllByRole('rowheader').map(header => header.textContent?.trim())).toEqual([
      expect.stringContaining('P2P (per GB)'), expect.stringContaining('P2P (hourly)'),
    ]);
    expect(within(direct).getByText('Billing method not reported for 0.28 tDVPN in direct payments.')).toBeTruthy();
  });

  it('shows coverage for earnings without a matched payment while keeping the known breakdown', async () => {
    const n = node(1);
    mount({
      nodes: [n], rows: [row(n, 0.5, { p2p: 0.25, subscription: 0.2, directBilling: { gb: 0.15, hour: 0.10 } })],
      summary: summary({ earned: 0.5, byType: { p2p: 0.25, subscription: 0.2, unsorted: 0.05 } }),
    });
    const card = await screen.findByRole('region', { name: 'Earnings by payment type' });
    const rows = within(card).getAllByRole('rowheader').map(header => header.closest('tr')!);
    expect(within(card).getAllByText('On 1 node')).toHaveLength(3);
    expect(within(card).getByText('Payment types are known for 90% of earnings.')).toBeTruthy();
    expect(within(card).queryByText(/Billing method not reported/)).toBeNull();
    expect(rows.map(row => within(row).getByRole('rowheader').textContent)).toEqual([
      'Subscriptions', 'P2P (per GB)', 'P2P (hourly)',
    ]);
    expect(rows.map(row => (row.nextElementSibling?.querySelector('i') as HTMLElement).style.width))
      .toEqual(['40%', '30%', '20%']);
  });

  it('keeps the node and range when opening Fees and changing the period', async () => {
    const [a, b] = [node(1), node(2)];
    const api = mount({ nodes: [a, b], report: { name: 'earnings', nodeId: a.id, range: '7d' } });
    await paymentReceipts();
    expect(api.summary).toHaveBeenLastCalledWith({ range: '7d', split: 'payment', nodeId: a.id });
    expect(useApp.getState().route).toMatchObject({ name: 'earnings', nodeId: a.id, range: '7d', tab: 'fees' });

    await userEvent.click(screen.getByRole('button', { name: '24 hours' }));
    await waitFor(() => expect(api.summary).toHaveBeenLastCalledWith({ range: '24h', split: 'payment', nodeId: a.id }));
    expect(await screen.findByRole('region', { name: 'Fees summary' })).toBeTruthy();
    expect(useApp.getState().route).toMatchObject({ name: 'earnings', nodeId: a.id, range: '24h', tab: 'fees' });
    await selectEarningsTab('Overview');
    expect(await screen.findByRole('region', { name: 'Earnings summary' })).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'Fees summary' })).toBeNull();
  });

  it('opens Fees for both a saved Details selection and a legacy node route', async () => {
    window.localStorage.setItem('earnings.tab', 'details');
    mount();
    await screen.findByRole('region', { name: 'Fees summary' });
    expect(screen.getByRole('button', { name: 'Fees', current: 'page' })).toBeTruthy();
    cleanup();
    const a = node(1);
    mount({ nodes: [a], report: { name: 'earnings', nodeId: a.id, tab: 'details' } });
    await screen.findByRole('region', { name: 'Fees summary' });
    expect(screen.getByRole('button', { name: 'Fees', current: 'page' })).toBeTruthy();
  });

  it('exports the scoped recorded totals and coverage gaps from the Fees toolbar', async () => {
    const a = node(1);
    const api = mount({ nodes: [a], report: { name: 'earnings', nodeId: a.id, range: '30d', tab: 'fees' }, summary: summary({
      receipts: { count: 4, nodes: 1, paid: 9, fee: 0.18, net: 8.82, gaps: { inPeriod: 2, undated: 3 } },
    }) });
    const card = within(await paymentReceipts());
    expect(card.getByText('8.82')).toBeTruthy();
    const records = within(await receiptCheck());
    expect(records.getByText('Incomplete transaction logs in period').nextElementSibling?.textContent).toBe('2');
    expect(records.getByText('Unavailable transaction logs without dates').nextElementSibling?.textContent).toBe('3');
    await userEvent.click(screen.getByTitle('Export recorded fees'));
    expect(api.exportCsv).toHaveBeenCalledWith(`recorded-fees-${a.id}-30d-${NOW}`, expect.objectContaining({
      rows: [[a.id, '30d', new Date(NOW - 30 * DAY).toISOString(), new Date(NOW).toISOString(), 9, 0.18, 8.82, 4, 1, 2, 3, '', '', 2, 2]],
    }), 'w');
  });

  it('loads the fee breakdown on demand, uses its totals, and exports or opens the filtered node', async () => {
    const [a, b] = [node(1), node(2)];
    const direct = { paid: 10, fee: 0.2, net: 9.8, count: 3 };
    const lease = { paid: 10, fee: 0.3, net: 9.7, count: 4 };
    const receipts = { paid: 20, fee: 0.5, net: 19.5, count: 7, nodes: 2, gaps: { inPeriod: 0, undated: 0 } };
    const api = mount({ nodes: [a, b], summary: summary({ receipts: { ...receipts, fee: 0.49 } }), feeReport: {
      receipts, keys: ['p2p', 'subscription'], bucket: 'day', bars: [{ start: NOW - DAY, end: NOW, values: [0.2, 0.3], gap: false }],
      amounts: [{ paid: 20, fee: 0.5, net: 19.5, count: 7 }],
      byPayment: [{ ...direct, type: 'p2p' }, { ...lease, type: 'subscription' }],
      byNode: [
        { ...lease, nodeId: b.id, moniker: b.moniker, sources: [{ method: 'subscription', fee: 0.3, count: 4 }] },
        { ...direct, nodeId: a.id, moniker: a.moniker, sources: [
          { method: 'gb', fee: 0.05, count: 1 }, { method: 'hour', fee: 0.15, count: 2 },
        ] },
      ],
    } });
    await screen.findByRole('region', { name: 'Earnings summary' });
    expect(api.fees).not.toHaveBeenCalled();
    const totals = within(await paymentReceipts());
    const feeChart = screen.getByRole('region', { name: 'Fees over time' });
    expect(feeChart.parentElement?.classList.contains('er-fee-grid')).toBe(true);
    expect(feeChart.nextElementSibling).toBe(screen.getByRole('region', { name: 'Fees by payment type' }));
    const nodes = within(await screen.findByRole('region', { name: 'Fees by node' }));
    expect(api.fees).toHaveBeenCalledWith({ range: '30d', nodeId: undefined }, NOW);
    expect(totals.getByText('0.50')).toBeTruthy(); // the report's own total, not the summary's 0.49
    expect(totals.getByText('2.5%').getAttribute('title')).toBe('Protocol fee now: 2%');
    expect(nodes.getAllByRole('rowheader').map(cell => within(cell).getByRole('button').getAttribute('aria-label')))
      .toEqual([`Fees for ${b.moniker}`, `Fees for ${a.moniker}`]);
    expect(nodes.getByText('Subscriptions').closest('td')?.textContent).toBe('Subscriptions');
    expect(nodes.getByText('Per GB/Per hour').closest('td')?.textContent).toBe('Per GB/Per hour');
    fireEvent.change(nodes.getByRole('searchbox'), { target: { value: a.moniker } });
    await userEvent.click(nodes.getByRole('button', { name: 'Export CSV' }));
    expect(api.exportCsv).toHaveBeenCalledWith(`recorded-fees-nodes-fleet-30d-${NOW}`, expect.objectContaining({
      columns: expect.arrayContaining(['subscription_fee_tdvpn', 'direct_per_gb_fee_tdvpn', 'direct_hourly_fee_tdvpn']),
      rows: [[a.id, a.moniker, 10, 0.2, 9.8, 3, 2, 40, '', 0, 0, 0.05, 1, 0.15, 2, 0, 0, 0, 0]],
    }), 'w');
    const sources = within(screen.getByRole('region', { name: 'Fees by payment type' }));
    expect(sources.getAllByRole('table')).toHaveLength(1);
    expect(within(sources.getByRole('row', { name: /^Direct payments/ })).getAllByRole('cell').map(cell => cell.textContent))
      .toEqual(['0.20', '40%']);
    await userEvent.click(sources.getByRole('button', { name: 'Subscriptions' }));
    expect(await screen.findByRole('heading', { name: 'Subscription earnings over time' })).toBeTruthy();
    expect(await screen.findByRole('region', { name: 'Payments from providers' })).toBeTruthy();
    await paymentReceipts();
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search nodes' }), { target: { value: a.moniker } });
    await userEvent.click(await screen.findByRole('button', { name: `Fees for ${a.moniker}` }));
    expect(useApp.getState().route).toMatchObject({ name: 'earnings', nodeId: a.id, tab: 'fees', range: '30d' });
    expect(useApp.getState().history.at(-1)).toMatchObject({ name: 'earnings', tab: 'fees', feeNodes: { search: a.moniker } });
  });

  /** Two nodes, two payment types: A paid by users in Germany, B by a provider in India. */
  function feeFixture() {
    const a = node(1, { country: 'DE', target: 'local', host: undefined });
    const b = node(2, { country: 'IN', target: 'remote', host: '192.0.2.9' });
    const direct = { paid: 30, fee: 0.6, net: 29.4, count: 1 };
    const lease = { paid: 10, fee: 0.2, net: 9.8, count: 4 };
    const receipts = { paid: 40, fee: 0.8, net: 39.2, count: 5, nodes: 2, gaps: { inPeriod: 0, undated: 0 } };
    const feeReport: ReceiptFeeReport = {
      receipts, keys: ['p2p', 'subscription'], bucket: 'day', bars: [{ start: NOW - DAY, end: NOW, values: [0.6, 0.2], gap: false }],
      amounts: [{ paid: 40, fee: 0.8, net: 39.2, count: 5 }],
      byPayment: [{ ...direct, type: 'p2p' }, { ...lease, type: 'subscription' }],
      directFeesByBilling: { gb: 0.36, hour: 0.18, unknown: 0.06 },
      byNode: [{ ...direct, nodeId: a.id, moniker: a.moniker }, { ...lease, nodeId: b.id, moniker: b.moniker }],
    };
    return { a, b, feeReport, summary: summary({ receipts }) };
  }
  const feeOrder = (card: HTMLElement) => within(card).getAllByRole('rowheader').map(cell => within(cell).getByRole('button').getAttribute('aria-label'));

  it('groups fees by payment, hosting and country, and sorts the nodes by any column', async () => {
    const { a, b, feeReport, summary } = feeFixture();
    mount({ nodes: [a, b], rows: [row(a, 29.4), row(b, 9.8)], summary, feeReport });
    await paymentReceipts();
    const mix = within(await screen.findByRole('region', { name: 'Fees by payment type' }));
    const cells = (name: RegExp) => within(mix.getByRole('row', { name })).getAllByRole('cell').map(cell => cell.textContent);
    expect(mix.getAllByRole('button', { name: 'Direct payments' })).toHaveLength(1);
    expect(mix.getAllByRole('columnheader')).toHaveLength(3);
    expect(mix.getByText('2% of 30.00 tDVPN')).toBeTruthy();
    expect(mix.getByText('1 payment')).toBeTruthy();
    expect(cells(/^Per GB/)).toEqual(['0.36', '45%']);
    expect(cells(/^Per hour/)).toEqual(['0.18', '22.5%']);
    expect(cells(/^Not reported/)).toEqual(['0.06', '7.5%']);
    expect(cells(/^Subscriptions/)).toEqual(['0.20', '25%']);
    const appearance = mix.getByRole('combobox', { name: 'Appearance' });
    const options = within(appearance).getAllByRole('option');
    expect(options).toHaveLength(10);
    for (const option of options) {
      const layout = (option as HTMLOptionElement).value;
      await userEvent.selectOptions(appearance, layout);
      expect(mix.getByRole('table').getAttribute('data-layout')).toBe(layout);
      expect(cells(/^Per GB/)).toEqual(['0.36', '45%']);
    }
    await userEvent.click(mix.getByRole('button', { name: 'Country' }));
    const countries = within(screen.getByRole('region', { name: 'Fees by country' }));
    expect(countries.getAllByRole('rowheader').map(cell => cell.textContent)).toEqual([expect.stringContaining('Germany'), expect.stringContaining('India')]);
    expect(countries.getByText('75%')).toBeTruthy();
    await userEvent.click(countries.getByRole('button', { name: 'Hosting' }));
    expect(within(screen.getByRole('region', { name: 'Fees by hosting type' })).getByText('Cloud').closest('tr')?.textContent).toContain('0.20');

    const nodes = screen.getByRole('region', { name: 'Fees by node' });
    expect(feeOrder(nodes)).toEqual([`Fees for ${a.moniker}`, `Fees for ${b.moniker}`]);
    await userEvent.click(within(nodes).getByRole('button', { name: /^Payments/ }));
    expect(feeOrder(nodes)).toEqual([`Fees for ${b.moniker}`, `Fees for ${a.moniker}`]);
    fireEvent.change(within(nodes).getByRole('searchbox'), { target: { value: 'germany' } });
    expect(feeOrder(nodes)).toEqual([`Fees for ${a.moniker}`]);
  });

  it('lists the payments behind the fees, and starts with them in a single node report', async () => {
    const { a, b, feeReport, summary } = feeFixture();
    const api = mount({ nodes: [a, b], summary, feeReport });
    await paymentReceipts();
    const card = await screen.findByRole('region', { name: 'Fees by node' });
    const selector = within(card).getByRole('group', { name: 'Fee details' });
    const tableHeading = within(card).getByRole('heading', { name: 'Fees by node (tDVPN)' }).parentElement!;
    expect(selector.compareDocumentPosition(tableHeading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(tableHeading).getByRole('searchbox', { name: 'Search nodes' })).toBeTruthy();
    expect(within(tableHeading).getByRole('button', { name: 'Export CSV' })).toBeTruthy();
    const views = within(selector);
    const subscriptions = views.getByRole('button', { name: 'Subscription payments' });
    await userEvent.click(subscriptions);
    expect(screen.getByRole('region', { name: 'Payments from providers' })).toBe(card);
    expect(document.activeElement).toBe(subscriptions);
    await within(card).findByRole('table');
    expect(api.payments).toHaveBeenLastCalledWith({ range: '30d', type: 'subscription' }, NOW);
    await userEvent.click(views.getByRole('button', { name: 'Direct payments' }));
    expect(screen.getByRole('region', { name: 'Payments from users' })).toBe(card);
    await within(card).findByRole('table');
    expect(api.payments).toHaveBeenLastCalledWith({ range: '30d', type: 'p2p' }, NOW);
    await userEvent.click(views.getByRole('button', { name: 'Nodes' }));
    expect(screen.getByRole('region', { name: 'Fees by node' })).toBe(card);
    expect(within(card).getByRole('group', { name: 'Fee details' })).toBe(selector);
    cleanup();
    const one = mount({ nodes: [a], summary, feeReport, report: { name: 'earnings', nodeId: a.id, range: '30d', tab: 'fees' } });
    const nodePayments = await screen.findByRole('region', { name: 'Payments from users' });
    await within(nodePayments).findByRole('table');
    expect(within(nodePayments).getByRole('group', { name: 'Fee details' })).toBeTruthy();
    expect(one.payments).toHaveBeenLastCalledWith({ range: '30d', type: 'p2p', nodeId: a.id }, NOW);
    expect(screen.queryByRole('region', { name: 'Fees by node' })).toBeNull();
    expect(screen.queryByRole('group', { name: 'Group fees by' })).toBeNull();
  });

  it('keeps the totals when the fee details cannot be read, says why, and loads them on retry', async () => {
    const { a, b, feeReport, summary } = feeFixture();
    const api = mount({ nodes: [a, b], summary, feeReport: new Error('ledger is locked') });
    const totals = within(await paymentReceipts());
    expect(await screen.findByText('The fee details could not be loaded.')).toBeTruthy();
    expect(screen.getByText('ledger is locked')).toBeTruthy();
    expect(totals.getByText('0.80')).toBeTruthy();
    api.fees!.mockImplementation(() => Promise.resolve(feeReport));
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('region', { name: 'Fees by node' })).toBeTruthy();
    expect(screen.queryByText('The fee details could not be loaded.')).toBeNull();
  });

  it('asks for a restart, and does not crash, when an older app answers behind a reloaded window', async () => {
    const { a, b, feeReport, summary } = feeFixture();
    mount({ nodes: [a, b], summary, feeReport: { ...feeReport, amounts: undefined } as unknown as ReceiptFeeReport });
    const totals = within(await paymentReceipts());
    expect(await screen.findByText('The app was updated while it was open. Quit it and open it again.')).toBeTruthy();
    expect(totals.getByText('0.80')).toBeTruthy();
  });

  it('keeps the last fee details on screen while a refresh is read, and when it fails', async () => {
    const { a, b, feeReport, summary } = feeFixture();
    const api = mount({ nodes: [a, b], summary, feeReport });
    await paymentReceipts();
    await screen.findByRole('region', { name: 'Fees by node' });
    let fail!: (error: Error) => void;
    api.fees!.mockImplementation(() => new Promise((_, reject) => { fail = reject; }));
    api.summary.mockResolvedValue({ ...summary, end: NOW + 60_000 });
    await userEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(api.fees).toHaveBeenLastCalledWith({ range: '30d', nodeId: undefined }, NOW + 60_000));
    expect(screen.getByRole('region', { name: 'Fees by node' })).toBeTruthy();
    fail(new Error('busy'));
    expect(await screen.findByText('The fees could not be read again. These figures may be old.')).toBeTruthy();
    expect(screen.getByRole('region', { name: 'Fees by node' })).toBeTruthy();
  });

  it('can check an empty receipt ledger without reporting unavailable checked fees as zero', async () => {
    const a = node(1);
    const api = mount({ nodes: [a], summary: summary({
      receipts: { count: 0, nodes: 0, paid: 0, fee: 0, net: 0, gaps: { inPeriod: 0, undated: 0 } },
    }) });
    const card = within(await paymentReceipts());
    expect(card.getAllByText('—', { selector: '.er-figure' })).toHaveLength(4);
    api.verifyReceipts.mockResolvedValue({
      from: NOW - 30 * DAY, through: NOW,
      nodes: [{ nodeId: a.id, name: a.moniker, history: 'rpc-unavailable', unreadable: 0, matched: 0, chainOnly: 0, recordOnly: 0, different: 0, fees: 0 }],
    });
    const check = within(await receiptCheck());
    await userEvent.click(check.getByRole('button', { name: 'Start check' }));
    expect((await check.findByText('Fees in checked transactions')).nextElementSibling?.textContent).toBe('—');
    expect(check.getByText('Transaction history unavailable')).toBeTruthy();
  });

  it('shows a dash, never zero, for payments at nodes that could not be asked', async () => {
    const [a, b] = [node(1), node(2)];
    mount({ nodes: [a, b], rows: [row(a, 6), row(b, 4)], statuses: { [a.id]: { uncollectedDVPN: 1 } } });
    const cell = await waitFor(() => figure(/^Not collected yet/));
    // 1 tDVPN paid by users, less the 2% protocol fee.
    expect(within(cell).getByText('0.98')).toBeTruthy();
    expect(cell.querySelector('.er-caption')).toBeNull();
    expect(within(cell).getByTitle(/^Estimated after fee, 1 of 2 nodes reporting/)).toBeTruthy();
    const line = within(nodesCard()).getByText(b.moniker).closest('tr') as HTMLElement;
    expect(within(line).getAllByText('—').length).toBeGreaterThan(0);
  });

  it('keeps withdrawal pagination visible without an empty removal card', async () => {
    mount({ nodes: [node(1)] });
    await selectEarningsTab('Withdrawals');
    const table = within(screen.getByRole('region', { name: 'Withdrawals' }));
    expect(table.getByRole('group', { name: 'Rows per page' })).toBeTruthy();
    expect(table.getByText('No results')).toBeTruthy();
    expect((table.getByRole('button', { name: 'Next page' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByText(/^Node balances in removal/)).toBeNull();
  });

  it('pages removal balances beneath withdrawals and keeps the table collapsible', async () => {
    const nodes = Array.from({ length: 12 }, (_, i) => node(i + 1, { removalStage: 'stop' }));
    mount({ nodes });
    await selectEarningsTab('Withdrawals');
    const summary = await screen.findByText(/^Node balances in removal/);
    const details = summary.closest('details')!;
    const card = within(details);
    const withdrawals = screen.getByRole('region', { name: 'Withdrawals' });
    expect(withdrawals.nextElementSibling).toBe(details);
    expect(details.open).toBe(true);
    expect(card.getAllByRole('rowheader')).toHaveLength(10);
    await userEvent.click(card.getByRole('button', { name: 'Next page' }));
    expect(card.getAllByRole('rowheader').map(row => row.textContent)).toEqual(nodes.slice(10).map(n => n.moniker));
    await userEvent.click(within(card.getByRole('group', { name: 'Rows per page' })).getByRole('button', { name: '25' }));
    expect(card.getAllByRole('rowheader')).toHaveLength(12);
    expect((card.getByRole('button', { name: 'Next page' }) as HTMLButtonElement).disabled).toBe(true);
    await userEvent.click(summary);
    expect(details.open).toBe(false);
  });

  it('shows the contributing reading interval and separates removal funds by node and component', async () => {
    const [a, b, removing] = [
      node(1), node(2), node(3, { balanceDVPN: 0.75, keyBalanceReadAt: NOW - DAY, removalStage: 'stop' }),
    ];
    mount({ nodes: [a,b,removing], statuses: {
      [a.id]: { uncollectedDVPN: 1, vouchersReadAt: NOW - DAY },
      [b.id]: { uncollectedDVPN: 2, vouchersReadAt: NOW - 1000 },
      [removing.id]: { revenueDVPN: 0.5, chainCheckedAt: NOW - 1000, bondDVPN: 1 },
    } });
    expect(within(await waitFor(() => figure(/^Not collected yet/))).getByTitle(/^Estimated after fee, .*Readings from .* to /)).toBeTruthy();
    expect(screen.queryByText(/Node balances in removal/)).toBeNull();
    await selectEarningsTab('Withdrawals');
    const breakdown = screen.getAllByText(/Node balances in removal/).find((element) => element.tagName === 'SUMMARY')!;
    expect(breakdown.textContent).toContain('1.25');
    expect(breakdown.closest('details')!.open).toBe(true);
    const table = within(breakdown.closest('details')!).getByRole('table');
    expect(table.textContent).toContain('0.75 tDVPN');
    expect(table.textContent).toContain('0.50 tDVPN');
    expect(table.querySelectorAll('time')).toHaveLength(2);
    expect(within(table).getAllByRole('row')).toHaveLength(2);
  });

  it('adds revenue on chain and the node key balance into ready to withdraw, and claims it all in turn', async () => {
    const [a, b, idle] = [node(1, { balanceDVPN: 0.5 }), node(2), node(3)];
    mount({ nodes: [a, b, idle], rows: [row(a, 6), row(b, 4), row(idle, 0)], statuses: { [a.id]: { revenueDVPN: 1.5 }, [b.id]: { revenueDVPN: 1 }, [idle.id]: { revenueDVPN: 0 } } });
    expect(within(await waitFor(() => figure(/^Ready to withdraw/))).getByText('3.00')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Claim all (3.00)' }));
    expect(useApp.getState().confirmPrompt?.title).toBe('Withdraw rewards from 2 nodes?');
    useApp.getState().resolveConfirm(true);
    await waitFor(() => expect(withdraw).toHaveBeenCalledTimes(2));
    expect(withdraw.mock.calls.map((c) => c[0].nodeId)).toEqual([a.id, b.id]);
  });

  it('lists withdrawals with country flags, their kind and an explorer link', async () => {
    const n = node(1);
    mount({
      nodes: [n],
      payouts: [
        { id: 'p1', nodeId: n.id, moniker: n.moniker, at: NOW - DAY, amount: 2.5, txHash: 'SiG111', kind: 'withdraw' },
        { id: 'p2', nodeId: 'gone', moniker: 'old-node', country: 'SG', at: NOW - 2 * DAY, amount: 1.5, kind: 'sweep' },
      ],
    });
    await userEvent.click(within(await screen.findByRole('navigation',{name:'Earnings'})).getByRole('button',{name:'Withdrawals'}));
    const card=await screen.findByRole('region',{name:'Withdrawals'});
    const nodeFlag = within(card).getByRole('cell', { name: /node-0001/ }).querySelector('img');
    const removedNodeFlag = within(card).getByRole('cell', { name: /old-node/ }).querySelector('img');
    expect(nodeFlag).toBeTruthy();
    expect(removedNodeFlag).toBeTruthy();
    expect(nodeFlag?.src).not.toBe(removedNodeFlag?.src);
    expect(within(card).getByText('2.50')).toBeTruthy();
    expect(within(card).getByText('Returned when the node was removed')).toBeTruthy();
    expect(within(card).getByRole('link').getAttribute('href')).toBe('https://explorer.solana.com/tx/SiG111?cluster=devnet');
  });

  it('gives the monthly statement and exports the table that is open', async () => {
    const api = mount({ nodes: [node(1)], months: [{ month: '2026-11', earned: 12.5, bytes: 6e9, paid: 9, payouts: 3, nodes: 4, opening: 1, closing: 4.5 }] });
    await userEvent.click(within(await screen.findByRole('navigation',{name:'Earnings'})).getByRole('button',{name:'History'}));
    const card=await screen.findByRole('region',{name:'Earnings history'});
    expect(within(card).queryByText(/^Selected period/)).toBeNull();
    await userEvent.click(within(card).getByRole('button', { name: 'Month',pressed:false }));
    expect(await within(card).findByText('2026-11')).toBeTruthy();
    expect(within(card).getByText('12.50')).toBeTruthy();
    expect(within(card).getByText('4.50')).toBeTruthy();
    await userEvent.click(within(card).getByRole('button', { name: 'Export CSV' }));
    expect(api.exportCsv).toHaveBeenLastCalledWith('earnings-fleet-month-30d', expect.objectContaining({rows:expect.any(Array)}), 'w');
  });

  it('names the busiest hour', async () => {
    mount({ nodes: [node(1)] });
    expect(await screen.findByText('Most is earned between 14:00 and 15:00.')).toBeTruthy();
  });

  it('shows per-node receipt reconciliation with the historical coverage caveat', async () => {
    mount({ nodes: [node(1)], summary: summary({
      range: 'all', receiptReconciliation: { matchedNodes: 1, nodes: 2 },
      receipts: { count: 2, nodes: 2, paid: 10, fee: 1, net: 9, gaps: { inPeriod: 0, undated: 0 } },
    }) });
    const card = within(await receiptCheck());
    expect(card.getByText('Nodes whose totals match').nextElementSibling?.textContent).toBe('1 / 2');
    expect(card.getByText(/^Compare your saved payment receipts/)).toBeTruthy();
  });

  it('checks and exports the visible receipt scope, including a gap on one node', async () => {
    const a = node(1);
    const api = mount({ nodes: [a], summary: summary({
      receipts: { count: 1, nodes: 1, paid: 1, fee: 0.02, net: 0.98, gaps: { inPeriod: 0, undated: 0 } },
    }) });
    api.verifyReceipts.mockResolvedValue({
      from: NOW - 30 * DAY, through: NOW,
      nodes: [{ nodeId: a.id, name: a.moniker, history: 'logs-missing', unreadable: 1, matched: 1, chainOnly: 0, recordOnly: 0, different: 0, fees: 20_000 }],
    });
    const section = await receiptCheck();
    expect(within(section).queryByText('View results by node')).toBeNull();
    await userEvent.click(within(section).getByRole('button', { name: 'Start check' }));
    expect(api.verifyReceipts).toHaveBeenCalledWith({ range: '30d', nodeId: undefined }, NOW, expect.any(String), 'w');
    expect(await within(section).findByText('Review incomplete histories and receipt differences below.')).toBeTruthy();
    expect(within(section).getByText('View results by node').closest('details')?.open).toBe(true);
    expect(within(section).getByText('Transaction logs incomplete')).toBeTruthy();
    await userEvent.click(within(section).getByRole('button', { name: 'Close dialog' }));
    expect(screen.queryByRole('dialog', { name: 'Check records against Solana' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Check records against Solana', expanded: false }));
    expect(within(section).getByText('Transaction logs incomplete')).toBeTruthy();
    expect(api.verifyReceipts).toHaveBeenCalledTimes(1);
    await userEvent.click(within(section).getByRole('button', { name: 'Export CSV' }));
    expect(api.exportCsv).toHaveBeenCalledWith(`receipt-check-fleet-${NOW}`, expect.objectContaining({
      rows: [[a.id, a.moniker, new Date(NOW - 30 * DAY).toISOString(), new Date(NOW).toISOString(), 'logs-missing', 1, 1, 0, 0, 0, 20_000]],
    }), 'w');
    api.verifyReceipts.mockResolvedValue({ from: NOW - 30 * DAY, through: NOW, nodes: [] });
    await userEvent.click(within(section).getByRole('button', { name: 'Start check' }));
    expect(await within(section).findByText('No nodes to check')).toBeTruthy();
    expect(within(section).queryByText('View results by node')).toBeNull();
  });

  it('stops a pending receipt check and discards the late result', async () => {
    const a = node(1);
    const api = mount({ nodes: [a], summary: summary({
      receipts: { count: 1, nodes: 1, paid: 1, fee: 0.02, net: 0.98, gaps: { inPeriod: 0, undated: 0 } },
    }) });
    let finish!: (result: ReceiptVerification) => void;
    api.verifyReceipts.mockImplementation(() => new Promise<ReceiptVerification>((resolve) => { finish = resolve; }));
    const section = await receiptCheck();
    await userEvent.click(within(section).getByRole('button', { name: 'Start check' }));
    expect(within(section).queryByText('View results by node')).toBeNull();
    const id = api.verifyReceipts.mock.lastCall![2];
    await userEvent.click(within(section).getByRole('button', { name: 'Stop check' }));
    expect(api.cancelReceiptCheck).toHaveBeenCalledWith(id);
    finish({ from: NOW - 30 * DAY, through: NOW, nodes: [] });
    expect(within(section).getByText(/^Compare your saved payment receipts/)).toBeTruthy();
    expect(within(section).queryByText('No nodes to check')).toBeNull();
  });

  it('counts the users with an open channel from the nodes that could be asked', async () => {
    const [a, b] = [node(1), node(2)];
    mount({ nodes: [a, b], statuses: { [a.id]: { uncollectedDVPN: 0, payers: ['a', 'b', 'c'] } } });
    await selectEarningsTab('Direct payments');
    const strip = await screen.findByRole('region', { name: 'P2P payments summary' });
    expect(within(strip).getByTitle(/^With an open payment channel, 1 of 2 nodes reporting/).textContent).toBe('3');
  });

  it('points at running nodes that earned nothing, and filters to them', async () => {
    const [a, b] = [node(1), node(2)];
    mount({ nodes: [a, b], rows: [row(a, 6), row(b, 0)], statuses: { [a.id]: { answers: true }, [b.id]: { answers: true } } });
    const card = await waitFor(nodesCard);
    expect(within(card).getByText('1 running node earned nothing in this range.')).toBeTruthy();
    await userEvent.click(within(card).getByRole('button', { name: 'Show it' }));
    expect(bodyRows(card)).toHaveLength(1);
    expect(within(bodyRows(card)[0]).getByText(b.moniker)).toBeTruthy();
  });

  it('asks the ledger again when the range changes, and remembers the range', async () => {
    const api = mount({ nodes: [node(1)] });
    await waitFor(() => figure(/^Earned/));
    await userEvent.click(screen.getByRole('button', { name: '7 days' }));
    await waitFor(() => expect(api.summary).toHaveBeenLastCalledWith({ range: '7d', split: 'payment' }));
    expect(api.nodes).toHaveBeenLastCalledWith('7d', NOW);
    expect(window.localStorage.getItem('earnings.range')).toBe('7d');
  });
});

describe('Earnings by node at fleet size', () => {
  const fleet = Array.from({ length: 1000 }, (_, i) => node(i + 1));
  const rows = fleet.map((n, i) => row(n, i + 1));

  it('pages 1,000 nodes, best earner first', async () => {
    mount({ nodes: fleet, rows });
    const card = await waitFor(nodesCard);
    const lines = bodyRows(card);
    expect(lines.length).toBeLessThanOrEqual(100);
    expect(within(lines[0]).getByText('node-1000')).toBeTruthy();
    expect(within(card).getByText(/of 1,000/)).toBeTruthy();
  });

  it('filters by hosting and by search, and sorts by name', async () => {
    mount({ nodes: fleet, rows });
    const card = await waitFor(nodesCard);
    await userEvent.click(within(card).getByRole('button', { name: /^Local/ }));
    expect(within(card).getByText(/of 250/)).toBeTruthy();
    await userEvent.click(within(card).getByRole('button', { name: /^All/ }));
    await userEvent.type(within(card).getByRole('textbox', { name: 'Search nodes' }), 'node-0042');
    expect(bodyRows(card)).toHaveLength(1);
    await userEvent.clear(within(card).getByRole('textbox', { name: 'Search nodes' }));
    await userEvent.click(within(card).getByRole('button', { name: /^Node/ }));
    expect(within(bodyRows(card)[0]).getByText('node-0001')).toBeTruthy();
  });
});

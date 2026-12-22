import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { forgetKeptAnswers } from '../../src/renderer/src/screens/earnings-tabs/parts';

// The tabs keep their last answer between visits; each test starts without one.
beforeEach(() => forgetKeptAnswers());
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { DeployedNode, EarningsSummary, PaymentsAnswer } from '../../src/shared/types';
import type { LeaseRow, PaymentRow, PlanRow, SubscriptionsView } from '../../src/shared/payments';
import { Earnings } from '../../src/renderer/src/screens/Earnings';
import { useApp } from '../../src/renderer/src/store/app';

/**
 * The P2P payments and Subscriptions tabs: each shows only its own money, a node in two plans of one
 * provider is paid once, and what subscribers pay is never shown as income.
 */

const NOW = Date.now();
const DAY = 86_400_000;
const PROVIDER = 'AvgbyeBMw2hZ7VLyUgMaGCy4Xan7mmwDGmfactH64YrG';
const PLAN_A = 'CrLMRqPf6S1uo3WkF2WJLV4YgPUc4uVQGFrFKnQF8MMH';
const PLAN_B = '2FLjVAWPNnR3Q4A6suQwBWELeeBx4kzEB9QT41e2CWNa';

const summary = (payment?: 'p2p' | 'subscription'): EarningsSummary => ({
  range: '30d', start: NOW - 30 * DAY, end: NOW, bucket: 'day',
  keys: payment ? [payment] : ['p2p', 'subscription'],
  bars: [{ start: NOW - DAY, end: NOW, values: payment ? [payment === 'p2p' ? 7 : 3] : [7, 3], gap: false }],
  earned: payment === 'p2p' ? 7 : payment === 'subscription' ? 3 : 10,
  byType: { p2p: 7, subscription: 3, unsorted: 0 },
  bytes: 5e9, paid: 4, payouts: 1, lifetime: 10, firstAt: NOW - 40 * DAY, feeBps: 200, updatedAt: NOW,
  hours: Array.from({ length: 24 }, () => 0), coversRange: true,
});

const payment = (i: number, over: Partial<PaymentRow> = {}): PaymentRow => ({
  id: `p${i}`, signature: `signature${i}`.padEnd(64, 'x'), type: 'p2p', at: NOW - i * 60_000, nodeId: 'n1', moniker: 'paris-1',
  position: `channel${i}`, payer: 'GS7obxE99A7x2wYzQhs8abMGUhBPFYVjCYwEPQFzEJqq', paid: 1, fee: 0.02, net: 0.98, ...over,
});

const lease = (over: Partial<LeaseRow> = {}): LeaseRow => ({
  address: 'lease1', nodeId: 'n1', moniker: 'paris-1', provider: PROVIDER, state: 'paying', perHour: 0.1, measured: false,
  openedAt: NOW - DAY, earned: 3, perDay: 2.352, next30Days: 70.56, funded: 1.5, fundedUntil: NOW + DAY, ...over,
});

const plan = (address: string, over: Partial<PlanRow> = {}): PlanRow => ({
  address, provider: PROVIDER, price: 5, durationSeconds: 30 * 86_400, dataCapGb: 0, open: true, subscribers: 12,
  nodeIds: ['n1'], confirmedAt: NOW, current: true, ...over,
});

const view = (over: Partial<SubscriptionsView> = {}): SubscriptionsView => ({
  providers: [{ address: PROVIDER, answered: true, plans: [plan(PLAN_A), plan(PLAN_B, { price: 2 })], leases: [lease()], next30Days: 70.56 }],
  unleased: [], next30Days: 70.56, funded: 1.5, paying: 1, readAt: NOW, stale: false, reading: false, ...over,
});

const NONE = view({ providers: [], next30Days: 0, funded: 0, paying: 0, unleased: [{ nodeId: 'n1', moniker: 'paris-1', address: PLAN_A, perHour: 0.1 }] });

interface Fixture { view?: SubscriptionsView | Error; p2p?: PaymentRow[]; subscription?: PaymentRow[] }

function setup(f: Fixture = {}) {
  const answer = (rows: PaymentRow[]): PaymentsAnswer => ({ rows, total: rows.length });
  const api = {
    summary: vi.fn((q: { payment?: 'p2p' | 'subscription' }) => Promise.resolve(summary(q.payment))),
    nodes: vi.fn().mockResolvedValue([]),
    payouts: vi.fn().mockResolvedValue([]),
    months: vi.fn().mockResolvedValue([]),
    payments: vi.fn((q: { type: 'p2p' | 'subscription' }) => Promise.resolve(answer((q.type === 'p2p' ? f.p2p : f.subscription) ?? []))),
    subscriptions: vi.fn(() => (f.view instanceof Error ? Promise.reject(f.view) : Promise.resolve(f.view ?? view()))),
    exportCsv: vi.fn().mockResolvedValue({ ok: true, path: '/tmp/x.csv' }),
  };
  (globalThis as unknown as { window: { api: unknown } }).window.api = {
    earnings: api,
    events: { onChanged: () => () => undefined },
    nodes: { list: vi.fn().mockResolvedValue([]), status: vi.fn().mockRejectedValue(new Error('offline')), onLiveStatus: () => () => undefined },
  };
  const node = { id: 'n1', name: 'paris-1', moniker: 'paris-1', target: 'remote', status: 'online', createdAt: new Date(NOW - 40 * DAY).toISOString(), registeredOnChain: true } as DeployedNode;
  useApp.setState({
    route: { name: 'earnings' }, nodes: [node], liveStatuses: {}, toasts: [], confirmPrompt: null,
    wallet: { address: 'test-wallet', balanceDVPN: 0, createdAt: null, hasMnemonic: false },
    refreshStatus: vi.fn().mockResolvedValue({}), refreshNodes: vi.fn().mockResolvedValue(undefined),
  });
  return api;
}

async function open(tab: string, f: Fixture = {}) {
  const api = setup(f);
  render(<Earnings />);
  await userEvent.click(await screen.findByText(tab, { selector: 'nav button' }));
  return api;
}

const figure = (label: RegExp) => screen.getByText(label, { selector: '.er-label' }).closest('.er-kpi') as HTMLElement;

beforeEach(() => window.localStorage.clear());
afterEach(cleanup);

it('keeps the Earnings header and tab focus when switching from Nodes to Direct payments', async () => {
  await open('Nodes');
  const heading = screen.getByRole('heading', { name: 'Earnings', level: 1 });
  const navigation = screen.getByRole('navigation', { name: 'Earnings' });
  const direct = within(navigation).getByRole('button', { name: 'Direct payments' });
  direct.focus();
  await userEvent.keyboard('{Enter}');
  await screen.findByRole('region', { name: 'P2P payments summary' });
  expect(screen.getByRole('heading', { name: 'Earnings', level: 1 })).toBe(heading);
  expect(screen.getByRole('navigation', { name: 'Earnings' })).toBe(navigation);
  expect(document.activeElement).toBe(direct);
});

describe('P2P payments tab', () => {
  it.each([
    ['p2p', 'p2p', 'P2P earnings over time'],
    ['subscriptions', 'subscription', 'Subscription earnings over time'],
  ] as const)('keeps the chart controls on a scoped %s report', async (tab, payment, heading) => {
    const api = setup();
    render(<Earnings report={{ name: 'earnings', tab, range: '30d', nodeId: 'n1' }} />);
    const chart = within(await screen.findByRole('region', { name: heading }));
    await userEvent.click(chart.getByRole('button', { name: 'Hosting' }));
    expect(api.summary).toHaveBeenCalledWith({ range: '30d', payment, split: 'hosting', nodeId: 'n1' });
  });

  it('ranks nodes by direct earnings and keeps chart splits scoped to P2P', async () => {
    const api = setup();
    api.nodes.mockResolvedValue([
      { nodeId: 'n1', moniker: 'paris-1', earned: 5, p2p: 2, subscription: 3, directBilling: { gb: 2, hour: 0 } },
      { nodeId: 'n2', moniker: 'tokyo-2', country: 'JP', earned: 5, p2p: 5, subscription: 0, directBilling: { gb: 1, hour: 4 } },
    ]);
    render(<Earnings report={{ name: 'earnings', tab: 'p2p', range: '30d' }} />);
    const top = await screen.findByRole('table', { name: 'Top nodes (tDVPN)' });
    expect(within(top).getAllByRole('button').map(b => b.textContent)).toEqual(['tokyo-2', 'paris-1']);
    expect(within(top).getByRole('button', { name: 'tokyo-2' }).querySelector('img')?.getAttribute('src')).toContain('/jp.svg');
    expect(within(top).getByRole('button', { name: 'paris-1' }).title).toContain('Country not reported');
    expect(within(top).getByRole('button', { name: 'paris-1' }).querySelector('.country-flag-unknown')).toBeTruthy();
    const mix = screen.getByRole('table', { name: 'Earnings by payment type' });
    const chart = screen.getByRole('region', { name: 'P2P earnings over time' });
    const sidebar = chart.nextElementSibling;
    expect(sidebar?.classList.contains('report-overview-side')).toBe(true);
    expect(sidebar?.firstElementChild).toBe(mix.closest('section'));
    expect(sidebar?.lastElementChild).toBe(top.closest('section'));
    expect(within(mix).getByRole('row', { name: /P2P \(per GB\)/ }).textContent).toContain('3.00');
    expect(within(mix).getByRole('row', { name: /P2P \(hourly\)/ }).textContent).toContain('4.00');
    expect(within(mix).queryByText('Subscriptions')).toBeNull();
    await userEvent.click(within(screen.getByRole('group', { name: 'Split the chart by' })).getByRole('button', { name: 'Country' }));
    expect(api.summary).toHaveBeenCalledWith({ range: '30d', split: 'country', payment: 'p2p' });
  });
  it('shows only what users paid, one row per payment', async () => {
    await open('Direct payments', { p2p: [payment(1), payment(2, { moniker: 'tokyo-2', nodeId: 'n2' })] });
    const card = await screen.findByRole('region', { name: 'Payments from users' });
    expect(within(card).getAllByRole('row')).toHaveLength(3);
    expect(figure(/^Earned/).textContent).toContain('7.00');
    expect(screen.getByRole('region', { name: 'P2P payments summary' }).querySelector('.er-caption')).toBeNull();
    expect(within(card).getAllByText('+0.98')).toHaveLength(2);
    expect(screen.queryByText('Provider leases')).toBeNull();
  });

  it('shows a static timestamp and keeps the transaction link and copy actions in the row', async () => {
    const user = userEvent.setup();
    const p = payment(1);
    await open('Direct payments', { p2p: [p] });
    const card = await screen.findByRole('region', { name: 'Payments from users' });
    const row = within(card).getAllByRole('row')[1];
    expect(row.querySelector('time')?.dateTime).toBe(new Date(p.at).toISOString());
    expect(row.querySelector('details, summary, [aria-expanded]')).toBeNull();
    expect(within(row).getByRole('link', { name: /View transaction/ }).getAttribute('href')).toBe(`https://explorer.solana.com/tx/${p.signature}?cluster=devnet`);
    await user.click(within(row).getByRole('button', { name: /Copy address/ }));
    expect(await navigator.clipboard.readText()).toBe(p.payer);
    await user.click(within(row).getByRole('button', { name: /Copy transaction signature/ }));
    expect(await navigator.clipboard.readText()).toBe(p.signature);
  });

  it('finds a payment by node, user and transaction', async () => {
    await open('Direct payments', { p2p: [payment(1), payment(2, { moniker: 'tokyo-2', nodeId: 'n2' })] });
    const card = await screen.findByRole('region', { name: 'Payments from users' });
    const search = within(card).getByRole('textbox', { name: 'Search payments' });
    await userEvent.type(search, 'tokyo');
    expect(within(card).getAllByRole('row')).toHaveLength(2);
    await userEvent.clear(search);
    await userEvent.type(search, 'signature1');
    expect(within(card).getAllByRole('row')).toHaveLength(2);
    await userEvent.clear(search);
    await userEvent.type(search, 'nothing like it');
    expect(within(card).getByText('No payments match.')).toBeTruthy();
  });

  it('is open again the next time the page is opened', async () => {
    await open('Direct payments');
    await screen.findByRole('region', { name: 'Payments from users' });
    cleanup();
    setup();
    render(<Earnings />);
    expect(await screen.findByRole('region', { name: 'Payments from users' })).toBeTruthy();
  });
});

describe('Subscriptions tab', () => {
  it('fills the plan breakdown from every page of an older simulation', async () => {
    const api = setup();
    Object.assign(window.api, { simulation: { active: true } });
    const first = payment(1, { type: 'subscription', payer: PROVIDER, net: 1 });
    const last = payment(2, { type: 'subscription', payer: PROVIDER, net: 3 });
    api.payments.mockResolvedValueOnce({ rows: [first], total: 2, end: NOW })
      .mockResolvedValueOnce({ rows: [last], total: 2, end: NOW });
    render(<Earnings report={{ name: 'earnings', tab: 'subscriptions', range: '30d' }} />);
    const table = await screen.findByRole('table', { name: 'Subscription receipts by plan membership' });
    expect(within(table).getByText('Multiple plans').closest('tr')?.textContent).toContain('4.00');
    expect(api.payments).toHaveBeenCalledWith({ range: '30d', type: 'subscription', offset: 1, limit: 5000 }, NOW);
  });

  it('counts a shared lease once, separates unknown plans, and ranks subscription income', async () => {
    const api = setup({ subscription: [
      payment(1, { type: 'subscription', payer: PROVIDER, net: 2 }),
      payment(2, { type: 'subscription', payer: undefined, net: 1 }),
    ] });
    api.nodes.mockResolvedValue([
      { nodeId: 'n1', moniker: 'paris-1', earned: 5, p2p: 2, subscription: 3 },
      { nodeId: 'n2', moniker: 'direct-only', earned: 8, p2p: 8, subscription: 0 },
    ]);
    render(<Earnings report={{ name: 'earnings', tab: 'subscriptions', range: '30d' }} />);
    const breakdown = await screen.findByRole('table', { name: 'Subscription receipts by plan membership' });
    expect(within(breakdown).getByText('Multiple plans').closest('tr')?.textContent).toContain('2.00');
    expect(within(breakdown).getByText('Plan unknown').closest('tr')?.textContent).toContain('1.00');
    const top = screen.getByRole('table', { name: 'Top nodes (tDVPN)' });
    expect(within(top).getByText('paris-1')).toBeTruthy();
    expect(within(top).queryByText('direct-only')).toBeNull();
    await userEvent.click(within(screen.getByRole('region', { name: 'Subscription earnings over time' })).getByRole('button', { name: 'Hosting' }));
    expect(api.summary).toHaveBeenCalledWith({ range: '30d', payment: 'subscription', split: 'hosting' });
  });

  it('lists the plans with their nodes and counts one lease once', async () => {
    await open('Subscriptions');
    const card = await screen.findByRole('region', { name: 'Provider leases' });
    expect(within(card).queryByTitle(PLAN_A)).toBeNull();
    const details = within(card).getByRole('button', { name: 'Details' });
    expect(details.getAttribute('aria-expanded')).toBe('false');
    await userEvent.click(details);
    expect(details.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getAllByTitle(PLAN_A).length).toBeGreaterThan(0);
    expect(screen.getAllByTitle(PLAN_B).length).toBeGreaterThan(0);
    expect(screen.getAllByText('paris-1').length).toBeGreaterThanOrEqual(3); // in plan A, in plan B, and as the paid node
    expect(figure(/^Expected in 30 days/).textContent).toContain('70.56');
    expect(figure(/^Earned/).textContent).toContain('3.00');
    expect(figure(/^Remaining lease funding/).textContent).toContain('1.50');
  });

  it('switches subscription tables within one card below the chart and top nodes', async () => {
    await open('Subscriptions', {
      subscription: [payment(1, { type: 'subscription', payer: PROVIDER, country: 'FR' })],
      view: view({
        providers: [{ ...view().providers[0], leases: [lease({ country: 'FR' })] }],
        unleased: [{ ...NONE.unleased[0]!, nodeId: 'unleased-node', moniker: 'oslo-3', country: 'NO' }],
      }),
    });
    const card = await screen.findByRole('region', { name: 'Provider leases' });
    const selector = within(card).getByRole('group', { name: 'Subscriptions' });
    const menu = within(selector);
    expect(menu.getByRole('button', { name: 'Provider' }).getAttribute('aria-pressed')).toBe('true');
    await userEvent.type(within(card).getByRole('textbox', { name: 'Search provider, plan or node' }), 'paris');
    await userEvent.click(menu.getByRole('button', { name: 'By node' }));
    const leasedNode = within(card).getByRole('button', { name: 'Open paris-1' }).closest('td');
    expect(leasedNode?.querySelector('img')?.getAttribute('src')).toContain('/fr.svg');
    await userEvent.click(menu.getByRole('button', { name: 'Nodes without a provider lease' }));
    expect(screen.getByRole('region', { name: 'Nodes without a provider lease' })).toBe(card);
    const unleasedNode = within(card).getByText('oslo-3').closest('td');
    expect(unleasedNode?.querySelector('img')?.getAttribute('src')).toContain('/no.svg');
    const paymentView = menu.getByRole('button', { name: 'Subscription payments' });
    await userEvent.click(paymentView);
    expect(await screen.findByRole('region', { name: 'Payments from providers' })).toBe(card);
    expect(document.activeElement).toBe(paymentView);
    const payments = within(card);
    const nodeHeader = payments.getByRole('columnheader', { name: 'Node' });
    const nodeCell = payments.getByText('paris-1').closest('td');
    expect(nodeHeader.classList.contains('er-payment-node')).toBe(true);
    expect(nodeCell?.classList.contains('er-payment-node')).toBe(true);
    expect(nodeCell?.querySelector('img')?.getAttribute('src')).toContain('/fr.svg');
    await userEvent.click(menu.getByRole('button', { name: 'Provider' }));
    expect(screen.getByRole('region', { name: 'Provider leases' })).toBe(card);
    expect(within(card).getByRole('group', { name: 'Subscriptions' })).toBe(selector);
    expect((within(card).getByRole('textbox', { name: 'Search provider, plan or node' }) as HTMLInputElement).value).toBe('paris');
    const chart = screen.getByRole('region', { name: 'Subscription earnings over time' });
    const plans = screen.getByRole('region', { name: 'Subscription receipts by plan membership' });
    const top = screen.getByRole('region', { name: 'Top nodes' });
    const sidebar = chart.nextElementSibling;
    expect(sidebar?.classList.contains('report-overview-side')).toBe(true);
    expect(sidebar?.firstElementChild).toBe(plans);
    expect(plans.nextElementSibling).toBe(top);
  });

  it('keeps the plan receipt retry above Top nodes in the shared card', async () => {
    const api = setup({ subscription: [payment(1, { type: 'subscription', payer: PROVIDER })] });
    api.payments.mockRejectedValueOnce(new Error('Receipts unavailable'));
    render(<Earnings report={{ name: 'earnings', tab: 'subscriptions', range: '30d' }} />);
    const top = await screen.findByRole('region', { name: 'Top nodes' });
    const sidebar = top.parentElement!;
    await userEvent.click(await within(sidebar).findByRole('button', { name: 'Retry' }));
    const plans = await within(sidebar).findByRole('region', { name: 'Subscription receipts by plan membership' });
    expect(plans.nextElementSibling).toBe(top);
  });

  it('by node, shows every plan the node is in', async () => {
    await open('Subscriptions');
    await userEvent.click(await screen.findByText('By node', { selector: 'button, button *' }));
    const row = screen.getByRole('button', { name: 'Open paris-1' }).closest('tr')!;
    expect(within(row).getByTitle(PLAN_A)).toBeTruthy();
    expect(within(row).getByTitle(PLAN_B)).toBeTruthy();
    expect(row.textContent).toContain('70.56');
  });

  it('finds a provider across pages and keeps the same scope when regrouping and exporting', async () => {
    const other = Array.from({ length: 10 }, (_, i) => ({
      address: 'other-provider-' + i, answered: true, plans: [],
      leases: [lease({ address: 'other-lease-' + i, provider: 'other-provider-' + i, nodeId: 'n2', moniker: 'oslo' })], next30Days: 70.56,
    }));
    const api = await open('Subscriptions', { view: view({ providers: [...other, ...view().providers] }) });
    const card = await screen.findByRole('region', { name: 'Provider leases' });
    const input = within(card).getByRole('textbox', { name: 'Search provider, plan or node' });
    for (const query of ['Avgb…4YrG', PLAN_B.slice(-6), 'PARIS']) {
      await userEvent.clear(input);
      await userEvent.type(input, query);
      expect(within(card).getByTitle(PROVIDER)).toBeTruthy();
      expect(card.querySelectorAll('.er-provider')).toHaveLength(1);
    }
    await userEvent.clear(input);
    await userEvent.click(within(card).getAllByRole('button', { name: 'Only this provider' })[1]!);
    expect((input as HTMLInputElement).value).toBe(other[1]!.address);
    await userEvent.click(within(card).getByRole('button', { name: 'By node' }));
    expect(within(card).getByTitle('oslo')).toBeTruthy();
    expect(within(card).queryByTitle('paris-1')).toBeNull();
    await userEvent.click(within(card).getByRole('button', { name: 'Export this table' }));
    expect(api.exportCsv).toHaveBeenCalledWith('30d', 'leases', undefined, other[1]!.address, NOW);
    await userEvent.clear(input);
    await userEvent.type(input, 'absent-provider');
    expect(within(card).getByRole('status').textContent).toBe('No matching providers');
    expect((within(card).getByRole('button', { name: 'Export this table' }) as HTMLButtonElement).disabled).toBe(true);
    await userEvent.click(within(card).getByRole('button', { name: 'Clear search' }));
    expect(within(card).getByTitle('paris-1')).toBeTruthy();
  });

  it('expects nothing from a closing lease but keeps what it paid', async () => {
    const closing = lease({ state: 'closing', perDay: 0, next30Days: 0, funded: 0, fundedUntil: undefined });
    await open('Subscriptions', { view: view({ providers: [{ address: PROVIDER, answered: true, plans: [], leases: [closing], next30Days: 0 }], next30Days: 0, paying: 0 }) });
    expect(await screen.findByText('Closing')).toBeTruthy();
    const forecast = figure(/^Expected in 30 days/);
    expect(forecast.querySelector('.er-figure')?.getAttribute('title')).toContain('No provider is paying now');
    expect(screen.getByRole('region', { name: 'Subscriptions summary' }).querySelector('.er-caption')).toBeNull();
    expect(screen.getByText('Closing').closest('tr')!.textContent).toContain('3.00');
    await userEvent.click(within(screen.getByRole('region', { name: 'Provider leases' })).getByRole('button', { name: 'Details' }));
    const leaseTable = screen.getByText('Funded until').closest('table')!;
    expect(within(leaseTable).getByText('Closing').closest('tr')!.lastElementChild!.textContent).toBe('—'); // what is left goes back to the provider
  });

  it('says when the provider does not answer, and keeps the income', async () => {
    const silent = { ...view().providers[0]!, answered: false, plans: [plan(PLAN_A, { confirmedAt: NOW - 3_600_000, current: false })] };
    await open('Subscriptions', { view: view({ providers: [silent] }) });
    expect(await screen.findByText(/could not confirm its plans. They are shown as last seen/)).toBeTruthy();
    expect(figure(/^Expected in 30 days/).textContent).toContain('70.56');
  });

  it('explains how to get into a plan when no provider has added a node', async () => {
    await open('Subscriptions', { view: NONE });
    expect(await screen.findByText('Your nodes are in no subscription plan')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Nodes without a provider lease' }));
    const card = screen.getByRole('region', { name: 'Nodes without a provider lease' });
    expect(within(card).getByTitle(PLAN_A)).toBeTruthy();
    expect(card.textContent).toContain('70.56'); // 0.1 an hour, 30 days, after the 2% fee
  });

  it('offers a retry when nothing could be read', async () => {
    await open('Subscriptions', { view: new Error('offline') });
    expect(await screen.findByRole('button', { name: /Retry|Try again/ })).toBeTruthy();
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { forgetKeptAnswers } from '../../src/renderer/src/screens/earnings-tabs/parts';

// The tabs keep their last answer between visits; each test starts without one.
beforeEach(() => forgetKeptAnswers());
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { DeployedNode, EarningsMonth, EarningsNodeRow, EarningsRange, EarningsSummary, NodeLiveStatus, Payout } from '../../src/shared/types';
import { EARNINGS_RANGES } from '../../src/shared/types';
import { Earnings } from '../../src/renderer/src/screens/Earnings';
import { useApp } from '../../src/renderer/src/store/app';

/**
 * Rows A2 to A6 and A10 of "Full action coverage" in the Earnings plan: every combination of the
 * controls that act on each other, against answers worked out here and not by the page.
 */

const NOW = Date.now();
const DAY = 86_400_000;
const RANGE_NAME: Record<EarningsRange, string> = { '24h': '24 hours', '7d': '7 days', '30d': '30 days', '90d': '90 days', all: 'All time' };

interface Item {
  id: string;
  name: string;
  country: string;
  countryName: string;
  local: boolean;
  host?: string;
  removed?: boolean;
  online?: boolean;
  earned: number;
  gb: number;
  waiting?: number;
  ready: number;
}
// Waiting is unknown for delta (it could not be asked) and for removed nodes; delta and golf earn nothing.
const ITEMS: Item[] = [
  { id: 'n1', name: 'alpha', country: 'DE', countryName: 'Germany', local: false, host: '203.0.113.1', online: true, earned: 60, gb: 3, waiting: 5, ready: 2 },
  { id: 'n2', name: 'bravo', country: 'FR', countryName: 'France', local: true, online: true, earned: 40, gb: 8, waiting: 9, ready: 7 },
  { id: 'n3', name: 'charlie', country: 'DE', countryName: 'Germany', local: false, host: '203.0.113.2', online: true, earned: 25, gb: 1, waiting: 1, ready: 4 },
  { id: 'n4', name: 'delta', country: 'JP', countryName: 'Japan', local: false, host: '203.0.113.2', online: true, earned: 0, gb: 0, ready: 0 },
  { id: 'n5', name: 'echo', country: 'US', countryName: 'United States', local: false, host: '203.0.113.5', removed: true, earned: 15, gb: 5, ready: 0 },
  { id: 'n6', name: 'foxtrot', country: 'FR', countryName: 'France', local: true, removed: true, earned: 8, gb: 2, ready: 0 },
  { id: 'n7', name: 'golf', country: 'FR', countryName: 'France', local: true, online: true, earned: 0, gb: 0, waiting: 3, ready: 1 },
];

/** The fraction of each node's earnings that falls inside a range. */
const PART: Record<EarningsRange, number> = { '24h': 1, '7d': 2, '30d': 3, '90d': 4, all: 5 };

const toNode = (i: Item): DeployedNode => ({
  id: i.id, name: i.name, moniker: i.name, target: i.local ? 'local' : 'remote', host: i.host, status: 'online', country: i.country,
  createdAt: new Date(NOW - 90 * DAY).toISOString(), operatorAddress: '1111111111111111111111111111111', balanceDVPN: i.ready, balanceSOL: 0, registeredOnChain: true,
} as DeployedNode);
const toRow = (i: Item, range: EarningsRange): EarningsNodeRow => ({
  nodeId: i.id, moniker: i.name, country: i.country, target: i.local ? 'local' : 'remote', host: i.host,
  earned: i.earned * PART[range], earnedWithData: i.earned * PART[range], p2p: i.earned * PART[range], subscription: 0, bytes: i.gb * 1e9, lifetime: i.earned * 5, trend: Array(12).fill((i.earned * PART[range]) / 12), removedAt: i.removed ? NOW - DAY : undefined,
});

const payouts = (n: number): Payout[] => Array.from({ length: n }, (_, i) => ({ id: `p${i}`, nodeId: 'n1', moniker: `payout-${i + 1}`, at: NOW - i * 60_000, amount: 1, txHash: `sig${i}xxxxxxxxxxxxxxxx`, kind: 'withdraw' }) as Payout);
const months = (n: number): EarningsMonth[] => Array.from({ length: n }, (_, i) => {
  const d = new Date(2026, 11 - i, 1);
  return { month: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`, earned: i + 1, bytes: 1e9, paid: 0, payouts: 0, nodes: 1, opening: 0, closing: i + 1 };
});

const exportCsv = vi.fn();
function mount({ items = ITEMS, payoutsIn = () => payouts(2), monthRows = months(3) }: { items?: Item[]; payoutsIn?: (r: EarningsRange) => Payout[]; monthRows?: EarningsMonth[] } = {}) {
  exportCsv.mockReset().mockResolvedValue({ ok: true, path: '/tmp/x.csv' });
  const total = (r: EarningsRange) => items.reduce((s, i) => s + i.earned, 0) * PART[r];
  const summary = (range: EarningsRange): EarningsSummary => ({
    range, start: NOW - 30 * DAY, end: NOW, bucket: 'day', keys: ['cloud', 'local'], bars: [{ start: NOW - DAY, end: NOW, values: [total(range), 0], gap: false }],
    earned: total(range), byType: { p2p: total(range), subscription: 0, unsorted: 0 }, bytes: 5e9, paid: 0, payouts: 0, lifetime: total('all'), firstAt: NOW - 400 * DAY, feeBps: 0, updatedAt: NOW, hours: Array(24).fill(0), coversRange: true,
  });
  const nodes = items.filter((i) => !i.removed).map(toNode);
  const statuses = Object.fromEntries(items.filter((i) => !i.removed).map((i) => [i.id, { answers: i.online, uncollectedDVPN: i.waiting, revenueDVPN: 0 }]));
  (globalThis as unknown as { window: { api: unknown } }).window.api = {
    history:async()=>({columns:['month','earned_tdvpn'],rows:monthRows.map(m=>[m.month,m.earned])}),
    exportReportTable:exportCsv,
    earnings: {
      summary: vi.fn(({ range }: { range: EarningsRange }) => Promise.resolve(summary(range))),
      nodes: vi.fn((range: EarningsRange) => Promise.resolve(items.map((i) => toRow(i, range)))),
      payouts: vi.fn((range: EarningsRange) => Promise.resolve(payoutsIn(range))),
      months: vi.fn().mockResolvedValue(monthRows),
      exportCsv,
    },
    events: { onChanged: () => () => undefined },
    nodes: { withdraw: vi.fn(), list: vi.fn().mockResolvedValue(nodes), status: vi.fn().mockRejectedValue(new Error('offline')) },
  };
  useApp.setState({
    wallet: { address: 'wallet-a', balanceDVPN: 0, createdAt: null, hasMnemonic: true },
    route: { name: 'earnings' }, nodes, liveStatuses: statuses as unknown as Record<string, NodeLiveStatus>, refreshStatus: vi.fn().mockResolvedValue({}),
    refreshNodes: vi.fn().mockResolvedValue(undefined), toasts: [], confirmPrompt: null,
  });
  render(<Earnings />);
}

async function card(name:string) {
  const tab=name==='Earnings by node'?'Nodes':name==='Withdrawals'?'Withdrawals':name==='Earnings history'?'History':'Overview';
  const btn=within(await screen.findByRole('navigation',{name:'Earnings'})).getByRole('button',{name:tab});
  if(!btn.hasAttribute('aria-current'))fireEvent.click(btn);
  return screen.findByRole('region',{name:name==='Where it comes from'?/^Earnings by (payment type|country|hosting type|server)$/:name});
}
const option = (group: string, index: number) => within(screen.getByRole('group', { name: group })).getAllByRole('button')[index];
const setRange = async (range: EarningsRange) => {
  const b = option('Time range', EARNINGS_RANGES.indexOf(range));
  fireEvent.click(b);
  await waitFor(() => expect(b.getAttribute('aria-pressed')).toBe('true'));
};
const tableRows = (c: HTMLElement) => within(c).queryAllByRole('row').slice(1);
const names = (c: HTMLElement) => tableRows(c).map((r) => (r.querySelector('.er-name')??r.children[0]).textContent);

beforeEach(() => window.localStorage.clear());
afterEach(cleanup);

describe('A2: where it comes from, every grouping in every range', () => {
  const groups = ['hosting', 'country', 'server'] as const;
  const label = { hosting: (i: Item) => (i.local ? 'Local' : 'Cloud'), country: (i: Item) => i.countryName, server: (i: Item) => (i.local ? 'This computer' : i.host!) };
  it.each(EARNINGS_RANGES.flatMap((range) => groups.map((by) => ({ range, by }))))('$range by $by', async ({ range, by }) => {
    mount();
    await card('Where it comes from');
    await setRange(range);
    const c = await card('Where it comes from');
    fireEvent.click(option('Group earnings by', 1 + groups.indexOf(by))); // Payment is the first choice
    const want = new Map<string, number>();
    for (const i of ITEMS) if (i.earned) want.set(label[by](i), (want.get(label[by](i)) ?? 0) + i.earned * PART[range]);
    await waitFor(() => {
      const got = within(c).getAllByRole('row').slice(1).map((li) => [li.querySelector('.er-share-name')!.getAttribute('title'), parseFloat(li.querySelector('.er-share-amount')!.textContent!.replace(/,/g, ''))]);
      expect(got).toEqual([...want].sort((a, b) => b[1] - a[1]));
    });
  });

  it('folds a long list into Other without losing an amount', async () => {
    const many = Array.from({ length: 9 }, (_, i): Item => ({ id: `m${i}`, name: `m${i}`, country: 'DE', countryName: 'Germany', local: false, host: `10.0.0.${i}`, online: true, earned: i + 1, gb: 1, waiting: 0, ready: 0 }));
    mount({ items: many });
    await card('Where it comes from');
    await setRange('24h');
    const c = await card('Where it comes from');
    fireEvent.click(option('Group earnings by', 3));
    await waitFor(() => {
      const amounts = within(c).getAllByRole('row').slice(1).map((li) => parseFloat(li.querySelector('.er-share-amount')!.textContent!));
      expect(amounts).toEqual([9, 8, 7, 6, 5, 10]);
    });
  });
});

const FILTERS = ['all', 'local', 'cloud', 'removed', 'idle'] as const;
const keep: Record<(typeof FILTERS)[number], (i: Item) => boolean> = {
  all: () => true,
  local: (i) => !i.removed && i.local,
  cloud: (i) => !i.removed && !i.local,
  removed: (i) => Boolean(i.removed),
  idle: (i) => !i.removed && Boolean(i.online) && i.earned === 0,
};
function choose(c: HTMLElement, filter: (typeof FILTERS)[number]) {
  if (filter === 'idle') fireEvent.click(within(c).getByRole('button', { name: /^Show (it|them)$/ }));
  else fireEvent.click(option('Filter by hosting', FILTERS.indexOf(filter)));
}

describe('A3: every filter with every column, both ways, with and without a search', () => {
  // An unknown value sorts as the lowest one; equal values go by name.
  const columns: Record<string, (i: Item) => number | string> = {
    Node: (i) => i.name,
    Earned: (i) => i.earned,
    'Data sold': (i) => i.gb,
    'Per GB': (i) => (i.gb ? i.earned / i.gb : -1),
    'Not collected': (i) => (i.removed ? -1 : (i.waiting ?? -1)),
    'Ready to withdraw': (i) => i.ready,
  };
  const cases = FILTERS.flatMap((filter) => Object.keys(columns).flatMap((column) => ['descending', 'ascending'].flatMap((dir) => ['', 'a'].map((search) => ({ filter, column, dir, search })))));
  it.each(cases)('$filter, $column $dir, search "$search"', async ({ filter, column, dir, search }) => {
    mount();
    const c = await card('Earnings by node');
    await waitFor(() => expect(tableRows(c)).toHaveLength(ITEMS.length));
    choose(c, filter);
    if (search) fireEvent.change(within(c).getByRole('textbox', { name: 'Search nodes' }), { target: { value: search } });
    const want = ITEMS.filter((i) => keep[filter](i) && (!search || [i.name, i.host ?? '', i.countryName].some((v) => v.toLowerCase().includes(search))));
    if (!want.length) {
      expect(within(c).getByText('No nodes match.')).toBeTruthy();
      return;
    }
    const header = () => within(c).getByRole('columnheader', { name: new RegExp(`^${column}`) });
    for (let i = 0; i < 3 && header().getAttribute('aria-sort') !== dir; i++) fireEvent.click(within(header()).getByRole('button'));
    expect(header().getAttribute('aria-sort')).toBe(dir);
    const value = columns[column];
    const sign = dir === 'descending' ? -1 : 1;
    want.sort((a, b) => {
      const [x, y] = [value(a), value(b)];
      return (x === y ? 0 : x < y ? -sign : sign) || a.name.localeCompare(b.name);
    });
    expect(names(c)).toEqual(want.map((i) => i.name));
  });
});

describe('A4: search on every filter', () => {
  const finds: Array<[string, (i: Item) => boolean]> = [
    ['CHAR', (i) => i.name === 'charlie'],
    ['113.2', (i) => i.host === '203.0.113.2'],
    ['  france ', (i) => i.countryName === 'France'],
    ['nothing like this', () => false],
  ];
  it.each(FILTERS.flatMap((filter) => finds.map(([text, match]) => ({ filter, text, match }))))('$filter, "$text", then cleared', async ({ filter, text, match }) => {
    mount();
    const c = await card('Earnings by node');
    await waitFor(() => expect(tableRows(c)).toHaveLength(ITEMS.length));
    choose(c, filter);
    const inFilter = ITEMS.filter(keep[filter]);
    fireEvent.change(within(c).getByRole('textbox', { name: 'Search nodes' }), { target: { value: text } });
    expect(names(c).sort()).toEqual(inFilter.filter(match).map((i) => i.name).sort());
    if (!inFilter.some(match)) expect(within(c).getByText('No nodes match.')).toBeTruthy();
    fireEvent.click(within(c).getByRole('button', { name: 'Clear search' }));
    expect(names(c).sort()).toEqual(inFilter.map((i) => i.name).sort());
  });
});

describe('A5: the pager of all three tables', () => {
  const fleet = Array.from({ length: 237 }, (_, i): Item => ({ id: `f${i}`, name: `f${String(i).padStart(3, '0')}`, country: 'DE', countryName: 'Germany', local: i < 12, host: i < 12 ? undefined : '10.0.0.1', online: true, earned: 237 - i, gb: 1, waiting: 0, ready: 0 }));
  const tables = [
    { table: 'nodes', region: 'Earnings by node', total: 237 },
    { table: 'payouts', region: 'Withdrawals', total: 237 },
    { table: 'months', region: 'Earnings history', total: 237 },
  ];
  it.each(tables.flatMap((x) => [10, 25, 50, 100].map((size) => ({ ...x, size }))))('$table at $size rows: first, every next, last and back', async ({ table, region, total, size }) => {
    mount({ items: fleet, payoutsIn: () => payouts(237), monthRows: months(237) });
    const c = await card(region);
    if (table === 'months') await within(c).findAllByRole('columnheader');
    const go = (name: string) => within(c).getByRole('button', { name }) as HTMLButtonElement;
    fireEvent.click(within(within(c).getByRole('group', { name: 'Rows per page' })).getByRole('button', { name: String(size) }));
    expect(go('Previous page').disabled).toBe(true);
    const seen: Array<string | null> = [];
    for (let guard = 0; guard < 30; guard++) {
      const expectedRows = Math.min(size, total - seen.length);
      expect(tableRows(c).length).toBe(expectedRows);
      expect(c.querySelector('.data-viewport')?.hasAttribute('data-full-page')).toBe(expectedRows === size);
      seen.push(...names(c));
      if (go('Next page').disabled) break;
      fireEvent.click(go('Next page'));
    }
    expect(seen).toHaveLength(total);
    expect(new Set(seen).size).toBe(total);
    fireEvent.click(go('Previous page'));
    expect(tableRows(c)).toHaveLength(size);
  });

  it('never shows an empty page when a filter or a search shortens the list on the last page', async () => {
    mount({ items: fleet });
    const c = await card('Earnings by node');
    for (let i = 0; i < 23; i++) fireEvent.click(within(c).getByRole('button', { name: 'Next page' }));
    expect(tableRows(c)).toHaveLength(7);
    choose(c, 'local');
    expect(tableRows(c).length).toBeGreaterThan(0);
    fireEvent.change(within(c).getByRole('textbox', { name: 'Search nodes' }), { target: { value: 'f001' } });
    expect(names(c)).toEqual(['f001']);
  });

  it.each([['5', 5], ['24', 24], ['0', 1], ['25', 1], ['-3', 1], ['2.5', 1], ['', 1]] as const)('jump to "%s" lands on page %i', async (typed, page) => {
    mount({ items: fleet });
    const c = await card('Earnings by node');
    const box = within(c).getByRole('spinbutton', { name: 'Go to page' }) as HTMLInputElement;
    fireEvent.change(box, { target: { value: typed } });
    fireEvent.keyDown(box, { key: 'Enter' });
    expect((within(c).getByRole('spinbutton', { name: 'Go to page' }) as HTMLInputElement).defaultValue).toBe(String(page));
  });
});

describe('A6: the export buttons pass the table and the range that are on screen', () => {
  const buttons = [['earnings', undefined], ['payouts', 0], ['months', 1]] as const;
  const press = async (tab: 0 | 1 | undefined) => {
    if(tab===undefined){await card('Earnings summary');fireEvent.click(screen.getByRole('button',{name:'Export CSV'}))}
    else {
      const c=await card(tab===0?'Withdrawals':'Earnings history');
      const button=await within(c).findByRole('button',{name:tab===0?'Export this table':'Export CSV'});
      await waitFor(()=>expect((button as HTMLButtonElement).disabled).toBe(false));
      fireEvent.click(button);
    }
  };
  it.each(EARNINGS_RANGES.flatMap((range) => buttons.map(([what, tab]) => ({ range, what, tab }))))('$what $range', async ({ range, what, tab }) => {
    mount();
    await card('Earnings summary');
    await setRange(range);
    await press(tab);
    if(tab===1) expect(exportCsv).toHaveBeenCalledWith(expect.stringMatching(/^earnings-fleet-/),expect.objectContaining({rows:expect.any(Array)}),'wallet-a');
    else expect(exportCsv.mock.calls).toEqual([[range, what, undefined, undefined, expect.any(Number)]]);
    await waitFor(() => expect(useApp.getState().toasts.map((x) => [x.tone, x.body])).toEqual([['success', '/tmp/x.csv']]));
  });

  it.each(buttons)('%s: cancel says nothing, a failure says why', async (_what, tab) => {
    mount();
    await card('Earnings history');
    exportCsv.mockResolvedValueOnce({ ok: false, cancelled: true });
    await press(tab);
    await waitFor(() => expect(exportCsv).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 0));
    expect(useApp.getState().toasts).toEqual([]);
    exportCsv.mockResolvedValueOnce({ ok: false, error: 'The file is open in another program.' });
    await press(tab);
    await waitFor(() => expect(useApp.getState().toasts.map((x) => [x.tone, x.body])).toEqual([['error', 'The file is open in another program.']]));
  });
});

describe('A10: both history tables in every range', () => {
  const count: Record<EarningsRange, number> = { '24h': 0, '7d': 1, '30d': 2, '90d': 3, all: 4 };
  it.each(EARNINGS_RANGES)('%s', async (range) => {
    mount({ payoutsIn: (r) => payouts(count[r]) });
    await card('Withdrawals');
    await setRange(range);
    const c = await card('Withdrawals');
    if (count[range] === 0) await waitFor(() => expect(within(c).getByText('No earnings were withdrawn in this range.')).toBeTruthy());
    else await waitFor(() => expect(tableRows(c)).toHaveLength(count[range]));
    const history=await card('Earnings history');await waitFor(()=>expect(tableRows(history)).toHaveLength(3));
  });

  it('names every range', async () => {
    mount();
    await card('Earnings history');
    for (const r of EARNINGS_RANGES) expect(option('Time range', EARNINGS_RANGES.indexOf(r)).textContent).toBe(RANGE_NAME[r]);
  });
});

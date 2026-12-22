import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { EARNINGS_RANGES, type DeployedNode, type EarningsRange, type NodeLiveStatus } from '../../src/shared/types';
import type { PaidBy, UsageFilter, UsageMonth, UsageNodeRow, UsageQuery, UsageSessionRow, UsageSplit, UsagePeople, UsageSummary, UsageUserPage, UsageUserRow } from '../../src/shared/usage';
import { Usage } from '../../src/renderer/src/screens/Usage';
import { Topbar } from '../../src/renderer/src/components/Topbar';
import { setLocale, t } from '../../src/renderer/src/i18n';
import { useApp, type Route } from '../../src/renderer/src/store/app';
import { DEFAULT_VIEW, removeLegacyPageData, savedView, saveView } from '../../src/renderer/src/lib/usage-view';

/**
 * Rows A1 to A7 of "Full action coverage" in the Usage plan: every combination of the controls that
 * act on each other. The expected figures come from the table of facts below, added up and written
 * out here and not by the page. Found by text, role and element, not by class.
 */

const NOW = Date.now();
const DAY = 86_400_000;
const GB = 1e9;
const HOUR = 3600;
const RANGE_NAME: Record<EarningsRange, string> = { '24h': '24 hours', '7d': '7 days', '30d': '30 days', '90d': '90 days', all: 'All time' };
/** How much of each fact falls inside a range. */
const PART: Record<EarningsRange, number> = { '24h': 1, '7d': 2, '30d': 3, '90d': 4, all: 5 };
const PAID: PaidBy[] = ['subscription', 'gb', 'hour', 'unknown'];
const PAID_NAME: Record<PaidBy, string> = { subscription: 'Subscriptions', gb: 'P2P (per GB)', hour: 'P2P (hourly)', unknown: 'Not reported' };
const PROTOCOL_NAME: Record<string, string> = { wireguard: 'WireGuard', amneziawg: 'AmneziaWG', v2ray: 'V2Ray', xray: 'Xray', openvpn: 'OpenVPN', hysteria2: 'Hysteria2', '': 'Not reported' };
const COUNTRY_NAME: Record<string, string> = { DE: 'Germany', FR: 'France', JP: 'Japan', US: 'United States' };

// ─── Facts ───

interface Item {
  id: string;
  name: string;
  country?: string;
  local: boolean;
  host?: string;
  removed?: boolean;
  lastUsedAt?: number;
}
const id = (n: number): string => `${String(n).repeat(8)}-0000-4000-8000-000000000000`;
const ITEMS: Item[] = [
  { id: id(1), name: 'alpha', country: 'DE', local: false, host: '203.0.113.1', lastUsedAt: NOW - 1 * 3_600_000 },
  { id: id(2), name: 'bravo', country: 'FR', local: true, lastUsedAt: NOW - 5 * 3_600_000 },
  { id: id(3), name: 'charlie', country: 'DE', local: false, host: '203.0.113.2', lastUsedAt: NOW - 2 * 3_600_000 },
  { id: id(4), name: 'delta', country: 'JP', local: false, host: '203.0.113.4' }, // never used
  { id: id(5), name: 'echo', country: 'US', local: false, host: '203.0.113.5', removed: true, lastUsedAt: NOW - 9 * DAY },
  { id: id(6), name: 'foxtrot', country: 'FR', local: true, removed: true, lastUsedAt: NOW - 12 * DAY },
  { id: id(7), name: 'golf', local: false, host: '203.0.113.7', lastUsedAt: NOW - 3 * 3_600_000 }, // country not known
];

interface Fact {
  node: string;
  paidBy: PaidBy;
  protocol: string;
  rx: number;
  tx: number;
  seconds: number;
  sessions: number;
}
const fact = (n: number, paidBy: PaidBy, protocol: string, rx: number, tx: number, hours: number, sessions: number): Fact => ({ node: id(n), paidBy, protocol, rx: Math.round(rx * GB), tx: Math.round(tx * GB), seconds: hours * HOUR, sessions });
// No two totals of one split are equal, so the order of the series has one right answer.
const FACTS: Fact[] = [
  fact(1, 'subscription', 'wireguard', 1, 20, 4, 3), fact(1, 'gb', 'xray', 2, 11, 9, 2), fact(1, 'hour', 'openvpn', 0.5, 3, 30, 1),
  fact(2, 'gb', 'wireguard', 3, 40, 2, 5), fact(2, 'hour', 'amneziawg', 0.25, 1, 14, 2),
  fact(3, 'subscription', 'hysteria2', 0.1, 5, 50, 7), fact(3, 'unknown', '', 0.7, 6, 1, 1),
  fact(5, 'gb', 'v2ray', 1.33, 9, 8, 4), fact(6, 'hour', 'xray', 0.4, 2, 21, 1), fact(7, 'subscription', 'openvpn', 0.9, 7, 3, 2),
];

const WALLETS = [...'ABCDEFGHJKLM'].map((c) => c.repeat(44));
/** The users behind a fact: two wallets, or one when it is a single session. Some wallets are in several facts. */
const whoOf = (f: Fact): string[] => {
  const i = FACTS.indexOf(f);
  return f.sessions === 1 ? [WALLETS[i % 7]] : [WALLETS[i % 7], WALLETS[(i % 5) + 7]];
};
const usersIn = (facts: readonly Fact[]): string[] => [...new Set(facts.flatMap(whoOf))];
/** Every third wallet was there before the range; the first two are connected now. */
const wasThere = (w: string): boolean => WALLETS.indexOf(w) % 3 === 0;

function peopleOf(facts: readonly Fact[]): UsagePeople {
  const all = usersIn(facts);
  const returning = all.filter(wasThere).length;
  return {
    users: all.length, fresh: all.length - returning, returning, unnamed: 0, now: all.filter((w) => WALLETS.indexOf(w) < 2).length, nowUnnamed: 0,
    nowSessions: all.filter((w) => WALLETS.indexOf(w) < 2).length, nowNodes: 3, previous: 4, previousUnnamed: 0,
    byPayment: Object.fromEntries(PAID.map((k) => [k, usersIn(facts.filter((f) => f.paidBy === k)).length])) as UsagePeople['byPayment'],
    bars: [0, 1].map((i) => ({ start: NOW - (2 - i) * DAY, end: NOW - (1 - i) * DAY, values: i ? [returning, all.length - returning] : [returning, 0], gap: false })),
  };
}

/** The users table: figures of its own, so a figure from another part of the page cannot pass for them. */
const userRow = (user: string): UsageUserRow => {
  const i = WALLETS.indexOf(user);
  return {
    user, nodes: (i * 5) % 12 + 1, paidBy: usersPaidBy(user), firstAt: NOW - (i + 3) * DAY, lastAt: NOW - ((i * 7) % 12 + 1) * HOUR * 1000, connected: i < 2,
    rx: GB, tx: ((i * 5 + 3) % 12 + 1) * GB, seconds: ((i * 7 + 2) % 12 + 1) * HOUR, sessions: (i * 11) % 12 + 1,
  };
};
const usersPaidBy = (user: string): PaidBy[] => PAID.filter((k) => FACTS.some((f) => f.paidBy === k && whoOf(f).includes(user)));

const item = (nodeId: string): Item => ITEMS.find((i) => i.id === nodeId)!;
const nodeMatches = (i: Item, f: UsageFilter): boolean =>
  (!f.nodeId || f.nodeId.includes(i.id)) && (!f.hosting || f.hosting.includes(i.local ? 'local' : 'cloud')) && (!f.country || f.country.includes(i.country ?? '??'));
const pickFacts = (f: UsageFilter = {}): Fact[] =>
  FACTS.filter((x) => nodeMatches(item(x.node), f) && (!f.paidBy || f.paidBy.includes(x.paidBy)) && (!f.protocol || f.protocol.includes(x.protocol)));
const add = (facts: readonly Fact[], of: (f: Fact) => number): number => facts.reduce((s, f) => s + of(f), 0);
const bytesOf = (f: Fact): number => f.rx + f.tx;
const amountOf = (measure: 'data' | 'time') => (f: Fact): number => (measure === 'data' ? bytesOf(f) : f.seconds);

// ─── The figures as the page should write them ───

/** `largest` is the largest amount of the column or card: it sets the decimals of every figure in it. */
const figure = (n: number, largest: number): string => {
  const digits = largest >= 1000 ? 0 : largest >= 100 ? 1 : 2;
  const write = (x: number): string => x.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
  const least = 1 / 10 ** digits;
  return n === 0 ? '0' : n < least / 2 ? `< ${write(least)}` : write(n);
};
const gb = (bytes: number, largest = bytes): string => figure(bytes / GB, largest / GB);
const hours = (seconds: number, largest = seconds): string => figure(seconds / HOUR, largest / HOUR);
const written = (measure: 'data' | 'time', n: number, largest: number): string => (measure === 'data' ? `${gb(n, largest)} GB` : `${hours(n, largest)} hours`);

// ─── The ledger's answers, from the same facts ───

const splitKey: Record<Exclude<UsageSplit, 'none' | 'direction'>, (f: Fact) => string> = {
  payment: (f) => f.paidBy, protocol: (f) => f.protocol || 'unknown', node: (f) => f.node,
  hosting: (f) => (item(f.node).local ? 'local' : 'cloud'), country: (f) => item(f.node).country ?? '??',
};

/** Keys and their totals in the order the chart shows them. */
function series(split: UsageSplit, measure: 'data' | 'time', facts: readonly Fact[]): Array<[key: string, total: number]> {
  if (split === 'direction') return [['tx', add(facts, (f) => f.tx)], ['rx', add(facts, (f) => f.rx)]];
  if (split === 'none') return [['all', add(facts, amountOf(measure))]];
  const sums = new Map<string, number>();
  for (const f of facts) sums.set(splitKey[split](f), (sums.get(splitKey[split](f)) ?? 0) + amountOf(measure)(f));
  if (split === 'payment') return PAID.filter((k) => k !== 'unknown' || sums.has(k)).map((k) => [k, sums.get(k) ?? 0]);
  if (split === 'hosting') return [['cloud', sums.get('cloud') ?? 0], ['local', sums.get('local') ?? 0]];
  const list = [...sums].sort((a, b) => b[1] - a[1]);
  const rest = list.slice(3).reduce((s, [, v]) => s + v, 0);
  return rest > 0 ? [...list.slice(0, 3), ['other', rest]] : list;
}

const seriesName = (split: UsageSplit, key: string): string => {
  if (key === 'other') return 'Other';
  if (split === 'payment') return PAID_NAME[key as PaidBy];
  if (split === 'protocol') return PROTOCOL_NAME[key === 'unknown' ? '' : key];
  if (split === 'node') return item(key).name;
  if (split === 'hosting') return key === 'cloud' ? 'Cloud' : 'Local';
  if (split === 'country') return COUNTRY_NAME[key] ?? 'Unknown';
  return key === 'tx' ? 'Downloaded' : 'Uploaded';
};

function summaryOf(q: UsageQuery): UsageSummary {
  const facts = pickFacts(q.filter);
  const part = PART[q.range];
  const keys = series(q.split, q.measure, facts);
  const totals = (list: readonly Fact[]) => ({ rx: add(list, (f) => f.rx) * part, tx: add(list, (f) => f.tx) * part, seconds: add(list, (f) => f.seconds) * part, sessions: add(list, (f) => f.sessions) * part });
  return {
    range: q.range, split: q.split, measure: q.measure, bucket: 'day', start: NOW - 30 * DAY, end: NOW, keys: keys.map(([k]) => k),
    // Two days of about one and two thirds, in whole bytes.
    bars: [(v: number) => Math.floor(v / 3), (v: number) => v - Math.floor(v / 3)].map((of, i) => ({ start: NOW - (2 - i) * DAY, end: NOW - (1 - i) * DAY, values: keys.map(([, v]) => of(v * part)), gap: false })),
    mixed: 0, ...totals(facts), byPayment: Object.fromEntries(PAID.map((k) => [k, { ...totals(facts.filter((f) => f.paidBy === k)), mixed: 0 }])) as UsageSummary['byPayment'],
    byProtocol: [...new Set(facts.map((f) => f.protocol))].map((protocol) => {
      const own = facts.filter((f) => f.protocol === protocol);
      return { protocol, bytes: add(own, bytesOf) * part, seconds: add(own, (f) => f.seconds) * part };
    }),
    people: peopleOf(facts), hours: Array(24).fill(0), leasedSeconds: 0, leaseProviders: 0, firstAt: NOW - 400 * DAY, updatedAt: NOW - 60_000, coversRange: true, incompleteNodes: 0,
  };
}

function nodesOf(q: Partial<UsageQuery>, items: readonly Item[] = ITEMS): UsageNodeRow[] {
  const part = PART[q.range ?? '30d'];
  return items.filter((i) => nodeMatches(i, q.filter ?? {})).map((i) => {
    const own = pickFacts(q.filter).filter((f) => f.node === i.id);
    return {
      nodeId: i.id, moniker: i.name, country: i.country, target: i.local ? 'local' : 'remote', host: i.host, removedAt: i.removed ? NOW - DAY : undefined,
      rx: add(own, (f) => f.rx) * part, tx: add(own, (f) => f.tx) * part, mixed: 0, seconds: add(own, (f) => f.seconds) * part, sessions: add(own, (f) => f.sessions) * part,
      byPayment: Object.fromEntries(PAID.map((k) => [k, { bytes: add(own.filter((f) => f.paidBy === k), bytesOf) * part, seconds: add(own.filter((f) => f.paidBy === k), (f) => f.seconds) * part }])) as UsageNodeRow['byPayment'],
      trend: Array(12).fill(1), lastUsedAt: i.lastUsedAt, leasedSeconds: 0, incomplete: false, users: usersIn(own).length, unnamed: 0,
    };
  });
}

const SESSIONS = 23;
const sessionRow = (nodeId: string, i: number): UsageSessionRow => ({
  nodeId, moniker: item(nodeId).name, id: `${nodeId}-${i}`, paidBy: PAID[i % 4], protocol: 'xray', user: `User${String(i).padStart(2, '0')}xxxxxxxxxxxxxxxx`, startedAt: NOW - i * 3_600_000, endedAt: NOW - i * 3_600_000 + 60_000,
  lost: false, rx: (i + 1) * GB, tx: (i + 1) * 10 * GB, seconds: 60 * (i + 1),
});

// ─── The page ───

const api = {
  summary: vi.fn(), users: vi.fn(), nodes: vi.fn(), sessions: vi.fn(), months: vi.fn(), exportCsv: vi.fn(),
};
const refreshStatus = vi.fn();
const refreshNodes = vi.fn();
const navigate = vi.fn();

function mount({ items = ITEMS, months = [] }: { items?: Item[]; months?: UsageMonth[] } = {}): void {
  api.summary.mockReset().mockImplementation((q: UsageQuery) => Promise.resolve(summaryOf(q)));
  api.nodes.mockReset().mockImplementation((q: Partial<UsageQuery>) => Promise.resolve(nodesOf(q, items)));
  api.sessions.mockReset().mockImplementation((q: UsageQuery, page: { limit: number; offset: number }) => {
    const nodeId = q.filter.nodeId?.[0] ?? id(1);
    return Promise.resolve({ total: SESSIONS, rows: Array.from({ length: SESSIONS }, (_, i) => sessionRow(nodeId, i)).slice(page.offset, page.offset + page.limit) });
  });
  api.users.mockReset().mockImplementation((q: UsageQuery, page: UsageUserPage) => {
    const value = (u: UsageUserRow): number => (page.sort === 'time' ? u.seconds : page.sort === 'sessions' ? u.sessions : page.sort === 'nodes' ? u.nodes : page.sort === 'last' ? (u.connected ? Infinity : u.lastAt) : u.rx + u.tx);
    const rows = usersIn(pickFacts(q.filter)).filter((w) => w.toLowerCase().includes((page.search ?? '').toLowerCase())).map(userRow)
      .sort((a, b) => (value(a) === value(b) ? (a.user < b.user ? -1 : 1) : (value(a) < value(b)) === Boolean(page.up) ? -1 : 1));
    return Promise.resolve({ total: rows.length, rows: rows.slice(page.offset, page.offset + page.limit), unnamed: { rx: 0, tx: 0, seconds: 0, sessions: 0 } });
  });
  api.months.mockReset().mockResolvedValue(months);
  api.exportCsv.mockReset().mockResolvedValue({ ok: true, path: '/tmp/usage.csv' });
  refreshStatus.mockReset().mockResolvedValue({});
  refreshNodes.mockReset().mockResolvedValue(undefined);
  navigate.mockReset();
  const nodes = items.filter((i) => !i.removed).map((i) => ({
    id: i.id, name: i.name, moniker: i.name, target: i.local ? 'local' : 'remote', host: i.host, status: 'online', country: i.country,
    createdAt: new Date(NOW - 90 * DAY).toISOString(), operatorAddress: '1111111111111111111111111111111', balanceDVPN: 1, balanceSOL: 1, registeredOnChain: true,
  }) as DeployedNode);
  const liveStatuses = Object.fromEntries(nodes.map((n) => [n.id, { answers: true, sessions: 0 }])) as unknown as Record<string, NodeLiveStatus>;
  (globalThis as unknown as { window: { api: unknown } }).window.api = { history:async()=>({columns:['month','data_bytes','downloaded_bytes','uploaded_bytes','unknown_direction_bytes','connected_seconds','sessions_started','nodes_used','identified_users','unknown_bytes'],rows:months.map(m=>[m.month,m.rx+m.tx+m.mixed,m.tx,m.rx,m.mixed,m.seconds,m.sessions,m.nodes??0,0,m.byPayment.unknown.bytes])}), usage: api, events: { onChanged: () => () => undefined }, nodes: { list: vi.fn().mockResolvedValue(nodes), status: vi.fn(), onLiveStatus: () => () => undefined } };
  useApp.setState({ wallet: { address: 'wallet-a', balanceDVPN: 0, createdAt: null, hasMnemonic: true }, route: { name: 'usage' } as never, nodes, liveStatuses, refreshStatus, refreshNodes, navigate, toasts: [], confirmPrompt: null });
  render(<Usage />);
}

function selectTab(name:string){
  const nav=screen.queryByRole('navigation',{name:t('Usage')});
  if(!nav)return;
  const b=within(nav).getByRole('button',{name:t(name)});
  if(!b.hasAttribute('aria-current'))fireEvent.click(b);
}
async function region(name:string|RegExp) {
  const dest=name==='By month'?'History':name==='Usage by node'?'Nodes':name instanceof RegExp||name==='Users by payment type'||name==='Users over time'?'Users':'Overview';
  if(!screen.queryByRole('navigation',{name:t('Usage')}))await screen.findByRole('navigation',{name:t('Usage')});
  selectTab(dest);
  const label=name==='Data and time'?/^(Traffic recorded over time|Connected time over time)$/:name==='How it is paid'?'Usage by payment type':name==='By month'?'Usage history':name;
  return screen.findByRole('region',{name:label});
}
const button = (group: string, name: string | RegExp) => within(screen.getByRole('group', { name: group })).getByRole('button', { name });
const press = (group: string, name: string | RegExp) => fireEvent.click(button(group, name));
const SPLIT_NAME: Record<Exclude<UsageSplit, 'none'>, string> = { payment: 'Payment', protocol: 'Protocol', node: 'Node', hosting: 'Hosting', country: 'Country', direction: 'Direction' };

/** The names and figures of a list of terms, in order. */
const terms = (box: Element): Array<[string, string]> => [...box.querySelectorAll('dt')].map((dt) => [dt.textContent!.trim(), dt.nextElementSibling?.textContent?.trim() ?? '']);

/** The strip's four figures by their label. */
async function strip(): Promise<string> {
  return (await region('Usage summary')).textContent!.replace(/\s+(?=\d)/g, '');
}
const tableOf = async (): Promise<HTMLElement> => region('Usage by node');
async function historyDetails(): Promise<HTMLElement> {
  const history = await region('By month');
  const summary = screen.getByRole('region', { name: 'Usage summary' });
  expect(summary.compareDocumentPosition(history) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  return summary;
}
const nodeButtons = (card:HTMLElement)=>Array.from(card.querySelectorAll<HTMLButtonElement>('.node-report-link, td button[aria-expanded]')).filter(b=>!b.classList.contains('er-link'));
const nodeName = (button: HTMLElement) => button.querySelector('.er-name')!.textContent!;
const names = (card: HTMLElement): string[] => nodeButtons(card).map(nodeName);
/** Figures of one node's row: data, time and sessions columns, by the heading over them. */
function cells(card: HTMLElement, name: string): { users: string; data: string; time: string; sessions: string } {
  const heads = within(card).getAllByRole('columnheader').map((h) => h.textContent!);
  const row = nodeButtons(card).find((b) => nodeName(b) === name)!.closest('tr')!;
  const at = (title: string): string => {
    const cell = row.children[heads.findIndex((h) => h.startsWith(title))];
    return (cell.firstElementChild ?? cell).textContent!;
  };
  return { users: at('Users'), data: at('Data'), time: at('Time'), sessions: at('Sessions') };
}

/** Strip, chart figures, payment card and node rows all show `facts` of `range`. */
async function checkPage(facts: readonly Fact[], range: EarningsRange, split: UsageSplit, measure: 'data' | 'time'): Promise<void> {
  const part = PART[range];
  const bytes = add(facts, bytesOf) * part;
  const seconds = add(facts, (f) => f.seconds) * part;
  const sessions = add(facts, (f) => f.sessions) * part;
  const all = measure === 'data' ? bytes : seconds;
  /** The largest node of the table. */
  const top = (of: (f: Fact) => number): number => Math.max(...ITEMS.map((i) => add(facts.filter((f) => f.node === i.id), of))) * part;
  await waitFor(async () => {
    const text = await strip();
    expect(text).toContain(`Data served (GB)${gb(bytes)}`);
    expect(text).toContain(`Connected time (hours)${hours(seconds)}`);
    const who = peopleOf(facts);
    expect(text).toContain(`Users${who.users}`);
    expect(text).not.toContain('connected now');
    const chart = terms(await region('Data and time'));
    if (facts.length) {
      const want = series(split, measure, facts);
      expect(chart.slice(0, want.length)).toEqual(want.map(([k, v]) => [seriesName(split, k), written(measure, v * part, all)]));
    }
    const paid = within(await region('How it is paid')).getAllByRole('button').map((b) => b.textContent!);
    for (const k of PAID) {
      const own = facts.filter((f) => f.paidBy === k);
      const line = paid.find((p) => p.startsWith(PAID_NAME[k]));
      if (!own.length && k === 'unknown') expect(line).toBeUndefined();
      else expect(line).toContain(written(measure, add(own, amountOf(measure)) * part, all));
    }
    expect(new Map(terms(await historyDetails())).get('Sessions')).toBe(sessions.toLocaleString('en-US'));
    const card = await tableOf();
    for (const i of new Set(facts.map((f) => f.node))) {
      const own = facts.filter((f) => f.node === i);
      expect([item(i).name, cells(card, item(i).name)]).toEqual([item(i).name, { users: String(usersIn(own).length), data: gb(add(own, bytesOf) * part, top(bytesOf)), time: hours(add(own, (f) => f.seconds) * part, top((f) => f.seconds)), sessions: String(add(own, (f) => f.sessions) * part) }]);
    }
  });
  await waitFor(async()=>{
    const who=peopleOf(facts);
    selectTab('Users');
    const card1 = new Map(terms(screen.getByLabelText('Selected period')));
    if (who.users) expect([card1.get('Users'), card1.get('New'), card1.get('Returning')]).toEqual([String(who.users), String(who.fresh), String(who.returning)]);
    const lines = within(await region('Users by payment type')).getAllByRole('button').map((b) => b.textContent!);
    for (const k of PAID) {
      const n = who.byPayment[k];
      const line = lines.find((l) => l.startsWith(PAID_NAME[k]));
      if (!n && k === 'unknown') expect(line).toBeUndefined();
      else expect(line).toBe(`${PAID_NAME[k]}${n}${who.users ? `${((n / who.users) * 100).toLocaleString('en-US', { maximumFractionDigits: 0 })}%` : ''}`);
    }
    expect(nodeButtons(await region(/^Users \d/)).length).toBe(Math.min(10, who.users));
  });
  selectTab('Overview');
}

beforeEach(() => window.localStorage.clear());
afterEach(cleanup);

// ─── A1 ───

describe('A1: every range, split and measure shows the same facts everywhere', () => {
  const combos = EARNINGS_RANGES.flatMap((range) => (Object.keys(SPLIT_NAME) as Array<Exclude<UsageSplit, 'none'>>).flatMap((split) =>
    (['data', 'time'] as const).filter((measure) => !(split === 'direction' && measure === 'time')).map((measure) => ({ range, split, measure }))));
  it('are 55', () => expect(combos).toHaveLength(55));
  it.each(combos)('$range, $split, $measure', async ({ range, split, measure }) => {
    mount();
    await strip();
    press('Time range', RANGE_NAME[range]);
    press('Show', measure === 'data' ? 'Data' : 'Connected time');
    press('Split the chart by', SPLIT_NAME[split]);
    await checkPage(FACTS, range, split, measure);
    expect(api.summary.mock.lastCall![0]).toEqual({ range, split, measure, filter: {} });
  });

  it('offers no split by direction for time, and leaves it when time is chosen', async () => {
    mount();
    await strip();
    press('Split the chart by', 'Direction');
    press('Show', 'Connected time');
    expect(within(screen.getByRole('group', { name: 'Split the chart by' })).queryByRole('button', { name: 'Direction' })).toBeNull();
    await checkPage(FACTS, '30d', 'payment', 'time');
  });
});

// ─── A2 ───

describe('A2: filters', () => {
  type Kind = keyof UsageFilter;
  const choose: Record<Kind, (v: string) => void> = {
    paidBy: (v) => press('Payment', PAID_NAME[v as PaidBy]), protocol: (v) => press('Protocol', PROTOCOL_NAME[v]), hosting: (v) => press('Hosting', v === 'cloud' ? 'Cloud' : 'Local'),
    country: (v) => press('Country', new RegExp(COUNTRY_NAME[v])), nodeId: (v) => fireEvent.change(screen.getByRole('combobox', { name: 'Node' }), { target: { value: v } }),
  };
  const chip = (kind: Kind, v: string): string =>
    kind === 'paidBy' ? PAID_NAME[v as PaidBy] : kind === 'protocol' ? (v ? PROTOCOL_NAME[v] : 'Protocol not reported') : kind === 'hosting' ? (v === 'cloud' ? 'Cloud' : 'Local') : kind === 'country' ? COUNTRY_NAME[v] : item(v).name;
  const open = async (range: EarningsRange) => {
    mount();
    await strip();
    press('Time range', RANGE_NAME[range]);
    fireEvent.click(screen.getByRole('button', { name: 'Filter' }));
    await screen.findByRole('group', { name: 'Country' });
  };
  const VALUES: Record<Kind, string[]> = { paidBy: PAID, protocol: Object.keys(PROTOCOL_NAME), hosting: ['cloud', 'local'], country: Object.keys(COUNTRY_NAME), nodeId: ITEMS.map((i) => i.id) };
  const KINDS = Object.keys(VALUES) as Kind[];
  const ONE: UsageFilter = { paidBy: ['gb'], protocol: ['xray'], hosting: ['cloud'], country: ['DE'], nodeId: [id(1)] };

  it('shares one filter control across Usage tabs and applies its selections to History', async () => {
    await open('30d');
    const history = vi.spyOn(window.api, 'history');
    const filter = screen.getByRole('button', { name: 'Filter' });
    const header = screen.getByRole('heading', { name: 'Usage', level: 1 }).closest('header')!;
    expect(within(header).getByRole('button', { name: 'Filter' })).toBe(filter);
    expect(filter.getAttribute('aria-controls')).toBe(screen.getByRole('region', { name: 'Filter' }).id);

    choose.paidBy('gb');
    fireEvent.click(filter);
    expect(filter.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('region', { name: 'Filter' })).toBeNull();
    expect(filter.querySelector('.us-filter-count')?.textContent).toBe('1');

    for (const tab of ['Nodes', 'Users', 'Sessions', 'History', 'Overview', 'History']) {
      selectTab(tab);
      expect(screen.getByRole('button', { name: 'Filter' })).toBe(filter);
      expect(screen.getByRole('button', { name: `Remove filter ${PAID_NAME.gb}` })).toBeTruthy();
    }
    await waitFor(() => expect(history).toHaveBeenLastCalledWith(expect.objectContaining({ report: 'usage', filter: { paidBy: ['gb'] } })));
  });

  it.each((['30d', 'all'] as const).flatMap((range) => KINDS.map((kind) => ({ range, kind }))))('$range: each $kind alone', async ({ range, kind }) => {
    await open(range);
    for (const v of VALUES[kind]) {
      choose[kind](v);
      await screen.findByRole('button', { name: `Remove filter ${chip(kind, v)}` });
      await checkPage(pickFacts({ [kind]: [v] }), range, 'payment', 'data');
      fireEvent.click(screen.getByRole('button', { name: `Remove filter ${chip(kind, v)}` }));
      await waitFor(() => expect(api.summary.mock.lastCall![0].filter).toEqual({}));
    }
    await checkPage(FACTS, range, 'payment', 'data');
  }, 30_000);

  const pairs = KINDS.flatMap((a, i) => KINDS.slice(i + 1).map((b) => [a, b] as const));
  it.each((['30d', 'all'] as const).flatMap((range) => pairs.map(([a, b]) => ({ range, a, b }))))('$range: $a with $b', async ({ range, a, b }) => {
    await open(range);
    choose[a](ONE[a]![0]);
    choose[b](ONE[b]![0]);
    const filter = { [a]: ONE[a], [b]: ONE[b] };
    await checkPage(pickFacts(filter), range, 'payment', 'data');
    expect(api.nodes.mock.calls.some(([q]) => JSON.stringify(q.filter) === JSON.stringify(filter))).toBe(true);
  });

  it('two values of one kind add up', async () => {
    await open('30d');
    choose.paidBy('gb');
    choose.paidBy('hour');
    await checkPage(pickFacts({ paidBy: ['gb', 'hour'] }), '30d', 'payment', 'data');
    choose.paidBy('gb');
    await checkPage(pickFacts({ paidBy: ['hour'] }), '30d', 'payment', 'data');
  });

  it('all kinds together, then Clear', async () => {
    await open('30d');
    for (const k of KINDS) choose[k](ONE[k]![0]);
    await checkPage(pickFacts(ONE), '30d', 'payment', 'data');
    expect(screen.getAllByRole('button', { name: /^Remove filter/ })).toHaveLength(5);
    fireEvent.click(screen.getByRole('button', { name: 'Clear filter' }));
    await checkPage(FACTS, '30d', 'payment', 'data');
    expect(screen.queryAllByRole('button', { name: /^Remove filter/ })).toHaveLength(0);
  });

  it('nothing matches: zeros and words, no old figures', async () => {
    await open('30d');
    choose.hosting('local');
    choose.nodeId(id(1));
    await screen.findByText('No data was served in this range.');
    expect(await strip()).toContain('Data served (GB)0');
    expect((await tableOf()).textContent).toContain('No nodes match.');
  });

  it.each(['gb', 'unknown'] as const)('the %s payment row filters the page and sessions until cleared', async (method) => {
    mount();
    await strip();
    const line = async () => within(await region('How it is paid')).getByRole('button', {
      name: name => name.startsWith(PAID_NAME[method]),
    });
    expect((await line()).parentElement?.parentElement?.tagName).toBe('UL');
    fireEvent.click(await line());
    await checkPage(pickFacts({ paidBy: [method] }), '30d', 'payment', 'data');
    expect((await line()).getAttribute('aria-pressed')).toBe('true');
    selectTab('Sessions');
    await waitFor(() => expect(api.sessions.mock.lastCall?.[0].filter.paidBy).toEqual([method]));
    selectTab('Overview');
    fireEvent.click(await line());
    await checkPage(FACTS, '30d', 'payment', 'data');
  });
});

// ─── A3 ───

describe('A3: the node table, every filter, sort, direction and search', () => {
  const HOSTS = { All: () => true, Local: (i: Item) => !i.removed && i.local, Cloud: (i: Item) => !i.removed && !i.local, Removed: (i: Item) => Boolean(i.removed) } as const;
  const SEARCH: Record<string, (i: Item) => boolean> = {
    '': () => true, ALPHA: (i) => i.name === 'alpha', '203.0.113': (i) => Boolean(i.host), ' germany ': (i) => i.country === 'DE', zzz: () => false,
  };
  const facts = (i: Item) => FACTS.filter((f) => f.node === i.id);
  const SORT: Record<string, (i: Item) => number | string> = {
    DL: i => add(facts(i), f => f.tx), UL: i => add(facts(i), f => f.rx),
    Node: (i) => i.name, Users: (i) => usersIn(facts(i)).length, Data: (i) => add(facts(i), bytesOf), Time: (i) => add(facts(i), (f) => f.seconds), Sessions: (i) => add(facts(i), (f) => f.sessions), 'Last used': (i) => i.lastUsedAt ?? -1,
  };
  it.each(Object.keys(HOSTS) as Array<keyof typeof HOSTS>)('%s', async (host) => {
    mount();
    const card = await tableOf();
    fireEvent.click(within(within(card).getByRole('group', { name: 'Filter by hosting' })).getByRole('button', { name: new RegExp(`^${host}`) }));
    expect(button('Filter by hosting', new RegExp(`^${host}`)).textContent).toBe(`${host}${ITEMS.filter(HOSTS[host]).length}`);
    for (const [column, value] of Object.entries(SORT)) {
      for (const direction of ['ascending', 'descending']) {
        fireEvent.change(within(card).getByRole('textbox', { name: 'Search nodes' }), { target: { value: '' } });
        const head = () => within(card).getAllByRole('columnheader').find((h) => h.textContent!.startsWith(column))!;
        for (let i = 0; i < 2 && head().getAttribute('aria-sort') !== direction; i++) fireEvent.click(within(head()).getByRole('button'));
        expect([column, head().getAttribute('aria-sort')]).toEqual([column, direction]);
        for (const [text, hit] of Object.entries(SEARCH)) {
          fireEvent.change(within(card).getByRole('textbox', { name: 'Search nodes' }), { target: { value: text } });
          const want = ITEMS.filter((i) => HOSTS[host](i) && hit(i)).sort((a, b) => {
            const [x, y] = [value(a), value(b)];
            const order = x < y ? -1 : x > y ? 1 : 0;
            return (direction === 'descending' ? -order : order) || (a.name < b.name ? -1 : 1);
          });
          expect([column, direction, text, names(card)]).toEqual([column, direction, text, want.map((i) => i.name)]);
          if (!want.length) expect(card.textContent).toContain('No nodes match.');
        }
      }
    }
  });

  it('follows the Data and Time switch until a column is chosen', async () => {
    mount();
    const card = await tableOf();
    const by = (measure: 'data' | 'time') => [...ITEMS].sort((a, b) => add(facts(b), amountOf(measure)) - add(facts(a), amountOf(measure)) || (a.name < b.name ? -1 : 1)).map((i) => i.name);
    expect(names(card)).toEqual(by('data'));
    press('Show', 'Connected time');
    await waitFor(() => expect(names(card)).toEqual(by('time')));
  });
});

// ─── A4 ───

describe('A4: node report links', () => {
  it.each(ITEMS.map((i) => [i.name, i] as const))('%s: shows period totals and opens the full report directly', async (_name, i) => {
    mount();
    const card = await tableOf();
    const reportLink = within(card).getByRole('button', { name: `View full usage report: ${i.name}` });
    const row = reportLink.closest('tr')!;
    const reads = api.summary.mock.calls.length;
    const headings = within(card).getAllByRole('columnheader');
    const own = FACTS.filter(f => f.node === i.id);
    const maxBytes = Math.max(...ITEMS.map(n => add(FACTS.filter(f => f.node === n.id), bytesOf))) * 3;
    for (const [label, amount] of [['Downloaded', add(own, f => f.tx)], ['Uploaded', add(own, f => f.rx)]] as const) {
      const column = headings.findIndex(h => within(h).queryByRole('button', {name: new RegExp('^' + label)}));
      expect(row.cells[column].textContent).toBe(gb(amount * 3, maxBytes));
    }
    expect(within(row).getAllByRole('button')).toEqual([reportLink]);
    expect(card.querySelector('.us-detail-row')).toBeNull();
    expect(navigate).not.toHaveBeenCalled();
    expect(within(card).getAllByRole('table')).toHaveLength(1);
    expect(api.sessions).not.toHaveBeenCalled();
    expect(api.summary).toHaveBeenCalledTimes(reads);
    fireEvent.click(reportLink);
    expect(navigate).toHaveBeenCalledWith({ name: 'usage', nodeId: i.id, moniker: i.name, view: expect.objectContaining({range: '30d'}) });
    fireEvent.click(row);
    expect(navigate).toHaveBeenCalledTimes(2);
  });

  it('opens and sorts by keyboard: the controls are buttons that take the focus', async () => {
    mount();
    const card = await tableOf();
    for (const b of [...nodeButtons(card), ...within(card).getAllByRole('columnheader').flatMap((h) => within(h).queryAllByRole('button'))]) {
      expect(b.tagName).toBe('BUTTON');
      b.focus();
      expect(document.activeElement).toBe(b);
    }
  });

  it('the full report opens with the selected payment filter', async () => {
    mount();
    const card = await tableOf();
    fireEvent.click(within(await region('How it is paid')).getByRole('button', { name: /^Subscriptions/ }));
    await checkPage(pickFacts({ paidBy: ['subscription'] }), '30d', 'payment', 'data');
    fireEvent.click(within(await tableOf()).getByRole('button', { name: 'View full usage report: alpha' }));
    expect(navigate).toHaveBeenCalledWith(expect.objectContaining({
      nodeId: id(1), view: expect.objectContaining({ filter: { paidBy: ['subscription'] } }),
    }));
  });
});

// ─── A5 ───

describe('A5: the pagers', () => {
  const many = Array.from({ length: 63 }, (_, n): Item => ({ id: `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`, name: `node-${String(n).padStart(2, '0')}`, country: 'DE', local: n % 9 === 0, host: n % 9 ? '203.0.113.9' : undefined }));
  it('size, next, previous, jump, and a filter on the last page', async () => {
    mount({ items: many });
    const card = await tableOf();
    const shown = (from: number, to: number) => waitFor(() => expect(names(card)).toEqual(many.slice(from, to).map((i) => i.name)));
    const go = (name: string) => fireEvent.click(within(card).getByRole('button', { name }));
    await shown(0, 10);
    expect((within(card).getByRole('button', { name: 'Previous page' }) as HTMLButtonElement).disabled).toBe(true);
    go('Next page');
    await shown(10, 20);
    go('Previous page');
    await shown(0, 10);
    const jump = within(card).getByRole('spinbutton', { name: 'Go to page' }) as HTMLInputElement;
    jump.value = '7';
    fireEvent.keyDown(jump, { key: 'Enter' });
    await shown(60, 63);
    expect((within(card).getByRole('button', { name: 'Next page' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(within(card).getByRole('group', { name: 'Filter by hosting' })).getByRole('button', { name: /^Local/ }));
    await waitFor(() => expect(names(card)).toEqual(many.filter((i) => i.local).map((i) => i.name)));
    fireEvent.click(within(within(card).getByRole('group', { name: 'Filter by hosting' })).getByRole('button', { name: /^All/ }));
    for (const size of [25, 50, 100, 10]) {
      fireEvent.click(within(within(card).getByRole('group', { name: 'Rows per page' })).getByRole('button', { name: String(size) }));
      await shown(0, Math.min(size, many.length));
    }
  });

  it('clears the old session rows while loading the next page and retries that same page', async () => {
    mount();
    await tableOf();
    selectTab('Sessions');
    await screen.findByText('Showing 1 to 10 of 23');
    let reject!: (error: Error) => void;
    api.sessions.mockReturnValueOnce(new Promise((_resolve, fail) => { reject = fail; }));
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    const table = document.querySelector('.us-sessions') as HTMLElement;
    const card = within(table);
    expect(table.querySelectorAll('tbody tr')).toHaveLength(0);
    expect(card.getByRole('button', { name: 'Next page' })).toHaveProperty('disabled', true);
    expect(card.getByRole('group', { name: 'Rows per page' })).toBeTruthy();
    await act(async () => reject(new Error('Read failed')));
    expect(await card.findByText('The sessions could not be read.')).toBeTruthy();
    fireEvent.click(card.getByRole('button', { name: 'Retry' }));
    await card.findByText('Showing 11 to 20 of 23');
    expect(api.sessions.mock.lastCall?.[1]).toMatchObject({ offset: 10, limit: 10 });
    expect(table.querySelectorAll('tbody tr')).toHaveLength(10);
  });

  it('the full Sessions page keeps its own pager', async () => {
    mount();
    await tableOf();
    selectTab('Sessions');
    await screen.findByText(`Showing 1 to 10 of ${SESSIONS}`);
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    await screen.findByText(`Showing 11 to 20 of ${SESSIONS}`);
    fireEvent.click(within(screen.getByRole('group', { name: 'Rows per page' })).getByRole('button', { name: '25' }));
    await waitFor(() => expect(document.querySelectorAll('.us-sessions tbody tr')).toHaveLength(SESSIONS));
    const card = await tableOf();
    expect(within(within(card).getByRole('group', { name: 'Rows per page' })).getByRole('button', { name: '10' }).getAttribute('aria-pressed')).toBe('true');
  });
});

// ─── A6 ───

describe('A6: export', () => {
  const ITEM = { usage: 'Usage per node and day', users: 'Users', sessions: 'Sessions', months: 'Months' } as const;
  const save = (what: keyof typeof ITEM) => {
    fireEvent.click(screen.getByRole('button', { name: 'Export CSV' }));
    const menu = screen.getByRole('button', { name: 'Export CSV' }).parentElement!;
    fireEvent.click(within(menu).getByRole('button', { name: ITEM[what] }));
  };
  const toasts = () => useApp.getState().toasts.map((x) => [x.title, x.body, x.tone]);
  it.each(EARNINGS_RANGES.flatMap((range) => [false, true].map((filtered) => ({ range, filtered }))))('$range, filtered: $filtered, every table', async ({ range, filtered }) => {
    mount();
    await strip();
    press('Time range', RANGE_NAME[range]);
    if (filtered) fireEvent.click(within(await region('How it is paid')).getByRole('button', { name: /^Subscriptions/ }));
    for (const what of Object.keys(ITEM) as Array<keyof typeof ITEM>) {
      await waitFor(() => expect((screen.getByRole('button', { name: 'Export CSV' }) as HTMLButtonElement).disabled).toBe(false));
      save(what);
      await waitFor(() => expect(api.exportCsv.mock.lastCall).toEqual([{ range, split: 'payment', measure: 'data', filter: filtered ? { paidBy: ['subscription'] } : {} }, what, undefined, NOW]));
      expect(screen.queryByRole('button', { name: ITEM.usage })).toBeNull();
    }
    await waitFor(() => expect(toasts().filter(([title, body]) => title === 'Usage exported' && body === '/tmp/usage.csv').length).toBeGreaterThan(0));
  });

  it('says nothing after Cancel, and names the reason when the file cannot be written', async () => {
    mount();
    await strip();
    api.exportCsv.mockResolvedValueOnce({ ok: false, cancelled: true });
    save('usage');
    await waitFor(() => expect(api.exportCsv).toHaveBeenCalledTimes(1));
    expect(toasts()).toEqual([]);
    api.exportCsv.mockResolvedValueOnce({ ok: false, error: 'The folder cannot be written to.' });
    save('months');
    await waitFor(() => expect(toasts()).toEqual([['Could not export the usage', 'The folder cannot be written to.', 'error']]));
  });

  it('the menu closes with Escape and gives the focus back', async () => {
    mount();
    await strip();
    const trigger = screen.getByRole('button', { name: 'Export CSV' });
    fireEvent.click(trigger);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(trigger);
  });
});

// ─── A7 ───

describe('A7: refresh, failure, saved view', () => {
  it('uses the ledger time for the node rows when the screen clock runs ahead', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(NOW + 10_000);
    try {
      mount();
      await region('Usage summary');
      const query = api.summary.mock.calls[0][0];
      expect(api.summary).toHaveBeenCalledWith(query);
      expect(api.nodes).toHaveBeenCalledWith(query, NOW);
    } finally {
      clock.mockRestore();
    }
  });

  it('Refresh asks every node, then reads the ledger again', async () => {
    mount();
    await strip();
    const before = api.summary.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(api.summary.mock.calls.length).toBe(before + 1));
    expect(refreshStatus.mock.calls.map(([n]) => n).sort()).toEqual(ITEMS.filter((i) => !i.removed).map((i) => i.id).sort());
    expect(refreshNodes).toHaveBeenCalledTimes(1);
  });

  it('a first read that fails shows no figure, and Retry brings them', async () => {
    mount();
    await strip();
    cleanup();
    // A true first read: nothing kept from the mount above (a kept answer would show and be read again).
    (globalThis as { __nmForgetKeptAnswers?: () => void }).__nmForgetKeptAnswers?.();
    api.summary.mockRejectedValueOnce(new Error('The usage record could not be opened.'));
    render(<Usage />);
    await screen.findByText('The usage could not be read');
    expect(screen.queryByRole('region', { name: 'Usage summary' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await checkPage(FACTS, '30d', 'payment', 'data');
  });

  it('a later read that fails keeps the figures, says so, and Retry clears it', async () => {
    mount();
    await strip();
    api.summary.mockRejectedValueOnce(new Error('locked'));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('could not be read again'));
    await checkPage(FACTS, '30d', 'payment', 'data');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByRole('status')).toBeNull());
  });

  it('a range that cannot be read does not put its name on the figures of another', async () => {
    mount();
    await strip();
    api.summary.mockRejectedValueOnce(new Error('locked'));
    press('Time range', '7 days');
    const exportButton = screen.getByRole('button', { name: 'Export CSV' }) as HTMLButtonElement;
    expect(exportButton.disabled).toBe(true);
    await waitFor(() => expect(screen.getByRole('status')).toBeTruthy());
    expect(await strip()).toContain(`Data served (GB)${gb(add(FACTS, bytesOf) * PART['30d'])}`); // still the 30 days
    expect(screen.getByRole('status').textContent).toContain('The figures below are still those of the view before.');
    expect(exportButton.disabled).toBe(true);
    expect(api.exportCsv).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await checkPage(FACTS, '7d', 'payment', 'data');
    expect(screen.queryByRole('status')).toBeNull();
    expect(exportButton.disabled).toBe(false);
  });

  it('the view is kept for the next visit, and Reset view goes back', async () => {
    mount();
    await strip();
    press('Time range', '90 days');
    press('Show', 'Connected time');
    press('Split the chart by', 'Country');
    fireEvent.click(within(await region('How it is paid')).getByRole('button', { name: /^Subscriptions/ }));
    cleanup();
    render(<Usage />);
    await checkPage(pickFacts({ paidBy: ['subscription'] }), '90d', 'country', 'time');
    fireEvent.click(screen.getByRole('button', { name: 'Reset view' }));
    await checkPage(FACTS, '30d', 'payment', 'data');
    expect(screen.queryByRole('button', { name: 'Reset view' })).toBeNull();
  });

  it('removes old page data and stores display preferences without node identifiers', () => {
    const filtered = { ...DEFAULT_VIEW, range: '7d' as const, filter: { nodeId: ['private-node'] } };
    window.localStorage.setItem('usage.view', JSON.stringify(filtered));
    window.localStorage.setItem('usage.view.wallet-a', JSON.stringify(filtered));
    window.localStorage.setItem('usage.view.wallet-b', JSON.stringify(filtered));
    window.localStorage.setItem('nm.networkSnapshot.v2', '{"nodes":["private-node"]}');
    window.localStorage.setItem('theme', 'dark');
    expect(savedView().filter).toEqual({});
    removeLegacyPageData(window.localStorage);
    for (const key of ['usage.view.wallet-a', 'usage.view.wallet-b', 'nm.networkSnapshot.v2']) {
      expect(window.localStorage.getItem(key)).toBeNull();
    }
    expect(window.localStorage.getItem('theme')).toBe('dark');
    expect(savedView()).toMatchObject({ range: '7d', filter: {} });
    saveView(filtered);
    expect(window.localStorage.getItem('usage.view')).not.toContain('private-node');
  });

  it.each(['{', 'null', '[]', '{"range":"5y","split":"x","measure":1,"filter":{"paidBy":["free"],"country":"DE","nodeId":[1]}}', '{"measure":"time","split":"direction"}'])('a damaged saved view is not used: %s', async (text) => {
    window.localStorage.setItem('usage.view', text);
    mount();
    await strip();
    const q = api.summary.mock.lastCall![0] as UsageQuery;
    expect([q.range, q.split, q.filter]).toEqual(['30d', 'payment', {}]);
  });
});

// ─── Words that must agree with the figures ───

describe('words and figures agree', () => {
  const only = (s: Partial<UsageSummary>) => {
    mount();
    cleanup();
    api.summary.mockImplementation((q: UsageQuery) => Promise.resolve({ ...summaryOf(q), ...s }));
    render(<Usage />);
  };

  it('the average per session is the time by the sessions open in the range', async () => {
    only({ sessions: 2, seconds: 25 * HOUR });
    const details = new Map(terms(await historyDetails()));
    expect(details.get('Average per session')).toBe('12 h 30 min');
    expect(details.get('Sessions')).toBe('2');
    selectTab('Sessions');
    const stats = new Map(terms(screen.getByLabelText('Selected period')));
    expect(stats.get('Sessions')).toBe('2');
    expect(stats.get('Connected time')).toBe('25.00 hours');
    expect(stats.get('Average per session')).toBe('12 h 30 min');
  });

  it('keeps coverage and chart details in History and removes the tracking line from the chart', async () => {
    only({ incompleteNodes: 2, previous: undefined });
    const chart = await region('Data and time');
    expect(within(chart).queryByRole('button', { name: 'Details' })).toBeNull();
    expect(within(chart).queryByText(/^Tracked since /)).toBeNull();
    press('Split the chart by', 'Direction');
    await waitFor(() => {
      expect(within(chart).queryByText('Subscriptions')).toBeNull();
      expect(within(chart).getAllByText('Downloaded')).toHaveLength(1);
    });
    const details = await historyDetails();
    expect(terms(details).map(([name]) => name)).toEqual(expect.arrayContaining([
      'Downloaded', 'Uploaded', 'Average per day', 'Previous period', 'Peak day',
    ]));
    const history = await region('By month');
    expect(within(history).getByText('2 nodes reported partial session history. Usage totals may be low.')).toBeTruthy();
    expect(new Map(terms(history)).get('On record since')).toBeTruthy();
  });

  it.each([0, 1])('shows the appropriate coverage message with %i flagged nodes and no recorded date', async (incompleteNodes) => {
    only({ firstAt: undefined, incompleteNodes });
    const coverage = within(await region('By month')).getByRole('group', { name: 'Record coverage' });
    expect(within(coverage).getByText('No usage yet')).toBeTruthy();
    expect(within(coverage).queryByText('On record since')).toBeNull();
    expect(within(coverage).queryAllByText(/reported partial session history/)).toHaveLength(incompleteNodes);
  });

  it('keeps historical usage separate from a confirmed zero live users', async () => {
    only({
      people: { ...peopleOf([]), users: 50, now: 0, nowSessions: 0, nowNodes: 1 },
      sessions: 98, leasedSeconds: 6.63 * HOUR, leaseProviders: 1,
    });
    const summary = await region('Usage summary');
    expect(summary.querySelectorAll('.er-caption')).toHaveLength(0);
    expect(new Map(terms(await historyDetails())).get('Provider leases')).toBe('1 leasing provider');
    const users = await region(/^Users 50/);
    const live = new Map(terms(users));
    expect([live.get('Connected now'), live.get('Open sessions'), live.get('Reporting nodes')]).toEqual(['0', '0', '1']);
  });

  it('keeps new users, unnamed sessions and an unavailable live count on Users', async () => {
    only({ people: { ...peopleOf([]), users: 50, fresh: 50, unnamed: 3, nowNodes: 0 } });
    await region('Usage summary');
    expect(screen.queryByText('Users and sessions')).toBeNull();
    expect(screen.queryByText('Not known who is connected now')).toBeNull();
    const chart = await region('Users over time');
    const period = new Map(terms(screen.getByLabelText('Selected period')));
    expect([period.get('New'), period.get('Returning')]).toEqual(['50', '0']);
    expect(within(chart).getByText('3 sessions do not say who the user is.')).toBeTruthy();
    const users = await region(/^Users 50/);
    const live = new Map(terms(users));
    expect([live.get('Connected now'), live.get('Open sessions'), live.get('Reporting nodes')]).toEqual(['Unknown', '—', '0']);
  });

  it('uses the node summary for protocol totals and loads sessions on their tab', async () => {
    mount();
    const card = await tableOf();
    fireEvent.click(nodeButtons(card)[0]);
    const destination = navigate.mock.lastCall![0];
    cleanup();
    api.summary.mockClear();
    render(<Usage report={destination} />);
    const protocols = await screen.findByRole('region', { name: 'Protocols' });
    expect(protocols.querySelector('dt')).not.toBeNull();
    expect(api.summary).toHaveBeenCalledTimes(1);
    expect(api.summary).toHaveBeenCalledWith(expect.objectContaining({ filter: expect.objectContaining({ nodeId: [destination.nodeId] }) }));
    const chart = await region('Traffic recorded over time');
    expect(chart.querySelector('.us-chart-facts')).toBeNull();
    expect(Array.from(document.querySelectorAll('.us-facts-strip dt'), term => term.textContent)).toEqual([
      'Downloaded', 'Uploaded', 'Previous period', 'Sessions', 'Average per session', 'Provider leases',
    ]);
    expect(screen.queryByRole('region', { name: 'Sessions' })).toBeNull();
    expect(api.sessions).not.toHaveBeenCalled();
    fireEvent.click(within(screen.getByRole('navigation', { name: 'Usage' })).getByRole('button', { name: 'Sessions' }));
    await waitFor(() => expect(api.sessions.mock.lastCall![0].filter.nodeId).toEqual([destination.nodeId]));
  });

  it('the full report opens with the period shown if a new period fails to load', async () => {
    mount();
    const card = await tableOf();
    api.summary.mockRejectedValue(new Error('locked'));
    press('Time range', '7 days');
    await waitFor(() => expect(screen.getByRole('status')).toBeTruthy());
    fireEvent.click(nodeButtons(card)[0]);
    expect(navigate).toHaveBeenCalledWith(expect.objectContaining({ view: expect.objectContaining({ range: '30d' }) }));
    selectTab('Overview');
    const leaders = await screen.findByRole('region', { name: 'Top nodes' });
    fireEvent.click(within(leaders).getAllByRole('button')[1]);
    expect(navigate).toHaveBeenLastCalledWith(expect.objectContaining({ view: expect.objectContaining({ range: '30d' }) }));
  });

  it('returns to the saved fleet view and supports reports opened without a fleet history entry', async () => {
    mount();
    cleanup();
    const fleet = { name: 'usage', tab: 'Nodes', view: { range: '30d', measure: 'data', split: 'payment', filter: { paidBy: ['gb'] } } } satisfies Route;
    const report = { name: 'usage', nodeId: id(1), moniker: 'alpha', tab: 'Nodes', view: { ...fleet.view, filter: { nodeId: [id(1)] } } } satisfies Route;
    act(() => useApp.setState({ route: report, history: [fleet] }));
    render(<><Topbar /><Usage report={report} /></>);
    const nav = within(await screen.findByRole('navigation', { name: 'Usage' }));
    expect(nav.getByRole('button', { name: 'Overview' }).hasAttribute('aria-current')).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Usage', exact: true }));
    expect(useApp.getState().route).toEqual(fleet);
    expect(navigate).not.toHaveBeenCalled();
    act(() => useApp.setState({ route: report, history: [] }));
    fireEvent.click(screen.getByRole('button', { name: 'Usage', exact: true }));
    expect(navigate).toHaveBeenCalledWith(expect.objectContaining({ name: 'usage', tab: 'Nodes',
      view: expect.objectContaining({ range: '30d', filter: expect.objectContaining({ nodeId: undefined }) }) }));
  });

  it('a node marked Removed is counted and found under Removed', async () => {
    mount();
    cleanup();
    const stranger: UsageNodeRow = { ...nodesOf({ range: '30d' })[0], nodeId: id(9), moniker: 'stranger', removedAt: undefined };
    api.nodes.mockImplementation((q: Partial<UsageQuery>) => Promise.resolve([...nodesOf(q), stranger]));
    render(<Usage />);
    const card = await tableOf();
    const row = nodeButtons(card).find((b) => nodeName(b) === 'stranger')!.closest('tr')!;
    expect(within(row).getByText('Removed')).toBeTruthy();
    press('Filter by hosting', /^Removed/);
    expect(names(card)).toContain('stranger');
  });

  it('the payment columns of a month add up to its total, or the rest is named', async () => {
    const none = { bytes: 0, seconds: 0 };
    const month: UsageMonth = {
      month: '2026-11', rx: 1 * GB, tx: 9 * GB, mixed: 5 * GB, seconds: HOUR, sessions: 1,
      byPayment: { subscription: none, gb: { bytes: 10 * GB, seconds: HOUR }, hour: none, unknown: { bytes: 5 * GB, seconds: 0 } },
    } as UsageMonth;
    mount({ months: [month] });
    const card = await region('By month');
    await within(card).findAllByRole('columnheader');
    fireEvent.click(within(card).getByRole('checkbox',{name:'Payment breakdown'}));
    const row=within(card).getAllByRole('row')[1];expect(row.textContent).toContain('GB');expect(card.textContent).toContain('Unknown direction');
    expect(row.children[4].textContent).toBe(row.children[9].textContent);
  });

  it('a list cut to twelve months says so', async () => {
    const none = { bytes: 0, seconds: 0 };
    const months = Array.from({ length: 15 }, (_, i) => {
      const d = new Date(2026, 11 - i, 1);
      return { month: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`, rx: 0, tx: GB, mixed: 0, seconds: HOUR, sessions: 1, byPayment: { subscription: none, gb: { bytes: GB, seconds: HOUR }, hour: none, unknown: none } } as UsageMonth;
    });
    mount({ months });
    const card = await region('By month');
    await within(card).findAllByRole('columnheader');
    expect(within(card).getAllByRole('row')).toHaveLength(11);
    fireEvent.click(within(card).getByRole('button',{name:'Next page'}));
    expect(within(card).getAllByRole('row')).toHaveLength(6);
    fireEvent.click(within(card).getByRole('button',{name:'Previous page'}));
    expect(within(card).getAllByRole('row')).toHaveLength(11);
  });
});

// ─── Users ───

describe('the users table', () => {
  const card = () => region(/^Users (\d|—)/);
  const shownUsers = (box: HTMLElement): string[] => nodeButtons(box).map((b) => b.title);
  const lastPage = () => api.users.mock.lastCall![1] as UsageUserPage;
  const none = { rx: 0, tx: 0, seconds: 0, sessions: 0 };
  const people = (over: Partial<UsagePeople>, sessions = 40) => {
    mount();
    cleanup();
    api.summary.mockImplementation((q: UsageQuery) => Promise.resolve({ ...summaryOf(q), sessions, people: { ...peopleOf(FACTS), ...over } }));
    return () => render(<Usage />);
  };

  it.each([['Last seen', 'last'], ['Nodes', 'nodes'], ['Data', 'data'], ['Connected time', 'time'], ['Sessions', 'sessions']] as const)('sorts by %s in both directions, and writes each figure in its row', async (column, key) => {
    mount();
    const box = await card();
    await waitFor(() => expect(shownUsers(box)).toHaveLength(10));
    for (const direction of ['descending', 'ascending']) {
      const head = () => within(box).getAllByRole('columnheader').find((h) => h.textContent!.startsWith(column))!;
      for (let i = 0; i < 2 && head().getAttribute('aria-sort') !== direction; i++) fireEvent.click(within(head()).getByRole('button'));
      const value = (u: UsageUserRow): number => ({ last: u.connected ? Infinity : u.lastAt, nodes: u.nodes, data: u.rx + u.tx, time: u.seconds, sessions: u.sessions })[key];
      const want = usersIn(FACTS).map(userRow).sort((a, b) => (value(a) === value(b) ? (a.user < b.user ? -1 : 1) : (value(a) < value(b)) === (direction === 'ascending') ? -1 : 1)).slice(0, 10);
      await waitFor(() => expect(shownUsers(box)).toEqual(want.map((u) => u.user)));
      expect(lastPage()).toMatchObject({ sort: key, up: direction === 'ascending', offset: 0 });
      const [mostData, mostTime] = [Math.max(...want.map((u) => u.rx + u.tx)), Math.max(...want.map((u) => u.seconds))];
      for (const u of want) {
        const at = [...nodeButtons(box).find((b) => b.title === u.user)!.closest('tr')!.children].map((c) => c.textContent!);
        expect([at[2], at[4], at[5], at[6]]).toEqual([String(u.nodes), gb(u.rx + u.tx, mostData), hours(u.seconds, mostTime), String(u.sessions)]);
        expect(at[1].includes('Connected now')).toBe(u.connected);
        for (const k of u.paidBy) expect(nodeButtons(box).find((b) => b.title === u.user)!.closest('tr')!.innerHTML).toContain(PAID_NAME[k]);
      }
    }
  });

  it('follows the Data and Time switch until a column is chosen', async () => {
    mount();
    const box = await card();
    await waitFor(() => expect(lastPage().sort).toBe('data'));
    press('Show', 'Connected time');
    await waitFor(() => expect(lastPage().sort).toBe('time'));
    fireEvent.click(within(box).getByRole('button', { name: 'Nodes' }));
    press('Show', 'Data');
    await waitFor(() => expect((api.users.mock.lastCall![0] as UsageQuery).measure).toBe('data'));
    expect(lastPage().sort).toBe('nodes');
  });

  it('searches, says when nobody matches, and clears', async () => {
    mount();
    const box = await card();
    const type = (value: string) => fireEvent.change(within(box).getByRole('textbox', { name: 'Search users' }), { target: { value } });
    type('  cccc ');
    await waitFor(() => expect(shownUsers(box)).toEqual(usersIn(FACTS).filter((w) => w.startsWith('C'))));
    type('zzz');
    await within(box).findByText('No user matches.');
    fireEvent.click(within(box).getByRole('button', { name: 'Clear search' }));
    await waitFor(() => expect(shownUsers(box)).toHaveLength(10));
  });

  it('pages, and a search from the last page never says that nobody matches when somebody does', async () => {
    mount();
    const total = usersIn(FACTS).length;
    expect(total).toBeGreaterThan(10);
    const box = await card();
    await waitFor(() => expect(shownUsers(box)).toHaveLength(10));
    const first = shownUsers(box);
    fireEvent.click(within(box).getAllByRole('button', { name: 'Next page' })[0]);
    await waitFor(() => expect(shownUsers(box)).toHaveLength(total - 10));
    expect(lastPage()).toMatchObject({ limit: 10, offset: 10 });
    expect(new Set([...first, ...shownUsers(box)]).size).toBe(total);
    const seen: string[] = [];
    const watch = new MutationObserver(() => seen.push(box.textContent!));
    watch.observe(box, { childList: true, subtree: true, characterData: true });
    const one = first[0];
    fireEvent.change(within(box).getByRole('textbox', { name: 'Search users' }), { target: { value: one.slice(0, 8) } });
    await waitFor(() => expect(shownUsers(box)).toEqual([one]));
    await new Promise((done) => setTimeout(done, 20));
    watch.disconnect();
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.filter((text) => text.includes('No user matches.'))).toEqual([]);
  });

  it('an opened row shows the address, the first day and the sessions of that user on all nodes', async () => {
    mount();
    const box = await card();
    await waitFor(() => expect(shownUsers(box)).toHaveLength(10));
    const user = shownUsers(box)[2];
    fireEvent.click(nodeButtons(box)[2]);
    await within(box).findByText(`Showing 1 to 10 of ${SESSIONS}`);
    expect(api.sessions.mock.lastCall).toEqual([{ range: '30d', split: 'payment', measure: 'data', filter: {} }, { limit: 10, offset: 0, user }, NOW]);
    expect(within(box).getByRole('heading', { name: user })).toBeTruthy();
    expect(box.textContent).toContain('First seen on');
    expect(within(box).getAllByRole('cell', { name: 'alpha' })).toHaveLength(10);
  });

  it('a filter on the page also cuts the users and the sessions of an opened user', async () => {
    mount();
    let box = await card();
    await waitFor(() => expect(shownUsers(box)).toHaveLength(10));
    const line = async () => within(await region('Users by payment type')).getByRole('button', { name: /^P2P \(hourly\)/ });
    fireEvent.click(await line());
    await checkPage(pickFacts({ paidBy: ['hour'] }), '30d', 'payment', 'data');
    box = await card();
    const want = usersIn(pickFacts({ paidBy: ['hour'] }));
    await waitFor(() => expect([...shownUsers(box)].sort()).toEqual([...want].sort()));
    expect((await line()).getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(nodeButtons(box)[0]);
    await waitFor(() => expect(api.sessions.mock.lastCall![0].filter).toEqual({ paidBy: ['hour'] }));
    fireEvent.click(await line());
    await checkPage(FACTS, '30d', 'payment', 'data');
  });

  it('a failed read says so, leaves the rest of the page, and Refresh brings the users back', async () => {
    mount();
    cleanup();
    api.users.mockRejectedValueOnce(new Error('locked'));
    render(<Usage />);
    const box = await card();
    await within(box).findByText('The users could not be read.');
    expect(screen.getByRole('navigation', {name:'Usage'})).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(shownUsers(box)).toHaveLength(10));
  });

  it('a view that could not be read keeps the users of the view before', async () => {
    mount();
    const box = await card();
    await waitFor(() => expect(shownUsers(box)).toHaveLength(10));
    api.summary.mockRejectedValue(new Error('locked'));
    press('Time range', '7 days');
    await waitFor(() => expect(screen.getByRole('status')).toBeTruthy());
    expect((api.users.mock.lastCall![0] as UsageQuery).range).toBe('30d');
  });

  it('no name known at all: no count of users anywhere, and the sessions are written out', async () => {
    const show = people({ users: 0, fresh: 0, returning: 0, unnamed: 40, now: 0, nowUnnamed: 6, nowSessions: 6, previous: 0, previousUnnamed: 31, byPayment: { subscription: 0, gb: 0, hour: 0, unknown: 0 }, bars: [] });
    api.users.mockResolvedValue({ total: 0, rows: [], unnamed: { rx: GB, tx: 9 * GB, seconds: 5 * HOUR, sessions: 40 } });
    show();
    expect(within(await region('Usage summary')).getByTitle('Minimum users this period').textContent).toBe('1+');
    expect((await region('Users over time')).textContent).toContain('The nodes did not report who the users are.');
    const box = await card();
    await within(box).findByText('No user is known by name in this range.');
    expect(box.textContent).toContain('40 sessions do not say who the user is.');
    expect(box.textContent).toContain('They are not in this list: 10.00 GB in 5 h 00 min.');
    const who = await region('Users by payment type');
    // A type that was used, by people nobody named, is not "0 users".
    for (const k of PAID.slice(0, 3)) expect(within(who).getAllByRole('button').map((b) => b.textContent)).toContain(`${PAID_NAME[k]}—`);
    const facts = new Map(terms(who));
    expect(new Map(terms(screen.getByLabelText('Selected period'))).get('Sessions per user')).toBe('—');
    expect(facts.has('Sessions without a wallet')).toBe(false);
    expect(facts.get('Average daily users')).toBe('—');
  });

  it('some names missing: "at least" in the strip, a plus after every count that can be low', async () => {
    const show = people({ users: 7, fresh: 3, returning: 4, unnamed: 12, now: 2, nowUnnamed: 3, nowSessions: 5, previousUnnamed: 5, byPayment: { subscription: 1, gb: 5, hour: 3, unknown: 0 } });
    api.users.mockResolvedValue({ total: 7, rows: WALLETS.slice(0, 7).map(userRow), unnamed: { ...none, tx: 2 * GB, seconds: 90, sessions: 12 } });
    show();
    expect(within(await region('Usage summary')).getByTitle('Minimum users this period').textContent).toBe('7+');
    const box = await card();
    expect(within(box).getByRole('heading', { name: /^Users 7\+/ })).toBeTruthy();
    await waitFor(() => expect(box.textContent).toContain('12 sessions do not say who the user is. They are not in this list: 2.00 GB in 1 min.'));
    const who = await region('Users by payment type');
    const facts = new Map(terms(who));
    // 28 sessions with a name, by 7 users.
    expect(new Map(terms(screen.getByLabelText('Selected period'))).get('Sessions per user')).toBe('4.00');
    expect(facts.has('Sessions without a wallet')).toBe(false);
    expect(within(who).queryByText('How users are counted')).toBeNull();
    expect(facts.get('Average daily users')).toBeTruthy();
  });

  it('shows the dated peak and averages identified users across quiet and busy chart periods', async () => {
    const start = new Date(2025, 5, 14).getTime();
    people({ users: 50, bars: [
      { start: start - 2 * DAY, end: start - DAY, values: [0, 0], gap: false },
      { start: start - DAY, end: start, values: [1, 4], gap: false },
      { start, end: start + DAY, values: [12, 33], gap: false },
    ] })();
    const who = await region('Users by payment type');
    expect(new Map(terms(who)).get('Average daily users')).toBe('16.7');
    const peak = within(who).getByText('Most users in a day').parentElement!;
    expect(new Map(terms(peak)).get('Most users in a day')).toBe('45');
    const date = new Intl.DateTimeFormat(undefined, { weekday: 'short', day: 'numeric', month: 'short' }).format(start);
    expect(within(peak).getByText(date)).toBeTruthy();
  });

  it('nobody at all: zeros and words', async () => {
    const show = people({ users: 0, fresh: 0, returning: 0, unnamed: 0, now: 0, nowUnnamed: 0, nowSessions: 0, previous: undefined, previousUnnamed: undefined, byPayment: { subscription: 0, gb: 0, hour: 0, unknown: 0 }, bars: [] }, 0);
    api.users.mockResolvedValue({ total: 0, rows: [], unnamed: none });
    show();
    expect(await strip()).toContain('Users0');
    const box = await card();
    await within(box).findByText('No users in this range.');
    expect((await region('Users over time')).textContent).toContain('Nobody was connected in this range.');
    const who = await region('Users by payment type');
    expect(new Map(terms(who)).has('Sessions without a wallet')).toBe(false);
    expect(new Map(terms(who)).get('Average daily users')).toBe('—');
    expect(who.querySelector('.us-payment-stats dd + dd')).toBeNull();
  });
});

// ─── Languages ───

describe('the page in German and Arabic has the figures of the English page', () => {
  // The cases above prove the English page. Here only the language differs, so every figure must come back.
  // The clock stands still, or "read 2 minutes ago" becomes 3 between the two languages.
  beforeEach(() => void vi.useFakeTimers({ toFake: ['Date'], now: NOW }));
  afterEach(async () => {
    vi.useRealTimers();
    await setLocale('en');
  });
  const CARDS = ['Usage summary', 'Data and time', 'How it is paid', 'Users over time', 'Users by payment type', 'Usage by node'];
  const choose = (group: string, index: number) => fireEvent.click(within(screen.getByRole('group', { name: t(group) })).getAllByRole('button')[index]);
  /** Every figure of every card as digits only: the marks for thousands and decimals differ by language. */
  const figures = (): Record<string, string[]> => Object.fromEntries(CARDS.map((name) => {
    selectTab(name.startsWith('Users ')?'Users':name==='Usage by node'?'Nodes':'Overview');
    const card=name==='Data and time'?document.querySelector<HTMLElement>('.us-chart-header')!.closest('section')!:screen.getByRole('region',{name:t(name==='How it is paid'?'Usage by payment type':name)});
    const out: string[] = [];
    const walk = document.createTreeWalker(card, NodeFilter.SHOW_TEXT);
    while (walk.nextNode()) {
      if (walk.currentNode.parentElement!.closest('svg, time, style')) continue;
      out.push(...(walk.currentNode.textContent!.match(/\d[\d.,\u00a0\u202f]*/g) ?? []).map((n) => n.replace(/\D/g, '')));
    }
    return [name, out];
  }));
  async function pages(locale: 'en' | 'de' | 'ar'): Promise<Record<string, Record<string, string[]>>> {
    cleanup();
    window.localStorage.clear();
    await setLocale(locale);
    mount();
    await screen.findByRole('region', { name: t('Top nodes') });
    const all: Record<string, Record<string, string[]>> = {};
    for (const range of [0, 2, 4]) for (const measure of [0, 1]) for (const split of [0, 1, 3]) {
      selectTab('Overview');choose('Time range', range);
      choose('Show', measure);
      choose('Split the chart by', split);
      await act(async () => { await new Promise((done) => setTimeout(done, 15)); });
      all[`range ${range}, measure ${measure}, split ${split}`] = figures();
    }
    return all;
  }
  it.each(['de', 'ar'] as const)('%s', async (locale) => {
    const english = await pages('en');
    expect(Object.values(english).every((p) => p['Usage by node']!.length > 10 && p['Usage summary']!.length > 3), 'there are figures to compare').toBe(true);
    const other = await pages(locale);
    expect(t('Usage by node'), 'the language is in use').not.toBe('Usage by node');
    for (const [what, page] of Object.entries(english)) expect(other[what], what).toEqual(page);
  }, 60_000);
});

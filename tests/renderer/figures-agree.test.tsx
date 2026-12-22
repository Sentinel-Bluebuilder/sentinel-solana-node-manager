import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { Earnings } from '../../src/renderer/src/screens/Earnings';
import { NodeDetails } from '../../src/renderer/src/screens/NodeDetails';
import { Nodes } from '../../src/renderer/src/screens/Nodes';
import { Overview } from '../../src/renderer/src/screens/Overview';
import { Usage } from '../../src/renderer/src/screens/Usage';
import { Wallet } from '../../src/renderer/src/screens/Wallet';
import { Topbar } from '../../src/renderer/src/components/Topbar';
import { fixed, setLocale, t } from '../../src/renderer/src/i18n';
import type { Locale } from '../../src/renderer/src/i18n/config';
import { useApp } from '../../src/renderer/src/store/app';
import type { DeployedNode, EarningsRange, EarningsSummary, NodeLiveStatus, WalletState } from '../../src/shared/types';
import type { PaidBy, UsageNodeRow, UsagePeople, UsageQuery, UsageSummary } from '../../src/shared/usage';

/**
 * Section O of memory/TEST-MATRIX.md: the same thing has the same number on every screen.
 * One fake back end, made from one table of facts, answers every screen. The expected figures are
 * written out per case and not computed by the code under test. one-figure.test.tsx covers the node
 * state and the amount per node; this file covers users, sessions, data, the totals and what is unread.
 * Every case runs in English, German (decimal comma) and Arabic (right to left): a translation must not
 * lose a figure or give two figures the same name.
 */

const real = useApp.getState();
const NOW = Date.now();
const DAY = 86_400_000;
const ADDRESS = '4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T';
const PAID: PaidBy[] = ['subscription', 'gb', 'hour', 'unknown'];

// ─── Facts ───

interface Fact {
  id: string;
  /** The user of each open session; null = the node did not say. Undefined = the sessions could not be read. */
  open?: Array<string | null>;
  /** Bytes of the last 24 hours. */
  day?: number;
  key?: number;
  revenue?: number;
  earned?: number;
  node?: Partial<DeployedNode>;
  live?: Partial<NodeLiveStatus>;
}
let facts: Fact[] = [];

const nodeOf = (f: Fact): DeployedNode => ({
  id: f.id, name: f.id, moniker: `name-${f.id}`, target: 'remote', host: `host-${f.id}`, status: 'online', operatorAddress: ADDRESS, nodePda: ADDRESS, port: 41000,
  createdAt: new Date(NOW - 40 * DAY).toISOString(), startedAt: new Date(NOW - DAY).toISOString(), serviceType: 'wireguard', registeredOnChain: true,
  balanceDVPN: f.key ?? 0, balanceSOL: 0.05, gigabytePriceDVPN: 0.002, hourlyPriceDVPN: 0.001, ...f.node,
}) as unknown as DeployedNode;

/** As the main process sends it: a session list that could not be read leaves `users` out. */
const statusOf = (f: Fact): NodeLiveStatus => ({
  nodeId: f.id, reachable: true, answers: true, chainStatus: 'listed', listingExpiresAt: new Date(NOW + 3_600_000).toISOString(), uptimeMs: DAY, logTail: [], linkedPlans: [],
  sessionsUnread: f.open ? undefined : true, sessions: f.open?.length ?? 0, bytesIn: 0, bytesOut: (f.open?.length ?? 0) * 1e6,
  users: f.open && [...new Set(f.open.filter((u): u is string => u !== null))],
  unnamedSessions: f.open?.filter((u) => u === null).length,
  activeSubscriptions: (f.open ?? []).map((user, i) => ({ id: `${f.id}-s${i}`, user: user ?? undefined, subscriber: '', subscriberShort: '—', bytesIn: 0, bytesOut: 1e6, durationSeconds: 60, meteredSeconds: 60, status: 'active' })),
  revenueDVPN: f.revenue, earnedDVPN: f.earned, ...f.live,
}) as unknown as NodeLiveStatus;

// ─── The records' answers, from the same facts ───

const picked = (ids?: string[]): Fact[] => facts.filter((f) => !ids || ids.includes(f.id));
const bytes = (list: readonly Fact[]): number => list.reduce((s, f) => s + (f.day ?? 0), 0);
const perPaid = <T,>(of: (k: PaidBy) => T): Record<PaidBy, T> => Object.fromEntries(PAID.map((k) => [k, of(k)])) as Record<PaidBy, T>;

function peopleOf(list: readonly Fact[]): UsagePeople {
  const open = list.flatMap((f) => f.open ?? []);
  const users = new Set(open.filter((u) => u !== null)).size;
  const unnamed = open.filter((u) => u === null).length;
  return {
    users, fresh: users, returning: 0, unnamed, now: users, nowUnnamed: unnamed, nowSessions: open.length, nowNodes: list.filter((f) => f.open).length,
    byPayment: perPaid((k) => (k === 'gb' ? users : 0)), bars: [{ start: NOW - DAY, end: NOW, values: [0, users], gap: false }],
  };
}

function usageSummary(q: UsageQuery): UsageSummary {
  const list = picked(q.filter?.nodeId);
  const totals = { rx: 0, tx: bytes(list), seconds: 60, sessions: list.flatMap((f) => f.open ?? []).length };
  return {
    range: q.range, split: q.split, measure: q.measure, bucket: 'day', start: NOW - DAY, end: NOW, keys: ['gb'], bars: [{ start: NOW - DAY, end: NOW, values: [bytes(list)], gap: false }], mixed: 0, ...totals,
    byPayment: perPaid((k) => (k === 'gb' ? { ...totals, mixed: 0 } : { rx: 0, tx: 0, seconds: 0, sessions: 0, mixed: 0 })), byProtocol: [{ protocol: 'wireguard', bytes: bytes(list), seconds: 60 }],
    people: peopleOf(list), hours: Array<number>(24).fill(0), leasedSeconds: 0, leaseProviders: 0, firstAt: NOW - 40 * DAY, updatedAt: NOW, coversRange: true, incompleteNodes: 0,
  };
}

const usageNodes = (q: Partial<UsageQuery>): UsageNodeRow[] => picked(q.filter?.nodeId).map((f) => ({
  nodeId: f.id, moniker: `name-${f.id}`, target: 'remote', host: `host-${f.id}`, rx: 0, tx: f.day ?? 0, mixed: 0, seconds: 60, sessions: f.open?.length ?? 0,
  byPayment: perPaid((k) => ({ bytes: k === 'gb' ? (f.day ?? 0) : 0, seconds: k === 'gb' ? 60 : 0 })), trend: Array<number>(12).fill(1), lastUsedAt: NOW, leasedSeconds: 0, incomplete: false,
  users: peopleOf([f]).users, unnamed: peopleOf([f]).unnamed,
}));

/** A tenth of everything on record was earned in any range but "all". */
function earningsSummary(range: EarningsRange): EarningsSummary {
  const lifetime = facts.reduce((s, f) => s + (f.earned ?? 0), 0);
  const earned = range === 'all' ? lifetime : lifetime / 10;
  return {
    range, start: NOW - 30 * DAY, end: NOW, bucket: 'day', keys: ['all'], bars: [{ start: NOW - DAY, end: NOW, values: [earned], gap: false }], earned, byType: { p2p: earned, subscription: 0, unsorted: 0 },
    bytes: 0, paid: 0, payouts: 0, lifetime, firstAt: NOW - 40 * DAY, updatedAt: NOW, hours: Array<number>(24).fill(0), coversRange: true,
  };
}

const status = vi.fn();
function api(): unknown {
  const named: Record<string, (...a: never[]) => unknown> = {
    'usage.summary': (q: UsageQuery) => usageSummary(q),
    'usage.nodes': (q: Partial<UsageQuery>) => usageNodes(q),
    'usage.users': () => ({ total: 0, rows: [], unnamed: { rx: 0, tx: 0, seconds: 0, sessions: 0 } }),
    'earnings.summary': (q: { range: EarningsRange }) => earningsSummary(q.range),
    'earnings.payments': () => ({ total: 0, rows: [], end: NOW }),
    'earnings.subscriptions': () => ({ providers: [], unleased: [], paying: 0, funded: 0, next30Days: 0 }),
    'nodes.status': (id: string) => status(id) as unknown,
    'nodes.list': () => facts.map(nodeOf),
    'network.node': () => Promise.reject(new Error('not read')),
    'wallet.refreshBalance': () => useApp.getState().wallet,
  };
  return new Proxy({}, {
    get: (_t, group: string) => (group === 'platform' ? 'win32' : new Proxy({}, {
      get: (_g, method: string) => {
        if (/^on[A-Z]/.test(method)) return () => () => undefined;
        const answer = named[`${group}.${method}`];
        return async (...a: never[]) => (answer ? answer(...a) : /testEscrow/.test(method) ? null : []);
      },
    })),
  });
}

beforeEach(() => {
  window.localStorage.clear();
  (window as unknown as { api: unknown }).api = api();
  status.mockReset().mockImplementation((id: string) => statusOf(facts.find((f) => f.id === id)!));
});
afterEach(async () => {
  cleanup();
  await new Promise((r) => setTimeout(r, 0));
});

// ─── Reading a screen ───

function given(list: Fact[], wallet: Partial<WalletState> = { balanceReadAt: NOW }): void {
  facts = list;
  useApp.setState({
    ...real, navigate: vi.fn(), toasts: [], confirmPrompt: null, nodes: list.map(nodeOf), liveStatuses: Object.fromEntries(list.map((f) => [f.id, statusOf(f)])),
    wallet: { address: ADDRESS, balanceDVPN: 0, balanceSOL: 0, createdAt: null, hasMnemonic: true, ...wallet } as WalletState,
  }, true);
}

async function show(page: React.ReactElement): Promise<string> {
  cleanup();
  render(page);
  await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
  return (document.body.textContent ?? '').replace(/\u200e/g, '');
}

/** The text of the smallest block that holds this label and something more. */
function block(label: string | RegExp, where = ''): string {
  const found = screen.queryAllByText(label);
  expect(found.length, `${where}: no "${String(label)}"`).toBeGreaterThan(0);
  let el: HTMLElement | null = found[0]!;
  while (el?.parentElement && el.textContent === found[0]!.textContent) el = el.parentElement;
  return (el?.textContent ?? '').replace(/\u200e/g, '').replace(/\s+/g, ' ');
}

// ─── Languages ───

const LANGUAGES: Locale[] = ['en', 'de', 'ar'];
/** A figure written in English, as the chosen language writes it. */
const num = (s: string): string => s.replace(/\d+\.\d+/g, (n) => fixed(Number(n), n.split('.')[1]!.length));
const escaped = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

describe.each(LANGUAGES)('in %s', (locale) => {
beforeAll(async () => {
  await setLocale(locale);
  expect(t('Users now') === 'Users now', 'the language is in use').toBe(locale === 'en');
});
afterAll(() => setLocale('en'));

// ─── Users and open sessions ───

const FLEETS: Array<[what: string, facts: Fact[], users: string, sessions: number, perNode: Record<string, [users: string, sessions: number]>]> = [
  ['one user with several sessions', [{ id: 'a', open: ['ann', 'ann', 'bob', 'bob'] }], '2', 4, { a: ['2', 4] }],
  ['one user on two nodes', [{ id: 'a', open: ['ann', 'bob'] }, { id: 'b', open: ['ann'] }], '2', 3, { a: ['2', 2], b: ['1', 1] }],
  ['some sessions without a name', [{ id: 'a', open: ['ann', null, null] }, { id: 'b', open: ['bob'] }], '2+', 4, { a: ['1+', 3], b: ['1', 1] }],
  ['no session has a name', [{ id: 'a', open: [null, null, null, null] }], '1+', 4, { a: ['1+', 4] }],
  ['nobody', [{ id: 'a', open: [] }, { id: 'b', open: [] }], '0', 0, { a: ['0', 0], b: ['0', 0] }],
];
const sessionsWords = (n: number): string => (n === 1 ? t('{count} open session', { count: 1 }) : t('{count} open sessions', { count: n }));

describe('O1 and O2: users and open sessions now', () => {
  it.each(FLEETS)('%s', async (_what, list, users, sessions, perNode) => {
    given(list);
    await show(<Overview />);
    const home = block(t('Users now'), 'Overview');
    expect(home, 'Overview').toBe(t('Users now') + users);

    await show(<Usage report={{ name: 'usage', tab: 'Users' }} />);
    const liveValue = (label: string) => screen.getByText(label, { selector: 'dt' }).nextElementSibling?.textContent?.replace(/\u200e/g, '');
    expect(liveValue(t('Connected now'))).toBe(users);
    expect(liveValue(t('Open sessions'))).toBe(fixed(sessions, 0));

    for (const [id, [u, s]] of Object.entries(perNode)) {
      await show(<NodeDetails id={id} />);
      const reading = screen.getByText(t('Active sessions')).closest('.node-reading');
      expect(reading?.textContent).toBe(t('Active sessions') + s);
      const users = u === '1' ? t('{count} user', { count: 1 }) : t('{count} users', { count: u });
      expect(reading?.querySelector('.stat-value')?.getAttribute('title')?.replace(/\u200e/g, '')).toContain(users);
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: t('Users') }));
        await new Promise((r) => setTimeout(r, 20));
      });
      expect(document.body.textContent?.replace(/\u200e/g, ''), `node page ${id}, chart`).toContain(`${t('{count} connected now', { count: u })}${s > 0 ? `, ${sessionsWords(s)}` : ''}`);
    }
  });

  it('sessions that could not be read are never "0"', async () => {
    given([{ id: 'a' }]);
    await show(<Overview />);
    expect(block(t('Users now'), 'Overview'), 'Overview').toMatch(/—$/);
    expect(await show(<Usage />), 'Usage').not.toContain(t('{count} connected now', { count: 0 }));
    const page = await show(<NodeDetails id="a" />);
    expect(block(t('Active sessions'), 'node page'), 'node page').toContain(`${t('Active sessions')}—`);
    expect(page, 'node page, the table').not.toContain(t('No open sessions.'));
  });
});

// ─── Amounts ───

describe('O4: amounts', () => {
  it('uses the shared Earnings header and overview in the node workspace', async () => {
    given([{ id: 'a', open: [], earned: 20 }]);
    const readReport = () => {
      const report = document.querySelector('.er-earnings-page')!;
      expect(report.classList.contains('report-overview-page')).toBe(true);
      expect(report.querySelector('.report-pair')).toBeTruthy();
      expect(report.querySelector('.page-header [aria-label="' + t('Time range') + '"]')).toBeTruthy();
      return screen.getByRole('region', { name: t('Earnings summary') }).textContent;
    };
    await show(<Earnings report={{ name: 'earnings', nodeId: 'a', range: '24h' }} />);
    const scopedSummary = readReport();
    await show(<NodeDetails id="a" section="Earnings" />);
    expect(readReport()).toBe(scopedSummary);
    expect(screen.getByRole('heading', { name: t('Earnings'), level: 2 })).toBeTruthy();
  });

  it('a total to withdraw is the same on My Nodes, Earnings and Wallet, whatever state the nodes are in', async () => {
    given([
      { id: 'a', open: [], key: 0.25, revenue: 1 },
      { id: 'b', open: [], revenue: 2.5, node: { removalStage: 'unbonding' } },
      { id: 'c', open: [], key: 8, node: { registeredOnChain: false, status: 'loading' } },
    ]);
    await show(<Nodes />);
    expect(screen.getByRole('button', { name: t('Claim all ({totalClaimable})', { totalClaimable: num('1.25') }) }), 'My Nodes').toBeTruthy();
    await show(<Earnings />);
    expect(block(t('Ready to withdraw'), 'Earnings'), 'Earnings').toContain(num('1.25'));
    await show(<Wallet />);
    expect(block(t('To withdraw from {nodes} node', { nodes: 1 }), 'Wallet'), 'Wallet').toContain(`${num('1.25')} tDVPN`);
  });

  it('shows the same all-time earnings on Overview and Earnings', async () => {
    given([{ id: 'a', open: [], earned: 40 }]);
    await show(<Overview />);
    expect(block(t('All time earnings'), 'Overview')).toContain(num('40.00'));
    await show(<Earnings report={{ name: 'earnings', range: 'all' }} />);
    const summary = screen.getByRole('region', { name: t('Earnings summary') });
    expect(within(summary).getByText(t('Earned')).parentElement?.textContent).toContain(num('40.00'));
  });

  it('revenue that could not be read is not shown as a full amount to withdraw', async () => {
    given([{ id: 'a', open: [], key: 0.25, live: { chainStatus: undefined } }]);
    await show(<NodeDetails id="a" />);
    const reading = screen.getByText(t('Ready to withdraw')).closest('.node-reading')?.textContent ?? '';
    expect(reading, 'node page').toContain(t('Ready to withdraw'));
    // The key balance alone may be shown, but not as if it were everything.
    expect(reading, 'node page').not.toMatch(new RegExp(`${escaped(t('Ready to withdraw'))}${escaped(num('0.25'))}\\s*tDVPN\\s*(payments)?\\s*${escaped(t('Withdraw'))}$`));
  });
});

const OLD = { revenueReadAt: new Date(NOW - 3_600_000).toISOString() } as unknown as Partial<NodeLiveStatus>;
describe('O4: a value from an earlier reading says so', () => {
  const says = () => t('Solana could not be read, last known value');
  it.each([
    ['read now', { revenue: 1 }, false, '1.25', ''],
    ['an earlier value', { revenue: 1, live: OLD }, true, '1.25', ' *'],
    ['an earlier value of nothing', { revenue: 0, live: OLD }, true, '0.25', ' *'],
  ] as const)('%s', async (_what, fact, old, amount, star) => {
    given([{ id: 'a', open: [], key: 0.25, ...fact }]);
    const page = await show(<NodeDetails id="a" />);
    expect(screen.getByText(t('Ready to withdraw')).closest('.node-reading')?.textContent, 'node page').toContain(num(amount));
    const balance = screen.getByText(t('Ready to withdraw')).closest('.node-reading')?.querySelector('.stat-value');
    expect(balance?.getAttribute('aria-description')?.includes(says())).toBe(old);
    expect(balance?.textContent?.includes('*')).toBe(old);
    expect(page).not.toContain(says());
    expect(page, 'node page').not.toContain(t('Could not be read just now'));
    await show(<Wallet />);
    const total = screen.getByText(t('To withdraw from {nodes} node', { nodes: 1 })).closest('button')?.querySelector('strong');
    expect([total?.textContent, total?.getAttribute('title')], 'Wallet').toEqual([`${num(amount)} tDVPN${star}`, old ? says() : null]);
  });

  it('never read: no amount is called an earlier one', async () => {
    given([{ id: 'a', open: [], key: 0.25 }]);
    const page = await show(<NodeDetails id="a" />);
    const detail = `${t('Revenue (unwithdrawn)')}: ${t('Could not be read just now')}`;
    expect(screen.getByTitle(detail).getAttribute('aria-description')).toBe(detail);
    expect(page).not.toContain(detail);
    expect(page).not.toContain(says());
  });

  it('the star of the wallet is for nodes in its sum only', async () => {
    given([{ id: 'a', open: [], key: 0.25, revenue: 1 }, { id: 'b', open: [], revenue: 2, live: OLD, node: { removalStage: 'unbonding' } }]);
    expect(await show(<Wallet />)).not.toContain('tDVPN *');
  });
});

// ─── The wallet ───

describe('O7: the wallet balance', () => {
  const topbar = <Topbar />;
  it.each([['never read', {}, '—'], ['read and empty', { balanceReadAt: NOW }, '0.00'], ['read', { balanceReadAt: NOW, balanceDVPN: 12.5, balanceSOL: 2 }, '12.50']] as const)('%s', async (_what, wallet, says) => {
    given([{ id: 'a', open: [] }], wallet);
    await show(topbar);
    expect(document.body.textContent?.replace(/\u200e/g, ''), 'top bar').toContain(says === '—' ? t('Refresh balance') : `${num(says)} tDVPN`);
    await show(<Wallet />);
    expect(block(t('Wallet balance'), 'Wallet'), 'Wallet').toContain(`${num(says)} tDVPN`);
    await show(<Overview />);
    expect(block(t('tDVPN available'), 'Overview'), 'Overview').toContain(`${num(says)}${t('tDVPN available')}`);
  });

  it.each([
    ['never read', {}, '—', '—', 'SOL for fees'],
    ['read and empty', { balanceReadAt: NOW }, '0.00', '0.00', 'SOL is too low'],
    ['read', { balanceReadAt: NOW, balanceSOL: 2.5 }, '2.50', '2.50', 'SOL for fees'],
  ] as const)('SOL, %s', async (_what, wallet, onWallet, onOverview, label) => {
    given([{ id: 'a', open: [] }], wallet);
    await show(<Wallet />);
    expect(screen.getByRole('heading', { name: 'Solana' }).closest('.wl-asset-row')?.querySelector('strong')?.textContent, 'Wallet').toBe(num(onWallet));
    await show(<Overview />);
    // The label is a warning of its own: a balance nobody has read is not "too low".
    const term = screen.getByText((text) => [t('SOL for fees'), t('SOL is too low')].includes(text));
    expect([term.textContent, term.nextElementSibling?.textContent?.trim()], 'Overview').toEqual([t(label), num(onOverview)]);
  });

  it('"Refresh balances" also reads the nodes again', async () => {
    given([{ id: 'a', open: [] }, { id: 'b', open: [] }]);
    await show(<Wallet />);
    status.mockClear();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: new RegExp(escaped(t('Refresh balances'))) }));
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(status.mock.calls.map((c) => String(c[0])).sort()).toEqual(['a', 'b']);
  });
});

// ─── Data ───

describe('O3: data served', () => {
  it('uses the current scoped Usage layout and figures inside the node workspace', async () => {
    given([{ id: 'a', open: ['ann'], day: 3.21e9 }, { id: 'b', open: [], day: 4.5e9 }]);
    const layout = () => document.querySelector('.report-pair');
    const summary = () => screen.getByRole('region', { name: t('Usage summary') }).textContent;
    const view: UsageQuery = { range: '24h', measure: 'data', split: 'payment', filter: { nodeId: ['a'] } };

    await show(<Usage report={{ name: 'usage', nodeId: 'a', view }} />);
    expect(layout()?.classList.contains('report-pair')).toBe(true);
    const scopedSummary = summary();
    expect(scopedSummary).toContain(num('3.21'));

    await show(<NodeDetails id="a" section="Usage" />);
    expect(layout()?.classList.contains('report-pair')).toBe(true);
    expect(layout()?.closest('.us-page')?.classList.contains('report-overview-page')).toBe(true);
    expect(screen.getByRole('heading', { name: t('Usage'), level: 2 }).closest('.page-header')).toBeTruthy();
    expect(summary()).toBe(scopedSummary);
    expect(screen.getByRole('navigation', { name: t('Node pages') })).toBeTruthy();
  });

  it('one node: the node page and the node list of Usage', async () => {
    given([{ id: 'a', open: ['ann'], day: 3.21e9 }, { id: 'b', open: [], day: 4.5e9 }]);
    const usage = await show(<Usage />);
    expect(usage, 'Usage, all nodes').toContain(num('7.71'));
    expect(screen.getByText('name-a', { selector: 'table *' }).closest('tr')?.textContent, 'Usage, the row').toContain(num('3.21'));
    await show(<NodeDetails id="a" />);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: t('Data served') }));
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(document.body.textContent?.replace(/\u200e/g, ''), 'node page, Data served').toContain(num('3.2'));
  });
});
});

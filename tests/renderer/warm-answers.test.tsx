import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
import type { EarningsSummary } from '../../src/shared/types';
import type { UsageQuery, UsageSummary } from '../../src/shared/usage';
import { Earnings } from '../../src/renderer/src/screens/Earnings';
import { Usage } from '../../src/renderer/src/screens/Usage';
import { Activity } from '../../src/renderer/src/screens/Activity';
import { System } from '../../src/renderer/src/screens/System';
import { warmAnswers } from '../../src/renderer/src/lib/warm-answers';
import { useApp, type Route } from '../../src/renderer/src/store/app';

// Every page must open with its figures after the read ahead. The pages here get an API that never answers, so any
// loading region on screen means that the read ahead keeps another key or shape than the page reads.

const NOW = Date.now();
const none = { count: 0, paid: 0, fee: 0, net: 0 };
const receipts: EarningsSummary['receipts'] = { ...none, nodes: 0, gaps: { inPeriod: 0, undated: 0 } };
const earningsSummary = (q: { payment?: string }): EarningsSummary => ({
  range: '30d', start: NOW - 30 * 86_400_000, end: NOW, bucket: 'day', keys: q.payment ? [q.payment] : ['p2p', 'subscription'], bars: [],
  earned: 0, byType: { p2p: 0, subscription: 0, unsorted: 0 }, bytes: 0, paid: 0, payouts: 0, lifetime: 0, hours: Array<number>(24).fill(0),
  coversRange: true, receipts,
});
const totals = { rx: 0, tx: 0, seconds: 0, sessions: 0, mixed: 0 };
const usageSummary = (q: UsageQuery): UsageSummary => ({
  ...totals, range: q.range, split: q.split, measure: q.measure, bucket: 'day', start: NOW - 30 * 86_400_000, end: NOW, keys: [], bars: [],
  byPayment: { gb: totals, hour: totals, subscription: totals, unknown: totals }, byProtocol: [],
  people: { users: 0, fresh: 0, returning: 0, unnamed: 0, now: 0, nowUnnamed: 0, nowSessions: 0, nowNodes: 0, byPayment: { gb: 0, hour: 0, subscription: 0, unknown: 0 }, bars: [] },
  hours: Array<number>(24).fill(0), leasedSeconds: 0, leaseProviders: 0, coversRange: true, incompleteNodes: 0,
});
const never = () => new Promise<never>(() => undefined);
/** An API group: the given answers, listeners that do nothing, and silence for the rest. */
const group = (known: Record<string, unknown>) =>
  new Proxy(known, { get: (o, k: string) => (k in o ? o[k] : k.startsWith('on') ? () => () => undefined : never) });
const silent = { ...Object.fromEntries(['earnings', 'usage', 'events', 'system', 'docker', 'nodes', 'verify', 'cli', 'deploy', 'wallet', 'settings', 'inspect', 'security', 'relay', 'network'].map((k) => [k, group({})])), history: never };
const answering = {
  ...silent,
  earnings: group({
    summary: vi.fn(async (q: { payment?: string }) => earningsSummary(q)), nodes: async () => [], payouts: async () => [],
    payments: async () => ({ rows: [], total: 0 }),
    subscriptions: async () => ({ providers: [], unleased: [], next30Days: 0, funded: 0, paying: 0, readAt: NOW, stale: false, reading: false }),
    fees: async () => ({ receipts, bucket: 'day', keys: [], bars: [], amounts: [], byPayment: [], byNode: [] }),
  }),
  usage: group({ summary: async (q: UsageQuery) => usageSummary(q), nodes: async () => [], users: async () => ({ total: 0, rows: [] }), sessions: async () => ({ total: 0, rows: [] }) }),
  events: group({ list: async () => [] }),
  history: async () => ({ columns: ['day'], rows: [] }),
};
const use = (api: unknown) => { (window as unknown as { api: unknown }).api = api; };

beforeEach(() => {
  window.localStorage.clear();
  useApp.setState({
    route: { name: 'earnings' }, nodes: [], liveStatuses: {}, toasts: [],
    wallet: { address: 'w', balanceDVPN: 0, createdAt: null, hasMnemonic: false } as never,
  });
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

async function warmed(start = warmAnswers): Promise<void> {
  vi.useFakeTimers();
  use(answering);
  const stop = start();
  await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
  stop();
  vi.useRealTimers();
  use(silent);
}

const pages: Array<[string, () => JSX.Element]> = [
  ...(['all', 'nodes', 'p2p', 'subscription', 'fees', 'history'] as const).map((tab): [string, () => JSX.Element] =>
    [`earnings ${tab}`, () => <Earnings report={{ name: 'earnings', tab } as Extract<Route, { name: 'earnings' }>} />]),
  ...(['Overview', 'Nodes', 'Users', 'Sessions', 'History'] as const).map((tab): [string, () => JSX.Element] =>
    [`usage ${tab}`, () => <Usage report={{ name: 'usage', tab } as Extract<Route, { name: 'usage' }>} />]),
  ['activity', () => <Activity />],
];

it.each(pages)('%s opens without a loading region after the read ahead', async (_name, page) => {
  use(silent);
  // Control: without the read ahead the same page is still waiting.
  const before = render(page());
  expect(before.container.querySelector('.loading-region, [data-skeleton]') ?? before.container.textContent?.match(/Loading/)).toBeTruthy();
  cleanup();
  await warmed();
  const after = render(page());
  expect(after.container.querySelector('.loading-region, [data-skeleton]')).toBeNull();
  expect(after.container.textContent).not.toMatch(/Loading|could not be read/);
});

it('keeps nothing once the wallet changed', async () => {
  vi.useFakeTimers();
  use(answering);
  const stop = warmAnswers();
  useApp.setState((s) => ({ walletEpoch: s.walletEpoch + 1 }));
  await vi.advanceTimersByTimeAsync(2000);
  stop();
  expect(Object.keys(window.sessionStorage).filter((k) => k.startsWith('nm-kept:'))).toEqual([]);
});

it('a page that waits shows one plain line, never a row of empty cards', () => {
  use(silent);
  for (const [, page] of [...pages, ['system', () => <System />] as const]) {
    const { container } = render(page());
    expect(container.querySelectorAll('.loading-region').length).toBeLessThanOrEqual(1);
    cleanup();
  }
});

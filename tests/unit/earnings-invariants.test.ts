import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import { EARNINGS_RANGES, EARNINGS_SPLITS, type EarningsRange } from '../../src/shared/types';

// Every figure of the Earnings page must add up to the same amount, to the base unit, whatever the
// ledger holds: bars = Earned = the node table = the CSV. The ledgers here are random but seeded, and
// what each node really earned is kept by the test itself, so the ledger is not checked against itself.

function sqliteLoads(): { ok: boolean; reason?: string } {
  try {
    const Database = createRequire(import.meta.url)('better-sqlite3');
    new Database(':memory:').close();
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: (err as Error).message.split('\n')[0] };
  }
}

const sqlite = sqliteLoads();
if (!sqlite.ok) {
  console.warn(`[earnings-invariants.test] SKIPPING: better-sqlite3 cannot load under this runtime (run \`npm rebuild better-sqlite3\`). Reason: ${sqlite.reason}`);
}
const describeMaybe = sqlite.ok ? describe : describe.skip;

vi.mock('electron', () => ({
  app: {
    getPath: () => {
      const dir = process.env['SENTINEL_TEST_USERDATA'];
      if (!dir) throw new Error('SENTINEL_TEST_USERDATA not set');
      return dir;
    },
  },
}));

const store = { nodes: [] as unknown[], events: [] as unknown[] };
vi.mock('../../src/main/services/store', () => ({ readStore: async () => store }));
vi.mock('../../src/main/services/chain-read', () => ({ readProgramParams: async () => ({ feeBps: 200 }) }));

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const RANGE_DAYS: Record<Exclude<EarningsRange, 'all'>, number> = { '24h': 1, '7d': 7, '30d': 30, '90d': 90 };
const COUNTRIES = ['FR', 'IN', 'US', 'DE', 'JP', 'BR', undefined];

let tmp: string;

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'sentinel-earn-inv-'));
  process.env['SENTINEL_TEST_USERDATA'] = tmp;
  store.nodes = [];
  store.events = [];
  vi.resetModules();
});

afterEach(async () => {
  // Windows keeps the database file locked until the handle closes.
  const { getDB } = await import('../../src/main/services/metrics');
  getDB()?.close();
  await fs.rm(tmp, { recursive: true, force: true });
  delete process.env['SENTINEL_TEST_USERDATA'];
});

const load = () => import('../../src/main/services/earnings');
type Ledger = Awaited<ReturnType<typeof load>>;

async function reopen(): Promise<Ledger> {
  (await import('../../src/main/services/metrics')).closeMetrics();
  vi.resetModules();
  return load();
}

/** mulberry32: small, seeded, the same on every machine. */
function random(seed: number) {
  let a = seed >>> 0;
  const next = (): number => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
  return { next, int: (lo: number, hi: number): number => lo + Math.floor(next() * (hi - lo + 1)) };
}

/** Display tDVPN back to base units; fails when the figure is not a whole number of them. */
function base(amount: number): number {
  const units = Math.round(amount * 1_000_000);
  expect(Math.abs(amount * 1_000_000 - units)).toBeLessThan(0.01);
  return units;
}

const nodeId = (i: number): string => `${String(i).padStart(8, '0')}-0000-4000-8000-000000000000`;

interface Truth {
  /** Every increase the test handed to the ledger: when it was read and how much, in base units. */
  entries: Array<{ id: string; ts: number; amount: number }>;
  ids: string[];
}

/**
 * A small model of the chain: every node holds revenue, and each RPC answer carries the slot it was
 * read at. Nodes earn in lumps of any size, are withdrawn from by the app, go unread for hours or
 * days, and now and then a server that is behind answers with an older view.
 */
function fillRows(e: Ledger, seed: number, now: number): Truth {
  const r = random(seed);
  const truth: Truth = { entries: [], ids: [] };
  const count = r.int(5, 9);
  for (let i = 0; i < count; i++) {
    const id = nodeId(seed * 100 + i);
    truth.ids.push(id);
    const local = r.next() < 0.35;
    const node = { id, moniker: `node-${i}`, name: `node-${i}`, country: COUNTRIES[r.int(0, COUNTRIES.length - 1)], target: local ? ('local' as const) : ('remote' as const), host: local ? undefined : `203.0.113.${i}` };
    let ts = now - r.int(1, 220) * DAY - r.int(0, DAY);
    let slot = 1_000;
    let held = 0;
    let unread = 0;
    const answers: Array<{ slot: number; held: number }> = [];
    const earn = (amount: number): void => {
      held += amount;
      unread += amount;
    };
    const read = (): void => {
      slot += r.int(1, 500);
      answers.push({ slot, held });
      e.recordReading(node, ts, held, { slot });
      if (unread > 0) truth.entries.push({ id, ts, amount: unread });
      unread = 0;
    };
    if (r.next() < 0.5) earn(r.int(1, 5_000_000));
    read();
    for (;;) {
      ts += r.next() < 0.15 ? r.int(1, 9 * DAY) : r.int(60_000, 14 * HOUR);
      if (ts >= now) break;
      const roll = r.next();
      // Single base units as well as millions: rounding shows on the small ones.
      if (roll < 0.65) earn(r.next() < 0.3 ? r.int(1, 9) : r.int(1, 3_000_000));
      read();
      if (roll > 0.85 && held > 0) {
        // As withdrawFromNode does it: the reading above, then the withdrawal at its own slot.
        slot += r.int(1, 50);
        e.recordWithdrawal(id, slot);
        held = 0;
        // Collected before the next check: that check never sees the zero.
        if (r.next() < 0.5) earn(r.int(1, 6_000_000));
      }
      if (r.next() < 0.15) {
        const old = answers[r.int(0, answers.length - 1)];
        if (old.slot < slot) e.recordReading(node, ts, old.held, { slot: old.slot });
      }
      if (r.next() < 0.3) e.recordTraffic(id, ts, r.int(1, 2_000_000_000));
    }
    if (r.next() < 0.25) e.markRemoved(id, now - r.int(1, 3) * HOUR);
  }
  return truth;
}

/**
 * The ledger in one transaction: the app's own writes nest inside it as savepoints. Committed row by row,
 * building the ledger was most of the file's 71 s on a Windows runner (each commit syncs the WAL to disk).
 */
async function fill(e: Ledger, seed: number, now: number): Promise<Truth> {
  const handle = (await import('../../src/main/services/metrics')).getDB();
  if (!handle) throw new Error('metrics database did not open');
  return handle.transaction(() => fillRows(e, seed, now))();
}

const SLOT = 15 * 60_000;
const sum = (xs: readonly number[]): number => xs.reduce((a, b) => a + b, 0);
/** An entry belongs to a window when the quarter hour it was filed under starts inside it. */
const earnedIn = (t: Truth, from: number, to: number, id?: string): number =>
  sum(t.entries.filter((x) => (!id || x.id === id) && Math.floor(x.ts / SLOT) * SLOT >= from && Math.floor(x.ts / SLOT) * SLOT < to).map((x) => x.amount));

const startOf = (range: EarningsRange, now: number): number => (range === 'all' ? 0 : now - RANGE_DAYS[range] * DAY);

/** Everything the page and the CLI read, as one comparable value. */
const everything = (e: Ledger, now: number) =>
  EARNINGS_RANGES.map((range) => ({
    months: e.earningsMonths(),
    range,
    splits: EARNINGS_SPLITS.map((split) => e.earningsSummary({ range, split }, now)),
    rows: e.earningsByNode(range, now),
    payouts: e.payoutList(range, now),
    csv: e.earningsCsv(range, now),
  }));

const NOW = new Date(2026, 11, 13, 15, 20, 7).getTime();

describeMaybe('earnings add up, for random ledgers', () => {
  it.each([1, 2, 3, 4, 5, 6, 7, 8])('ledger %i: bars = Earned = node table = CSV, in every range and split', async (seed) => {
    const e = await load();
    const truth = await fill(e, seed, NOW);
    expect(truth.entries.length).toBeGreaterThan(50);
    for (const range of EARNINGS_RANGES) {
      const expected = earnedIn(truth, startOf(range, NOW), NOW);

      const rows = e.earningsByNode(range, NOW);
      expect(sum(rows.map((r) => base(r.earned))), `${range} node table`).toBe(expected);
      for (const r of rows) {
        expect(base(r.earned), `${range} ${r.nodeId}`).toBe(earnedIn(truth, startOf(range, NOW), NOW, r.nodeId));
        expect(base(sum(r.trend)), `${range} ${r.nodeId} trend`).toBe(base(r.earned));
      }

      // The sixth column; no moniker here holds a comma.
      const csv = e.earningsCsv(range, NOW).trim().split('\n').slice(1).map((l) => l.split(','));
      expect(sum(csv.map((c) => base(Number(c[5])))), `${range} CSV`).toBe(expected);

      for (const split of EARNINGS_SPLITS) {
        const s = e.earningsSummary({ range, split }, NOW);
        expect(base(s.earned), `${range} ${split} Earned`).toBe(expected);
        expect(base(sum(s.bars.flatMap((b) => b.values))), `${range} ${split} bars`).toBe(expected);
        expect(s.hours).toHaveLength(24);
        expect(base(sum(s.hours)), `${range} ${split} hours`).toBe(expected);
        for (const b of s.bars) expect(b.values).toHaveLength(s.keys.length);
      }
    }
  });

  it.each([11, 12, 13])('ledger %i: one node’s chart is that node’s row', async (seed) => {
    const e = await load();
    const truth = await fill(e, seed, NOW);
    for (const range of EARNINGS_RANGES) {
      for (const id of truth.ids) {
        const expected = earnedIn(truth, startOf(range, NOW), NOW, id);
        const s = e.earningsSummary({ range, split: 'none', nodeId: id }, NOW);
        expect(base(s.earned)).toBe(expected);
        expect(base(sum(s.bars.flatMap((b) => b.values)))).toBe(expected);
      }
    }
  });

  it.each([21, 22, 23])('ledger %i: the total on record is everything earned, and All time shows all of it', async (seed) => {
    const e = await load();
    const truth = await fill(e, seed, NOW);
    const all = sum(truth.entries.map((x) => x.amount));
    for (const range of EARNINGS_RANGES) expect(base(e.earningsSummary({ range }, NOW).lifetime)).toBe(all);
    expect(base(e.earningsSummary({ range: 'all' }, NOW).earned)).toBe(all);
    for (const r of e.earningsByNode('all', NOW)) expect(base(r.lifetime)).toBe(base(r.earned));
  });

  it.each([31, 32, 33, 34])('ledger %i: the period before is the same length, ends where the range starts, and is recomputed by hand', async (seed) => {
    const e = await load();
    const truth = await fill(e, seed, NOW);
    const first = Math.min(...e.earningsByNode('all', NOW).map((r) => earliest(truth, r.nodeId)));
    let compared = 0;
    for (const range of EARNINGS_RANGES) {
      const previous = e.earningsSummary({ range }, NOW).previousEarned;
      if (range === 'all') {
        expect(previous).toBeUndefined();
        continue;
      }
      const from = NOW - 2 * RANGE_DAYS[range] * DAY;
      const to = NOW - RANGE_DAYS[range] * DAY;
      if (previous === undefined) {
        // Left out only when the earlier period was not on record from its start.
        expect(first).toBeGreaterThan(from);
        continue;
      }
      compared += 1;
      expect(base(previous), `${range} before`).toBe(earnedIn(truth, from, to));
    }
    expect(compared).toBeGreaterThan(0);
  });

  it.each([41, 42])('ledger %i: opening it again, twice, gives the same answers', async (seed) => {
    let e = await load();
    const truth = await fill(e, seed, NOW);
    for (const [i, id] of truth.ids.entries()) {
      const node = { id, moniker: `node-${i}`, name: `node-${i}`, country: 'FR', target: 'remote' as const, host: '203.0.113.1' };
      e.recordPayout({ id: `sig-${id}`, node, at: NOW - (i + 1) * 5 * HOUR, amountDVPN: 0.5 + i / 1_000_000, txHash: `sig-${id}`, kind: i % 2 ? 'sweep' : 'withdraw' });
    }
    const before = everything(e, NOW);
    expect(before.at(-1)!.payouts).toHaveLength(truth.ids.length);
    for (let i = 0; i < 2; i++) {
      e = await reopen();
      expect(everything(e, NOW)).toEqual(before);
    }
  });

  it.each([61, 62, 63])('ledger %i: the monthly statement adds up, month to month and in total', async (seed) => {
    const e = await load();
    const truth = await fill(e, seed, NOW);
    const r = random(seed);
    const paidByMonth = new Map<string, number>();
    for (let i = 0; i < 40; i++) {
      const at = NOW - r.int(0, 60 * DAY);
      const amount = r.int(1, 400_000);
      const node = { id: truth.ids[0], moniker: 'n', name: 'n', country: 'FR', target: 'remote' as const, host: '203.0.113.1' };
      e.recordPayout({ id: `m${i}`, node, at, amountDVPN: amount / 1_000_000, txHash: `m${i}`, kind: 'withdraw' });
      const month = localDay(at).slice(0, 7);
      paidByMonth.set(month, (paidByMonth.get(month) ?? 0) + amount);
    }
    const months = e.earningsMonths();
    let unpaid = 0;
    for (const m of [...months].reverse()) {
      const earned = sum(truth.entries.filter((x) => localDay(Math.floor(x.ts / SLOT) * SLOT).startsWith(m.month)).map((x) => x.amount));
      const paid = paidByMonth.get(m.month) ?? 0;
      expect(base(m.earned), `${m.month} earned`).toBe(earned);
      expect(base(m.paid), `${m.month} withdrawn`).toBe(paid);
      expect(base(m.opening), `${m.month} unpaid at the start`).toBe(unpaid);
      unpaid += earned - paid;
      expect(base(m.closing), `${m.month} unpaid at the end`).toBe(unpaid);
    }
    expect(sum(months.map((m) => base(m.earned)))).toBe(base(e.earningsSummary({ range: 'all' }, NOW).lifetime));
    const csv = e.monthsCsv().trim().split('\n').slice(1).map((l) => l.split(','));
    expect(csv.map((c) => base(Number(c[2])))).toEqual(months.map((m) => base(m.earned)));
  });

  it('the Withdrawn figure is the sum of the withdrawals listed, in every range', async () => {
    const e = await load();
    const r = random(51);
    const node = { id: nodeId(1), moniker: 'n', name: 'n', country: 'FR', target: 'remote' as const, host: '203.0.113.1' };
    for (let i = 0; i < 120; i++) {
      e.recordPayout({ id: `p${i}`, node, at: NOW - r.int(0, 200 * DAY), amountDVPN: r.int(1, 9_000_000) / 1_000_000, txHash: `p${i}`, kind: 'withdraw' });
    }
    for (const range of EARNINGS_RANGES) {
      const s = e.earningsSummary({ range }, NOW);
      const list = e.payoutList(range, NOW);
      expect(s.payouts).toBe(list.length);
      expect(base(s.paid)).toBe(sum(list.map((p) => base(p.amount))));
      const csv = e.payoutsCsv(range, NOW).trim().split('\n').slice(1);
      expect(sum(csv.map((l) => base(Number(l.split(',')[3]))))).toBe(base(s.paid));
    }
  });
});

const ONE = { id: nodeId(900), moniker: 'one', name: 'one', country: 'FR', target: 'remote' as const, host: '203.0.113.9' };
const MINUTE = 60_000;

describeMaybe('a removed node that comes back', () => {
  it('is read again in the same run, and is no longer marked removed', async () => {
    const e = await load();
    e.recordReading(ONE, NOW - 60 * MINUTE, 1_000_000, { slot: 1 });
    e.markRemoved(ONE.id, NOW - 50 * MINUTE);
    // A check that was already running when the node was removed.
    expect(e.recordReading(ONE, NOW - 49 * MINUTE, 1_500_000, { slot: 5 })).toBe(1_000_000);
    expect(e.earningsByNode('all', NOW)[0].removedAt).toBe(NOW - 50 * MINUTE);
    // Found again by Reconnect server, with the same id.
    expect(e.recordReading(ONE, NOW - 20 * MINUTE, 3_000_000, { slot: 9 })).toBe(3_000_000);
    const [row] = e.earningsByNode('all', NOW);
    expect(row.removedAt).toBeUndefined();
    expect(base(row.earned)).toBe(3_000_000);
  });
});

describeMaybe('the reading taken just before a withdrawal, which has no slot', () => {
  it('does not add anything when it is an old answer', async () => {
    const e = await load();
    e.recordReading(ONE, NOW - 5 * MINUTE, 500_000, { slot: 1 });
    e.recordReading(ONE, NOW - 4 * MINUTE, 700_000, { slot: 5 });
    expect(e.recordReading(ONE, NOW - 3 * MINUTE, 500_000, { raiseOnly: true })).toBe(700_000);
    e.recordWithdrawal(ONE.id, 9);
    expect(e.recordReading(ONE, NOW - 2 * MINUTE, 0, { slot: 12 })).toBe(700_000);
    expect(e.recordReading(ONE, NOW - MINUTE, 200_000, { slot: 15 })).toBe(900_000);
  });

  it('does not add anything when it is an old answer and the withdrawal then fails', async () => {
    const e = await load();
    e.recordReading(ONE, NOW - 5 * MINUTE, 500_000, { slot: 1 });
    e.recordReading(ONE, NOW - 4 * MINUTE, 700_000, { slot: 5 });
    e.recordReading(ONE, NOW - 3 * MINUTE, 500_000, { raiseOnly: true });
    // Nothing was paid out: the next check reads the same 700,000 again.
    expect(e.recordReading(ONE, NOW - 2 * MINUTE, 700_000, { slot: 12 })).toBe(700_000);
  });

  it('still files what no status check had seen', async () => {
    const e = await load();
    e.recordReading(ONE, NOW - 5 * MINUTE, 500_000, { slot: 1 });
    expect(e.recordReading(ONE, NOW - 4 * MINUTE, 800_000, { raiseOnly: true })).toBe(800_000);
    e.recordWithdrawal(ONE.id, 9);
    expect(e.recordReading(ONE, NOW - 3 * MINUTE, 900_000, { slot: 12 })).toBe(1_700_000);
  });
});

// The program keeps floor(pay x 2%) of each payment in a counter that a withdrawal does not touch.
describeMaybe('a withdrawal made outside the app, settled with the fee counter', () => {
  const pay = (amount: number): { net: number; fee: number } => {
    const fee = Math.floor((amount * 200) / 10_000);
    return { net: amount - fee, fee };
  };

  it('counts what was earned since, also when the node holds more than before', async () => {
    const e = await load();
    e.noteFeeRate(200);
    const first = pay(1_000_000);
    const second = pay(1_500_000);
    e.recordReading(ONE, NOW - 5 * MINUTE, 0, { slot: 1, fees: 0 });
    e.recordReading(ONE, NOW - 4 * MINUTE, first.net, { slot: 2, fees: first.fee });
    expect(e.recordReading(ONE, NOW - 3 * MINUTE, second.net, { slot: 3, fees: first.fee + second.fee })).toBe(first.net + second.net);
  });

  it('is never more than was earned, and short by less than one fee step a payment', async () => {
    const e = await load();
    e.noteFeeRate(200);
    const r = random(81);
    let fees = 0;
    let held = 0;
    let earned = 0;
    let payments = 0;
    e.recordReading(ONE, NOW - 900 * MINUTE, 0, { slot: 1, fees: 0 });
    for (let i = 1; i <= 400; i++) {
      if (r.next() < 0.3) held = 0; // withdrawn elsewhere: the app is not told
      for (let n = r.int(0, 3); n > 0; n--) {
        const p = pay(r.int(1, 2_000_000));
        held += p.net;
        earned += p.net;
        fees += p.fee;
        payments += 1;
      }
      const total = e.recordReading(ONE, NOW - 900 * MINUTE + i * MINUTE, held, { slot: 1 + i, fees })!;
      expect(total).toBeLessThanOrEqual(earned);
      // One base unit of fee stands for 50 paid.
      expect(total).toBeGreaterThanOrEqual(earned - payments * 50);
    }
  });

  it('counts no more than the node holds when it was withdrawn twice between two readings', async () => {
    const e = await load();
    e.noteFeeRate(200);
    e.recordReading(ONE, NOW - 9 * MINUTE, 980_000, { slot: 1, fees: 20_000 });
    // The counter stands for 1,470,000 earned since, of which 980,000 was withdrawn again unseen.
    expect(e.recordReading(ONE, NOW - 8 * MINUTE, 490_000, { slot: 2, fees: 50_000 })).toBe(1_470_000);
  });

  it('counts only the rise when the protocol has collected its fees, then goes on from the new counter', async () => {
    const e = await load();
    e.noteFeeRate(200);
    e.recordReading(ONE, NOW - 9 * MINUTE, 980_000, { slot: 1, fees: 20_000 });
    // Collected: the counter fell. The revenue rose by 98,000 and nothing else is known.
    expect(e.recordReading(ONE, NOW - 8 * MINUTE, 1_078_000, { slot: 2, fees: 2_000 })).toBe(1_078_000);
    // Withdrawn elsewhere, then 490,000 earned: 10,000 more on the new counter.
    expect(e.recordReading(ONE, NOW - 7 * MINUTE, 490_000, { slot: 3, fees: 12_000 })).toBe(1_568_000);
  });

  it.each([
    ['the rate is not known', undefined, 30_000],
    ['the counter was not read', 200, undefined],
    ['the rate is zero', 0, 30_000],
  ] as const)('counts nothing for a fall when %s', async (_why, rate, fees) => {
    const e = await load();
    if (rate !== undefined) e.noteFeeRate(rate);
    e.recordReading(ONE, NOW - 5 * MINUTE, 980_000, { slot: 1, fees: 20_000 });
    expect(e.recordReading(ONE, NOW - 4 * MINUTE, 490_000, { slot: 2, fees })).toBe(980_000);
    expect(e.recordReading(ONE, NOW - 3 * MINUTE, 590_000, { slot: 3, fees })).toBe(1_080_000);
  });
});

describeMaybe('payouts imported from the event log', () => {
  const at = (days: number): string => new Date(NOW - days * DAY).toISOString();
  const [withdrawn, swept, failed, kept] = [nodeId(801), nodeId(802), nodeId(803), nodeId(804)];
  const fillLog = (): void => {
    store.nodes = [{ ...ONE, id: kept, moniker: 'kept', createdAt: at(50) }];
    // Newest first, as the app keeps them.
    store.events = [
      { id: 'e9', kind: 'withdraw-sent', title: 'Send confirmed', subtitle: '', timestamp: at(1), amountDVPN: -60, txHash: 'send' },
      { id: 'e8', kind: 'withdraw-sent', title: 'Revenue withdrawn from kept', subtitle: '', timestamp: at(2), amountDVPN: 5, relatedNodeId: kept, txHash: 'kept-1' },
      { id: 'e7', kind: 'funds-swept', title: "Swept failed's key back to the wallet", subtitle: '', timestamp: at(3), amountDVPN: 1, relatedNodeId: failed, txHash: 'failed-1' },
      { id: 'e6', kind: 'funds-swept', title: "Swept swept's key back to the wallet", subtitle: '', timestamp: at(4), amountDVPN: 0.06181, relatedNodeId: swept, txHash: 'swept-1' },
      { id: 'e5', kind: 'bond-withdrawn', title: 'Bond returned for swept', subtitle: '', timestamp: at(4.1), amountDVPN: 1, relatedNodeId: swept, txHash: 'bond-1' },
      { id: 'e4', kind: 'withdraw-sent', title: 'Funded node key for swept', subtitle: '', timestamp: at(9), amountDVPN: -1, relatedNodeId: swept, txHash: 'fund-1' },
      { id: 'e3', kind: 'withdraw-sent', title: 'Revenue withdrawn from withdrawn', subtitle: '', timestamp: at(40), amountDVPN: 0.00392, relatedNodeId: withdrawn },
      { id: 'e2', kind: 'withdraw-sent', title: 'Revenue withdrawn from withdrawn', subtitle: '', timestamp: at(45), amountDVPN: 0.01176, relatedNodeId: withdrawn, txHash: 'withdrawn-1' },
    ];
  };
  const sampled = async (): Promise<void> => {
    const { recordSample } = await import('../../src/main/services/metrics');
    recordSample({ nodeId: kept, ts: NOW - 20 * DAY, peers: 0, bytesIn: 0, bytesOut: 0, earningsUdvpn: 2_000_000, reachable: true });
  };

  it('keeps real payouts of removed nodes, and leaves out the bond, the funding and a failed deploy', async () => {
    fillLog();
    await sampled();
    const e = await load();
    await e.prepareEarnings();
    expect(e.payoutList('all', NOW).map((p) => [p.id, p.moniker, p.kind, base(p.amount)])).toEqual([
      // 5 left the node key, 2 of it earned: the rest was not earnings.
      ['kept-1', 'kept', 'withdraw', 2_000_000],
      ['swept-1', 'swept', 'sweep', 61_810],
      ['e3', 'withdrawn', 'withdraw', 3_920],
      ['withdrawn-1', 'withdrawn', 'withdraw', 11_760],
    ]);
    // A removed node is on record with exactly what was paid out; the failed deploy is not there at all.
    const rows = new Map(e.earningsByNode('all', NOW).map((r) => [r.nodeId, r]));
    expect([...rows.keys()].sort()).toEqual([withdrawn, swept, kept].sort());
    expect(base(rows.get(withdrawn)!.lifetime)).toBe(15_680);
    expect(base(rows.get(swept)!.lifetime)).toBe(61_810);
    expect(rows.get(swept)!.removedAt).toBeDefined();
    expect(rows.get(kept)!.removedAt).toBeUndefined();
  });

  it('adds up like any other ledger, never owes less than zero, and is done once', async () => {
    fillLog();
    await sampled();
    let e = await load();
    await e.prepareEarnings();
    const s = e.earningsSummary({ range: 'all' }, NOW);
    expect(base(s.earned)).toBe(2_077_490);
    expect(base(s.lifetime)).toBe(2_077_490);
    expect(base(sum(s.bars.flatMap((b) => b.values)))).toBe(2_077_490);
    expect(base(s.paid)).toBe(2_077_490);
    for (const m of e.earningsMonths()) {
      expect(base(m.opening), `${m.month} opening`).toBeGreaterThanOrEqual(0);
      expect(base(m.closing), `${m.month} closing`).toBeGreaterThanOrEqual(0);
    }
    const before = everything(e, NOW);
    for (let i = 0; i < 2; i++) {
      e = await reopen();
      await e.prepareEarnings();
      expect(everything(e, NOW)).toEqual(before);
    }
  });
});

// Where the clocks change at midnight a day begins at 01:00, and not every offset is a whole hour.
describeMaybe('earnings add up in every time zone', () => {
  const own = process.env['TZ'];
  afterEach(() => {
    if (own === undefined) delete process.env['TZ'];
    else process.env['TZ'] = own;
  });

  it.each([
    ['Africa/Cairo', 2026, 4, 20],
    ['Asia/Beirut', 2026, 4, 20],
    ['America/Santiago', 2026, 9, 20],
    ['America/New_York', 2026, 10, 2],
    ['Asia/Kathmandu', 2026, 4, 20],
    ['Australia/Lord_Howe', 2026, 9, 5],
  ] as const)('%s', async (zone, year, month, date) => {
    process.env['TZ'] = zone;
    const now = new Date(year, month, date, 11, 40).getTime();
    // The zone really is in force: noon here is not noon in UTC.
    expect(new Intl.DateTimeFormat('en', { timeZone: zone, hour: 'numeric', minute: 'numeric', hourCycle: 'h23' }).format(now)).toBe('11:40');
    const e = await load();
    const truth = await fill(e, 71, now);
    for (const range of EARNINGS_RANGES) {
      const s = e.earningsSummary({ range, split: 'none' }, now);
      const inRange = truth.entries.map((x) => ({ slot: Math.floor(x.ts / SLOT) * SLOT, amount: x.amount })).filter((x) => x.slot >= startOf(range, now) && x.slot < now);
      const expected = sum(inRange.map((x) => x.amount));
      expect(base(s.earned), `${range} Earned`).toBe(expected);
      expect(base(sum(s.bars.flatMap((b) => b.values))), `${range} bars`).toBe(expected);
      expect(base(sum(s.hours)), `${range} hours`).toBe(expected);
      for (let i = 1; i < s.bars.length; i++) expect(s.bars[i].start, `${range} bar ${i} follows the one before`).toBe(s.bars[i - 1].end);
      if (s.bucket !== 'day') continue;
      for (const b of s.bars) {
        const day = localDay(b.start);
        expect(base(b.values[0]), `${range} ${day}`).toBe(sum(inRange.filter((x) => localDay(x.slot) === day).map((x) => x.amount)));
      }
    }
    expect(sum(e.earningsMonths().map((m) => base(m.earned)))).toBe(sum(truth.entries.map((x) => x.amount)));
  });
});

function localDay(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** When the test first handed the ledger anything for a node it earned from. */
function earliest(t: Truth, id: string): number {
  return Math.min(...t.entries.filter((x) => x.id === id).map((x) => x.ts));
}

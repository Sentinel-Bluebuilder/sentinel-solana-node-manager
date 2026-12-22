import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import { EARNINGS_EXPORTS, EARNINGS_RANGES, EARNINGS_SPLITS, type EarningsRange, type LedgerExport } from '../../src/shared/types';

// Rows A1, A6, A10, B5, C1, C6, C7 and C8 of "Full action coverage" in the Earnings plan: every range,
// split and export on one ledger worked out by hand, and what happens when the ledger cannot be used.

function sqliteLoads(): boolean {
  try {
    const Database = createRequire(import.meta.url)('better-sqlite3');
    new Database(':memory:').close();
    return true;
  } catch (err) {
    console.warn(`[earnings-actions.test] SKIPPING: better-sqlite3 cannot load: ${(err as Error).message.split('\n')[0]}`);
    return false;
  }
}
const describeMaybe = sqliteLoads() ? describe : describe.skip;

vi.mock('electron', () => ({
  app: {
    getPath: () => {
      const dir = process.env['SENTINEL_TEST_USERDATA'];
      if (!dir) throw new Error('SENTINEL_TEST_USERDATA not set');
      return dir;
    },
  },
}));
const store = { nodes: [] as unknown[], events: [] as unknown[], wallet: { address: 'fixture-wallet' }, verifiedNodeWallets: {} as Record<string, string> };
vi.mock('../../src/main/services/store', () => ({ readStore: async () => store }));
vi.mock('../../src/main/services/chain-read', () => ({ readProgramParams: async () => ({ feeBps: 200 }) }));

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const NOW = new Date(2026, 11, 13, 15, 20, 7).getTime();
const base = (tdvpn: number): number => Math.round(tdvpn * 1_000_000);
const sum = (xs: readonly number[]): number => xs.reduce((a, b) => a + b, 0);

let tmp: string;
const zone = process.env['TZ'];

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'sentinel-earn-act-'));
  process.env['SENTINEL_TEST_USERDATA'] = tmp;
  store.nodes = [];
  store.events = [];
  vi.resetModules();
});

afterEach(async () => {
  (await import('../../src/main/services/metrics')).closeMetrics();
  if (zone === undefined) delete process.env['TZ'];
  else process.env['TZ'] = zone;
  await fs.rm(tmp, { recursive: true, force: true });
  delete process.env['SENTINEL_TEST_USERDATA'];
});

const load = () => import('../../src/main/services/earnings');
async function reopen() {
  (await import('../../src/main/services/metrics')).closeMetrics();
  vi.resetModules();
  return load();
}
const dbFile = () => path.join(tmp, 'metrics', 'metrics.sqlite');

const LOCAL = { id: 'aaaaaaaa-local', moniker: 'home', name: 'home', country: 'FR', target: 'local' as const };
const CLOUD = { id: 'bbbbbbbb-cloud', moniker: 'paris, "one"', name: 'x', country: 'DE', target: 'remote' as const, host: '203.0.113.9' };
const FORMULA = { id: 'cccccccc-formula', moniker: '=SUM(A1)', name: 'y', country: 'US', target: 'remote' as const, host: '203.0.113.10' };

/** [node, days ago, base units earned, paid out right after] */
const PLAN = [
  [LOCAL, 200, 5_000_000, true],
  [CLOUD, 80, 900_000, false],
  [LOCAL, 25, 400_000, true],
  [FORMULA, 20, 30_000, false],
  [CLOUD, 5, 7_000, true],
  [LOCAL, 0.5, 600, false],
] as const;
const DAYS: Record<EarningsRange, number> = { '24h': 1, '7d': 7, '30d': 30, '90d': 90, all: Infinity };
const inRange = (range: EarningsRange) => PLAN.filter(([, ago]) => ago < DAYS[range]);

async function fill() {
  store.verifiedNodeWallets = Object.fromEntries([LOCAL, CLOUD, FORMULA].map(({ id }) => [id, store.wallet.address]));
  const e = await load();
  // Nothing here is about power loss: without fsync each of the ~60 fixtures skips a WAL checkpoint fsync on
  // close (as in usage-first-seen.test.ts). Writes, checkpoint and the reads afterwards are unchanged.
  (await import('../../src/main/services/metrics')).getDB()?.pragma('synchronous = OFF');
  const held = new Map<string, number>();
  for (const n of [LOCAL, CLOUD, FORMULA]) e.recordReading(n, NOW - 201 * DAY, 0);
  for (const [node, ago, earned, paid] of PLAN) {
    const at = NOW - ago * DAY;
    const total = (held.get(node.id) ?? 0) + earned;
    e.recordReading(node, at, total);
    held.set(node.id, total);
    if (!paid) continue;
    e.recordWithdrawal(node.id);
    e.recordPayout({ id: `tx-${ago}`, node, at: at + MINUTE, amountDVPN: total / 1_000_000, txHash: `tx-${ago}`, kind: 'withdraw' });
    held.set(node.id, 0);
  }
  return e;
}

/** A small CSV reader that knows quotes: the export is checked the way a spreadsheet reads it. */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [[]];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c !== '"') field += c;
      else if (text[i + 1] === '"') field += text[++i];
      else quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === ',' || c === '\n') {
      rows[rows.length - 1].push(field);
      field = '';
      if (c === '\n') rows.push([]);
    } else field += c;
  }
  return rows.filter((r) => r.length);
}

describeMaybe('A1: every range with every split, for the fleet and for one node', () => {
  const cases = EARNINGS_RANGES.flatMap((range) => EARNINGS_SPLITS.flatMap((split) => [undefined, CLOUD.id].map((nodeId) => ({ range, split, nodeId }))));
  it.each(cases)('$range $split $nodeId', async ({ range, split, nodeId }) => {
    const e = await fill();
    const expected = sum(inRange(range).filter(([n]) => !nodeId || n.id === nodeId).map(([, , amount]) => amount));
    const s = e.earningsSummary({ range, split, nodeId }, NOW);
    expect(base(s.earned)).toBe(expected);
    expect(base(sum(s.bars.flatMap((b) => b.values)))).toBe(expected);
    expect(base(sum(s.hours))).toBe(expected);
  });
});

describeMaybe('A6 and A10: every export in every range, and what the two history tables show', () => {
  // The payment and lease tables have their own source and tests (payments.test.ts, subscriptions.test.ts).
  const ledger = EARNINGS_EXPORTS.filter((what): what is LedgerExport => !['p2p', 'subscription', 'leases'].includes(what));
  const cases = ledger.flatMap((what) => EARNINGS_RANGES.map((range) => ({ what, range })));
  it.each(cases)('$what $range', async ({ what, range }) => {
    const e = await fill();
    vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
    try {
      const [head, ...rows] = parseCsv(await e.exportCsv(what, range));
      for (const r of rows) expect(r).toHaveLength(head.length);
      const column = (name: string) => rows.map((r) => r[head.indexOf(name)]);
      const inside = inRange(range);
      if (what === 'earnings') {
        expect(rows).toHaveLength(inside.length);
        expect(sum(column('earned_tdvpn').map((v) => base(Number(v))))).toBe(sum(inside.map(([, , a]) => a)));
        if (range === 'all') {
          expect(column('node')).toContain('paris, "one"');
          // Opened in a spreadsheet, a name must stay text.
          expect(column('node')).toContain("'=SUM(A1)");
        }
      } else if (what === 'payouts') {
        const paid = inside.filter(([, , , p]) => p);
        expect(column('transaction').sort()).toEqual(paid.map(([, ago]) => `tx-${ago}`).sort());
        expect(sum(column('amount_tdvpn').map((v) => base(Number(v))))).toBe(sum(e.payoutList(range, NOW).map((p) => base(p.amount))));
      } else {
        // A statement is of the whole record: a range must not cut it.
        expect(await e.exportCsv(what, range)).toBe(await e.exportCsv(what, 'all'));
        expect(sum(column('earned_tdvpn').map((v) => base(Number(v))))).toBe(sum(PLAN.map(([, , a]) => a)));
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('refuses a table or a range it does not know', async () => {
    const e = await load();
    for (const bad of ['everything', '', null, 7]) expect(() => e.earningsExport(bad)).toThrow(/export must be one of/);
    for (const bad of ['5m', '', null, 7]) expect(() => e.earningsRange(bad)).toThrow();
  });
});

describeMaybe('B5 and C1: a withdrawal that stops half way', () => {
  it('the send to the wallet failed: nothing is paid out, nothing is lost, the next try pays all of it', async () => {
    const e = await load();
    e.recordReading(LOCAL, NOW - 5 * HOUR, 0, { slot: 1 });
    e.recordReading(LOCAL, NOW - 4 * HOUR, 500_000, { slot: 2 });
    e.recordWithdrawal(LOCAL.id, 3);
    expect(e.payoutList('all', NOW)).toEqual([]);
    expect(base(e.unpaidEarned(LOCAL.id)!)).toBe(500_000);
    expect(e.recordReading(LOCAL, NOW - 3 * HOUR, 0, { slot: 9 })).toBe(500_000);
    expect(e.recordReading(LOCAL, NOW - 2 * HOUR, 200_000, { slot: 10 })).toBe(700_000);
    e.recordWithdrawal(LOCAL.id, 11);
    e.recordPayout({ id: 'second', node: LOCAL, at: NOW - HOUR, amountDVPN: 0.7, txHash: 'second', kind: 'withdraw' });
    expect(base(e.unpaidEarned(LOCAL.id)!)).toBe(0);
    expect(base(e.earningsSummary({ range: 'all' }, NOW).earned)).toBe(700_000);
  });

  it('the app ended after the money was sent but before the payout was filed: the next start files it, once', async () => {
    store.nodes = [LOCAL];
    let e = await load();
    await e.prepareEarnings();
    e.recordReading(LOCAL, NOW - 5 * HOUR, 0, { slot: 1 });
    e.recordReading(LOCAL, NOW - 4 * HOUR, 500_000, { slot: 2 });
    e.recordWithdrawal(LOCAL.id, 3);
    // The event is written with the send; the app was killed before recordPayout.
    store.events = [{ id: 'ev', kind: 'withdraw-sent', title: 'Revenue withdrawn from home', subtitle: '', timestamp: new Date(NOW - 3 * HOUR).toISOString(), amountDVPN: 0.5, relatedNodeId: LOCAL.id, txHash: 'killed' }];
    for (let i = 0; i < 2; i++) {
      e = await reopen();
      await e.prepareEarnings();
      expect(e.payoutList('all', NOW).map((p) => [p.txHash, base(p.amount)])).toEqual([['killed', 500_000]]);
      expect(base(e.earningsSummary({ range: 'all' }, NOW).earned)).toBe(500_000);
    }
  });
});

describeMaybe('C6: month ends, and a clock or time zone that changes while the app runs', () => {
  it('files the last and the first quarter hour of a month and a year in the right one', async () => {
    const e = await load();
    const at = (y: number, m: number, d: number, h: number, min: number) => new Date(y, m, d, h, min).getTime();
    let held = 0;
    const earn = (ts: number, amount: number) => e.recordReading(LOCAL, ts, (held += amount));
    e.recordReading(LOCAL, at(2026, 10, 30, 23, 0), 0);
    earn(at(2026, 10, 30, 23, 59), 1);
    earn(at(2026, 11, 1, 0, 0), 20);
    earn(at(2026, 11, 31, 23, 59), 300);
    earn(at(2027, 0, 1, 0, 0), 4_000);
    expect(e.earningsMonths().map((m) => [m.month, base(m.opening), base(m.earned), base(m.closing)])).toEqual([
      ['2027-01', 321, 4_000, 4_321],
      ['2026-12', 1, 320, 321],
      ['2026-11', 0, 1, 1],
    ]);
  });

  it('keeps every total when the computer moves to another time zone, before and after a restart', async () => {
    process.env['TZ'] = 'UTC';
    let e = await fill();
    const all = sum(PLAN.map(([, , a]) => a));
    process.env['TZ'] = 'Asia/Kathmandu';
    const held = 900_000 + 7_000;
    // One more reading in the new zone, on the same open ledger.
    e.recordReading({ ...CLOUD, id: 'dddddddd-new' }, NOW - 2 * HOUR, 0);
    e.recordReading({ ...CLOUD, id: 'dddddddd-new' }, NOW - HOUR, held);
    for (let i = 0; i < 2; i++) {
      for (const split of EARNINGS_SPLITS) {
        const s = e.earningsSummary({ range: 'all', split }, NOW);
        expect(base(s.earned)).toBe(all + held);
        expect(base(sum(s.bars.flatMap((b) => b.values)))).toBe(all + held);
      }
      expect(sum(e.earningsMonths().map((m) => base(m.earned)))).toBe(all + held);
      e = await reopen();
    }
  });

  it('counts nothing twice when the clock is set back', async () => {
    const e = await load();
    e.recordReading(LOCAL, NOW - 3 * HOUR, 0, { slot: 1 });
    e.recordReading(LOCAL, NOW, 100, { slot: 2 });
    e.recordReading(LOCAL, NOW - 2 * HOUR, 100, { slot: 3 });
    expect(e.recordReading(LOCAL, NOW - HOUR, 250, { slot: 4 })).toBe(250);
    const s = e.earningsSummary({ range: 'all' }, NOW + MINUTE);
    expect(base(s.earned)).toBe(250);
    expect(base(sum(s.bars.flatMap((b) => b.values)))).toBe(250);
  });
});

describeMaybe('C7: an import that is interrupted', () => {
  it('leaves nothing half done, and the next try imports everything once', async () => {
    let broken = true;
    const event = (id: string, days: number, amount: number) => ({
      id, kind: 'withdraw-sent', subtitle: '', timestamp: new Date(NOW - days * DAY).toISOString(), amountDVPN: amount, relatedNodeId: `gone-${id}`, txHash: id,
      get title() {
        if (broken && id === 'second') throw new Error('interrupted');
        return `Revenue withdrawn from ${id}`;
      },
    });
    store.events = [event('second', 2, 0.2), event('first', 3, 0.1)];
    let e = await load();
    await e.prepareEarnings();
    expect(e.payoutList('all', NOW)).toEqual([]);
    expect(e.earningsByNode('all', NOW)).toEqual([]);
    broken = false;
    for (let i = 0; i < 2; i++) {
      await e.prepareEarnings();
      expect(e.payoutList('all', NOW).map((p) => [p.id, base(p.amount)])).toEqual([['second', 200_000], ['first', 100_000]]);
      expect(base(e.earningsSummary({ range: 'all' }, NOW).earned)).toBe(300_000);
      e = await reopen();
    }
  });
});

describeMaybe('C8: a ledger file that cannot be used', () => {
  const breakFile = async () => {
    await fs.mkdir(path.dirname(dbFile()), { recursive: true });
    await fs.writeFile(dbFile(), 'this is not a database, and it is long enough to be read as a page '.repeat(40));
  };

  it('never stops a status check, a withdrawal or a removal', async () => {
    await breakFile();
    const e = await load();
    expect(e.recordReading(LOCAL, NOW, 500_000, { slot: 1 })).toBeUndefined();
    expect(() => e.recordWithdrawal(LOCAL.id, 2)).not.toThrow();
    expect(() => e.recordPayout({ id: 'x', node: LOCAL, at: NOW, amountDVPN: 1, kind: 'withdraw' })).not.toThrow();
    expect(() => e.recordTraffic(LOCAL.id, NOW, 10)).not.toThrow();
    expect(() => e.markRemoved(LOCAL.id, NOW)).not.toThrow();
    await expect(e.prepareEarnings()).resolves.toBeUndefined();
  });

  it('is told to the page as a failure: "0 earned" would be a wrong figure', async () => {
    await breakFile();
    const e = await load();
    await expect(e.readEarnings({ range: 'all' })).rejects.toThrow();
    await expect(e.readEarningsNodes('all')).rejects.toThrow();
    await expect(e.readPayouts('all')).rejects.toThrow();
    await expect(e.readEarningsMonths()).rejects.toThrow();
    await expect(e.exportCsv('earnings', 'all')).rejects.toThrow();
  });

  it('files what it missed once another program lets go of the file', async () => {
    const e = await load();
    e.recordReading(LOCAL, NOW - 3 * HOUR, 0, { slot: 1 });
    e.recordReading(LOCAL, NOW - 2 * HOUR, 100, { slot: 2 });
    const Database = createRequire(import.meta.url)('better-sqlite3');
    const { getDB } = await import('../../src/main/services/metrics');
    getDB()!.pragma('busy_timeout = 50');
    const other = new Database(dbFile());
    other.exec('BEGIN IMMEDIATE');
    expect(e.recordReading(LOCAL, NOW - HOUR, 350, { slot: 3 })).toBeUndefined();
    other.exec('ROLLBACK');
    other.close();
    expect(e.recordReading(LOCAL, NOW, 400, { slot: 4 })).toBe(400);
    expect(base(e.earningsSummary({ range: 'all' }, NOW + MINUTE).earned)).toBe(400);
  });
});

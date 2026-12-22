import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';

// The ledger lives in the metrics database: see metrics.test.ts for why the suite is skipped (loudly)
// when better-sqlite3 was built for Electron and not for the test runner.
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
  console.warn(`[earnings-ledger.test] SKIPPING: better-sqlite3 cannot load under this runtime (run \`npm rebuild better-sqlite3\`). Reason: ${sqlite.reason}`);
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
const NOW = new Date(2026, 11, 13, 15, 20).getTime();

const cloud = { id: '11111111-1111-4111-8111-111111111111', moniker: 'paris-1', name: 'paris-1', country: 'fr', target: 'remote' as const, host: '203.0.113.10' };
const local = { id: '22222222-2222-4222-8222-222222222222', moniker: 'home', name: 'home', country: 'IN', target: 'local' as const };

let tmp: string;

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'sentinel-earnings-'));
  process.env['SENTINEL_TEST_USERDATA'] = tmp;
  store.nodes = [];
  store.events = [];
  vi.resetModules();
});

afterEach(async () => {
  // Windows keeps the database file locked until the handle closes.
  const { closeMetrics } = await import('../../src/main/services/metrics');
  closeMetrics();
  await fs.rm(tmp, { recursive: true, force: true });
  delete process.env['SENTINEL_TEST_USERDATA'];
});

const load = () => import('../../src/main/services/earnings');

describeMaybe('earnings ledger', () => {
  it('prepares both reports on retry after the metrics directory becomes accessible', async () => {
    const metricsDir = path.join(tmp, 'metrics');
    await fs.writeFile(metricsDir, 'temporarily blocking the database directory');
    const { getDB } = await import('../../src/main/services/metrics');
    const usage = await import('../../src/main/services/usage');
    const earnings = await load();
    store.nodes = [local];
    expect(getDB()).toBeNull();
    await usage.prepareUsage(); // also attempts earnings preparation

    await fs.unlink(metricsDir);
    earnings.recordReading(cloud, NOW - HOUR, 0);
    earnings.recordTraffic(cloud.id, NOW - HOUR, 800_000);
    await usage.prepareUsage();
    expect(earnings.earningsByNode('24h', NOW).map(row => row.nodeId)).toContain(local.id);
    expect(usage.usageSummary(usage.usageQuery({ range: '24h' }), NOW).mixed).toBe(800_000);
  });

  it('adds up what a node earned, across a withdrawal', async () => {
    const e = await load();
    expect(e.recordReading(cloud, NOW - 3 * HOUR, 0)).toBe(0);
    expect(e.recordReading(cloud, NOW - 2 * HOUR, 700_000)).toBe(700_000);
    expect(e.recordReading(cloud, NOW - 2 * HOUR + 60_000, 0)).toBe(700_000);
    expect(e.recordReading(cloud, NOW - HOUR, 100_000)).toBe(800_000);
    expect(e.lifetimeEarned(cloud.id)).toBe(800_000);
    const s = e.earningsSummary({ range: '24h' }, NOW);
    expect(s.earned).toBeCloseTo(0.8);
    expect(s.lifetime).toBeCloseTo(0.8);
  });

  it('does not count the same reading twice, from any caller', async () => {
    const e = await load();
    e.recordReading(cloud, NOW - HOUR, 0);
    for (let i = 0; i < 5; i++) e.recordReading(cloud, NOW - HOUR + i * 1000, 250_000);
    expect(e.earningsSummary({ range: '24h' }, NOW).earned).toBeCloseTo(0.25);
  });

  it('keeps a node’s earnings after it is removed, and names it', async () => {
    const e = await load();
    const { purgeNode } = await import('../../src/main/services/metrics');
    const beforeCountry = { ...cloud, country: undefined };
    e.recordReading(beforeCountry, NOW - 2 * HOUR, 0);
    e.recordReading(beforeCountry, NOW - HOUR, 3_000_000);
    purgeNode(cloud.id);
    e.markRemoved(cloud, NOW - 60_000);
    expect(e.earningsSummary({ range: '24h' }, NOW).earned).toBeCloseTo(3);
    expect(e.earningsSummary({ range: '24h' }, NOW).lifetime).toBeCloseTo(3);
    const rows = e.earningsByNode('24h', NOW);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ moniker: 'paris-1', country: 'FR', target: 'remote', host: '203.0.113.10', removedAt: NOW - 60_000, earned: 3, lifetime: 3 });
  });

  it('keeps the recorded country when the removal metadata has no location', async () => {
    const e = await load();
    e.recordReading(cloud, NOW - HOUR, 3_000_000);
    e.markRemoved({ ...cloud, country: undefined }, NOW - 60_000);
    expect(e.earningsByNode('24h', NOW)).toMatchObject([{ country: 'FR', removedAt: NOW - 60_000 }]);
  });

  it('remembers the total across a restart', async () => {
    let e = await load();
    e.recordReading(cloud, NOW - 2 * HOUR, 0);
    e.recordReading(cloud, NOW - HOUR, 400_000);
    (await import('../../src/main/services/metrics')).closeMetrics();
    vi.resetModules();
    e = await load();
    expect(e.lifetimeEarned(cloud.id)).toBe(400_000);
    expect(e.recordReading(cloud, NOW, 450_000)).toBe(450_000);
  });

  it('splits the chart by hosting and by country, in local days', async () => {
    const e = await load();
    const day = (n: number, h: number) => new Date(2026, 11, n, h).getTime();
    e.recordReading(cloud, day(11, 9), 0);
    e.recordReading(local, day(11, 9), 0);
    e.recordReading(cloud, day(11, 23), 1_000_000);
    e.recordReading(cloud, day(12, 1), 3_000_000);
    e.recordReading(local, day(12, 8), 500_000);
    const hosting = e.earningsSummary({ range: '7d' }, NOW);
    expect(hosting.keys).toEqual(['cloud', 'local']);
    expect(hosting.bucket).toBe('day');
    const bar = (s: typeof hosting, n: number) => s.bars.find((b) => b.start === day(n, 0))?.values;
    expect(bar(hosting, 11)).toEqual([1, 0]);
    expect(bar(hosting, 12)).toEqual([2, 0.5]);
    expect(hosting.earned).toBeCloseTo(3.5);

    const country = e.earningsSummary({ range: '7d', split: 'country' }, NOW);
    expect(country.keys).toEqual(['FR', 'IN']);
    expect(bar(country, 12)).toEqual([2, 0.5]);

    const one = e.earningsSummary({ range: '7d', split: 'none', nodeId: local.id }, NOW);
    expect(one.keys).toEqual(['all']);
    expect(one.earned).toBeCloseTo(0.5);
  });

  it('compares with the period before only when that period was recorded', async () => {
    const e = await load();
    e.recordReading(cloud, NOW - 13 * DAY, 0);
    e.recordReading(cloud, NOW - 10 * DAY, 2_000_000);
    e.recordReading(cloud, NOW - 2 * DAY, 5_000_000);
    // Recorded for 13 days: the 7 days before this week are not all on record.
    expect(e.earningsSummary({ range: '7d' }, NOW).previousEarned).toBeUndefined();
    expect(e.earningsSummary({ range: '24h' }, NOW).previousEarned).toBe(0);
    const { getDB } = await import('../../src/main/services/metrics');
    getDB()!.prepare('UPDATE earn_nodes SET first_ts = ?').run(NOW - 20 * DAY);
    const week = e.earningsSummary({ range: '7d' }, NOW);
    expect(week.earned).toBeCloseTo(3);
    expect(week.previousEarned).toBeCloseTo(2);
  });

  it('takes the data sold from the usage record, for the summary, the nodes, the months and the CSV', async () => {
    const e = await load();
    const usage = await import('../../src/main/services/usage');
    e.recordReading(cloud, NOW - HOUR, 0);
    e.recordTraffic(cloud.id, NOW - HOUR, 1_500_000_000);
    e.recordTraffic(cloud.id, NOW - 30 * 60_000, 500_000_000);
    e.recordTraffic(cloud.id, NOW - 30 * 60_000, 0);
    e.recordReading(cloud, NOW - 60_000, 1_000_000);
    await usage.prepareUsage(); // files the traffic of a node that is no longer managed
    const used = usage.usageSummary(usage.usageQuery({ range: '24h' }), NOW);
    expect(used.rx + used.tx + used.mixed).toBe(2_000_000_000);
    expect(e.earningsSummary({ range: '24h' }, NOW).bytes).toBe(2_000_000_000);
    expect(e.earningsSummary({ range: '24h', nodeId: cloud.id }, NOW).bytes).toBe(2_000_000_000);
    expect(e.earningsSummary({ range: '24h', nodeId: local.id }, NOW).bytes).toBe(0);
    expect(e.earningsByNode('24h', NOW)[0].bytes).toBe(2_000_000_000);
    expect(e.earningsMonths()[0]).toMatchObject({ month: '2026-12', earned: 1, bytes: 2_000_000_000 });
    expect(e.earningsCsv('24h', NOW).trim().split('\n').slice(1).map((l) => l.split(',').slice(-3))).toEqual([['1.000000', '2000000000', cloud.id]]);
  });

  it('leaves earnings from before the data record out of the average per GB', async () => {
    const e = await load();
    const usage = await import('../../src/main/services/usage');
    e.recordReading(cloud, NOW - 12 * DAY, 0);
    e.recordReading(cloud, NOW - 10 * DAY, 5_000_000); // no data was recorded yet
    e.recordTraffic(cloud.id, NOW - 2 * DAY, 1_000_000_000);
    e.recordReading(cloud, NOW - DAY, 7_000_000);
    await usage.prepareUsage();
    for (const range of ['30d', 'all'] as const) {
      // Neither credit was recorded in the day (or quarter hour) with traffic.
      expect(e.earningsSummary({ range }, NOW)).toMatchObject({ earned: 7, earnedWithData: 0, bytes: 1_000_000_000 });
      expect(e.earningsByNode(range, NOW)[0]).toMatchObject({ earned: 7, earnedWithData: 0 });
    }
    expect(e.earningsSummary({ range: '24h' }, NOW)).toMatchObject({ earnedWithData: 0 });
  });

  it('records a payout once, and never more than the node earned', async () => {
    const e = await load();
    e.recordReading(cloud, NOW - 2 * HOUR, 0);
    e.recordReading(cloud, NOW - HOUR, 2_000_000);
    expect(e.unpaidEarned(cloud.id)).toBe(2);
    const payout = { id: 'sig-1', node: cloud, at: NOW - 30 * 60_000, amountDVPN: 1.5, txHash: 'sig-1', kind: 'withdraw' as const };
    e.recordPayout(payout);
    e.recordPayout(payout);
    expect(e.unpaidEarned(cloud.id)).toBe(0.5);
    const list = e.payoutList('24h', NOW);
    expect(list).toEqual([{ id: 'sig-1', nodeId: cloud.id, moniker: 'paris-1', country: 'FR', at: NOW - 30 * 60_000, amount: 1.5, txHash: 'sig-1', kind: 'withdraw' }]);
    const s = e.earningsSummary({ range: '24h' }, NOW);
    expect(s.paid).toBe(1.5);
    expect(s.payouts).toBe(1);
    e.recordPayout({ ...payout, id: 'zero', amountDVPN: 0 });
    expect(e.payoutList('all', NOW)).toHaveLength(1);
  });

  it('builds the ledger once from the samples saved before it existed', async () => {
    const { recordSample, getDB, closeMetrics } = await import('../../src/main/services/metrics');
    const sample = (ts: number, earningsUdvpn: number, transfer?: { received: number; sent: number }) =>
      recordSample({ nodeId: cloud.id, ts, peers: 0, bytesIn: 0, bytesOut: 0, earningsUdvpn, reachable: true, transfer });
    sample(NOW - 3 * HOUR, 700);
    sample(NOW - 3 * HOUR + 60_000, 0); // a failed read was saved as zero
    sample(NOW - 2 * HOUR, 700);
    sample(NOW - HOUR, 900, { received: 1000, sent: 3000 });
    store.nodes = [{ ...cloud, createdAt: new Date(NOW - 5 * HOUR).toISOString() }];
    const e = await load();
    expect(e.lifetimeEarned(cloud.id)).toBe(900);
    const s = await e.readEarnings({ range: '24h' });
    expect(s.feeBps).toBe(200);
    expect(e.earningsSummary({ range: '24h' }, NOW)).toMatchObject({ earned: 0.0009 });
    expect(getDB()!.prepare('SELECT SUM(bytes) b FROM earn_slots').get()).toEqual({ b: 4000 });
    expect(e.earningsByNode('24h', NOW)[0]).toMatchObject({ moniker: 'paris-1', target: 'remote' });
    // A second start imports nothing again.
    closeMetrics();
    vi.resetModules();
    const again = await load();
    expect(again.lifetimeEarned(cloud.id)).toBe(900);
    expect(again.earningsSummary({ range: '24h' }, NOW).earned).toBeCloseTo(0.0009);
  });

  it('imports the payouts the event log still holds, held to what the node earned, one row per transaction', async () => {
    const gone = '33333333-3333-4333-8333-333333333333';
    store.nodes = [{ ...cloud, createdAt: new Date(NOW - 40 * DAY).toISOString() }];
    store.events = [
      { id: 'e1', kind: 'withdraw-sent', title: 'Revenue withdrawn from old-node', subtitle: '', timestamp: new Date(NOW - 2 * DAY).toISOString(), amountDVPN: 4, relatedNodeId: gone, txHash: 'tx1' },
      { id: 'e2', kind: 'withdraw-sent', title: 'Send confirmed', subtitle: '', timestamp: new Date(NOW - DAY).toISOString(), amountDVPN: -9 },
      { id: 'e3', kind: 'funds-swept', title: "Swept old-node's key back to the wallet", subtitle: '', timestamp: new Date(NOW - DAY).toISOString(), amountDVPN: 1, relatedNodeId: gone },
      { id: 'e4', kind: 'bond-withdrawn', title: 'Bond returned for old-node', subtitle: '', timestamp: new Date(NOW - DAY).toISOString(), amountDVPN: 1, relatedNodeId: gone },
      // A deploy that failed: its funding came back, no bond was ever placed.
      { id: 'e7', kind: 'funds-swept', title: "Swept failed-node's key back to the wallet", subtitle: '', timestamp: new Date(NOW - DAY).toISOString(), amountDVPN: 2, relatedNodeId: '44444444-4444-4444-8444-444444444444' },
      // Later first in the log: the import goes by time, so the earlier one is the one that fits.
      { id: 'e6', kind: 'withdraw-sent', title: 'Revenue withdrawn from paris-1', subtitle: '', timestamp: new Date(NOW - HOUR).toISOString(), amountDVPN: 3, relatedNodeId: cloud.id, txHash: 'tx6' },
      { id: 'e5', kind: 'withdraw-sent', title: 'Revenue withdrawn from paris-1', subtitle: '', timestamp: new Date(NOW - 2 * HOUR).toISOString(), amountDVPN: 1.5, relatedNodeId: cloud.id, txHash: 'tx5' },
    ];
    const e = await load();
    e.recordReading(cloud, NOW - 3 * HOUR, 0);
    e.recordReading(cloud, NOW - 3 * HOUR + 60_000, 2_000_000);
    // The same withdrawal was also recorded as it happened: its transaction is its id, so the import adds nothing.
    e.recordPayout({ id: 'tx5', node: cloud, at: NOW - 2 * HOUR, amountDVPN: 1.5, txHash: 'tx5', kind: 'withdraw' });
    await e.prepareEarnings();
    const list = e.payoutList('all', NOW);
    // 2 earned: 1.5 paid, so the 3 tDVPN event counts for the 0.5 that was left (the rest was funding on the key).
    // The node that is gone was never read: its revenue withdrawal is imported and counts as earned
    // then, and so is what its removal swept beyond the bond (its bond came back, so it was a real node).
    // The bond itself, the send from the wallet and the funding of a failed deploy are not earnings.
    expect(list.map((p) => [p.id, p.amount, p.kind])).toEqual([['tx6', 0.5, 'withdraw'], ['tx5', 1.5, 'withdraw'], ['e3', 1, 'sweep'], ['tx1', 4, 'withdraw']]);
    const rows = e.earningsByNode('all', NOW);
    expect(rows.map((r) => [r.moniker, r.lifetime, r.removedAt !== undefined]).sort()).toEqual([['old-node', 5, true], ['paris-1', 2, false]]);
    for (const range of ['24h', '30d', 'all'] as const) {
      const fleet = e.earningsByNode(range, NOW);
      expect(e.earningsByNode(range, NOW, cloud.id)).toEqual(fleet.filter(r => r.nodeId === cloud.id));
      expect(e.earningsByNode(range, NOW, gone)).toEqual(fleet.filter(r => r.nodeId === gone));
    }
    expect(e.earningsByNode('all', NOW, '44444444-4444-4444-8444-444444444444')).toEqual([]);
    for (const m of e.earningsMonths()) expect(m.closing).toBeGreaterThanOrEqual(0);
    expect(e.earningsSummary({ range: 'all' }, NOW).lifetime).toBe(7);
    // "On record since" is the first reading, not the day the node was created.
    expect(e.earningsSummary({ range: 'all' }, NOW).firstAt).toBe(NOW - 3 * HOUR);
  });

  it('counts everything earned after a withdrawal made in the app', async () => {
    const e = await load();
    e.recordReading(cloud, NOW - 5 * HOUR, 0);
    e.recordReading(cloud, NOW - 4 * HOUR, 1_000_000);
    e.recordWithdrawal(cloud.id);
    // More than before the withdrawal: all of it is new, not only the difference.
    expect(e.recordReading(cloud, NOW - 3 * HOUR, 1_500_000)).toBe(2_500_000);
    e.recordWithdrawal(cloud.id);
    // Less than before, with no zero seen in between.
    expect(e.recordReading(cloud, NOW - 2 * HOUR, 200_000)).toBe(2_700_000);
    // The read before a withdrawal comes without a chain slot: an old answer (lower) is not filed,
    // and the withdrawal still takes everything, so what is read next is all new.
    expect(e.recordReading(cloud, NOW - HOUR, 150_000, { raiseOnly: true })).toBe(2_700_000);
    e.recordWithdrawal(cloud.id);
    expect(e.recordReading(cloud, NOW - HOUR / 2, 60_000)).toBe(2_760_000);
  });

  it('drops an answer from an RPC server that is behind, also right after a withdrawal', async () => {
    const e = await load();
    e.recordReading(cloud, NOW - 5 * HOUR, 0, { slot: 100 });
    e.recordReading(cloud, NOW - 5 * HOUR + 1000, 500_000, { slot: 110 });
    e.recordReading(cloud, NOW - 5 * HOUR + 2000, 700_000, { slot: 120 });
    expect(e.recordReading(cloud, NOW - 5 * HOUR + 3000, 500_000, { slot: 115 })).toBe(700_000);
    expect(e.recordReading(cloud, NOW - 5 * HOUR + 4000, 700_000, { slot: 130 })).toBe(700_000);
    e.recordWithdrawal(cloud.id, 140);
    // Still shows the amount that was just withdrawn.
    expect(e.recordReading(cloud, NOW - 5 * HOUR + 5000, 700_000, { slot: 139 })).toBe(700_000);
    expect(e.recordReading(cloud, NOW - 5 * HOUR + 6000, 50_000, { slot: 150 })).toBe(750_000);
  });

  it('settles a withdrawal made outside the app with the fee counter', async () => {
    const e = await load();
    e.noteFeeRate(200);
    e.recordReading(cloud, NOW - 5 * HOUR, 0, { fees: 0 });
    // 1,000,000 paid by users: 20,000 fee, 980,000 to the node.
    e.recordReading(cloud, NOW - 4 * HOUR, 980_000, { fees: 20_000 });
    // Withdrawn elsewhere, then 490,000 more earned (fee 10,000): the revenue reads lower than before.
    expect(e.recordReading(cloud, NOW - 3 * HOUR, 490_000, { fees: 30_000 })).toBe(1_470_000);
    // Withdrawn elsewhere, then more earned than before: the rise alone would miss most of it.
    expect(e.recordReading(cloud, NOW - 2 * HOUR, 1_960_000, { fees: 70_000 })).toBe(3_430_000);
    // The protocol collected its fees (counter back to zero): nothing is made up from that.
    expect(e.recordReading(cloud, NOW - HOUR, 1_960_000, { fees: 0 })).toBe(3_430_000);
    // Without the counter a fall counts as nothing earned.
    expect(e.recordReading(cloud, NOW - HOUR / 2, 100_000)).toBe(3_430_000);
  });

  it('does not bring a removed node back when a check ends late', async () => {
    const e = await load();
    e.recordReading(cloud, NOW - 2 * HOUR, 0);
    e.recordReading(cloud, NOW - HOUR, 400_000);
    e.markRemoved(cloud.id, NOW - 1000);
    e.recordReading(cloud, NOW, 400_000);
    const [row] = e.earningsByNode('all', NOW);
    expect(row.removedAt).toBe(NOW - 1000);
    expect(row.lifetime).toBeCloseTo(0.4);
    // Added back under the same id (Reconnect server) and read again later: it is a live node once more.
    expect(e.recordReading(cloud, NOW + 10 * 60_000, 900_000)).toBe(900_000);
    expect(e.earningsByNode('all', NOW + 11 * 60_000)[0].removedAt).toBeUndefined();
  });

  it('gives a monthly statement that adds up', async () => {
    const e = await load();
    const nov = new Date(2026, 10, 20, 12).getTime();
    const dec = new Date(2026, 11, 5, 12).getTime();
    e.recordReading(cloud, nov - HOUR, 0);
    e.recordReading(cloud, nov, 3_000_000);
    e.recordPayout({ id: 'p1', node: cloud, at: nov + HOUR, amountDVPN: 1, kind: 'withdraw' });
    e.recordReading(cloud, dec, 5_000_000);
    e.recordPayout({ id: 'p2', node: cloud, at: dec + HOUR, amountDVPN: 2.5, kind: 'withdraw' });
    const months = e.earningsMonths();
    expect(months.map((m) => [m.month, m.opening, m.earned, m.paid, m.closing, m.nodes])).toEqual([
      ['2026-12', 2, 2, 2.5, 1.5, 1],
      ['2026-11', 0, 3, 1, 2, 1],
    ]);
    expect(e.monthsCsv().trim().split('\n')[1]).toBe('2026-12,2.000000,2.000000,2.500000,1.500000,1,0,1');
    // The hours of the day and the trend line each add up to what was earned.
    const all = e.earningsSummary({ range: 'all' }, NOW);
    expect(all.hours.reduce((a, b) => a + b, 0)).toBeCloseTo(all.earned);
    expect(e.earningsByNode('all', NOW)[0].trend.reduce((a, b) => a + b, 0)).toBeCloseTo(5);
  });

  it('exports earnings per node per day and guards spreadsheet formulas', async () => {
    const e = await load();
    const risky = { ...cloud, moniker: '=cmd,"x"' };
    e.recordReading(risky, new Date(2026, 11, 12, 10).getTime(), 0);
    e.recordReading(risky, new Date(2026, 11, 12, 11).getTime(), 1_250_000);
    e.recordReading(risky, new Date(2026, 11, 12, 18).getTime(), 2_000_000);
    const csv = e.earningsCsv('7d', NOW).trim().split('\n');
    expect(csv[0]).toBe('date,node,hosting,country,server,earned_tdvpn,data_bytes,node_id');
    expect(csv[1]).toBe('2026-12-12,"\'=cmd,""x""",cloud,FR,203.0.113.10,2.000000,0,' + cloud.id);
    expect(csv).toHaveLength(2);
  });

  it('refuses a range or split it does not know', async () => {
    const e = await load();
    expect(() => e.earningsRange('1y')).toThrow(/range/);
    expect(() => e.earningsQuery({ range: '7d', split: 'protocol' })).toThrow(/split/);
    expect(() => e.earningsQuery({ range: '7d', nodeId: '../x' })).toThrow(/node id/);
    expect(e.earningsQuery({ range: '7d', split: 'country', nodeId: cloud.id })).toEqual({ range: '7d', split: 'country', nodeId: cloud.id });
  });
});

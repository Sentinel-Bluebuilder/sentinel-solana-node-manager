import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import type { UsageSessionInput } from '../../src/main/services/usage';

// Skipped (loudly) when better-sqlite3 was built for Electron and not for the test runner, as in earnings-ledger.test.ts.
function sqliteLoads(): string | undefined {
  try {
    const Database = createRequire(import.meta.url)('better-sqlite3');
    new Database(':memory:').close();
    return undefined;
  } catch (err) {
    return (err as Error).message.split('\n')[0];
  }
}
const broken = sqliteLoads();
if (broken) console.warn(`[usage-ledger.test] SKIPPING: better-sqlite3 cannot load (${broken})`);
const describeMaybe = broken ? describe.skip : describe;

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

const ctl = vi.hoisted(() => vi.fn());
vi.mock('../../src/main/services/dvpnctl', async () => {
  const real = await vi.importActual<typeof import('../../src/main/services/dvpnctl')>('../../src/main/services/dvpnctl');
  return {
    daemonSessionPages: (rt: never, since?: number) => real.daemonSessionPages(rt, since, ctl as never),
    daemonSessionList: (rt: never) => real.daemonSessionList(rt, ctl as never),
  };
});

const HOUR = 3600;
const NOW = new Date(2026, 11, 13, 15, 20).getTime();
const S = Math.floor(NOW / 1000);
const A = { id: '11111111-1111-4111-8111-111111111111', moniker: 'paris-1', name: 'paris-1', country: 'FR', target: 'remote', host: '203.0.113.10' };
const B = { id: '22222222-2222-4222-8222-222222222222', moniker: 'home', name: 'home', country: 'IN', target: 'local' };

const session = (over: Partial<UsageSessionInput>): UsageSessionInput => ({
  id: 's', paidBy: 'gb', protocol: 'wireguard', startedAt: S - HOUR, updatedAt: S, closed: false, rx: 0, tx: 0, seconds: 0, ...over,
});

let tmp: string;
const load = async () => {
  const usage = await import('../../src/main/services/usage');
  await usage.prepareUsage();
  return usage;
};
const query = (over: object = {}) => ({ range: '30d' as const, split: 'payment' as const, measure: 'data' as const, filter: {}, ...over });

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'sentinel-usage-'));
  process.env['SENTINEL_TEST_USERDATA'] = tmp;
  store.nodes = [A, B];
  store.events = [];
  vi.resetModules();
});
afterEach(async () => {
  const { getDB } = await import('../../src/main/services/metrics');
  getDB()?.close();
  await fs.rm(tmp, { recursive: true, force: true });
});

const MIXED: Array<[string, UsageSessionInput[]]> = [
  [A.id, [
    session({ id: 'sub', paidBy: 'subscription', protocol: 'xray', rx: 10, tx: 1000, user: 'u1' }),
    session({ id: 'gb', rx: 20, tx: 2000, user: 'u2' }),
    session({ id: 'old', paidBy: 'hour', startedAt: S - 100 * HOUR, updatedAt: S - 98 * HOUR, seconds: 2 * HOUR, closed: true, rx: 1, tx: 2, user: 'u1' }),
  ]],
  [B.id, [session({ id: 'hr', paidBy: 'hour', protocol: 'openvpn', rx: 5, tx: 500 })]],
];

describeMaybe('usage ledger', () => {
  it('splits by payment type, and every view adds up to the same total', async () => {
    const u = await load();
    for (const [id, rows] of MIXED) u.recordUsage(id, NOW, rows);
    const bytes = 1010 + 2020 + 3 + 505;
    const seconds = HOUR * 3 + 2 * HOUR;
    for (const split of ['payment', 'protocol', 'node', 'hosting', 'country', 'none', 'direction'] as const) {
      for (const measure of ['data', 'time'] as const) {
        if (split === 'direction' && measure === 'time') continue;
        const s = u.usageSummary(query({ split, measure }), NOW + 1);
        const bars = s.bars.reduce((t, b) => t + b.values.reduce((a, v) => a + v, 0), 0);
        expect([split, measure, bars]).toEqual([split, measure, measure === 'data' ? bytes : seconds]);
        expect(s.hours.reduce((a, v) => a + v, 0)).toBe(bars);
      }
    }
    const s = u.usageSummary(query(), NOW + 1);
    expect(s.rx + s.tx).toBe(bytes);
    expect([s.sessions, s.people.users, s.people.unnamed]).toEqual([4, 2, 1]);
    expect(s.byPayment.subscription.tx).toBe(1000);
    expect(s.byPayment.hour.seconds).toBe(3 * HOUR);
    const rows = u.usageByNode(query(), NOW + 1);
    expect(rows.reduce((t, r) => t + r.rx + r.tx, 0)).toBe(bytes);
    expect(rows.reduce((t, r) => t + r.trend.reduce((a, v) => a + v, 0), 0)).toBe(bytes);
    const sheet = u.usageCsv(query(), NOW + 1).trim().split('\n').slice(1).map((l) => l.split(','));
    expect(sheet.reduce((t, c) => t + Number(c[7]), 0)).toBe(bytes);
    expect(sheet.reduce((t, c) => t + Number(c[11]), 0)).toBe(seconds);
    expect([...new Set(sheet.map((row) => row[13]))].sort()).toEqual([A.id, B.id].sort());
    expect(sheet.every((row) => row[14] === '30d' && row[16] === new Date(NOW + 1).toISOString())).toBe(true);
    expect(u.usageMonths().reduce((t, m) => t + m.rx + m.tx, 0)).toBe(bytes);
  });

  it('a filter cuts every figure the same way', async () => {
    const u = await load();
    for (const [id, rows] of MIXED) u.recordUsage(id, NOW, rows);
    const bytes = (filter: object) => {
      const s = u.usageSummary(query({ filter }), NOW + 1);
      const rows = u.usageByNode(query({ filter }), NOW + 1).reduce((t, r) => t + r.rx + r.tx, 0);
      expect(rows).toBe(s.rx + s.tx);
      expect(s.hours.reduce((a, v) => a + v, 0)).toBe(rows);
      return rows;
    };
    expect(bytes({ paidBy: ['hour'] })).toBe(508);
    expect(bytes({ protocol: ['wireguard'] })).toBe(2023);
    expect(bytes({ hosting: ['local'] })).toBe(505);
    expect(bytes({ country: ['FR'], paidBy: ['subscription', 'gb'] })).toBe(3030);
    expect(bytes({ nodeId: [B.id], paidBy: ['gb'] })).toBe(0);
    expect(u.usageSessions(query({ filter: { paidBy: ['hour'] } }), undefined, NOW + 1).rows.map((r) => r.id)).toEqual(['hr', 'old']);
  });

  it('reading again, and restarting the app, adds nothing', async () => {
    let u = await load();
    for (let i = 0; i < 3; i++) u.recordUsage(A.id, NOW, MIXED[0][1]);
    const before = u.usageSummary(query(), NOW + 1);
    (await import('../../src/main/services/metrics')).closeMetrics();
    vi.resetModules();
    u = await load();
    u.recordUsage(A.id, NOW, MIXED[0][1]);
    expect(u.usageSummary(query(), NOW + 1)).toEqual(before);
  });

  it('moves a session to its payment type once the node reports it, and the total stays', async () => {
    const u = await load();
    const old = session({ id: 'x', paidBy: 'unknown', protocol: '', rx: 3, tx: 30 });
    u.recordUsage(A.id, NOW - 60_000, [{ ...old, updatedAt: S - 60 }]);
    u.recordUsage(A.id, NOW, [{ ...old, tx: 50, paidBy: 'hour', protocol: 'xray' }]);
    const s = u.usageSummary(query(), NOW + 1);
    expect([s.byPayment.unknown.tx, s.byPayment.unknown.seconds, s.byPayment.unknown.sessions]).toEqual([0, 0, 0]);
    expect([s.byPayment.hour.rx, s.byPayment.hour.tx, s.byPayment.hour.seconds, s.sessions]).toEqual([3, 50, HOUR, 1]);
    expect(s.hours.reduce((a, v) => a + v, 0)).toBe(53);
  });

  it('takes earlier bytes of the earnings ledger once, only from before the oldest listed session', async () => {
    const earnings = await import('../../src/main/services/earnings');
    await earnings.prepareEarnings();
    earnings.recordTraffic(A.id, NOW - 5 * HOUR * 1000, 700); // before the session
    earnings.recordTraffic(A.id, NOW - 600_000, 900); // during it: the session's own total covers this
    earnings.recordTraffic('33333333-3333-4333-8333-333333333333', NOW - 100 * HOUR * 1000, 50); // a removed node
    const u = await load();
    for (let i = 0; i < 2; i++) u.recordUsage(A.id, NOW, [session({ tx: 1000 })]);
    const s = u.usageSummary(query({ range: 'all' }), NOW + 1);
    expect([s.mixed, s.tx]).toEqual([750, 1000]);
  });

  it('counts leased time apart from connected time, and stops at the end of the lease', async () => {
    const u = await load();
    const lease = { id: 'L1', provider: 'P', openedAt: S - 10 * HOUR, open: true };
    u.recordLeases(A.id, NOW, [lease]);
    const at = (now: number) => u.usageSummary(query(), now);
    expect([at(NOW).leasedSeconds, at(NOW).seconds, at(NOW).leaseProviders]).toEqual([10 * HOUR, 0, 1]);
    u.recordLeases(A.id, NOW + HOUR * 1000, [{ ...lease, open: false }]);
    u.recordLeases(A.id, NOW + 5 * HOUR * 1000, [{ ...lease, open: false }]);
    expect(at(NOW + 9 * HOUR * 1000).leasedSeconds).toBe(11 * HOUR);
  });

  it('takes the end of a lease from the chain, once, and keeps the time of the check when the chain cannot say', async () => {
    const u = await load();
    const lease = { id: 'L1', provider: 'P', openedAt: S - 10 * HOUR, open: true };
    const total = (): number => u.usageSummary(query(), NOW + 9 * HOUR * 1000).leasedSeconds;
    let asked = 0;
    const chain = (at?: number) => async () => { asked++; return at === undefined ? undefined : { closeStartedAt: at }; };
    u.recordLeases(A.id, NOW, [lease]);
    await u.settleLeaseEnds(A.id, chain(S), NOW);
    expect(asked).toBe(0); // still open
    u.recordLeases(A.id, NOW + 60_000, [{ ...lease, open: false }]);
    await u.settleLeaseEnds(A.id, async () => { throw new Error('rpc'); }, NOW + 60_000);
    await u.settleLeaseEnds(A.id, chain(), NOW + 60_000);
    expect(total()).toBe(10 * HOUR + 60);
    await u.settleLeaseEnds(A.id, chain(S + 23), NOW + 120_000);
    expect(total()).toBe(10 * HOUR + 23);
    asked = 0;
    u.recordLeases(A.id, NOW + 180_000, [{ ...lease, open: false }]);
    await u.settleLeaseEnds(A.id, chain(S + 50), NOW + 180_000);
    expect([asked, total()]).toEqual([0, 10 * HOUR + 23]);
  });

  it('marks a node whose session list was cut off', async () => {
    const u = await load();
    u.recordUsage(A.id, NOW, [session({ tx: 1 })], { complete: false });
    u.recordUsage(A.id, NOW, [session({ tx: 1 })]);
    expect(u.usageSummary(query(), NOW + 1).incompleteNodes).toBe(1);
    expect(u.usageByNode(query(), NOW + 1).find((r) => r.nodeId === A.id)?.incomplete).toBe(true);
    // Moved to an image that pages: one full read has every session.
    u.recordUsage(A.id, NOW, [session({ tx: 1 })], { asOf: S, full: true });
    expect(u.usageSummary(query(), NOW + 1).incompleteNodes).toBe(0);
  });

  it('reads by pages, then only what changed; all again when the node clock went back; the old list on an old image', async () => {
    const u = await load();
    const row = (id: string) => ({ id, credential: 'channel', basis: 1, protocol: 'xray', status: 'active', created_at: S - 60, updated_at: S, usage: { tx_bytes: 10 } });
    const calls: string[][] = [];
    let answers: unknown[] = [];
    let image = 'new';
    ctl.mockImplementation(async (_rt: unknown, args: string[]) => {
      calls.push(args.slice(2));
      const a = answers.shift();
      if (a instanceof Error) throw a;
      return a;
    });
    const go = async (list: unknown[]) => {
      calls.length = 0;
      answers = list;
      const rows = await u.readSessions(A.id, { imageTag: image } as never);
      return { ids: rows.map((r) => r.id), calls: calls.map((c) => c.join(' ')) };
    };
    expect(await go([{ sessions: [row('a')], next_page_token: 'T', as_of: 1000 }, { sessions: [row('b')], next_page_token: '', as_of: 1000 }]))
      .toEqual({ ids: ['a', 'b'], calls: ['--page-size 500', '--page-size 500 --page-token T'] });
    expect((await go([{ sessions: [row('a')], next_page_token: '', as_of: 1100 }])).calls).toEqual(['--page-size 500 --updated-since 1000']);
    expect((await go([{ sessions: [], next_page_token: '', as_of: 900 }, { sessions: [row('a')], next_page_token: '', as_of: 900 }])).calls)
      .toEqual(['--page-size 500 --updated-since 1100', '--page-size 500']);
    expect((await go([{ sessions: [row('a')], next_page_token: '', as_of: 950 }])).calls).toEqual(['--page-size 500 --updated-since 900']);
    image = 'old';
    expect((await go([new Error('unknown flag: --page-size'), { sessions: [row('a')] }])).calls).toEqual(['--page-size 500 --updated-since 950', '']);
    expect((await go([{ sessions: [row('a')] }])).calls).toEqual(['']);
    image = 'new';
    expect((await go([{ sessions: [row('a')], next_page_token: '', as_of: 2000 }])).calls).toEqual(['--page-size 500']);
    await expect(go([new Error('connection refused')])).rejects.toThrow(/refused/);
    expect(u.usageSummary(query(), NOW + 1).tx).toBe(20);
  });

  it('reads the daemon answer, with and without the fields of node image 0.3.10', async () => {
    const u = await load();
    const base = { id: 'a', credential: 'channel', subject: 'C', status: 'active', created_at: S - 60, updated_at: S, usage: { rx_bytes: 5, tx_bytes: '7', seconds: 9 } };
    expect(u.sessionInputs([base])).toEqual([expect.objectContaining({ id: 'a', paidBy: 'unknown', protocol: '', startedAt: S - 60, updatedAt: S, closed: false, rx: 5, tx: 7, seconds: 9 })]);
    const [full, ticket, closing] = u.sessionInputs([
      { ...base, basis: 2, protocol: 'xray', user: 'U' },
      { ...base, credential: 'ticket', basis: 1, provider: 'P', lease: 'L' },
      { ...base, status: 'closing' },
    ]);
    expect([full.paidBy, full.protocol, full.user]).toEqual(['hour', 'xray', 'U']);
    expect([ticket.paidBy, ticket.provider, ticket.lease]).toEqual(['subscription', 'P', 'L']);
    expect(closing.closed).toBe(true);
    expect(u.sessionInputs([null, {}, { id: 'x' }])).toEqual([]);
    expect(u.leaseInputs([{ kind: 'channel', address: 'c' }, { kind: 'lease', address: 'l', owner: 'P', opened_at: S, status: 'open' }])).toEqual([{ id: 'l', provider: 'P', openedAt: S, open: true }]);
  });

  it('refuses what it does not know', async () => {
    const u = await load();
    expect(() => u.usageQuery({ range: '1y' })).toThrow(/range/);
    expect(() => u.usageQuery({ split: 'x' })).toThrow(/split/);
    expect(() => u.usageQuery({ split: 'direction', measure: 'time' })).toThrow(/direction/);
    expect(() => u.usageQuery({ filter: { nodeId: ['x'] } })).toThrow(/node id/);
    expect(() => u.usageQuery({ filter: { paidBy: ["gb' OR 1"] } })).toThrow(/payment type/);
    expect(u.usageQuery({ filter: { country: ['fr'] } }).filter.country).toEqual(['FR']);
  });
});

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
  // Nothing here is about power loss. On the Windows runner the commit of the 400-session import checkpoints the
  // WAL with fsyncs (1.8 of the 2.5 s the import took); as in usage-first-seen.test.ts, the writes stay the same.
  (await import('../../src/main/services/metrics')).getDB()?.pragma('synchronous = OFF');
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

const DAY = 24 * HOUR;
const P = ['subscription', 'gb', 'hour'] as const;
type Usage = Awaited<ReturnType<typeof load>>;
const summary = (u: Usage, over: object = {}, now = NOW + 1) => u.usageSummary(query(over), now);

describeMaybe('usage: users', () => {
  it('one wallet on two nodes, two payment types and two sessions at once is one user', async () => {
    const u = await load();
    u.recordUsage(A.id, NOW, [session({ id: '1', user: 'w1', tx: 5 }), session({ id: '2', user: 'w1', paidBy: 'hour', tx: 7 })]);
    u.recordUsage(B.id, NOW, [session({ id: '3', user: 'w1', tx: 1 }), session({ id: '4', user: 'w2', paidBy: 'subscription', tx: 2 })]);
    const p = summary(u).people;
    expect([p.users, p.now, p.unnamed]).toEqual([2, 2, 0]);
    expect(p.byPayment).toEqual({ subscription: 1, gb: 1, hour: 1, unknown: 0 });
    const nodes = new Map(u.usageByNode(query(), NOW + 1).map((n) => [n.nodeId, n]));
    expect([nodes.get(A.id)?.users, nodes.get(B.id)?.users]).toEqual([1, 2]);
    const w1 = u.usageUsers(query(), undefined, NOW + 1).rows.find((x) => x.user === 'w1');
    expect(w1).toMatchObject({ sessions: 3, nodes: 2, tx: 13, paidBy: ['gb', 'hour'], connected: true });
  });

  it('every count equals an independent count, for every range and filter; new + returning = users', async () => {
    const u = await load();
    let seed = 7;
    const rnd = (): number => (seed = (seed * 48271) % 2147483647) / 2147483647;
    const rows = Array.from({ length: 400 }, (_, i) => {
      const startedAt = S - Math.floor(rnd() ** 2 * 120 * DAY) - 60;
      const closed = rnd() < 0.93;
      const seconds = closed ? Math.min(S - startedAt - 1, Math.floor(rnd() * 30 * HOUR)) : 0;
      return {
        node: rnd() < 0.6 ? A : B,
        s: session({
          id: `s${i}`, user: rnd() < 0.15 ? undefined : `w${Math.floor(rnd() * 60)}`, paidBy: P[Math.floor(rnd() * 3)],
          protocol: rnd() < 0.5 ? 'xray' : 'wireguard', startedAt, updatedAt: closed ? startedAt + seconds : S, seconds, closed,
          rx: Math.floor(rnd() * 1e6), tx: Math.floor(rnd() * 1e7),
        }),
      };
    });
    for (const n of [A, B]) u.recordUsage(n.id, NOW, rows.filter((r) => r.node === n).map((r) => r.s));
    const end = (s: UsageSessionInput): number => (s.closed ? s.startedAt + s.seconds : S);
    const first = new Map<string, number>();
    for (const { s } of rows) if (s.user) first.set(s.user, Math.min(first.get(s.user) ?? Infinity, s.startedAt));
    const filters: Array<Record<string, string[]>> = [
      {}, { paidBy: ['gb'] }, { protocol: ['xray'] }, { nodeId: [A.id] }, { hosting: ['local'] }, { country: ['FR'], paidBy: ['hour'] },
    ];
    for (const range of ['24h', '7d', '30d', '90d', 'all'] as const) {
      for (const filter of filters) {
        const s = summary(u, { range, filter });
        const p = s.people;
        // The range starts at its first whole quarter hour.
        const from = range === 'all' ? -Infinity : Math.ceil(s.start / 900_000) * 900;
        const want = rows.filter(({ node, s: x }) => (x.startedAt >= from || end(x) > from)
          && (!filter.paidBy || filter.paidBy.includes(x.paidBy)) && (!filter.protocol || filter.protocol.includes(x.protocol))
          && (!filter.nodeId || filter.nodeId.includes(node.id)) && (!filter.hosting || node === B) && (!filter.country || node === A));
        const names = new Set(want.flatMap((r) => r.s.user ?? []));
        const at = `${range} ${JSON.stringify(filter)}`;
        expect([at, p.users, p.unnamed]).toEqual([at, names.size, want.filter((r) => !r.s.user).length]);
        if (range !== 'all') expect([at, p.fresh]).toEqual([at, [...names].filter((w) => first.get(w)! >= from).length]);
        expect([at, p.fresh + p.returning]).toEqual([at, names.size]);
        const live = want.filter((r) => !r.s.closed);
        expect([at, p.now, p.nowUnnamed]).toEqual([at, new Set(live.flatMap((r) => r.s.user ?? [])).size, live.filter((r) => !r.s.user).length]);
        // Bars: everybody who was connected in it, new only in the bar of the first session.
        const before = new Set<string>();
        p.bars.forEach((b, i) => {
          const a0 = i === 0 ? -Infinity : b.start / 1000;
          const a1 = i === p.bars.length - 1 ? Infinity : p.bars[i + 1].start / 1000;
          const inBar = new Set(want.flatMap(({ s: x }) => (x.user && x.startedAt < a1 && (x.startedAt >= a0 || end(x) > a0) ? [x.user] : [])));
          expect([at, i, b.values[0] + b.values[1]]).toEqual([at, i, inBar.size]);
          // New only in the first bar of a user who is new in the range.
          const isNew = [...inBar].filter((w) => (first.get(w)! >= from) && !before.has(w));
          expect([at, i, b.values[1]]).toEqual([at, i, isNew.length]);
          inBar.forEach((w) => before.add(w));
        });
        const list = u.usageUsers(query({ range, filter }), { limit: 500, offset: 0 }, NOW + 1);
        expect([at, list.total, list.rows.reduce((t, x) => t + x.sessions, 0) + list.unnamed.sessions]).toEqual([at, names.size, s.sessions]);
        for (const row of list.rows) {
          const mine = want.filter((r) => r.s.user === row.user).map((r) => r.s);
          const sum = (f: (x: UsageSessionInput) => number): number => mine.reduce((t, x) => t + f(x), 0);
          expect([row.rx, row.tx, row.seconds, row.firstAt]).toEqual([sum((x) => x.rx), sum((x) => x.tx), sum((x) => end(x) - x.startedAt), first.get(row.user)! * 1000]);
          expect(u.usageSessions(query({ range, filter }), { limit: 500, offset: 0, user: row.user }, NOW + 1).total).toBe(row.sessions);
        }
        for (const n of u.usageByNode(query({ range, filter }), NOW + 1)) {
          const mine = want.filter((r) => r.node.id === n.nodeId);
          expect([at, n.users, n.unnamed]).toEqual([at, new Set(mine.flatMap((r) => r.s.user ?? [])).size, mine.filter((r) => !r.s.user).length]);
        }
      }
    }
  });

  it('connected now: a closed session, one the node dropped, a removed and a silent node do not count', async () => {
    const u = await load();
    u.recordUsage(A.id, NOW - 60_000, [session({ id: '1', user: 'stays' }), session({ id: '2', user: 'dropped' }), session({ id: '3', user: 'closes' })]);
    u.recordUsage(B.id, NOW - 60_000, [session({ id: '4', user: 'onB' })]);
    expect(summary(u).people.now).toBe(4);
    u.recordUsage(A.id, NOW, [session({ id: '1', user: 'stays' }), session({ id: '3', user: 'closes', closed: true, seconds: HOUR })]);
    expect(summary(u).people.now).toBe(2);
    // Node B has not answered for 20 minutes.
    const later = NOW + 20 * 60_000;
    u.recordUsage(A.id, later, [session({ id: '1', user: 'stays' })]);
    expect(summary(u, {}, later).people.now).toBe(1);
    const { getDB } = await import('../../src/main/services/metrics');
    getDB()!.prepare('UPDATE earn_nodes SET removed_at = ? WHERE node_id = ?').run(NOW, A.id);
    expect(summary(u, {}, later).people.now).toBe(0);
  });

  it('the owner of a payment channel names the user of an old image; bytes and time stay the same', async () => {
    const u = await load();
    const raw = [
      { id: 'a', credential: 'channel', subject: 'chan1', status: 'closed', created_at: S - HOUR, updated_at: S, usage: { rx_bytes: 5, tx_bytes: 50, seconds: 900 } },
      { id: 'b', credential: 'channel', subject: 'chan2', status: 'active', created_at: S - HOUR, updated_at: S, usage: { rx_bytes: 6, tx_bytes: 60, seconds: 900 } },
      { id: 'c', credential: 'ticket', subject: 'hash', status: 'active', created_at: S - HOUR, updated_at: S, usage: { rx_bytes: 7, tx_bytes: 70, seconds: 900 } },
    ];
    u.recordUsage(A.id, NOW, u.sessionInputs(raw));
    const before = summary(u);
    expect([before.people.users, before.people.unnamed, before.tx]).toEqual([0, 3, 180]);
    // The ticket hash is not a wallet: it never names a user.
    u.recordUsers(A.id, [
      { kind: 'channel', address: 'chan1', owner: 'w1' }, { kind: 'channel', address: 'chan2', owner: 'w1' }, { kind: 'lease', address: 'hash', owner: 'provider' },
    ]);
    const after = summary(u);
    expect([after.people.users, after.people.unnamed, after.people.now, after.people.nowUnnamed]).toEqual([1, 1, 1, 1]);
    expect([after.rx, after.tx, after.seconds, after.sessions]).toEqual([before.rx, before.tx, before.seconds, before.sessions]);
    // A later reading that names nobody does not take the name away.
    u.recordUsage(A.id, NOW + 60_000, u.sessionInputs(raw));
    expect(summary(u, {}, NOW + 60_001).people.users).toBe(1);
  });

  it('sorts, searches and pages the list; bad input is refused', async () => {
    const u = await load();
    u.recordUsage(A.id, NOW, [session({ id: '1', user: 'Alpha', tx: 5 }), session({ id: '2', user: 'Beta', tx: 9, startedAt: S - 5 * HOUR }), session({ id: '3', user: 'Gamma', tx: 1 })]);
    const list = (page: object): string[] => u.usageUsers(query(), { limit: 50, offset: 0, ...page }, NOW + 1).rows.map((x) => x.user);
    expect(list({})).toEqual(['Beta', 'Alpha', 'Gamma']);
    expect(list({ up: true })).toEqual(['Gamma', 'Alpha', 'Beta']);
    expect(list({ sort: 'time' })[0]).toBe('Beta');
    expect(list({ search: 'mm' })).toEqual(['Gamma']);
    expect(list({ limit: 1, offset: 1 })).toEqual(['Alpha']);
    await expect(u.readUsageUsers(query(), { sort: 'name' })).rejects.toThrow('sort');
    await expect(u.readUsageUsers(query(), { search: 'x OR 1' })).rejects.toThrow('wallet address');
    await expect(u.readUsageSessions(query(), { user: 'short' })).rejects.toThrow('wallet address');
    expect(u.usageUsersCsv(query(), NOW + 1).trim().split('\n')).toHaveLength(4);
  });
});

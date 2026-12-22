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
if (broken) console.warn(`[usage-users-faults.test] SKIPPING: better-sqlite3 cannot load (${broken})`);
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

const DAY = 24 * HOUR;
type Usage = Awaited<ReturnType<typeof load>>;
const summary = (u: Usage, over: object = {}, now = NOW + 1) => u.usageSummary(query(over), now);

const MIN = 60;
/** A closed session from `from` to `to`, both in seconds before NOW. */
const past = (id: string, user: string | undefined, from: number, to: number, over: Partial<UsageSessionInput> = {}): UsageSessionInput =>
  session({ id, user, startedAt: S - from, updatedAt: S - to, seconds: from - to, closed: true, ...over });
const news = (p: { bars: Array<{ values: number[] }> }): number => p.bars.reduce((t, b) => t + b.values[1], 0);

describeMaybe('usage: users, trying to break the count', () => {
  it('a returning user is not new in the first bar, which begins before the range does', async () => {
    const u = await load();
    // 24 hours end at 15:20, so the first bar begins at 15:00. This user came at 15:05 and stayed until 16:00.
    u.recordUsage(A.id, NOW, [past('1', 'w1', DAY + 15 * MIN, DAY - 40 * MIN)]);
    const p = summary(u, { range: '24h' }).people;
    expect([p.fresh, p.returning]).toEqual([0, 1]);
    expect(news(p)).toBe(0);
  });

  it('without a filter, the new users of the bars add up to the new users of the range', async () => {
    const u = await load();
    let seed = 11;
    const rnd = (): number => (seed = (seed * 48271) % 2147483647) / 2147483647;
    u.recordUsage(A.id, NOW, Array.from({ length: 600 }, (_, i) => {
      const from = Math.floor(rnd() ** 2 * 110 * DAY) + 2;
      return past(`s${i}`, `w${Math.floor(rnd() * 300)}`, from, Math.max(1, from - Math.floor(rnd() * 20 * HOUR)));
    }));
    const got = (['24h', '7d', '30d', '90d', 'all'] as const).map((range) => {
      const p = summary(u, { range }).people;
      return { range, fresh: p.fresh, bars: news(p) };
    });
    expect(got).toEqual(got.map((g) => ({ ...g, bars: g.fresh })));
  });

  it('with a filter, the new users of the bars add up to the new users of the range', async () => {
    const u = await load();
    // First seen on B three days ago, on A only yesterday.
    u.recordUsage(B.id, NOW, [past('1', 'w1', 3 * DAY, 3 * DAY - HOUR)]);
    u.recordUsage(A.id, NOW, [past('2', 'w1', DAY, DAY - HOUR)]);
    const p = summary(u, { range: '7d', filter: { nodeId: [A.id] } }).people;
    expect([p.users, p.fresh]).toEqual([1, 1]);
    expect(news(p)).toBe(1);
  });

  it('with a filter over all time, nobody is called returning', async () => {
    const u = await load();
    u.recordUsage(B.id, NOW, [past('1', 'w1', 3 * DAY, 3 * DAY - HOUR)]);
    u.recordUsage(A.id, NOW, [past('2', 'w1', DAY, DAY - HOUR)]);
    expect(summary(u, { range: 'all', filter: { nodeId: [A.id] } }).people.returning).toBe(0);
  });

  it('says when sessions of the period before name nobody', async () => {
    const u = await load();
    u.recordUsage(A.id, NOW, [
      past('0', 'old', 20 * DAY, 20 * DAY - HOUR), past('1', 'w1', 8 * DAY, 8 * DAY - HOUR), past('2', undefined, 9 * DAY, 9 * DAY - HOUR), past('3', 'w1', DAY, DAY - HOUR),
    ]);
    const p = summary(u, { range: '7d' }).people;
    // One user and one session of somebody unknown: "1" alone reads as a full count.
    expect(p.previous).toBe(1);
    expect(Object.keys(p).filter((k) => /previous/i.test(k) && k !== 'previous')).not.toEqual([]);
  });

  it('connected now follows the filter, and new against returning is judged over all nodes', async () => {
    const u = await load();
    u.recordUsage(A.id, NOW, [session({ id: '1', user: 'w1', paidBy: 'hour' }), session({ id: '2', user: 'w2', protocol: 'xray' })]);
    u.recordUsage(B.id, NOW, [session({ id: '3', user: 'w1' }), past('4', 'w2', 40 * DAY, 39 * DAY)]);
    const of = (filter: object): number[] => {
      const p = summary(u, { range: '7d', filter }).people;
      return [p.users, p.now, p.fresh, p.returning];
    };
    expect(of({})).toEqual([2, 2, 1, 1]);
    expect(of({ paidBy: ['hour'] })).toEqual([1, 1, 1, 0]);
    expect(of({ protocol: ['xray'] })).toEqual([1, 1, 0, 1]);
    expect(of({ nodeId: [B.id] })).toEqual([1, 1, 1, 0]);
    expect(of({ paidBy: ['subscription'] })).toEqual([0, 0, 0, 0]);
  });

  it('connected now: milliseconds between two readings do not matter', async () => {
    const u = await load();
    u.recordUsage(A.id, NOW + 999, [session({ id: '1', user: 'w1' })]);
    expect(summary(u, {}, NOW + 1000).people.now).toBe(1);
  });

  it('connected now survives a clock that was set back five minutes', async () => {
    const u = await load();
    u.recordUsage(A.id, NOW, [session({ id: '1', user: 'w1' })]);
    const back = NOW - 5 * 60_000;
    // Traffic moved, so the session is saved again, now with the earlier time.
    u.recordUsage(A.id, back, [session({ id: '1', user: 'w1', tx: 50 })]);
    expect(summary(u, {}, back + 1).people.now).toBe(1);
  });

  it.each([
    ['Europe/Berlin', Date.UTC(2026, 9, 27, 10)], ['America/New_York', Date.UTC(2026, 10, 3, 10)], ['Australia/Lord_Howe', Date.UTC(2026, 9, 6, 10)],
  ])('a user connected all the time is in every bar when the clocks change: %s', async (tz, at) => {
    const zone = process.env.TZ;
    try {
      process.env.TZ = tz;
      const u = await load();
      const s = at / 1000;
      u.recordUsage(A.id, at, [session({ id: '1', user: 'w1', startedAt: s - 8 * DAY, updatedAt: s })]);
      for (const range of ['24h', '7d'] as const) {
        const { bars } = summary(u, { range }, at).people;
        const then = bars.filter((b) => b.start < at);
        expect(then.length).toBeGreaterThan(6);
        expect(then.map((b) => b.values)).toEqual(then.map(() => [1, 0]));
      }
    } finally {
      if (zone === undefined) delete process.env.TZ;
      else process.env.TZ = zone;
    }
  });

  it('a ledger from before the channel column opens and names its users', async () => {
    const first = await load();
    first.recordUsage(A.id, NOW - 60_000, [session({ id: '1', paidBy: 'unknown', protocol: '' })]);
    const { getDB } = await import('../../src/main/services/metrics');
    getDB()!.exec('DROP INDEX idx_use_sessions_channel; ALTER TABLE use_sessions DROP COLUMN channel');
    getDB()!.close();
    vi.resetModules();
    const u = await load();
    expect(u.recordUsage(A.id, NOW, [session({ id: '1', paidBy: 'unknown', protocol: '', channel: 'c1' })])).toBe(true);
    u.recordUsers(A.id, [{ kind: 'channel', address: 'c1', owner: 'w1' }]);
    expect(summary(u).people).toMatchObject({ users: 1, unnamed: 0, now: 1 });
  });
});

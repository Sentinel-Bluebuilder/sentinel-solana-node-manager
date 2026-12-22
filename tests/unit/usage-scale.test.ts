import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import type Database from 'better-sqlite3';
import type { UsageSessionInput } from '../../src/main/services/usage';
import { USAGE_SPLITS } from '../../src/shared/usage';
import { EARNINGS_RANGES } from '../../src/shared/types';

// 1,000 nodes, 90 days, 500 sessions each: the size the page promises. Every query of the page and
// one poll of every node are timed. The table of timings is printed, whether the test passes or not.

// Skipped (loudly) when better-sqlite3 was built for Electron and not for the test runner, as in usage-ledger.test.ts.
function sqliteLoads(): string | undefined {
  try {
    const Sqlite = createRequire(import.meta.url)('better-sqlite3');
    new Sqlite(':memory:').close();
    return undefined;
  } catch (err) {
    return (err as Error).message.split('\n')[0];
  }
}
const broken = sqliteLoads();
// Heavy (about half a million sessions), so only on request: USAGE_SCALE=1.
const wanted = process.env['USAGE_SCALE'] === '1';
if (broken) console.warn(`[usage-scale.test] SKIPPING: better-sqlite3 cannot load (${broken})`);
else if (!wanted) console.warn('[usage-scale.test] SKIPPING: set USAGE_SCALE=1 to run it');
const describeMaybe = broken || !wanted ? describe.skip : describe;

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

const NODES = 1000;
const SESSIONS = 500;
const DAYS = 90;
const LIMIT_MS = 300;
const HOUR = 3600;
const NOW = new Date(2026, 11, 13, 15, 20).getTime();
const S = Math.floor(NOW / 1000);
const COUNTRIES = ['FR', 'DE', 'IN', 'US', 'JP', 'SG', 'BR', 'GB', 'NL', 'CA', 'AU', 'ZA'];
const PROTOCOLS = ['wireguard', 'amneziawg', 'v2ray', 'xray', 'openvpn', 'hysteria2'];
const PAID = ['subscription', 'gb', 'hour'] as const;
const idOf = (n: number): string => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`;

const fleet = Array.from({ length: NODES }, (_, n) => ({
  id: idOf(n), moniker: `node-${n}`, name: `node-${n}`, country: COUNTRIES[n % COUNTRIES.length], target: n % 10 ? 'remote' : 'local', host: n % 10 ? `203.0.113.${n % 250}` : undefined,
}));

/** Closed sessions spread over the 90 days; the last `open` of them still running. */
function sessionsOf(n: number, open = 5): UsageSessionInput[] {
  return Array.from({ length: SESSIONS }, (_, i) => {
    const running = i >= SESSIONS - open;
    const startedAt = running ? S - HOUR - i : S - DAYS * 24 * HOUR + Math.floor((i / SESSIONS) * DAYS * 24 * HOUR) + ((n * 37) % 900);
    const seconds = 600 + ((n * 31 + i * 97) % 5400);
    return {
      id: `${n}-${i}`, paidBy: PAID[(n + i) % 3], protocol: PROTOCOLS[(n + Math.floor(i / 7)) % 6], startedAt, updatedAt: running ? S : startedAt + seconds,
      closed: !running, rx: 1000 + i, tx: 100_000 + n, seconds, user: `user-${(n * 131 + i) % 50_000}`,
    };
  });
}

const timings: Array<[what: string, ms: number]> = [];
/** Best of three: the figure is the query, not the noise of a shared machine. */
function timed<T>(what: string, run: () => T): T {
  let best = Infinity;
  let out!: T;
  for (let i = 0; i < 3; i++) {
    const at = performance.now();
    out = run();
    best = Math.min(best, performance.now() - at);
  }
  timings.push([what, best]);
  return out;
}

describeMaybe(`usage at ${NODES} nodes × ${DAYS} days × ${SESSIONS} sessions`, () => {
  let tmp: string;
  let u: typeof import('../../src/main/services/usage');
  let db: Database.Database;

  beforeAll(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'sentinel-usage-scale-'));
    process.env['SENTINEL_TEST_USERDATA'] = tmp;
    store.nodes = fleet;
    u = await import('../../src/main/services/usage');
    await u.prepareUsage();
    const handle = (await import('../../src/main/services/metrics')).getDB();
    if (!handle) throw new Error('the test database did not open');
    db = handle;
    db.pragma('synchronous = OFF');
    const first: number[] = [];
    for (let n = 0; n < NODES; n++) {
      const rows = sessionsOf(n);
      const at = performance.now();
      if (!u.recordUsage(idOf(n), NOW, rows)) throw new Error(`node ${n} was not filed`);
      first.push(performance.now() - at);
    }
    db.pragma('synchronous = NORMAL'); // what the app runs with (the default of better-sqlite3 in WAL mode)
    first.sort((a, b) => a - b);
    timings.push(['record: first reading of a node, 500 sessions, median', first[NODES / 2]]);
  }, 900_000);

  afterAll(async () => {
    const count = (t: string): number => (db.prepare(`SELECT COUNT(*) c FROM ${t}`).get() as { c: number }).c;
    const size = (await fs.stat(path.join(tmp, 'metrics', 'metrics.sqlite'))).size;
    const lines = timings.map(([what, ms]) => `${ms.toFixed(1).padStart(8)} ms  ${ms > LIMIT_MS ? 'OVER ' : '     '}${what}`);
    process.stdout.write(`\n${count('use_sessions')} sessions, ${count('use_slots')} quarter hours, ${count('use_days')} days, ${(size / 1e6).toFixed(0)} MB\n${lines.join('\n')}\n`);
    db.close();
    await fs.rm(tmp, { recursive: true, force: true });
  });

  const overLimit = (from: number): string[] => timings.slice(from).filter(([, ms]) => ms > LIMIT_MS).map(([what, ms]) => `${what}: ${Math.round(ms)} ms`);

  it('every range and split of the page', () => {
    const from = timings.length;
    for (const range of EARNINGS_RANGES) {
      for (const split of USAGE_SPLITS) timed(`summary ${range} ${split}`, () => u.usageSummary({ range, split, measure: 'data', filter: {} }, NOW + 1));
      timed(`node rows ${range}`, () => u.usageByNode({ range, measure: 'data', filter: {} }, NOW + 1));
      timed(`users ${range}`, () => u.usageUsers({ range, filter: {} }, { limit: 10, offset: 0 }, NOW + 1));
    }
    expect(overLimit(from)).toEqual([]);
  }, 300_000);

  it('filters by country, by one and by 500 nodes, and by payment', () => {
    const from = timings.length;
    const filters = { country: { country: ['FR', 'JP'] }, 'one node': { nodeId: [idOf(5)] }, '500 nodes': { nodeId: fleet.slice(0, 500).map((n) => n.id) }, payment: { paidBy: ['gb' as const] }, 'cloud + xray': { hosting: ['cloud' as const], protocol: ['xray'] } };
    for (const [name, filter] of Object.entries(filters)) {
      for (const range of EARNINGS_RANGES) {
        timed(`summary ${range} payment, filter ${name}`, () => u.usageSummary({ range, split: 'payment', measure: 'data', filter }, NOW + 1));
        timed(`node rows ${range}, filter ${name}`, () => u.usageByNode({ range, measure: 'data', filter }, NOW + 1));
        timed(`users ${range}, filter ${name}`, () => u.usageUsers({ range, filter }, { limit: 10, offset: 0 }, NOW + 1));
      }
    }
    expect(overLimit(from)).toEqual([]);
  }, 300_000);

  it('the count of users, the session list and the months', () => {
    const from = timings.length;
    const users = timed('users over 90d (the query alone)', () =>
      db.prepare('SELECT COUNT(DISTINCT s.user) u FROM use_sessions s LEFT JOIN earn_nodes n ON n.node_id = s.node_id WHERE s.started < ? AND s.time_to >= ?').get(S + 1, S - DAYS * 24 * HOUR) as { u: number });
    expect(users.u).toBeGreaterThan(40_000);
    // What the count of users adds to every summary, whatever the range.
    timed('first session of every user (the query alone)', () => db.prepare('SELECT user u, MIN(started) t FROM use_sessions WHERE user IS NOT NULL GROUP BY user').all());
    timed('open sessions (the query alone)', () => db.prepare('SELECT node_id id, user, read_at r FROM use_sessions WHERE closed = 0').all());
    const list = timed('users 90d, search', () => u.usageUsers({ range: '90d', filter: {} }, { limit: 10, offset: 0, search: 'user-4999' }, NOW + 1));
    expect(list.total).toBe(11);
    timed('users 90d, last page by time', () => u.usageUsers({ range: '90d', filter: {} }, { limit: 10, offset: 49_000, sort: 'time' }, NOW + 1));
    timed('sessions of one user', () => u.usageSessions({ range: '90d', filter: {} }, { limit: 10, offset: 0, user: 'user-5' }, NOW + 1));
    timed('sessions 90d, first page', () => u.usageSessions({ range: '90d', filter: {} }, { limit: 50, offset: 0 }, NOW + 1));
    timed('sessions 90d, last page', () => u.usageSessions({ range: '90d', filter: {} }, { limit: 50, offset: NODES * SESSIONS - 1000 }, NOW + 1));
    timed('sessions of one node', () => u.usageSessions({ range: '90d', filter: { nodeId: [idOf(5)] } }, { limit: 50, offset: 0 }, NOW + 1));
    timed('months', () => u.usageMonths());
    expect(overLimit(from)).toEqual([]);
  }, 300_000);

  it('one poll of every node, which runs in the main process', () => {
    const each = (rows: (n: number) => UsageSessionInput[], label: string): number => {
      const times: number[] = [];
      for (let n = 0; n < 100; n++) {
        const input = rows(n);
        const at = performance.now();
        expect(u.recordUsage(idOf(n), NOW + 60_000, input)).toBe(true);
        times.push(performance.now() - at);
      }
      times.sort((a, b) => a - b);
      timings.push([`record: ${label}, median`, times[50]], [`record: ${label}, slowest`, times[99]]);
      return times[50];
    };
    const moving = (n: number): UsageSessionInput[] => sessionsOf(n).map((s) => (s.closed ? s : { ...s, tx: s.tx + 5000, updatedAt: S + 60 }));
    const paged = each((n) => moving(n).filter((s) => !s.closed), '5 open sessions (image 0.3.10)');
    const listed = each(moving, 'the whole list, 495 of 500 closed and known');
    const known = each((n) => moving(n).slice(0, 1), 'one row, 500 sessions on record');
    expect(known).toBeGreaterThan(0);
    const busy = each((n) => sessionsOf(n, 500).map((s, i) => ({ ...s, id: `busy-${n}-${i}` })), '500 new open sessions');
    const still = each((n) => sessionsOf(n, 500).map((s, i) => ({ ...s, id: `busy-${n}-${i}`, tx: s.tx + 5000, updatedAt: S + 60 })), '500 open sessions on record, all moved');
    expect.soft(still, 'one call with 500 known open sessions').toBeLessThan(100);
    const old = (n: number): UsageSessionInput[] => sessionsOf(n).map((s) => ({ ...s, id: `old-${n}-${s.id}`, paidBy: s.paidBy === 'subscription' ? s.paidBy : 'unknown', protocol: '' }));
    each(old, 'old image, first reading');
    const again = each(old, 'old image, the same 500 again');
    // A poll a minute of 1,000 nodes: each call blocks the window, and together they must leave the process free.
    expect.soft(paged * NODES, '1,000 nodes a minute, image 0.3.10').toBeLessThan(6_000);
    expect.soft(listed * NODES, '1,000 nodes a minute, whole lists').toBeLessThan(6_000);
    expect.soft(again * NODES, '1,000 nodes a minute, old image').toBeLessThan(6_000);
    expect.soft(busy, 'one call with 500 open sessions').toBeLessThan(100);
  }, 600_000);

  it('the time zone check of every call, a start of the app, and a move to another zone', async () => {
    const at = performance.now();
    for (let i = 0; i < 1000; i++) u.usageKnowsNode(idOf(i));
    timings.push(['time zone check and one key lookup, per call (average of 1,000)', (performance.now() - at) / 1000]);

    db.close();
    vi.resetModules();
    const opening = performance.now();
    u = await import('../../src/main/services/usage');
    await u.prepareUsage();
    const open = performance.now() - opening;
    timings.push(['start: open the ledger and compare the totals', open]);
    const handle = (await import('../../src/main/services/metrics')).getDB();
    if (!handle) throw new Error('the test database did not open again');
    db = handle;

    const home = process.env['TZ'];
    process.env['TZ'] = 'Asia/Kathmandu';
    const moving = performance.now();
    u.usageMonths();
    timings.push(['move to another time zone: rebuild, then months', performance.now() - moving]);
    if (home === undefined) delete process.env['TZ'];
    else process.env['TZ'] = home;
    expect(open, 'start of the app').toBeLessThan(2_000);
  }, 600_000);
});

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';

// ─── Six months of one operator with 20 nodes (data efficiency pass 3, plan step 2b) ───
// docs/DATA-INVENTORY.md says what each table keeps. This seeds the growing tables as six months of a busy
// operator would leave them, then checks three things: the file stays small, opening it stays fast (earnings.ts
// adds up the whole ledger on open), and every query the per-minute work runs finds its rows by index instead of
// reading a growing table from end to end.

const require = createRequire(import.meta.url);
function sqliteLoads(): { ok: boolean; reason?: string } {
  try {
    const Database = require('better-sqlite3');
    new Database(':memory:').close();
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: (err as Error).message.split('\n')[0] };
  }
}
const sqlite = sqliteLoads();
if (!sqlite.ok) console.warn(`[db-growth.test] SKIPPING: better-sqlite3 cannot load (${sqlite.reason})`);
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
vi.mock('../../src/main/services/store', () => ({ readStore: async () => ({ nodes: [], events: [] }) }));
vi.mock('../../src/main/services/chain-read', () => ({ readProgramParams: async () => ({ feeBps: 200 }) }));

const MIN = 60_000;
const DAY = 1_440 * MIN;
const SLOT = 15 * MIN;
// DB_SCALE runs (db-scale.yml, Actions only): DB_DAYS=365 with DB_NODES=20 and 100. The laptop runs the default.
const NODES = Number(process.env['DB_NODES'] ?? 20);
const DAYS = Number(process.env['DB_DAYS'] ?? 182);
/** How many times the default seed: budgets that grow with what is on record grow by it, never shrink below the default. */
const SCALE = Math.max(1, (NODES * DAYS) / (20 * 182));
/** Quarter hours a day with money or traffic on record, and user sessions a day, per node: a busy node. */
const SLOTS_PER_DAY = 24;
const SESSIONS_PER_DAY = 50;
/** node_samples keeps 32 days (metrics.ts) at one row a minute while someone looks. */
const SAMPLE_DAYS = 32;
const NOW = new Date(2026, 11, 13, 15, 20).getTime();
const nodeId = (i: number): string => `${String(i).padStart(8, '0')}-0000-4000-8000-000000000000`;
/** Tables that grow with time or use: reading one of them end to end on a timer is the waste this guards. */
const GROWING = /\b(node_samples|earn_slots|earn_days|earn_payments|earn_payouts|earn_stream_receipts|earn_traffic_slots|use_slots|use_days|use_hours|use_sessions|use_leases|sub_leases)\b/;
const SLOW = process.platform === 'linux' ? 1 : 4;
/** Reads that go through all of history by design, each with why (DB5). */
const SCAN_ALLOWED: RegExp[] = [
  // Lifetime totals, summed once at open and kept (earnings.ts totals()).
  /SCAN earn_(slots|days) <- SELECT COALESCE\(SUM\(earned\), 0\) e, COALESCE\(SUM\(bytes\), 0\) b FROM earn_(slots|days)$/,
  // Once at open: the day and hour totals checked against each other (usage.ts totalsInStep).
  /SCAN use_(days|hours) <- SELECT COALESCE\(SUM\(rx\), 0\) rx, COALESCE\(SUM\(tx\), 0\) tx, COALESCE\(SUM\(mixed\), 0\) mixed, COALESCE\(SUM\(seconds\), 0\) seconds, COALESCE\(SUM\(sess/,
  // Last paid slot per node: one index row per node-day (36,500 rows at 100 nodes a year), read by the node list.
  /SCAN earn_days USING INDEX sqlite_autoindex_earn_days_1 <- SELECT node_id id, MAX\(last_slot\)/,
  // Open sessions only: a partial index of the sessions still running.
  /SCAN use_sessions USING INDEX idx_use_sessions_open </,
  // Withdrawals: a few rows per node a month.
  /SCAN earn_payouts /,
  // Once a start: nodes with traffic before the usage ledger (usage.ts prepareUsage).
  /SCAN earn_slots USING INDEX sqlite_autoindex_earn_slots_1 <- SELECT DISTINCT node_id id FROM earn_slots WHERE bytes > 0/,
  // The months lists and their CSVs: all of history by definition, from the day and hour totals.
  /\[(earnings months|months csv|usage months csv)\] SCAN (earn_days|use_days|use_hours)/,
  // A time-zone change rebuilds the day totals from every slot: once per change.
  /\[days rebuilt \(time zone change\)\] SCAN earn_slots/,
];

describeMaybe(`database after ${DAYS} days of ${NODES} busy nodes`, () => {
  let tmp: string;
  let fileMb = 0;
  const seen = new Set<string>();

  beforeAll(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'sentinel-db-growth-'));
    process.env['SENTINEL_TEST_USERDATA'] = tmp;
    vi.resetModules();
    const e = await import('../../src/main/services/earnings');
    let u = await import('../../src/main/services/usage');
    e.earningsSummary({ range: '24h' }, NOW);
    u.servedBytes({ start: 0, end: 1 }, 'day');
    let db = (await import('../../src/main/services/metrics')).getDB()!;
    const node = db.prepare('INSERT INTO earn_nodes (node_id, moniker, country, target, host, first_ts) VALUES (?, ?, ?, ?, ?, ?)');
    const slot = db.prepare('INSERT INTO earn_slots (node_id, slot_ts, earned, bytes, gap) VALUES (?, ?, ?, ?, 0)');
    const useSlot = db.prepare("INSERT INTO use_slots (node_id, slot_ts, paid_by, protocol, rx, tx) VALUES (?, ?, 'gb', 'wireguard', ?, ?)");
    const sample = db.prepare('INSERT INTO node_samples (node_id, ts, peers, bytes_in, bytes_out, earnings_udvpn, chain_height, reachable) VALUES (?, ?, ?, ?, ?, ?, 0, 1)');
    const first = Math.floor((NOW - DAYS * DAY) / SLOT) * SLOT;
    db.transaction(() => {
      for (let i = 0; i < NODES; i++) node.run(nodeId(i), `node-${i}`, 'DE', 'remote', `203.0.113.${i}`, first);
      for (let ts = first, n = 0; ts < NOW; ts += 96 / SLOTS_PER_DAY * SLOT, n++) {
        for (let i = 0; i < NODES; i++) {
          slot.run(nodeId(i), ts, n % 4 === 0 ? 1_000 + i : 0, 50_000_000);
          useSlot.run(nodeId(i), ts, 40_000_000, 10_000_000);
        }
      }
      for (let ts = NOW - SAMPLE_DAYS * DAY; ts < NOW; ts += MIN) {
        for (let i = 0; i < NODES; i++) sample.run(nodeId(i), ts, 3, 1e9, 2e9, 5_000_000);
      }
    })();
    e.rebuildEarningsDays();
    // The usage quarter hours were written straight to the table: one open builds their day totals, as an app that
    // wrote them would have kept them. The timed open below is then an ordinary start.
    (await import('../../src/main/services/metrics')).closeMetrics();
    vi.resetModules();
    u = await import('../../src/main/services/usage');
    u.servedBytes({ start: 0, end: 1 }, 'day');
    db = (await import('../../src/main/services/metrics')).getDB()!;
    // Sessions through the app's own writer, a day at a time, as the node check files them.
    for (let d = DAYS; d > 0; d--) {
      const dayStart = NOW - d * DAY;
      for (let i = 0; i < NODES; i++) {
        const rows = Array.from({ length: SESSIONS_PER_DAY }, (_, k) => ({
          id: `${d}-${k}`, status: 'inactive', protocol: 'wireguard', credential: 'channel', basis: 1, user: `user${k % 40}`,
          created_at: Math.floor((dayStart + k * 20 * MIN) / 1000), updated_at: Math.floor((dayStart + k * 20 * MIN + 15 * MIN) / 1000),
          usage: { rx_bytes: 5_000_000, tx_bytes: 1_000_000, seconds: 900 },
        }));
        u.recordUsage(nodeId(i), dayStart + DAY - MIN, u.sessionInputs(rows), { complete: true });
      }
    }
    const pageCount = Number(Object.values(db.prepare('PRAGMA page_count').get() as object)[0]);
    const pageSize = Number(Object.values(db.prepare('PRAGMA page_size').get() as object)[0]);
    fileMb = (pageCount * pageSize) / 1_048_576;
    const count = (t: string): number => (db.prepare(`SELECT COUNT(*) c FROM ${t}`).get() as { c: number }).c;
    expect(count('use_sessions')).toBe(NODES * DAYS * SESSIONS_PER_DAY);
    try {
      const sizes = db.prepare('SELECT name, SUM(pgsize) b FROM dbstat GROUP BY name ORDER BY b DESC LIMIT 12').all() as Array<{ name: string; b: number }>;
      console.log(`[db-growth] by table/index: ${sizes.map((r) => `${r.name} ${(r.b / 1_048_576).toFixed(1)}`).join(', ')}`);
    } catch (err) {
      console.log(`[db-growth] no dbstat in this sqlite build: ${(err as Error).message}`);
    }
    console.log(`[db-growth] ${fileMb.toFixed(1)} MB: node_samples ${count('node_samples')}, earn_slots ${count('earn_slots')}, use_slots ${count('use_slots')}, use_sessions ${count('use_sessions')}`);
  }, 600_000);

  afterAll(async () => {
    (await import('../../src/main/services/metrics')).closeMetrics();
    await fs.rm(tmp, { recursive: true, force: true });
    delete process.env['SENTINEL_TEST_USERDATA'];
  });

  it('stays under 300 MB (node samples trimmed to 32 days, one index on them; the rest is the ledger)', () => {
    console.log(`[db-growth] ${fileMb.toFixed(1)} MB for ${NODES} nodes over ${DAYS} days: ${(fileMb / NODES).toFixed(1)} MB a node`);
    expect(fileMb).toBeGreaterThan(1);
    expect(fileMb).toBeLessThan(300 * SCALE);
  });

  it('opens with its earnings ready in 250 ms (the ledger sums on open)', async () => {
    (await import('../../src/main/services/metrics')).closeMetrics();
    vi.resetModules();
    const e = await import('../../src/main/services/earnings');
    const t0 = performance.now();
    e.earningsSummary({ range: '24h' }, NOW);
    const ms = performance.now() - t0;
    console.log(`[db-growth] first earnings read after open: ${ms.toFixed(0)} ms`);
    expect(ms).toBeLessThan(250 * SLOW * SCALE);
  });

  it('the Usage lists answer within 300 ms with 182,000 sessions on record (first page, deep page, each sort)', async () => {
    const u = await import('../../src/main/services/usage');
    const { SESSION_SORTS, USER_SORTS } = await import('../../src/shared/usage');
    const slow: string[] = [];
    // A bad plan is slow every time; a busy runner only sometimes (CI 50910999033: 'all' reads at 305-364 ms on a
    // Linux runner, 112-143 ms on the same kind of machine idle). So a slow middle of three is measured once more.
    // The rest of the suite running beside it in 3 other forks kept the runner busy for every measure (CI 50931453464:
    // 'users all' 295-375 ms, ~200 ms on the same runner alone), so `npm run test:unit` runs this file by itself, last.
    const middle = (run: () => unknown): number => {
      const ms: number[] = [];
      for (let k = 0; k < 3; k++) {
        const t0 = performance.now();
        run();
        ms.push(performance.now() - t0);
      }
      return ms.sort((a, b) => a - b)[1];
    };
    const time = (what: string, run: () => unknown): void => {
      const budget = 300 * SLOW * (what.includes(' all') || what === 'months' ? SCALE : Math.max(1, NODES / 20));
      let mid = middle(run);
      if (mid > budget) mid = Math.min(mid, middle(run));
      if (mid > budget) slow.push(`${what} ${mid.toFixed(0)} ms`);
      console.log(`[db-growth] ${what}: ${mid.toFixed(0)} ms`);
    };
    for (const range of ['24h', '30d', 'all'] as const) {
      time(`summary ${range}`, () => u.usageSummary({ range, split: 'payment', measure: 'data', filter: {} }, NOW));
      time(`by node ${range}`, () => u.usageByNode({ range, measure: 'data', filter: {} }, NOW));
      for (const sort of SESSION_SORTS) {
        time(`sessions ${range} ${sort}`, () => u.usageSessions({ range, filter: {} }, { limit: 50, offset: 0, sort }, NOW));
      }
      for (const sort of USER_SORTS) time(`users ${range} ${sort}`, () => u.usageUsers({ range, filter: {} }, { limit: 50, offset: 0, sort }, NOW));
    }
    time('sessions all, page 1,000', () => u.usageSessions({ range: 'all', filter: {} }, { limit: 50, offset: 50_000 }, NOW));
    time('sessions all, search', () => u.usageSessions({ range: 'all', filter: {} }, { limit: 50, offset: 0, search: 'user3' }, NOW));
    time('months', () => u.usageMonths({}));
    expect(slow).toEqual([]);
    // A day's users read only that day's sessions (before: every session on record, 240-290 ms).
    const t0 = performance.now();
    u.usageUsers({ range: '24h', filter: {} }, { limit: 50, offset: 0, sort: 'data' }, NOW);
    expect(performance.now() - t0).toBeLessThan(50 * SLOW * Math.max(1, NODES / 20));
  }, 300_000);

  it('the work of each minute finds its rows by index, never reading a growing table end to end', async () => {
    const Database = require('better-sqlite3');
    const prepare = Database.prototype.prepare;
    Database.prototype.prepare = function (sql: string, ...rest: unknown[]) {
      seen.add(String(sql).replace(/\s+/g, ' ').trim());
      return prepare.call(this, sql, ...rest);
    };
    try {
      const m = await import('../../src/main/services/metrics');
      const e = await import('../../src/main/services/earnings');
      const u = await import('../../src/main/services/usage');
      const meta = { id: nodeId(3), moniker: 'node-3', name: 'node-3', country: 'DE', target: 'remote' as const, host: '203.0.113.3' };
      // One round of the node check for one node, as node-manager.ts runs it each minute.
      m.recordSample({ nodeId: nodeId(3), ts: NOW, peers: 3, bytesIn: 1e9, bytesOut: 2e9, earningsUdvpn: 5_000_000, reachable: true });
      e.recordReading(meta as never, NOW, 5.1);
      e.recordTraffic(nodeId(3), NOW, 1_000_000);
      u.recordUsage(nodeId(3), NOW, u.sessionInputs([{ id: 'live-1', status: 'active', protocol: 'wireguard', credential: 'channel', basis: 1, user: 'user1',
        created_at: Math.floor((NOW - 10 * MIN) / 1000), updated_at: Math.floor(NOW / 1000), usage: { rx_bytes: 1_000, tx_bytes: 500, seconds: 600 } }]));
      m.history(nodeId(3), '24h', NOW);
      m.lastRevenue(nodeId(3));
    } finally {
      Database.prototype.prepare = prepare;
    }
    const db = (await import('../../src/main/services/metrics')).getDB()!;
    const scans: string[] = [];
    let explained = 0;
    for (const sql of seen) {
      if (!/^(SELECT|UPDATE|DELETE|INSERT[\s\S]*SELECT|WITH)/i.test(sql) || !GROWING.test(sql)) continue;
      let plan: Array<{ detail: string }> | undefined;
      for (let n = 0; n <= 24 && !plan; n++) {
        try {
          plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...new Array(n).fill(null)) as Array<{ detail: string }>;
        } catch (err) {
          if (!/parameter|bind|Too (few|many)|named/i.test((err as Error).message)) throw err;
        }
      }
      if (!plan) continue;
      explained += 1;
      for (const p of plan) if (/^SCAN /.test(p.detail) && GROWING.test(p.detail)) scans.push(`${p.detail} <- ${sql.slice(0, 160)}`);
    }
    console.log(`[db-growth] ${seen.size} statements in one round, ${explained} on growing tables explained`);
    expect(explained).toBeGreaterThan(3);
    expect(scans).toEqual([]);
  });

  it('keeps its write-ahead log and free pages small after big writes and the trims (data efficiency pass 3)', async () => {
    const m = await import('../../src/main/services/metrics');
    const db = m.getDB()!;
    const file = path.join(process.env['SENTINEL_TEST_USERDATA']!, 'metrics', 'metrics.sqlite');
    const pragma = (p: string): number => Number(Object.values(db.prepare(`PRAGMA ${p}`).get() as object)[0]);
    const walMb = async (): Promise<number> => (await fs.stat(`${file}-wal`).catch(() => ({ size: 0 }))).size / 1_048_576;
    // An hour of rounds of 20 nodes after the seed, the trims and the reads above: what an app that ran for months
    // leaves on disk next to the database.
    // Each minute a status round in its write batch, as the app runs them; between rounds the checkpoint thread copies
    // the log (checkpoint-thread.ts).
    const { inWriteBatch } = await import('../../src/main/services/write-batch');
    const { checkpointSettled } = await import('../../src/main/services/checkpoint-thread');
    for (let minute = 1; minute <= 60; minute++) {
      await inWriteBatch(async () => {
        for (let i = 0; i < NODES; i++) m.recordSample({ nodeId: nodeId(i), ts: NOW + minute * MIN, peers: 3, bytesIn: 1e9, bytesOut: 2e9, earningsUdvpn: 5_000_000, reachable: true });
      });
      await checkpointSettled();
    }
    const freeMb = (pragma('freelist_count') * pragma('page_size')) / 1_048_576;
    const wal = await walMb();
    console.log(`[db-growth] after an hour of rounds: WAL ${wal.toFixed(1)} MB on disk, free pages ${freeMb.toFixed(1)} MB of ${fileMb.toFixed(1)} MB`);
    // The log is copied into the database at each checkpoint but its file keeps the size of the biggest write ever,
    // unless a size limit truncates it.
    expect(wal).toBeLessThan(8);
    expect(freeMb).toBeLessThan(fileMb * 0.25);
  }, 120_000);

  it('writes a bounded number of bytes an hour for 20 nodes: the log of one hour of every per-minute writer (data efficiency pass 3)', async () => {
    const m = await import('../../src/main/services/metrics');
    const e = await import('../../src/main/services/earnings');
    const u = await import('../../src/main/services/usage');
    const db = m.getDB()!;
    const file = path.join(process.env['SENTINEL_TEST_USERDATA']!, 'metrics', 'metrics.sqlite');
    const start = NOW + 2 * 60 * MIN;
    const writers: Record<string, (id: string, i: number, at: number, minute: number) => void> = {
      sample: (id, _i, at, minute) => m.recordSample({ nodeId: id, ts: at, peers: 3, bytesIn: 1e9 + minute, bytesOut: 2e9 + minute, earningsUdvpn: 5_000_000, reachable: true }),
      reading: (id, i, at, minute) => e.recordReading({ id, moniker: `node-${i}`, name: `node-${i}`, country: 'DE', target: 'remote', host: `203.0.113.${i}` } as never, at, 5.1 + minute / 1000),
      traffic: (id, _i, at) => e.recordTraffic(id, at, 1_000_000),
      usage: (id, i, at, minute) => u.recordUsage(id, at, u.sessionInputs([{ id: `live-${i}`, status: 'active', protocol: 'wireguard', credential: 'channel', basis: 1, user: 'user1',
        created_at: Math.floor((start - 10 * MIN) / 1000), updated_at: Math.floor(at / 1000), usage: { rx_bytes: 1_000 * minute, tx_bytes: 500 * minute, seconds: 600 + 60 * minute } }])),
    };
    const walBytes = async (): Promise<number> => (await fs.stat(`${file}-wal`).catch(() => ({ size: 0 }))).size;
    // The batch timer commits between rounds; here, after each minute.
    const { flushWrites, inWriteBatch } = await import('../../src/main/services/write-batch');
    const checkpoint = (): void => {
      flushWrites();
      db.pragma('wal_checkpoint(TRUNCATE)');
    };
    // The log is the measure here: the checkpoint thread (checkpoint-thread.ts) would copy and reset it in between.
    const thread = await import('../../src/main/services/checkpoint-thread');
    await thread.checkpointSettled();
    thread.stopCheckpoints();
    checkpoint();
    db.pragma('wal_autocheckpoint = 0');
    try {
      // Each writer alone, for the log: where the bytes come from.
      const each: string[] = [];
      for (const [k, [name, write]] of Object.entries(writers).entries()) {
        checkpoint();
        const hour = start + k * 60 * MIN;
        for (let minute = 0; minute < 60; minute++) {
          for (let i = 0; i < NODES; i++) write(nodeId(i), i, hour + minute * MIN, minute);
          flushWrites();
        }
        each.push(`${name} ${((await walBytes()) / 1_048_576).toFixed(1)}`);
      }
      console.log(`[db-growth] by writer alone, MB an hour for 20 nodes: ${each.join(', ')}`);
      // The real hour: every writer of each node every minute, one batch a round. Before the batch: 92 MB.
      checkpoint();
      const hour = start + 5 * 60 * MIN;
      for (let minute = 0; minute < 60; minute++) {
        await inWriteBatch(async () => {
          for (let i = 0; i < NODES; i++) for (const write of Object.values(writers)) write(nodeId(i), i, hour + minute * MIN, minute);
        });
      }
      const written = (await walBytes()) / 1_048_576;
      console.log(`[db-growth] one hour of rounds, 20 nodes: ${written.toFixed(1)} MB into the log (${(written / NODES).toFixed(2)} MB per node an hour)`);
      expect(written).toBeGreaterThan(1);
      expect(written / NODES).toBeLessThan(3);
      // Which pages one round writes: each WAL frame names its page (24-byte header, then the page); dbstat names the
      // table or index of each page.
      checkpoint();
      await inWriteBatch(async () => {
        for (let i = 0; i < NODES; i++) for (const write of Object.values(writers)) write(nodeId(i), i, hour + 60 * MIN, 60);
      });
      const walFile = await fs.readFile(`${file}-wal`);
      const pageSize = walFile.readUInt32BE(8);
      const pages: number[] = [];
      for (let at = 32; at + 24 + pageSize <= walFile.length; at += 24 + pageSize) pages.push(walFile.readUInt32BE(at));
      try {
        const owner = new Map((db.prepare('SELECT pageno, name FROM dbstat').all() as Array<{ pageno: number; name: string }>).map((r) => [r.pageno, r.name]));
        const by = new Map<string, number>();
        for (const pg of pages) by.set(owner.get(pg) ?? (pg === 1 ? 'header' : 'free list'), (by.get(owner.get(pg) ?? (pg === 1 ? 'header' : 'free list')) ?? 0) + 1);
        console.log(`[db-growth] one round of 20 nodes: ${pages.length} page writes (${new Set(pages).size} distinct): ${[...by].sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(', ')}`);
      } catch (err) {
        console.log(`[db-growth] no dbstat: ${(err as Error).message}`);
      }
    } finally {
      checkpoint();
      thread.startCheckpoints(db, file);
    }
  }, 300_000 * SCALE);

  it('prepares no statement again in a round after the first: each kept, as usage.ts sql() keeps them (data efficiency pass 3, DB6)', async () => {
    const m = await import('../../src/main/services/metrics');
    const e = await import('../../src/main/services/earnings');
    const u = await import('../../src/main/services/usage');
    const round = (at: number): void => {
      for (let i = 0; i < 3; i++) {
        const id = nodeId(i);
        m.recordSample({ nodeId: id, ts: at, peers: 3, bytesIn: 1e9, bytesOut: 2e9, earningsUdvpn: 5_000_000, reachable: true });
        e.recordReading({ id, moniker: `node-${i}`, name: `node-${i}`, country: 'DE', target: 'remote', host: `203.0.113.${i}` } as never, at, 5.2);
        e.recordTraffic(id, at, 1_000_000);
        u.recordUsage(id, at, u.sessionInputs([{ id: `p-${i}`, status: 'active', protocol: 'wireguard', credential: 'channel', basis: 1, user: 'user1',
          created_at: Math.floor((at - 10 * MIN) / 1000), updated_at: Math.floor(at / 1000), usage: { rx_bytes: 1_000, tx_bytes: 500, seconds: 600 } }]));
        m.lastRevenue(id);
      }
    };
    const at = NOW + 20 * 60 * MIN;
    // Two rounds first: a statement whose text depends on the row count (usage.ts multi-row inserts) is kept per shape.
    round(at);
    round(at + MIN);
    const Database = require('better-sqlite3');
    const prepare = Database.prototype.prepare;
    const again: string[] = [];
    Database.prototype.prepare = function (sql: string, ...rest: unknown[]) {
      again.push(String(sql).replace(/\s+/g, ' ').trim().slice(0, 90));
      return prepare.call(this, sql, ...rest);
    };
    try {
      round(at + 2 * MIN);
    } finally {
      Database.prototype.prepare = prepare;
    }
    const counts = new Map<string, number>();
    for (const q of again) counts.set(q, (counts.get(q) ?? 0) + 1);
    console.log(`[db-growth] statements prepared again in a round of 3 nodes: ${again.length}\n  ${[...counts].sort((a, b) => b[1] - a[1]).map(([q, n]) => `${n} x ${q}`).join('\n  ')}`);
    expect(again).toEqual([]);
  }, 120_000);

  it('keeps planner statistics: PRAGMA optimize at open, after the daily trim and at close, quickly (data efficiency pass 3, sqlite.org pragma.html)', async () => {
    const m = await import('../../src/main/services/metrics');
    const { inWriteBatch } = await import('../../src/main/services/write-batch');
    const { checkpointSettled } = await import('../../src/main/services/checkpoint-thread');
    const dbFile = path.join(process.env['SENTINEL_TEST_USERDATA']!, 'metrics', 'metrics.sqlite');
    const walBefore: number[] = [];
    m.closeMetrics();
    let db = m.getDB()!;
    const stats = (): string[] => {
      try {
        return (db.prepare('SELECT DISTINCT tbl FROM sqlite_stat1 ORDER BY tbl').pluck().all() as string[]);
      } catch (err) {
        if (!/no such table/.test((err as Error).message)) throw err;
        return [];
      }
    };
    // The seed ends 9 days before today: the first passes catch up a day each, a minute apart, as after a week away.
    // Each is one pause of the main process; the optimize runs once caught up.
    const pauses: number[] = [];
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const oldRows = db.prepare('SELECT COUNT(*) FROM node_samples WHERE node_id = ? AND ts < ?').pluck();
      for (let pass = 0; pass < 60 * SCALE; pass++) {
        vi.setSystemTime(Date.now() + 61_000);
        // As in the app: the sample is written in a status round's write batch, and its commit is part of the pause.
        // Outside a batch each node's delete committed and flushed the disk on its own (Windows: 0.5-2 s a pass).
        walBefore.push(Math.round(((await fs.stat(`${dbFile}-wal`).catch(() => ({ size: 0 }))).size) / 1_048_576));
        const t = performance.now();
        await inWriteBatch(async () => {
          m.recordSample({ nodeId: nodeId(0), ts: Date.now(), peers: 1, bytesIn: 1, bytesOut: 1, earningsUdvpn: 0, reachable: true });
        });
        pauses.push(Math.round(performance.now() - t));
        // The app's passes are a minute apart (metrics.ts TRIM_AGAIN_MS): time for the checkpoint thread to copy the log.
        // Back to back, the log passed the main connection's 64 MB backstop every third pass (Linux year x 100: 1.1-1.3 s).
        await checkpointSettled();
        // Caught up: at most each node's kept revenue row is older than 32 days.
        let old = 0;
        for (let i = 0; i < NODES; i++) old += oldRows.get(nodeId(i), Date.now() - 32 * DAY) as number;
        if (old <= NODES) break;
      }
    } finally {
      vi.useRealTimers();
    }
    console.log(`[db-growth] catch-up trim: ${pauses.length} passes, longest ${Math.max(...pauses)} ms (${pauses.join(', ')}); log MB before each ${walBefore.join(', ')}; statistics for ${stats().join(', ')}`);
    // Where a slow pass goes: the same passes again with the checkpoint taken out and timed apart. Report only.
    {
      const more = db.prepare('SELECT COUNT(*) FROM node_samples').pluck().get() as number;
      const autoBefore = db.pragma('wal_autocheckpoint', { simple: true }) as number;
      db.pragma('wal_autocheckpoint = 0');
      const work: number[] = [];
      const flush: number[] = [];
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        // Re-seed a week of old rows on every node so the passes have the same work as above.
        const add = db.prepare('INSERT OR IGNORE INTO node_samples (node_id, ts, peers, bytes_in, bytes_out, earnings_udvpn, reachable) VALUES (?, ?, 0, 0, 0, 0, 1)');
        db.transaction(() => {
          for (let i = 0; i < NODES; i++) for (let t = Date.now() - 40 * DAY; t < Date.now() - 33 * DAY; t += MIN) add.run(nodeId(i), t);
        })();
        db.pragma('wal_checkpoint(TRUNCATE)');
        for (let pass = 0; pass < 20; pass++) {
          // The first a day on (the daily trim), the rest a minute apart (still behind).
          vi.setSystemTime(Date.now() + (pass ? 61_000 : 2 * DAY));
          let t = performance.now();
          await inWriteBatch(async () => {
            m.recordSample({ nodeId: nodeId(0), ts: Date.now(), peers: 1, bytesIn: 1, bytesOut: 1, earningsUdvpn: 0, reachable: true });
          });
          work.push(Math.round(performance.now() - t));
          t = performance.now();
          db.pragma('wal_checkpoint(PASSIVE)');
          flush.push(Math.round(performance.now() - t));
        }
      } finally {
        vi.useRealTimers();
        db.pragma(`wal_autocheckpoint = ${autoBefore}`);
      }
      console.log(`[db-growth] catch-up trim without its checkpoint (${more} rows): passes ${work.join(', ')} ms; each checkpoint alone ${flush.join(', ')} ms`);
    }
    expect(stats()).toEqual(expect.arrayContaining(['node_samples', 'use_sessions', 'earn_slots']));
    // A pass stops after 200 ms (metrics.ts TRIM_PASS_MS); the rest is one node's day and the odd checkpoint.
    expect(Math.max(...pauses)).toBeLessThan(1_000 * SLOW);
    // The plans of each minute stay on their indexes with the statistics (checked again by the test above on reopen).
    m.closeMetrics();
    db = m.getDB()!;
    expect(stats().length).toBeGreaterThan(2);
  }, 300_000);

  it('opens a database of rc1 (with its second sample index) in under 5 s, and the drop leaves no lasting cost (data efficiency pass 3)', async () => {
    const m = await import('../../src/main/services/metrics');
    const file = path.join(process.env['SENTINEL_TEST_USERDATA']!, 'metrics', 'metrics.sqlite');
    m.closeMetrics();
    const Database = require('better-sqlite3');
    const old = new Database(file);
    // rc1's schema: the only difference to main is this index (dropped on open since 10909bf).
    old.exec('CREATE INDEX IF NOT EXISTS idx_samples_node_ts ON node_samples(node_id, ts DESC)');
    old.close();
    const began = performance.now();
    const db = m.getDB()!;
    const ms = performance.now() - began;
    const pragma = (p: string): number => Number(Object.values(db.prepare(`PRAGMA ${p}`).get() as object)[0]);
    const freeMb = (pragma('freelist_count') * pragma('page_size')) / 1_048_576;
    const wal = (await fs.stat(`${file}-wal`).catch(() => ({ size: 0 }))).size / 1_048_576;
    console.log(`[db-growth] rc1 database opened by main in ${Math.round(ms)} ms; free pages ${freeMb.toFixed(1)} MB after the drop, WAL ${wal.toFixed(1)} MB`);
    expect(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'idx_samples_node_ts'").get()).toBeUndefined();
    expect(ms).toBeLessThan(5_000 * SLOW);
    expect(wal).toBeLessThan(8);
  }, 300_000);

  // ─── Every read of every screen, CLI and export at this size (DB4, DB5, DB9) ───
  it('every screen, CLI read and export: each statement found by index, timed, and the memory it takes (data efficiency pass 3)', async () => {
    const u = await import('../../src/main/services/usage');
    const e = await import('../../src/main/services/earnings');
    const m = await import('../../src/main/services/metrics');
    const { readReportHistory } = await import('../../src/main/services/report-history');
    const db = m.getDB()!;
    const Database = require('better-sqlite3');
    const prepare = Database.prototype.prepare;
    const asked = new Map<string, string>();
    let reading = '';
    Database.prototype.prepare = function (sql: string, ...rest: unknown[]) {
      const text = String(sql).replace(/\s+/g, ' ').trim();
      if (!asked.has(text)) asked.set(text, reading);
      return prepare.call(this, sql, ...rest);
    };
    const rssBefore = process.memoryUsage().rss;
    const times: string[] = [];
    const slow: string[] = [];
    const time = async (what: string, run: () => unknown, budgetMs = 1_000): Promise<void> => {
      reading = what;
      const t0 = performance.now();
      await run();
      const ms = performance.now() - t0;
      times.push(`${what} ${ms.toFixed(0)}`);
      if (ms > budgetMs * SLOW * SCALE) slow.push(`${what} ${ms.toFixed(0)} ms`);
    };
    try {
      for (const range of ['24h', '7d', '30d', '90d', 'all'] as const) {
        await time(`earnings ${range}`, () => e.earningsSummary({ range }, NOW));
        await time(`earnings by node ${range}`, () => e.earningsByNode(range, NOW));
        await time(`payouts ${range}`, () => e.payoutList(range, NOW));
        await time(`earnings csv ${range}`, () => e.earningsCsv(range, NOW), 3_000);
        await time(`usage csv ${range}`, () => u.usageCsv({ range, filter: {} }, NOW), 3_000);
        await time(`sessions csv ${range}`, () => u.usageSessionsCsv({ range, filter: {} }, NOW), 5_000);
        await time(`users csv ${range}`, () => u.usageUsersCsv({ range, filter: {} }, NOW), 5_000);
        for (const interval of ['hour', 'day', 'week', 'month'] as const) {
          if (interval === 'hour' && range !== '24h' && range !== '7d') continue;
          for (const report of ['usage', 'earnings'] as const) await time(`history ${report} ${range} ${interval}`, () => readReportHistory({ report, range, interval }, NOW), 3_000);
        }
      }
      // DB4c: an export to a file holds about a chunk, not the whole history; the same bytes as the text.
      {
        const out = path.join(tmp, 'sessions.csv');
        const fd = require('node:fs').openSync(out, 'w');
        const heap0 = process.memoryUsage().heapUsed;
        let heapMax = heap0;
        await time('sessions csv all, to a file', () => u.usageSessionsCsv({ range: 'all', filter: {} }, NOW, {}, (chunk: string) => {
          require('node:fs').writeSync(fd, chunk);
          heapMax = Math.max(heapMax, process.memoryUsage().heapUsed);
        }), 5_000);
        require('node:fs').closeSync(fd);
        const grew = (heapMax - heap0) / 1_048_576;
        const text = u.usageSessionsCsv({ range: 'all', filter: {} }, NOW);
        const file = require('node:fs').readFileSync(out, 'utf8');
        console.log(`[db-growth] sessions export to a file: heap +${grew.toFixed(0)} MB while writing ${(file.length / 1_048_576).toFixed(0)} MB`);
        expect(file === text).toBe(true);
        expect(grew).toBeLessThan(Math.max(64, file.length / 1_048_576 / 4));
      }
      await time('earnings months', () => e.earningsMonths());
      await time('months csv', () => e.monthsCsv());
      await time('usage months csv', () => u.usageMonthsCsv());
      await time('node page earnings 30d', () => e.earningsSummary({ range: '30d', nodeId: nodeId(5) }, NOW));
      await time('node page usage all', () => u.usageSummary({ range: 'all', split: 'payment', measure: 'data', filter: { nodeId: [nodeId(5)] } }, NOW));
      for (const w of ['1h', '24h', '7d', '30d'] as const) await time(`node history ${w}`, () => m.history(nodeId(5), w, NOW));
      await time('served by day', () => u.servedByDay());
      await time('days rebuilt (time zone change)', () => e.rebuildEarningsDays(), 10_000);
      // Last: a node with all its history is removed (samples dropped, ledger marked).
      await time('remove a node', () => (m.purgeNode(nodeId(NODES - 1)), e.markRemoved(nodeId(NODES - 1), NOW)), 2_000);
    } finally {
      Database.prototype.prepare = prepare;
    }
    const rssAfter = process.memoryUsage().rss;
    const scans: string[] = [];
    const sorts: string[] = [];
    let explained = 0;
    for (const [sql, by] of asked) {
      if (!/^(SELECT|UPDATE|DELETE|INSERT[\s\S]*SELECT|WITH)/i.test(sql) || !GROWING.test(sql)) continue;
      let plan: Array<{ detail: string }> | undefined;
      for (let n = 0; n <= 32 && !plan; n++) {
        try {
          plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...new Array(n).fill(null)) as Array<{ detail: string }>;
        } catch (err) {
          if (!/parameter|bind|Too (few|many)|named|no such table/i.test((err as Error).message)) throw err;
        }
      }
      if (!plan) continue;
      explained += 1;
      for (const p of plan) {
        if (/^SCAN /.test(p.detail) && GROWING.test(p.detail)) scans.push(`[${by}] ${p.detail} <- ${sql.slice(0, 140)}`);
        if (/TEMP B-TREE/.test(p.detail)) sorts.push(`[${by}] ${p.detail} <- ${sql.slice(0, 100)}`);
      }
    }
    const pragma = (k: string): unknown => Object.values(db.prepare(`PRAGMA ${k}`).get() as object)[0];
    console.log(`[db-growth] ${NODES} nodes, ${DAYS} days: ${times.join(' | ')}`);
    console.log(`[db-growth] ${asked.size} statements, ${explained} on growing tables explained; RSS ${(rssBefore / 1_048_576).toFixed(0)} -> ${(rssAfter / 1_048_576).toFixed(0)} MB (mmap_size ${pragma('mmap_size')}, cache_size ${pragma('cache_size')})`);
    console.log(`[db-growth] full reads of a growing table:\n  ${scans.join('\n  ') || 'none'}`);
    console.log(`[db-growth] sorts outside an index:\n  ${sorts.join('\n  ') || 'none'}`);
    expect(explained).toBeGreaterThan(10);
    // No memory map (DB9): a mapped file grew the app's memory with the database and made no read faster.
    expect(pragma('mmap_size')).toBe(0);
    expect(slow).toEqual([]);
    expect(scans.filter((x) => !SCAN_ALLOWED.some((a) => a.test(x)))).toEqual([]);
  }, 1_800_000);
});

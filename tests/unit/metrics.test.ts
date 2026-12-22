import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';

/**
 * `better-sqlite3` is a native addon. Since version 13 it is N-API: one ready file per system runs in
 * plain Node.js and in Electron. Where it cannot load, the metrics store degrades to a no-op
 * (see metrics.ts getDB() catch), so these assertions can't run.
 *
 * Rather than silently pass against a disabled store (which would hide real
 * regressions) we probe the binding once and skip the suite WITH A REASON
 * when it can't load under the current runtime.
 */
function sqliteLoadsUnderRunner(): { ok: boolean; reason?: string } {
  try {
    const require = createRequire(import.meta.url);
    const Database = require('better-sqlite3');
    // require() returns the JS wrapper without dlopen'ing the addon — force
    // the native bindings to load by actually opening an in-memory DB.
    new Database(':memory:').close();
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: (err as Error).message.split('\n')[0] };
  }
}

const sqlite = sqliteLoadsUnderRunner();
if (!sqlite.ok) {
  // Surfaced in the vitest run so the skip is never silent.
  console.warn(
    `[metrics.test] SKIPPING — better-sqlite3 native binding unavailable under this runtime. ` +
      `Reason: ${sqlite.reason}`,
  );
}

const describeMaybe = sqlite.ok ? describe : describe.skip;

// `electron` is a native module we don't have in test — stub it.
vi.mock('electron', () => ({
  app: {
    getPath: () => {
      // Each test case gets its own temp dir via beforeEach(), but electron
      // itself calls through getPath('userData'); we keep a single dir.
      const dir = process.env['SENTINEL_TEST_USERDATA'];
      if (!dir) throw new Error('SENTINEL_TEST_USERDATA not set');
      return dir;
    },
  },
}));

let tmp: string;

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'sentinel-metrics-'));
  process.env['SENTINEL_TEST_USERDATA'] = tmp;
  // Force fresh DB instance per test — reset module cache.
  vi.resetModules();
});

afterEach(async () => {
  (await import('../../src/main/services/metrics')).closeMetrics();
  await fs.rm(tmp, { recursive: true, force: true });
  delete process.env['SENTINEL_TEST_USERDATA'];
});

describeMaybe('metrics store', () => {
  it('records and queries samples for a node within the window', async () => {
    const { recordSample, history } = await import('../../src/main/services/metrics');
    const now = Date.now();
    recordSample({
      nodeId: 'n1',
      ts: now - 10_000,
      peers: 4,
      bytesIn: 1000,
      bytesOut: 2000,
      earningsUdvpn: 123,
      chainHeight: 100,
      reachable: true,
    });
    recordSample({
      nodeId: 'n1',
      ts: now,
      peers: 5,
      bytesIn: 1500,
      bytesOut: 3000,
      earningsUdvpn: 200,
      chainHeight: 101,
      reachable: true,
    });
    const rows = history('n1', '1h');
    expect(rows.length).toBe(2);
    expect(rows[0].peers).toBe(4);
    expect(rows[1].peers).toBe(5);
  });

  it('purges samples when a node is removed', async () => {
    const { recordSample, history, purgeNode } = await import('../../src/main/services/metrics');
    recordSample({
      nodeId: 'n2',
      ts: Date.now(),
      peers: 1,
      bytesIn: 0,
      bytesOut: 0,
      earningsUdvpn: 0,
      reachable: true,
    });
    expect(history('n2', '1h').length).toBe(1);
    purgeNode('n2');
    expect(history('n2', '1h').length).toBe(0);
  });

  it('removes a node with 30 days of samples in passes of a day: the first takes its recent samples off at once (data efficiency pass 3, DB4)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { getDB, history, purgeNode } = await import('../../src/main/services/metrics');
      const db = getDB()!;
      const add = db.prepare('INSERT INTO node_samples (node_id, ts, peers, bytes_in, bytes_out, earnings_udvpn, reachable) VALUES (?, ?, 0, 0, 0, 0, 1)');
      const now = Date.now();
      db.transaction(() => {
        for (let t = now - 30 * 86_400_000; t <= now; t += 600_000) add.run('n9', t);
      })();
      const left = (): number => (db.prepare("SELECT COUNT(*) FROM node_samples WHERE node_id = 'n9'").pluck().get() as number);
      const all = left();
      let most = 0;
      const del = db.prepare('SELECT 1').constructor.prototype;
      const run = del.run;
      del.run = function (this: { source: string }, ...args: unknown[]) {
        const before = /^DELETE FROM node_samples/.test(this.source) ? left() : -1;
        const out = run.apply(this, args);
        if (before >= 0) most = Math.max(most, before - left());
        return out;
      };
      try {
        purgeNode('n9');
        expect(history('n9', '24h')).toEqual([]);
        await vi.runAllTimersAsync();
      } finally {
        del.run = run;
      }
      expect(left()).toBe(0);
      // A day of 10-minute samples is 144 rows: no single delete takes the whole history.
      expect(most).toBeLessThanOrEqual(145);
      expect(all).toBeGreaterThan(4_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it('filters out samples older than the window', async () => {
    const { recordSample, history } = await import('../../src/main/services/metrics');
    const old = Date.now() - 2 * 60 * 60 * 1000;
    recordSample({
      nodeId: 'n3',
      ts: old,
      peers: 9,
      bytesIn: 0,
      bytesOut: 0,
      earningsUdvpn: 0,
      reachable: true,
    });
    expect(history('n3', '1h').length).toBe(0);
    expect(history('n3', '24h').length).toBe(1);
  });

  // One row per node per minute, read back at most 30 days (the longest chart window): without a trim the table
  // grows about 50 MB per node per year of rows nothing reads (data efficiency pass 3).
  it('keeps 32 days of samples, plus each node\'s last revenue reading, once the earnings import has run', async () => {
    const { recordSample, getDB } = await import('../../src/main/services/metrics');
    const day = 86_400_000;
    const now = Date.now();
    const at = (nodeId: string, ts: number, earningsUdvpn: number) =>
      recordSample({ nodeId, ts, peers: 0, bytesIn: 0, bytesOut: 0, earningsUdvpn, reachable: true });
    const rows = () => (getDB()!.prepare('SELECT node_id n, ts, earnings_udvpn e FROM node_samples ORDER BY n, ts').all() as Array<{ n: string; ts: number; e: number }>)
      .map((r) => `${r.n}:${Math.round((now - r.ts) / day)}d:${r.e}`);
    // The import of old samples into the ledger (earnings.ts) has not run yet: nothing may go.
    at('a', now - 60 * day, 0);
    at('a', now - 50 * day, 500);
    at('a', now - 40 * day, 0);
    at('b', now - 45 * day, 0);
    at('a', now - 1 * day, 0);
    expect(rows()).toHaveLength(5);
    // The import has run: older than 32 days goes, but 'a' keeps its last reading with revenue (lastRevenue).
    getDB()!.exec("CREATE TABLE IF NOT EXISTS earn_meta (key TEXT PRIMARY KEY, value TEXT); INSERT OR REPLACE INTO earn_meta VALUES ('samples_imported', '1')");
    const { closeMetrics } = await import('../../src/main/services/metrics');
    closeMetrics();
    vi.resetModules();
    const again = await import('../../src/main/services/metrics');
    // A pass deletes at most a day of each node's oldest samples and, while more is left, runs again a minute later:
    // a week's catch-up was one pause of seconds on the main process (db-growth.test.ts, data efficiency pass 3).
    const Database = require('better-sqlite3');
    const prepare = Database.prototype.prepare;
    let passes = 0;
    Database.prototype.prepare = function (sql: string, ...rest: unknown[]) {
      if (/SELECT MIN\(ts\) FROM node_samples WHERE node_id = \? AND ts != \?/.test(sql)) passes++;
      return prepare.call(this, sql, ...rest);
    };
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      for (let minute = 0; minute < 10; minute++) {
        vi.setSystemTime(now + minute * 61_000);
        again.recordSample({ nodeId: 'a', ts: now, peers: 0, bytesIn: 0, bytesOut: 0, earningsUdvpn: 0, reachable: true });
      }
    } finally {
      vi.useRealTimers();
      Database.prototype.prepare = prepare;
    }
    expect((again.getDB()!.prepare('SELECT node_id n, ts, earnings_udvpn e FROM node_samples ORDER BY n, ts').all() as Array<{ n: string; ts: number; e: number }>)
      .map((r) => `${r.n}:${Math.round((now - r.ts) / day)}d:${r.e}`)).toEqual(['a:50d:500', 'a:1d:0', 'a:0d:0']);
    // Caught up after a few passes; the kept revenue row (older than 32 days) does not make it run every minute.
    expect(passes).toBeGreaterThan(1);
    expect(passes).toBeLessThan(6);
  });
});

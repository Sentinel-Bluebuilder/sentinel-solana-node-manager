// ─── A full disk under the per-minute writers (data efficiency pass 3, DB10) ───
// Correctness of faults is the bug-hunt's (metrics-damaged.test.ts and others). This checks the cost side: while the
// disk stays full, every status round fails to save, and that must not turn into a flood of log lines (each one a write
// to a log file on the same full disk), a retry loop, or rounds that get slower. When space is back, saving resumes.
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
function sqliteLoads(): boolean {
  try {
    const Database = require('better-sqlite3');
    new Database(':memory:').close();
    return true;
  } catch (err) {
    console.warn(`[db-faults.test] SKIPPING: better-sqlite3 cannot load (${(err as Error).message.split('\n')[0]})`);
    return false;
  }
}
const describeMaybe = sqliteLoads() ? describe : describe.skip;

const lines: string[] = [];
const note = (level: string) => (msg: string) => void lines.push(`${level} ${msg}`);
vi.mock('../../src/main/services/logger', () => ({ log: { info: note('info'), warn: note('warn'), error: note('error'), debug: vi.fn() } }));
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
const NODES = 20;
const NOW = new Date(2026, 11, 13, 15, 20).getTime();
const nodeId = (i: number): string => `${String(i).padStart(8, '0')}-0000-4000-8000-0000000000fa`;

describeMaybe('a full disk under the per-minute writers', () => {
  let tmp: string;
  type Mods = {
    m: typeof import('../../src/main/services/metrics');
    e: typeof import('../../src/main/services/earnings');
    u: typeof import('../../src/main/services/usage');
    b: typeof import('../../src/main/services/write-batch');
  };
  let mods: Mods;

  beforeAll(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sentinel-db-faults-'));
    process.env['SENTINEL_TEST_USERDATA'] = tmp;
    vi.resetModules();
    mods = {
      m: await import('../../src/main/services/metrics'),
      e: await import('../../src/main/services/earnings'),
      u: await import('../../src/main/services/usage'),
      b: await import('../../src/main/services/write-batch'),
    };
    mods.e.earningsSummary({ range: '24h' }, NOW);
    mods.u.servedBytes({ start: 0, end: 1 }, 'day');
  });

  afterAll(() => {
    mods.m.closeMetrics();
    fs.rmSync(tmp, { recursive: true, force: true });
    delete process.env['SENTINEL_TEST_USERDATA'];
  });

  /** One status round of every node, as node-manager.ts runs it each minute. */
  const round = async (minute: number): Promise<number> => {
    const { m, e, u, b } = mods;
    const at = NOW + minute * MIN;
    const t0 = performance.now();
    await b.inWriteBatch(async () => {
      for (let i = 0; i < NODES; i++) {
        const id = nodeId(i);
        m.recordSample({ nodeId: id, ts: at, peers: 3, bytesIn: 1e9 + minute, bytesOut: 2e9, earningsUdvpn: 5_000_000 + minute * 1_000, reachable: true });
        e.recordReading({ id, moniker: `n${i}`, name: `n${i}`, country: 'DE', target: 'remote', host: `203.0.113.${i}` } as never, at, 5 + minute / 1_000);
        e.recordTraffic(id, at, 1_000_000);
        u.recordUsage(id, at, u.sessionInputs([{ id: `s-${i}-${minute}`, status: 'active', protocol: 'wireguard', credential: 'channel', basis: 1, user: `u${i}`,
          created_at: Math.floor((at - 10 * MIN) / 1000), updated_at: Math.floor(at / 1000), usage: { rx_bytes: 1_000 * minute, tx_bytes: 500, seconds: 60 * minute } }]));
      }
    });
    return performance.now() - t0;
  };

  it('an hour of a full disk: a handful of log lines, no slower rounds, and saving resumes when space is back', async () => {
    const db = mods.m.getDB()!;
    for (let k = 0; k < 5; k++) await round(k);
    const healthy: number[] = [];
    for (let k = 5; k < 10; k++) healthy.push(await round(k));
    // The disk is full: the file cannot grow by one page.
    const pages = Number(Object.values(db.prepare('PRAGMA page_count').get() as object)[0]);
    db.pragma(`max_page_count = ${pages}`);
    lines.length = 0;
    const full: number[] = [];
    for (let k = 10; k < 70; k++) full.push(await round(k));
    const flood = [...lines];
    const kinds = new Map<string, number>();
    for (const l of flood) kinds.set(l, (kinds.get(l) ?? 0) + 1);
    const mid = (xs: number[]): number => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
    console.log(`[db-faults] an hour of a full disk, ${NODES} nodes: ${flood.length} log lines (${[...kinds].map(([k, n]) => `${n} x ${k}`).join('; ')}); round ${mid(healthy).toFixed(1)} ms healthy, ${mid(full).toFixed(1)} ms full`);
    // Space is back.
    db.pragma('max_page_count = 1073741823');
    const before = (db.prepare('SELECT COUNT(*) c FROM node_samples').get() as { c: number }).c;
    await round(70);
    const after = (db.prepare('SELECT COUNT(*) c FROM node_samples').get() as { c: number }).c;
    expect(after - before).toBe(NODES);
    expect(flood.length).toBeLessThanOrEqual(12);
    expect(mid(full)).toBeLessThan(Math.max(50, mid(healthy) * 3));
  }, 300_000);

  // DB3, for the owner's decision: what a disk flush at every commit costs. Not set, SQLite uses FULL (the app); WAL with
  // NORMAL is SQLite's documented choice (no corruption; a power cut can lose the last commits). Report only.
  it('synchronous FULL against NORMAL: the time of a status round and its commit (report for the owner, DB3)', async () => {
    const db = mods.m.getDB()!;
    const runs: Record<string, number[]> = {};
    for (const mode of ['FULL', 'NORMAL', 'FULL', 'NORMAL']) {
      db.pragma(`synchronous = ${mode}`);
      for (let k = 0; k < 20; k++) (runs[mode] ??= []).push(await round(100 + Object.values(runs).flat().length));
    }
    db.pragma('synchronous = FULL');
    const mid = (xs: number[]): number => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
    const p90 = (xs: number[]): number => [...xs].sort((a, b) => a - b)[Math.floor(xs.length * 0.9)];
    console.log(`[db-faults] synchronous on ${process.platform}, a round of ${NODES} nodes: FULL ${mid(runs.FULL).toFixed(1)} ms (p90 ${p90(runs.FULL).toFixed(1)}), NORMAL ${mid(runs.NORMAL).toFixed(1)} ms (p90 ${p90(runs.NORMAL).toFixed(1)})`);
    expect(runs.FULL.length).toBe(40);
  }, 300_000);
});

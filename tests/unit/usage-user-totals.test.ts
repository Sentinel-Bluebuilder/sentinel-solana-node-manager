// ─── The user totals of the Users list over all of history (usage.ts addUserTotals, data efficiency pass 3, DB4b) ───
// They are kept by triggers on use_sessions. Any change a session can go through must leave them equal to what the
// sessions add up to, and the list read from them must equal the list read from the sessions.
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
    console.warn(`[usage-user-totals.test] SKIPPING: better-sqlite3 cannot load (${(err as Error).message.split('\n')[0]})`);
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
vi.mock('../../src/main/services/store', () => ({ readStore: async () => ({ nodes: [], events: [] }) }));
vi.mock('../../src/main/services/chain-read', () => ({ readProgramParams: async () => ({ feeBps: 200 }) }));

const NOW = new Date(2026, 11, 13, 15, 20).getTime();
const NODES = ['a1000000-0000-4000-8000-000000000000', 'b2000000-0000-4000-8000-000000000000', 'c3000000-0000-4000-8000-000000000000'];
const USERS = ['user-a', 'user-b', 'user-c', 'user-d'];
const PAID = ['gb', 'hour', 'unknown'];
const PROTOCOLS = ['wireguard', 'v2ray', ''];

/** A small repeatable random source, so a failure can be run again. */
function random(seed: number): () => number {
  let x = seed;
  return () => ((x = (x * 1_103_515_245 + 12_345) % 2_147_483_648) / 2_147_483_648);
}

describeMaybe('user totals kept with the sessions', () => {
  let tmp: string;
  let u: typeof import('../../src/main/services/usage');
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let db: any;

  beforeAll(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sentinel-user-totals-'));
    process.env['SENTINEL_TEST_USERDATA'] = tmp;
    vi.resetModules();
    (await import('../../src/main/services/earnings')).earningsSummary({ range: '24h' }, NOW);
    u = await import('../../src/main/services/usage');
    u.servedBytes({ start: 0, end: 1 }, 'day');
    db = (await import('../../src/main/services/metrics')).getDB();
  });

  afterAll(async () => {
    (await import('../../src/main/services/metrics')).closeMetrics();
    fs.rmSync(tmp, { recursive: true, force: true });
    delete process.env['SENTINEL_TEST_USERDATA'];
  });

  const fromSessions = (): unknown[] => db.prepare(`SELECT user, node_id, paid_by, protocol, COUNT(*) sessions, SUM(rx) rx, SUM(tx) tx,
      SUM(time_to - started) seconds, MAX(time_to) last FROM use_sessions WHERE user IS NOT NULL
      GROUP BY user, node_id, paid_by, protocol ORDER BY user, node_id, paid_by, protocol`).all();
  const kept = (): unknown[] => db.prepare('SELECT user, node_id, paid_by, protocol, sessions, rx, tx, seconds, last FROM use_users ORDER BY user, node_id, paid_by, protocol').all();

  it('stay equal to what the sessions add up to through every kind of change (2,000 random changes)', () => {
    const next = random(7);
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)];
    const add = db.prepare(`INSERT INTO use_sessions (node_id, session_id, paid_by, protocol, user, started, time_to, rx, tx, read_at, closed)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0)`);
    const ids: Array<[string, string]> = [];
    const base = Math.floor(NOW / 1000) - 10 * 86_400;
    for (let k = 0; k < 2_000; k++) {
      const r = next();
      if (r < 0.3 || ids.length < 5) {
        const id: [string, string] = [pick(NODES), `s${k}`];
        const started = base + Math.floor(next() * 9 * 86_400);
        add.run(id[0], id[1], pick(PAID), pick(PROTOCOLS), next() < 0.2 ? null : pick(USERS), started, started + Math.floor(next() * 3_600), Math.floor(next() * 1e6), Math.floor(next() * 1e6));
        ids.push(id);
        continue;
      }
      const [node, session] = pick(ids);
      // As the ledger changes a session: its user named later, its payment and protocol found out, its end and bytes
      // moving on (and back, after a clock set back), and its user changed.
      const change = pick([
        'UPDATE use_sessions SET user = ? WHERE node_id = ? AND session_id = ? AND user IS NULL',
        'UPDATE use_sessions SET user = ? WHERE node_id = ? AND session_id = ?',
        'UPDATE use_sessions SET paid_by = ? WHERE node_id = ? AND session_id = ?',
        'UPDATE use_sessions SET protocol = ? WHERE node_id = ? AND session_id = ?',
        'UPDATE use_sessions SET time_to = time_to + ?, rx = rx + 1000, tx = tx + 10 WHERE node_id = ? AND session_id = ?',
        'UPDATE use_sessions SET time_to = MAX(started, time_to - ?) WHERE node_id = ? AND session_id = ?',
        'UPDATE use_sessions SET read_at = ? WHERE node_id = ? AND session_id = ?',
      ]);
      const value = change.includes('user') ? pick(USERS) : change.includes('paid_by') ? pick(PAID) : change.includes('protocol') ? pick(PROTOCOLS) : Math.floor(next() * 600);
      db.prepare(change).run(value, node, session);
      if (k % 250 === 0) expect(kept()).toEqual(fromSessions());
    }
    expect(kept()).toEqual(fromSessions());
    expect((kept() as unknown[]).length).toBeGreaterThan(20);
  });

  it('the list over all of history reads the same as the list read from the sessions, for each sort and filter', async () => {
    // Every session above lies within the last 10 days: '30d' reads the sessions, 'all' the totals.
    const { USER_SORTS } = await import('../../src/shared/usage');
    const filters = [{}, { paidBy: ['gb'] }, { protocol: ['v2ray'] }, { nodeId: [NODES[1]] }, { paidBy: ['unknown', 'hour'], nodeId: [NODES[0], NODES[2]] }];
    for (const filter of filters) {
      for (const sort of USER_SORTS) {
        for (const up of [false, true]) {
          const page = { limit: 3, offset: 1, sort, up };
          const all = u.usageUsers({ range: 'all', filter: filter as never }, page, NOW);
          const recent = u.usageUsers({ range: '30d', filter: filter as never }, page, NOW);
          expect({ filter, sort, up, all }).toEqual({ filter, sort, up, all: recent });
        }
      }
      const search = { limit: 10, offset: 0, search: 'user-b' };
      expect(u.usageUsers({ range: 'all', filter: filter as never }, search, NOW)).toEqual(u.usageUsers({ range: '30d', filter: filter as never }, search, NOW));
    }
  });
});

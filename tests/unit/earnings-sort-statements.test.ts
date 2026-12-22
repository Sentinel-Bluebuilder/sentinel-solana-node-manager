import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import { SLOT_MS } from '../../src/shared/earned';

// Sorting a node's earnings by payment type wrote one day row per quarter hour and compiled the
// statement again for each one: the simulation's 128-node seed spent ~8 s of its first open on an
// Intel Mac in `prepare` alone. The statement is compiled once per sort and once per rebuild.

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
if (broken) console.warn(`[earnings-sort-statements.test] SKIPPING: better-sqlite3 cannot load (${broken})`);
const describeMaybe = broken ? describe.skip : describe;

vi.mock('electron', () => ({ app: { getPath: () => process.env['SENTINEL_TEST_USERDATA']! } }));
vi.mock('../../src/main/services/store', () => ({ readStore: async () => ({ nodes: [], events: [] }) }));
vi.mock('../../src/main/services/chain-read', () => ({ readProgramParams: async () => ({ feeBps: 200 }) }));

let tmp: string;
beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'sentinel-sort-statements-'));
  process.env['SENTINEL_TEST_USERDATA'] = tmp;
  vi.resetModules();
});
afterEach(async () => {
  (await import('../../src/main/services/metrics')).closeMetrics();
  await fs.rm(tmp, { recursive: true, force: true });
});

const NODE = 'sort-node';
const START = new Date(2026, 11, 1).getTime();
const SLOTS = 96 * 4; // four days of quarter hours

describeMaybe('earnings sorted by payment type', () => {
  it('compiles the sorted-day statement once per sort and per rebuild, not per quarter hour', async () => {
    const e = await import('../../src/main/services/earnings');
    const { getDB } = await import('../../src/main/services/metrics');
    e.sortEarnings(NODE);
    const handle = getDB()!;
    const slot = handle.prepare('INSERT INTO earn_slots (node_id, slot_ts, earned) VALUES (?, ?, ?)');
    const receipt = handle.prepare(
      'INSERT INTO earn_payments (node_id, signature, idx, ts, type, position, paid, fee, net, cumulative) VALUES (?, ?, 0, ?, ?, ?, ?, ?, ?, ?)',
    );
    handle.transaction(() => {
      for (let i = 0; i < SLOTS; i++) {
        const at = START + i * SLOT_MS;
        const type = i % 2 ? 'p2p' : 'subscription';
        slot.run(NODE, at, 98);
        receipt.run(NODE, 'sig' + i, at, type, 'pos' + (i % 2), 100, 2, 98, 100 * (i + 1));
      }
    })();
    const compiled: string[] = [];
    const prepare = handle.prepare.bind(handle);
    vi.spyOn(handle, 'prepare').mockImplementation(((source: string) => {
      compiled.push(source);
      return prepare(source);
    }) as typeof handle.prepare);
    const upserts = (): number => compiled.filter((s) => /INSERT INTO earn_sorted_days/.test(s)).length;

    e.sortEarnings(NODE);
    const days = handle.prepare('SELECT COUNT(*) n, SUM(p2p + subscription) total FROM earn_sorted_days WHERE node_id = ?').get(NODE) as { n: number; total: number };
    expect(days.n).toBeGreaterThanOrEqual(4);
    expect(days.total).toBe(98 * SLOTS);
    expect(upserts()).toBe(1);

    compiled.length = 0;
    e.rebuildEarningsDays();
    const rebuilt = handle.prepare('SELECT COUNT(*) n, SUM(p2p + subscription) total FROM earn_sorted_days WHERE node_id = ?').get(NODE) as { n: number; total: number };
    expect(rebuilt).toEqual(days);
    expect(upserts()).toBe(1);
  });
});

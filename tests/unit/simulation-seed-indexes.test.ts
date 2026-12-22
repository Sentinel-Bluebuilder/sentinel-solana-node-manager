import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';

// The simulation seed drops the lookup indexes while it files its sample ledger and builds them again at the
// end (80 s -> 35 s on an Intel Mac). The ledger it leaves must have every index an app-made ledger has.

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
if (broken) console.warn(`[simulation-seed-indexes.test] SKIPPING: better-sqlite3 cannot load (${broken})`);
const describeMaybe = broken ? describe.skip : describe;

vi.mock('electron', () => ({ app: { getPath: () => process.env['SENTINEL_TEST_USERDATA']!, isPackaged: false, getVersion: () => '0.0.0' } }));
const store: Record<string, unknown> = { nodes: [], events: [] };
vi.mock('../../src/main/services/store', () => ({
  readStore: async () => store,
  writeStore: async (next: Record<string, unknown>) => { Object.assign(store, next); },
}));
vi.mock('../../src/main/services/chain-read', () => ({ readProgramParams: async () => ({ feeBps: 200 }) }));

const dirs: string[] = [];
beforeEach(async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sentinel-seed-indexes-'));
  dirs.push(dir);
  process.env['SENTINEL_TEST_USERDATA'] = dir;
  for (const key of Object.keys(store)) delete store[key];
  Object.assign(store, { nodes: [], events: [] });
  vi.resetModules();
});
afterEach(async () => {
  (await import('../../src/main/services/metrics')).closeMetrics();
  for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

type Index = { name: string; tbl: string; sql: string };
const indexes = async (): Promise<Index[]> => {
  const handle = (await import('../../src/main/services/metrics')).getDB()!;
  return handle.prepare("SELECT name, tbl_name tbl, sql FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL ORDER BY name").all() as Index[];
};

describeMaybe('simulation seed', () => {
  let appMade: Index[] = [];
  let appCache: unknown;

  it('an app-made ledger has lookup indexes to compare with', async () => {
    const earnings = await import('../../src/main/services/earnings');
    const usage = await import('../../src/main/services/usage');
    const { subscriptionsView } = await import('../../src/main/services/subscriptions');
    earnings.earningsDb();
    await earnings.prepareEarnings();
    await usage.prepareUsage();
    subscriptionsView([], Date.now());
    appMade = await indexes();
    appCache = (await import('../../src/main/services/metrics')).getDB()!.pragma('cache_size', { simple: true });
    expect(appMade.map((i) => i.name)).toEqual(expect.arrayContaining(['idx_use_sessions_user', 'idx_use_sessions_open']));
  });

  it('leaves every lookup index and the normal cache size after filing its ledger', async () => {
    const { seed } = await import('../../tools/report-simulation/seed');
    const { db } = await seed('tiny');
    expect(await indexes()).toEqual(appMade);
    expect(db.pragma('cache_size', { simple: true })).toBe(appCache);
    expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
    expect(db.prepare('SELECT COUNT(*) FROM use_sessions').pluck().get()).toBeGreaterThan(0);
  });
});

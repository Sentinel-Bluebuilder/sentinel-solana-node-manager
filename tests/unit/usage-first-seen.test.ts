import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import type Database from 'better-sqlite3';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import type { UsageSessionInput } from '../../src/main/services/usage';

/**
 * The first session of every user is kept in memory and added to at each write (usage.ts, firstSeen).
 * After any sequence of readings it must say the same as the file: compared here with a query that
 * knows nothing of the kept map. "New" against "returning" on the Usage page comes from it.
 */

// Skipped (loudly) when better-sqlite3 was built for Electron and not for the test runner, as in earnings-ledger.test.ts.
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
if (broken) console.warn(`[usage-first-seen.test] SKIPPING: better-sqlite3 cannot load (${broken})`);
const describeMaybe = broken ? describe.skip : describe;

vi.mock('electron', () => ({ app: { getPath: () => process.env['SENTINEL_TEST_USERDATA'] } }));
const store = { nodes: [] as unknown[], events: [] as unknown[] };
vi.mock('../../src/main/services/store', () => ({ readStore: async () => store }));
vi.mock('../../src/main/services/chain-read', () => ({ readProgramParams: async () => ({ feeBps: 200 }) }));

const DAY = 86_400;
const NOW = new Date(2026, 11, 13, 15, 20).getTime();
const S = Math.floor(NOW / 1000);
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const session = (over: Partial<UsageSessionInput>): UsageSessionInput => ({
  id: 's', paidBy: 'gb', protocol: 'wireguard', startedAt: S - 3600, updatedAt: S, closed: false, rx: 1, tx: 1, seconds: 60, ...over,
});

let tmp: string;
const metrics = () => import('../../src/main/services/metrics');
const load = async () => {
  const u = await import('../../src/main/services/usage');
  await u.prepareUsage();
  // Nothing here is about power loss. On the Windows runner each close checkpoints the WAL with an fsync of
  // ~200 ms, and the ~100 restarts of the random series took 24 of its 42 s; without fsync it runs in 13 s.
  // The writes, the checkpoint on close and the file read afterwards are unchanged.
  (await metrics()).getDB()?.pragma('synchronous = OFF');
  return u;
};
type Usage = Awaited<ReturnType<typeof load>>;
const database = async (): Promise<Database.Database> => {
  const handle = (await metrics()).getDB();
  if (!handle) throw new Error('the test database did not open');
  return handle;
};
const restart = async (): Promise<Usage> => {
  (await metrics()).closeMetrics();
  vi.resetModules();
  return load();
};

// Opening and removing the ledger took over 10 s (vitest's hook default) on a busy Windows runner (run 50750084206).
// Nothing here measures speed.
const HOOK_LIMIT = 60_000;
beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'sentinel-first-'));
  process.env['SENTINEL_TEST_USERDATA'] = tmp;
  store.nodes = [A, B].map((id) => ({ id, moniker: id[0], name: id[0], country: 'FR', target: 'remote', host: `h${id[0]}` }));
  vi.resetModules();
}, HOOK_LIMIT);
afterEach(async () => {
  (await metrics()).closeMetrics();
  await fs.rm(tmp, { recursive: true, force: true });
}, HOOK_LIMIT);

/** What the app says, which goes through the kept map. */
function kept(u: Usage): { first: Record<string, number>; fresh: number; returning: number } {
  const list = u.usageUsers({ range: 'all', filter: {} }, { limit: 1000, offset: 0 }, NOW + 1).rows;
  const p = u.usageSummary({ range: '7d', split: 'none', measure: 'data', filter: {} }, NOW + 1).people;
  return { first: Object.fromEntries(list.map((r) => [r.user, r.firstAt / 1000]).sort()), fresh: p.fresh, returning: p.returning };
}
/** The same from the file alone. */
async function onFile(): Promise<ReturnType<typeof kept>> {
  const rows = (await database()).prepare('SELECT user u, started s, time_to e FROM use_sessions WHERE user IS NOT NULL').all() as Array<{ u: string; s: number; e: number }>;
  const first: Record<string, number> = {};
  for (const r of rows) first[r.u] = Math.min(first[r.u] ?? Infinity, r.s);
  const from = Math.ceil((S - 7 * DAY) / 900) * 900;
  const inWeek = [...new Set(rows.filter((r) => r.s >= from || r.e > from).map((r) => r.u))];
  const fresh = inWeek.filter((u) => first[u]! >= from).length;
  return { first: Object.fromEntries(Object.entries(first).sort()), fresh, returning: inWeek.length - fresh };
}

describeMaybe('the kept first session of every user', () => {
  // A fixed series per seed, so a failure can be run again.
  const random = (seed: number) => () => {
    seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
    return seed / 2_147_483_648;
  };

  it.each(Array.from({ length: 25 }, (_, i) => i + 1))('equals the file after every step of a random series (%i)', async (seed) => {
    const next = random(seed * 7919);
    const pick = (n: number): number => Math.floor(next() * n);
    let u = await load();
    const made: Record<string, UsageSessionInput[]> = { [A]: [], [B]: [] };
    const log: string[] = [];
    let at = NOW - 3_600_000;
    for (let step = 0; step < 40; step++) {
      const node = next() < 0.5 ? A : B;
      at += 60_000;
      const what = pick(10);
      if (what < 5) {
        // New sessions, old ones again. The two nodes share six wallets, and some sessions come without a name.
        for (let i = pick(4); i >= 0; i--) {
          const startedAt = S - pick(60 * DAY);
          const n = made[node]!.length;
          made[node]!.push(session({ id: `${n}`, channel: `${node[0]}-ch${n}`, user: next() < 0.6 ? `w${pick(6)}` : undefined, startedAt, updatedAt: Math.min(S, startedAt + 600), closed: next() < 0.7 }));
        }
        log.push(`read ${node[0]}: ${u.recordUsage(node, at, made[node]!)}`);
      } else if (what < 7) {
        // The names arrive later, from the node's positions.
        const rows = made[node]!.filter((s) => !s.user && next() < 0.7).map((s) => ({ address: s.channel, owner: `w${pick(8)}`, kind: 'channel', status: 'open' }));
        u.recordUsers(node, rows);
        log.push(`names ${node[0]}: ${rows.length}`);
      } else if (what < 9) {
        // The disk is full somewhere in the middle of a write: nothing of it may be kept.
        const db = await database();
        const table = ['use_sessions', 'use_state', 'use_slots'][pick(3)]!;
        const extra = session({ id: `lost${step}`, user: `w${pick(8)}`, startedAt: S - 59 * DAY - pick(DAY), updatedAt: S - 58 * DAY, closed: true });
        db.exec(`CREATE TRIGGER full BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'disk full'); END;`);
        const saved = u.recordUsage(node, at, [...made[node]!, extra]);
        db.exec('DROP TRIGGER full');
        expect(saved).toBe(false);
        log.push(`failed write on ${table}`);
      } else {
        u = await restart();
        log.push('app started again');
      }
      // Not read after every step: a map that is not there yet must also come out right.
      if (next() < 0.6) expect(kept(u), `seed ${seed}, after: ${log.join('; ')}`).toEqual(await onFile());
    }
    expect(kept(u), `seed ${seed}, at the end`).toEqual(await onFile());
    expect(Object.keys((await onFile()).first).length, 'the series had users at all').toBeGreaterThan(3);
  }, 60_000);

  it('a wallet first seen on one node is returning on the other, whichever is read first', async () => {
    const u = await load();
    u.recordUsage(A, NOW, [session({ id: '1', user: 'w', startedAt: S - DAY })]);
    expect(kept(u)).toMatchObject({ fresh: 1, returning: 0 });
    u.recordUsage(B, NOW, [session({ id: '1', user: 'w', startedAt: S - 40 * DAY, updatedAt: S - 39 * DAY, closed: true })]);
    expect(kept(u)).toMatchObject({ first: { w: S - 40 * DAY }, fresh: 0, returning: 1 });
  });

  it('a late name moves the first session of that wallet back', async () => {
    const u = await load();
    u.recordUsage(A, NOW, [session({ id: '1', user: 'w', startedAt: S - DAY }), session({ id: '2', channel: 'ch', startedAt: S - 30 * DAY, updatedAt: S - 29 * DAY, closed: true })]);
    expect(kept(u).first).toEqual({ w: S - DAY });
    u.recordUsers(A, [{ address: 'ch', owner: 'w', kind: 'channel', status: 'open' }]);
    expect(kept(u).first).toEqual({ w: S - 30 * DAY });
  });

  it('names that could not be saved are not kept', async () => {
    const u = await load();
    u.recordUsage(A, NOW, [session({ id: '1', user: 'w', startedAt: S - DAY }), session({ id: '2', channel: 'ch', startedAt: S - 30 * DAY, updatedAt: S - 29 * DAY, closed: true })]);
    kept(u);
    const db = await database();
    db.exec("CREATE TRIGGER full BEFORE UPDATE OF user ON use_sessions BEGIN SELECT RAISE(ABORT, 'disk full'); END;");
    u.recordUsers(A, [{ address: 'ch', owner: 'w', kind: 'channel', status: 'open' }]);
    db.exec('DROP TRIGGER full');
    expect(kept(u)).toEqual(await onFile());
    expect(kept(u).first).toEqual({ w: S - DAY });
  });

  // Known gap: the kept map only adds. No node is known to do this, and the next start reads the file again.
  it.fails('a session that the node gives to another wallet later leaves nothing behind for the first one', async () => {
    const u = await load();
    u.recordUsage(A, NOW, [session({ id: '1', user: 'old', startedAt: S - 30 * DAY })]);
    kept(u);
    u.recordUsage(A, NOW + 60_000, [session({ id: '1', user: 'new', startedAt: S - 30 * DAY, rx: 2 }), session({ id: '2', user: 'old', startedAt: S - DAY })]);
    expect(kept(u)).toEqual(await onFile());
  });

  it('a file that was replaced by another one while the app was closed is read afresh', async () => {
    let u = await load();
    u.recordUsage(A, NOW, [session({ id: '1', user: 'w', startedAt: S - 30 * DAY })]);
    kept(u);
    (await metrics()).closeMetrics();
    vi.resetModules();
    const dir = path.join(tmp, 'metrics');
    for (const name of await fs.readdir(dir)) await fs.rm(path.join(dir, name));
    u = await load();
    expect(kept(u).first).toEqual({});
    u.recordUsage(A, NOW, [session({ id: '1', user: 'w', startedAt: S - DAY })]);
    expect(kept(u)).toMatchObject({ first: { w: S - DAY }, fresh: 1, returning: 0 });
  });

  it('a damaged file: the page is told, and nothing is remembered from it', async () => {
    (await metrics()).closeMetrics();
    vi.resetModules();
    const dir = path.join(tmp, 'metrics');
    await fs.mkdir(dir, { recursive: true });
    for (const name of await fs.readdir(dir)) await fs.rm(path.join(dir, name));
    await fs.writeFile(path.join(dir, 'metrics.sqlite'), 'this is not a database, and it is longer than one header '.repeat(50));
    const u = await load();
    expect(u.recordUsage(A, NOW, [session({ user: 'w' })])).toBe(false);
    await expect(u.readUsageSummary(u.usageQuery({}))).rejects.toThrow();
  });
});

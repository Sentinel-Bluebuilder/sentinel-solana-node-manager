import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import type Database from 'better-sqlite3';
import type { UsageSessionInput } from '../../src/main/services/usage';

// What goes wrong in practice: the same answer twice, an older answer, a list that ends at 500, a
// write cut off half way, a damaged file, and nodes that change image while they hold history.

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
if (broken) console.warn(`[usage-faults.test] SKIPPING: better-sqlite3 cannot load (${broken})`);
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

const MIN = 60;
const HOUR = 3600;
const NOW = new Date(2026, 11, 13, 15, 20).getTime();
const S = Math.floor(NOW / 1000);
const A = { id: '11111111-1111-4111-8111-111111111111', moniker: 'paris-1', name: 'paris-1', country: 'FR', target: 'remote', host: '203.0.113.10' };

const session = (over: Partial<UsageSessionInput>): UsageSessionInput => ({
  id: 's', paidBy: 'gb', protocol: 'wireguard', startedAt: S - HOUR, updatedAt: S, closed: false, rx: 0, tx: 0, seconds: 0, ...over,
});

let tmp: string;
const metrics = () => import('../../src/main/services/metrics');
const load = async () => {
  const usage = await import('../../src/main/services/usage');
  await usage.prepareUsage();
  return usage;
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
const all = (u: Usage, now = NOW + 1) => u.usageSummary({ range: 'all', split: 'payment', measure: 'data', filter: {} }, now);
const row = (u: Usage, id = 's', now = NOW + 1) => {
  const page = (offset: number) => u.usageSessions({ range: 'all', filter: {} }, { limit: 500, offset }, now).rows;
  const r = [...page(0), ...page(500)].find((x) => x.id === id);
  if (!r) throw new Error(`session ${id} is not in the list`);
  return r;
};

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'sentinel-usage-faults-'));
  process.env['SENTINEL_TEST_USERDATA'] = tmp;
  store.nodes = [A];
  store.events = [];
  vi.resetModules();
});
afterEach(async () => {
  const handle = (await metrics()).getDB();
  if (handle?.open) handle.close();
  await fs.rm(tmp, { recursive: true, force: true });
});

// ─── Readings ───

describeMaybe('usage faults: readings', () => {
  it('replayed and older answers, in any order, add nothing', async () => {
    const u = await load();
    const steps = [10, 20, 30, 40].map((tx, i) => ({ at: S - (3 - i) * 10 * MIN, input: session({ tx, rx: i, updatedAt: S - (3 - i) * 10 * MIN }) }));
    for (const s of steps) u.recordUsage(A.id, s.at * 1000, [s.input]);
    const before = all(u);
    expect([before.rx, before.tx, before.seconds, before.sessions]).toEqual([3, 40, HOUR, 1]);
    for (const i of [0, 3, 1, 2, 2, 0]) u.recordUsage(A.id, NOW, [steps[i].input]);
    expect(all(u)).toEqual(before);
    // The same session twice in one answer, and a lower reading beside a higher one.
    u.recordUsage(A.id, NOW, [steps[3].input, steps[0].input, steps[3].input]);
    expect(all(u)).toEqual(before);
  });

  it('a closed session does not change again, whatever arrives later', async () => {
    const u = await load();
    u.recordUsage(A.id, NOW, [session({ tx: 50, closed: true, seconds: 10 * MIN })]);
    const before = all(u);
    u.recordUsage(A.id, NOW + HOUR * 1000, [session({ tx: 90, closed: false }), session({ tx: 70, closed: true, seconds: HOUR })]);
    // Only the time of the last reading moves. It is an hour ahead of the clock, so it does not say who is connected now.
    expect(all(u)).toEqual({ ...before, updatedAt: NOW + HOUR * 1000, people: { ...before.people, nowNodes: 0 } });
  });

  it('a user who reconnects with the same key is two sessions', async () => {
    const u = await load();
    u.recordUsage(A.id, NOW - 30 * MIN * 1000, [session({ id: 'one', tx: 100, user: 'u' })]);
    u.recordUsage(A.id, NOW, [
      session({ id: 'one', tx: 120, user: 'u', closed: true, seconds: 40 * MIN }),
      session({ id: 'two', tx: 5, user: 'u', startedAt: S - 20 * MIN }),
    ]);
    const s = all(u);
    expect([s.tx, s.sessions, s.people.users, s.seconds]).toEqual([125, 2, 1, HOUR]);
  });

  it('the same session id on two nodes is two sessions', async () => {
    const u = await load();
    const other = '22222222-2222-4222-8222-222222222222';
    u.recordUsage(A.id, NOW, [session({ tx: 7 })]);
    u.recordUsage(other, NOW, [session({ tx: 9 })]);
    expect([all(u).tx, all(u).sessions]).toEqual([16, 2]);
  });

  it('an empty answer changes nothing', async () => {
    const u = await load();
    u.recordUsage(A.id, NOW, [session({ tx: 7 })]);
    const before = all(u);
    expect(u.recordUsage(A.id, NOW, [])).toBe(true);
    expect(all(u)).toEqual(before);
  });
});

// ─── End and connected time ───

describeMaybe('usage faults: the end of a session', () => {
  it('ends at its start plus the node’s own seconds, not at the last save', async () => {
    const u = await load();
    u.recordUsage(A.id, NOW, [session({ startedAt: S - 5 * HOUR, tx: 9, closed: true, seconds: 2 * HOUR, updatedAt: S - 10 * MIN })]);
    expect([row(u).endedAt, row(u).seconds]).toEqual([(S - 3 * HOUR) * 1000, 2 * HOUR]);
    expect(all(u).seconds).toBe(2 * HOUR);
  });

  it('bytes of a closed session are not filed after its end', async () => {
    // updated_at moves once more when the node takes the peer out; that can be long after the end (node down, retries).
    const u = await load();
    const end = S - 3 * HOUR;
    u.recordUsage(A.id, NOW, [session({ startedAt: S - 5 * HOUR, tx: 9, closed: true, seconds: 2 * HOUR, updatedAt: S - 10 * MIN })]);
    const slots = (await database()).prepare('SELECT slot_ts t FROM use_slots WHERE rx + tx > 0').all() as Array<{ t: number }>;
    expect(slots.map((r) => new Date(r.t).toISOString())).toEqual([new Date(Math.floor(end / 900) * 900 * 1000).toISOString()]);
    expect(u.usageByNode({ range: 'all', measure: 'data', filter: {} }, NOW + 1)[0].lastUsedAt).toBeLessThanOrEqual(end * 1000);
  });

  it('an idle per-GB session keeps counting although its saved seconds stand still', async () => {
    const u = await load();
    for (const m of [0, 10, 20]) u.recordUsage(A.id, NOW + m * MIN * 1000, [session({ tx: 5, seconds: 3, updatedAt: S - 50 * MIN })]);
    expect([all(u, NOW + 20 * MIN * 1000 + 1).seconds, row(u, 's', NOW + 20 * MIN * 1000 + 1).endedAt]).toEqual([80 * MIN, undefined]);
  });

  it('a session that closed while the app was off gets its true end', async () => {
    const u = await load();
    u.recordUsage(A.id, NOW, [session({ tx: 5 })]);
    const later = S + 24 * HOUR;
    u.recordUsage(A.id, later * 1000, [session({ tx: 8, closed: true, seconds: 90 * MIN, updatedAt: S + 30 * MIN })]);
    expect([row(u, 's', later * 1000).endedAt, all(u, later * 1000).seconds]).toEqual([(S + 30 * MIN) * 1000, 90 * MIN]);
  });

  it('a session that left the list of an old image is not shown as still connected', async () => {
    const u = await load();
    u.recordUsage(A.id, NOW - 2 * HOUR * 1000, [session({ id: 'old', startedAt: S - 3 * HOUR, tx: 5 })]);
    // 500 newer sessions push it out; the node never says that it ended.
    const newer = Array.from({ length: 500 }, (_, i) => session({ id: `n${i}`, startedAt: S - HOUR + i, tx: 1, closed: true, seconds: 60 }));
    u.recordUsage(A.id, NOW, newer, { complete: false });
    expect(all(u).incompleteNodes).toBe(1);
    expect(row(u, 'old').endedAt).toBeDefined();
  });
});

// ─── The 500 limit and the move to image 0.3.10 ───

describeMaybe('usage faults: import of earlier bytes', () => {
  const earlier = async (entries: Array<[at: number, bytes: number]>): Promise<void> => {
    const earnings = await import('../../src/main/services/earnings');
    await earnings.prepareEarnings();
    for (const [at, bytes] of entries) earnings.recordTraffic(A.id, at * 1000, bytes);
  };

  it('every start around a quarter hour: never more than was served', async () => {
    const slot = Math.floor(S / 900) * 900 - 4 * HOUR;
    const high: string[] = [];
    for (const offset of [-900, -1, 0, 1, 449, 899, 900, 901]) {
      (await metrics()).closeMetrics();
      await fs.rm(tmp, { recursive: true, force: true });
      await fs.mkdir(tmp, { recursive: true });
      vi.resetModules();
      // 100 bytes of this session were seen in the quarter hour it started in, or the one after.
      const start = slot + offset;
      await earlier([[start, 40], [start + 900, 60]]);
      const u = await load();
      u.recordUsage(A.id, NOW, [session({ startedAt: start, tx: 100 })]);
      const s = all(u);
      if (s.mixed + s.tx !== 100) high.push(`start ${offset} s from the quarter hour: ${s.mixed + s.tx} of 100`);
    }
    expect(high).toEqual([]);
  });

  it('an old image at its 500 limit, then 0.3.10: the older sessions are not counted twice', async () => {
    // Served: an old session (700 bytes, ten hours ago) and 500 newer ones of 1 byte.
    await earlier([[S - 10 * HOUR, 700]]);
    const u = await load();
    const newer = Array.from({ length: 500 }, (_, i) => session({ id: `n${i}`, startedAt: S - HOUR + i, tx: 1, closed: true, seconds: 60 }));
    u.recordUsage(A.id, NOW, newer, { complete: false });
    expect(all(u).mixed).toBe(700); // right so far: the node does not list that session
    const old = session({ id: 'old', startedAt: S - 10 * HOUR - 5 * MIN, updatedAt: S - 10 * HOUR, tx: 700, closed: true, seconds: 5 * MIN });
    u.recordUsage(A.id, NOW, [...newer, old], { asOf: S, full: true });
    const s = all(u);
    expect(s.mixed + s.rx + s.tx).toBe(1200);
  });

  it('is taken once, also after a restart and after a first answer without sessions', async () => {
    await earlier([[S - 10 * HOUR, 700]]);
    let u = await load();
    u.recordUsage(A.id, NOW, []);
    expect(all(u).mixed).toBe(700);
    u = await restart();
    u.recordUsage(A.id, NOW, [session({ tx: 5 })]);
    expect([all(u).mixed, all(u).tx]).toEqual([700, 5]);
  });
});

describeMaybe('usage faults: imported bytes that a later list covers', () => {
  /** Served in truth: one session of 100 bytes every ten hours, all in the quarter hour it started in. */
  const past = (n: number): UsageSessionInput => {
    const startedAt = Math.floor((S - n * 10 * HOUR) / 900) * 900 + 60;
    return session({ id: `p${n}`, startedAt, updatedAt: startedAt + 5 * MIN, tx: 100, closed: true, seconds: 5 * MIN });
  };
  const seen = async (from: number, to: number): Promise<void> => {
    const earnings = await import('../../src/main/services/earnings');
    await earnings.prepareEarnings();
    for (let n = from; n <= to; n++) earnings.recordTraffic(A.id, (past(n).startedAt + 60) * 1000, 100);
  };
  const bytes = (u: Usage, now = NOW + 1): number => {
    const s = all(u, now);
    const days = u.usageCsv({ range: 'all', filter: {} }, now).trim().split('\n').slice(1).reduce((n, l) => n + Number(l.split(',')[7]), 0);
    const nodes = u.usageByNode({ range: 'all', measure: 'data', filter: {} }, now).reduce((n, r) => n + r.rx + r.tx + r.mixed, 0);
    expect([days, nodes]).toEqual([s.rx + s.tx + s.mixed, s.rx + s.tx + s.mixed]);
    return s.rx + s.tx + s.mixed;
  };

  it('lists that reach further and further back, in one or many steps', async () => {
    await seen(1, 8);
    const u = await load();
    u.recordUsage(A.id, NOW, [past(1)], { complete: false });
    expect(bytes(u)).toBe(800);
    for (const reach of [2, 3, 3, 5, 4, 8, 1, 8]) {
      u.recordUsage(A.id, NOW, Array.from({ length: reach }, (_, i) => past(i + 1)), { complete: false });
      expect([reach, bytes(u)]).toEqual([reach, 800]);
    }
    expect(all(u).mixed).toBe(0);
    expect(all(u).byPayment.unknown.mixed).toBe(0);
  });

  it('only the oldest session turns up, and the ones between are never listed: low, never double', async () => {
    await seen(1, 8);
    const u = await load();
    u.recordUsage(A.id, NOW, [past(1)], { complete: false });
    u.recordUsage(A.id, NOW, [past(6)], { complete: false });
    expect(bytes(u)).toBeLessThanOrEqual(800);
    expect(all(u).mixed).toBe(200);
  });

  it('a removed node that comes back, with sessions older than its import', async () => {
    store.nodes = [];
    await seen(1, 4);
    let u = await load();
    expect(bytes(u)).toBe(400);
    u = await restart();
    expect(bytes(u)).toBe(400);
    store.nodes = [A];
    u = await restart();
    u.recordUsage(A.id, NOW, [1, 2, 3, 4].map(past), { asOf: S, full: true });
    expect([bytes(u), all(u).mixed]).toEqual([400, 0]);
    u = await restart();
    expect(bytes(u)).toBe(400);
  });

  it('a write cut off while bytes are taken out again leaves all as it was', async () => {
    await seen(1, 4);
    let u = await load();
    u.recordUsage(A.id, NOW, [past(1)], { complete: false });
    const before = all(u);
    const steps = ['use_slots', 'use_days', 'use_hours', 'use_sessions', 'use_state'];
    for (const table of steps) {
      const db = await database();
      db.exec(`CREATE TRIGGER stop_upd BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'disk full'); END;`);
      expect([table, u.recordUsage(A.id, NOW, [1, 2, 3, 4].map(past), { asOf: S, full: true })]).toEqual([table, false]);
      db.exec('DROP TRIGGER stop_upd');
      expect([table, all(u)]).toEqual([table, before]);
    }
    u = await restart();
    expect(u.recordUsage(A.id, NOW, [1, 2, 3, 4].map(past), { asOf: S, full: true })).toBe(true);
    expect([bytes(u), all(u).mixed]).toEqual([400, 0]);
  });

  it('a computer clock that was ahead at the first, empty reading takes no bytes away', async () => {
    await seen(1, 4);
    const u = await load();
    u.recordUsage(A.id, NOW, []);
    expect(bytes(u)).toBe(400);
    // The clock is set back by fifteen hours: p1 now lies after "now".
    u.recordUsage(A.id, NOW - 15 * HOUR * 1000, []);
    expect(bytes(u)).toBe(400);
  });

  it('leaves no empty rows behind that show as a first day, a file line or a payment type', async () => {
    await seen(2, 2);
    const u = await load();
    u.recordUsage(A.id, NOW, [past(1)], { complete: false });
    const old = { ...past(2), tx: 0, rx: 0 };
    u.recordUsage(A.id, NOW, [past(1), old], { complete: false });
    const lines = u.usageCsv({ range: 'all', filter: {} }, NOW + 1).trim().split('\n').slice(1);
    expect(lines.filter((l) => Number(l.split(',')[7]) === 0 && Number(l.split(',')[11]) === 0)).toEqual([]);
    expect(all(u).keys).not.toContain('unknown');
  });
});

describeMaybe('usage faults: time given back', () => {
  it('leaves no line of zeros for a day the session did not reach', async () => {
    const u = await load();
    const yesterday = S - 20 * HOUR; // 19:20
    const base = { startedAt: yesterday, updatedAt: yesterday + MIN, tx: 5 };
    u.recordUsage(A.id, NOW, [session(base)]);
    u.recordUsage(A.id, NOW, [session({ ...base, closed: true, seconds: 10 * MIN })]);
    const lines = u.usageCsv({ range: 'all', filter: {} }, NOW + 1).trim().split('\n').slice(1);
    expect(lines.map((l) => [l.slice(0, 10), Number(l.split(',')[7]), Number(l.split(',')[11])])).toEqual([['2026-12-12', 5, 10 * MIN]]);
    expect((await database()).prepare('SELECT COUNT(*) c FROM use_slots WHERE rx + tx + mixed + seconds + sessions = 0').get()).toEqual({ c: 0 });
  });
});

// ─── The move from the first layout of the tables ───

describeMaybe('usage faults: the move from the old layout', () => {
  const AMOUNTS = ['rx', 'tx', 'mixed', 'seconds', 'sessions', 'gap'];
  const columns = AMOUNTS.map((c) => `${c} INTEGER NOT NULL DEFAULT 0`).join(', ');
  const list = `node_id, slot_ts, paid_by, protocol, ${AMOUNTS.join(', ')}`;

  /** Turn the open record into one of the first layout. `first`: its use_state had neither as_of nor import_until. */
  const age = async (first: boolean, zone?: string): Promise<void> => {
    const db = await database();
    // The original layout predates the matched revenue index and its source triggers.
    (await import('../../src/main/services/traffic-revenue')).discardTrafficRevenue(db);
    const state = first ? '' : ', as_of INTEGER NOT NULL DEFAULT 0, import_until INTEGER NOT NULL DEFAULT 0';
    const kept = `node_id, read_at, incomplete, imported${first ? '' : ', as_of, import_until'}`;
    db.exec(`
      CREATE TABLE o_slots (node_id TEXT NOT NULL, slot_ts INTEGER NOT NULL, paid_by TEXT NOT NULL, protocol TEXT NOT NULL, ${columns}, PRIMARY KEY (node_id, slot_ts, paid_by, protocol));
      INSERT INTO o_slots (${list}) SELECT ${list} FROM use_slots;
      DROP TABLE use_slots;
      ALTER TABLE o_slots RENAME TO use_slots;
      CREATE INDEX idx_use_slots_ts ON use_slots(slot_ts);
      DROP TABLE use_days;
      DROP TABLE use_hours;
      CREATE TABLE use_days (node_id TEXT NOT NULL, day_ts INTEGER NOT NULL, paid_by TEXT NOT NULL, protocol TEXT NOT NULL, ${columns}, last_slot INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (node_id, day_ts, paid_by, protocol));
      CREATE INDEX idx_use_days_ts ON use_days(day_ts);
      CREATE TABLE use_hours (day_ts INTEGER NOT NULL, hour INTEGER NOT NULL, paid_by TEXT NOT NULL, protocol TEXT NOT NULL, bytes INTEGER NOT NULL DEFAULT 0, seconds INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day_ts, hour, paid_by, protocol));
      INSERT INTO use_days (node_id, day_ts, paid_by, protocol, rx) VALUES ('${A.id}', 0, 'gb', 'xray', 999);
      CREATE TABLE o_state (node_id TEXT PRIMARY KEY, read_at INTEGER NOT NULL DEFAULT 0, incomplete INTEGER NOT NULL DEFAULT 0, imported INTEGER NOT NULL DEFAULT 0${state});
      INSERT INTO o_state (${kept}) SELECT ${kept} FROM use_state;
      DROP TABLE use_state;
      ALTER TABLE o_state RENAME TO use_state;
      DROP INDEX IF EXISTS idx_use_sessions_to;
      DELETE FROM use_meta WHERE key = 'layout';`);
    if (zone) db.prepare("INSERT OR REPLACE INTO use_meta (key, value) VALUES ('days_zone', ?)").run(zone);
  };
  const other = '22222222-2222-4222-8222-222222222222';
  const fill = (u: Usage): void => {
    u.recordUsage(A.id, NOW, [
      session({ id: 'a', tx: 100, rx: 3, startedAt: S - 90 * HOUR, updatedAt: S - 80 * HOUR, closed: true, seconds: 10 * HOUR }),
      session({ id: 'b', tx: 7, paidBy: 'unknown', protocol: '' }),
    ], { asOf: S, full: true });
    u.recordUsage(other, NOW, [session({ tx: 11, paidBy: 'hour', protocol: 'xray', startedAt: S - 30 * HOUR })], { complete: false });
  };
  const slots = async () => (await database()).prepare(`SELECT ${list} FROM use_slots ORDER BY 1, 2, 3, 4`).all();
  const views = async (u: Usage) => ({
    all: all(u),
    month: u.usageSummary({ range: '30d', split: 'protocol', measure: 'time', filter: {} }, NOW + 1),
    nodes: u.usageByNode({ range: 'all', measure: 'data', filter: {} }, NOW + 1),
    months: u.usageMonths(),
    slots: await slots(),
  });
  const OLD = session({ id: 'old', startedAt: S - 50 * HOUR - MIN, updatedAt: S - 50 * HOUR, tx: 700, closed: true, seconds: 5 * MIN });
  /** 700 bytes the earnings ledger saw 50 hours ago: those of the session OLD. */
  const seen = async (): Promise<void> => {
    const earnings = await import('../../src/main/services/earnings');
    await earnings.prepareEarnings();
    earnings.recordTraffic(A.id, (S - 50 * HOUR) * 1000, 700);
  };

  it.each([['without as_of and import_until', true], ['with both', false]] as const)('a use_state %s: every figure stays, also after one more start', async (_name, first) => {
    let u = await load();
    fill(u);
    const before = await views(u);
    await age(first);
    u = await restart();
    expect(await views(u)).toEqual(before);
    u = await restart();
    expect(await views(u)).toEqual(before);
    // Readings go on where they were: nothing twice, and the late label still moves its bytes.
    u.recordUsage(A.id, NOW, [session({ id: 'b', tx: 9, paidBy: 'gb', protocol: 'xray' })], { asOf: S });
    expect([all(u).tx, all(u).byPayment.unknown.tx, all(u).sessions]).toEqual([120, 0, 3]);
    expect((await database()).prepare("SELECT name FROM sqlite_master WHERE name LIKE '%older%'").all()).toEqual([]);
  });

  it.each(['layout', 'days_zone'])('cut off at the step "%s": nothing is lost, and the next call finishes it', async (key) => {
    let u = await load();
    fill(u);
    const before = await views(u);
    await age(true);
    const old = await slots();
    (await database()).exec(`CREATE TRIGGER stop_move BEFORE INSERT ON use_meta WHEN NEW.key = '${key}' BEGIN SELECT RAISE(ABORT, 'disk full'); END;`);
    u = await restart();
    expect(u.recordUsage(A.id, NOW, [session({ id: 'b', tx: 7, paidBy: 'unknown', protocol: '' })])).toBe(false);
    await expect(u.readUsageSummary(u.usageQuery({}))).rejects.toThrow();
    expect(await slots()).toEqual(old);
    (await database()).exec('DROP TRIGGER stop_move');
    expect(await views(u)).toEqual(before);
    u = await restart();
    expect(await views(u)).toEqual(before);
  });

  it('day totals of another time zone are built for this one', async () => {
    let u = await load();
    fill(u);
    const before = await views(u);
    await age(false, 'Asia/Kathmandu');
    u = await restart();
    expect(await views(u)).toEqual(before);
  });

  it('an empty record of the old layout is moved too', async () => {
    await load();
    await age(true);
    const u = await restart();
    expect(all(u).tx).toBe(0);
    fill(u);
    expect(all(u).tx).toBe(118);
  });

  it('imported bytes: an older session that turns up after the move takes them out', async () => {
    await seen();
    let u = await load();
    u.recordUsage(A.id, NOW, [session({ tx: 5 })], { complete: false });
    expect(all(u).mixed).toBe(700);
    await age(true);
    u = await restart();
    u.recordUsage(A.id, NOW, [session({ tx: 5 }), OLD], { asOf: S, full: true });
    expect([all(u).mixed, all(u).tx]).toEqual([0, 705]);
  });

  it('bytes the first build already counted twice are put right', async () => {
    await seen();
    let u = await load();
    u.recordUsage(A.id, NOW, [session({ tx: 5 })], { complete: false });
    // As the build before import_until left it: the older session filed, the imported bytes still there.
    (await database()).exec('UPDATE use_state SET import_until = -10000000000000');
    u.recordUsage(A.id, NOW, [session({ tx: 5 }), OLD], { asOf: S, full: true });
    expect(all(u).mixed + all(u).tx).toBe(1405);
    await age(true);
    u = await restart();
    u.recordUsage(A.id, NOW, [session({ tx: 5 }), OLD], { asOf: S, full: true });
    expect(all(u).mixed + all(u).tx).toBe(705);
  });

  it('a node removed before the move that comes back is not counted twice', async () => {
    store.nodes = [];
    await seen();
    let u = await load();
    expect(all(u).mixed).toBe(700);
    await age(true);
    store.nodes = [A];
    u = await restart();
    u.recordUsage(A.id, NOW, [OLD], { asOf: S, full: true });
    expect(all(u).mixed + all(u).tx).toBe(700);
  });
});

describeMaybe('usage faults: a move to another time zone while the app is open', () => {
  it('a rebuild that fails does not fail the status check, and is tried again', async () => {
    const home = process.env['TZ'];
    try {
      process.env['TZ'] = 'America/New_York';
      const u = await load();
      u.recordUsage(A.id, NOW, [session({ tx: 5 })]);
      const db = await database();
      db.exec("CREATE TRIGGER stop_day BEFORE INSERT ON use_meta WHEN NEW.key = 'days_zone' BEGIN SELECT RAISE(ABORT, 'disk full'); END;");
      process.env['TZ'] = 'Asia/Kathmandu';
      expect(u.recordUsage(A.id, NOW, [session({ tx: 9 })])).toBe(false);
      expect(() => u.recordLeases(A.id, NOW, [{ id: 'L', openedAt: S, open: true }])).not.toThrow();
      expect(() => u.closeUsage(A.id, NOW)).not.toThrow();
      db.exec('DROP TRIGGER stop_day');
      expect(u.recordUsage(A.id, NOW, [session({ tx: 9 })])).toBe(true);
      expect(all(u).tx).toBe(9);
    } finally {
      if (home === undefined) delete process.env['TZ'];
      else process.env['TZ'] = home;
    }
  });
});

// ─── Writes and files ───

describeMaybe('usage faults: writes and files', () => {
  it('a write cut off half way leaves nothing, and the next reading files all of it', async () => {
    const u = await load();
    u.recordUsage(A.id, NOW - 60_000, [session({ id: 'a', tx: 1 })]);
    const before = all(u);
    const db = await database();
    for (const table of ['use_slots', 'use_days', 'use_hours', 'use_sessions', 'use_state']) {
      // Fails on the second session (or on the state row, the last write of a reading).
      const when = table === 'use_sessions' ? "WHEN NEW.session_id = 'b'" : table === 'use_state' ? '' : "WHEN NEW.protocol = 'xray'";
      db.exec(`CREATE TRIGGER stop_ins BEFORE INSERT ON ${table} ${when} BEGIN SELECT RAISE(ABORT, 'disk full'); END;`);
      expect([table, u.recordUsage(A.id, NOW, [session({ id: 'a', tx: 5 }), session({ id: 'b', tx: 10, protocol: 'xray' })])]).toEqual([table, false]);
      db.exec('DROP TRIGGER stop_ins');
      expect([table, all(u)]).toEqual([table, before]);
    }
    expect(u.recordUsage(A.id, NOW, [session({ id: 'a', tx: 5 }), session({ id: 'b', tx: 10, protocol: 'xray' })])).toBe(true);
    expect([all(u).tx, all(u).sessions]).toEqual([15, 2]);
  });

  it('day totals that fell out of step are built again at the next start', async () => {
    let u = await load();
    u.recordUsage(A.id, NOW, [session({ startedAt: S - 100 * HOUR, updatedAt: S - 90 * HOUR, tx: 50, closed: true, seconds: 10 * HOUR })]);
    const before = all(u);
    (await database()).exec('DELETE FROM use_days');
    u = await restart();
    expect(all(u)).toEqual(before);
  });

  it('hour totals that fell out of step are built again at the next start', async () => {
    let u = await load();
    u.recordUsage(A.id, NOW, [session({ startedAt: S - 100 * HOUR, updatedAt: S - 90 * HOUR, tx: 50, closed: true, seconds: 10 * HOUR })]);
    const before = u.usageSummary({ range: '30d', split: 'none', measure: 'data', filter: {} }, NOW + 1).hours;
    (await database()).exec('DELETE FROM use_hours');
    u = await restart();
    expect(u.usageSummary({ range: '30d', split: 'none', measure: 'data', filter: {} }, NOW + 1).hours).toEqual(before);
  });

  it('a damaged file: a status check goes on, and the page is told instead of shown zeros', async () => {
    (await metrics()).closeMetrics();
    vi.resetModules();
    const dir = path.join(tmp, 'metrics');
    await fs.mkdir(dir, { recursive: true });
    for (const name of await fs.readdir(dir)) await fs.rm(path.join(dir, name));
    await fs.writeFile(path.join(dir, 'metrics.sqlite'), 'this is not a database, and it is longer than one header '.repeat(50));
    const u = await load();
    expect(u.recordUsage(A.id, NOW, [session({ tx: 5 })])).toBe(false);
    expect(() => u.recordLeases(A.id, NOW, [{ id: 'L', openedAt: S, open: true }])).not.toThrow();
    const q = u.usageQuery({});
    await expect(u.readUsageSummary(q)).rejects.toThrow();
    await expect(u.readUsageNodes(q)).rejects.toThrow();
    await expect(u.exportUsageCsv('usage', q)).rejects.toThrow();
  });
});

// ─── Retention of the pending queue (data efficiency pass 3, docs/DATA-INVENTORY.md) ───

describeMaybe('usage: the pending queue does not grow for ever', () => {
  it('drops what a session of unknown payment type filed, 90 days after it closed; totals stay the same', async () => {
    const DAY = 86_400;
    const u = await load();
    const old = S - 100 * DAY;
    // Closed long ago, never told how it was paid: its quarter hours wait in use_pending for a label that cannot come.
    u.recordUsage(A.id, (old + HOUR) * 1000, [session({ id: 'old', paidBy: 'unknown', startedAt: old, updatedAt: old + HOUR, closed: true, rx: 9_000, tx: 1_000, seconds: 3600 })]);
    const db = await database();
    const pending = (id: string) => (db.prepare('SELECT COUNT(*) c FROM use_pending WHERE session_id = ?').get(id) as { c: number }).c;
    expect(pending('old')).toBeGreaterThan(0);
    const before = all(u);
    // Closed last week, unknown too: kept, it may still be labelled.
    const recent = S - 7 * DAY;
    u.recordUsage(A.id, (recent + HOUR) * 1000, [session({ id: 'recent', paidBy: 'unknown', startedAt: recent, updatedAt: recent + HOUR, closed: true, rx: 5_000, tx: 500, seconds: 3600 })]);
    expect(pending('recent')).toBeGreaterThan(0);
    u.recordUsage(A.id, NOW, [session({ id: 'now', rx: 100, tx: 10, seconds: 60 })]);
    expect(pending('old')).toBe(0);
    expect(pending('recent')).toBeGreaterThan(0);
    const after = all(u);
    // The amounts stay on record: nothing filed is lost, only the queue that waited for a label.
    expect(after.rx + after.tx).toBe(before.rx + before.tx + 5_500 + 110);
    expect(before.rx + before.tx).toBe(10_000);
  });
});

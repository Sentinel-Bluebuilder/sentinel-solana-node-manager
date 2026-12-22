import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import type Database from 'better-sqlite3';
import type { UsageSessionInput } from '../../src/main/services/usage';
import { PAID_BY, USAGE_SPLITS, type PaidBy, type UsageFilter } from '../../src/shared/usage';
import { EARNINGS_RANGES } from '../../src/shared/types';

// Random ledgers, every range × split × measure × filter. The expected figures are added up here in
// plain JavaScript from the quarter hours, so a mistake in the SQL of usage.ts cannot hide itself.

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
if (broken) console.warn(`[usage-invariants.test] SKIPPING: better-sqlite3 cannot load (${broken})`);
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

// ─── Set-up ───

const MIN = 60;
const HOUR = 3600;
const DAY = 24 * HOUR;
const homeZone = process.env['TZ'];

const NODES = [
  { id: '11111111-1111-4111-8111-111111111111', moniker: 'paris', name: 'paris', country: 'FR', target: 'remote', host: '203.0.113.10' },
  { id: '22222222-2222-4222-8222-222222222222', moniker: 'home', name: 'home', country: 'IN', target: 'local' },
  { id: '33333333-3333-4333-8333-333333333333', moniker: 'lyon', name: 'lyon', country: 'FR', target: 'remote', host: '203.0.113.11' },
  { id: '44444444-4444-4444-8444-444444444444', moniker: 'nowhere', name: 'nowhere', target: 'remote', host: '203.0.113.12' },
  { id: '55555555-5555-4555-8555-555555555555', moniker: 'tokyo', name: 'tokyo', country: 'JP', target: 'remote', host: '203.0.113.13' },
];
const PROTOCOLS = ['wireguard', 'amneziawg', 'v2ray', 'xray', 'openvpn', 'hysteria2'];

/** Same numbers on every run for one seed. */
function random(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

let tmp: string;
const load = async () => {
  const usage = await import('../../src/main/services/usage');
  await usage.prepareUsage();
  return usage;
};
const database = async (): Promise<Database.Database> => {
  const handle = (await import('../../src/main/services/metrics')).getDB();
  if (!handle) throw new Error('the test database did not open');
  return handle;
};

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'sentinel-usage-inv-'));
  process.env['SENTINEL_TEST_USERDATA'] = tmp;
  store.nodes = NODES;
  store.events = [];
  vi.resetModules();
});
afterEach(async () => {
  (await import('../../src/main/services/wallet-db')).closeWalletView();
  Object.assign(store,{wallet:undefined,nodeWallets:undefined});
  (await import('../../src/main/services/metrics')).closeMetrics();
  await fs.rm(tmp, { recursive: true, force: true });
});
afterAll(() => {
  if (homeZone === undefined) delete process.env['TZ'];
  else process.env['TZ'] = homeZone;
});

// ─── Ledger rows, and the same sums without SQL ───

interface Row {
  node: string;
  ts: number;
  paidBy: PaidBy;
  protocol: string;
  rx: number;
  tx: number;
  mixed: number;
  seconds: number;
  sessions: number;
}
const slotsOf = (db: Database.Database): Row[] =>
  db.prepare('SELECT node_id node, slot_ts ts, paid_by paidBy, protocol, rx, tx, mixed, seconds, sessions FROM use_slots').all() as Row[];

const dayOf = (ts: number): number => new Date(ts).setHours(0, 0, 0, 0);
const isEmpty = (v: readonly number[]): boolean => v.every((n) => n === 0);

function grouped(rows: readonly Row[], key: (r: Row) => string, values: (r: Row) => number[]): Record<string, number[]> {
  const out: Record<string, number[]> = {};
  for (const r of rows) {
    const k = key(r);
    const v = values(r);
    out[k] = out[k] ? out[k].map((n, i) => n + v[i]) : v;
  }
  return Object.fromEntries(Object.entries(out).filter(([, v]) => !isEmpty(v)).sort(([a], [b]) => (a < b ? -1 : 1)));
}

/** Nothing below zero, no more than 15 minutes of one session in a quarter hour, and both totals equal the quarter hours. */
function checkTables(db: Database.Database, what: string): void {
  const slots = slotsOf(db);
  const amounts = (r: Row): number[] => [r.rx, r.tx, r.mixed, r.seconds, r.sessions];
  expect(slots.filter((r) => amounts(r).some((n) => n < 0)), `${what}: quarter hours below zero`).toEqual([]);

  const days = db.prepare('SELECT node_id node, day_ts ts, paid_by paidBy, protocol, rx, tx, mixed, seconds, sessions FROM use_days').all() as Row[];
  expect(days.filter((r) => amounts(r).some((n) => n < 0)), `${what}: days below zero`).toEqual([]);
  const perDay = (r: Row, ts: number): string => [r.node, ts, r.paidBy, r.protocol].join('|');
  expect(grouped(days, (r) => perDay(r, r.ts), amounts), `${what}: days`).toEqual(grouped(slots, (r) => perDay(r, dayOf(r.ts)), amounts));

  const hours = db.prepare('SELECT day_ts day, hour, paid_by paidBy, protocol, rx + tx + mixed bytes, seconds FROM use_hours').all() as Array<{ day: number; hour: number; paidBy: string; protocol: string; bytes: number; seconds: number }>;
  expect(hours.filter((h) => h.bytes < 0 || h.seconds < 0), `${what}: hours below zero`).toEqual([]);
  const got = Object.fromEntries(
    hours.filter((h) => h.bytes || h.seconds).map((h) => [[h.day, h.hour, h.paidBy, h.protocol].join('|'), [h.bytes, h.seconds]] as const).sort(([a], [b]) => (a < b ? -1 : 1)),
  );
  expect(got, `${what}: hours`).toEqual(
    grouped(slots, (r) => [dayOf(r.ts), new Date(r.ts).getHours(), r.paidBy, r.protocol].join('|'), (r) => [r.rx + r.tx + r.mixed, r.seconds]),
  );
}

const RANGE_MS = { '24h': DAY * 1000, '7d': 7 * DAY * 1000, '30d': 30 * DAY * 1000, '90d': 90 * DAY * 1000 } as const;

function matches(r: Row, f: UsageFilter): boolean {
  const n = NODES.find((x) => x.id === r.node);
  return (
    (!f.paidBy || f.paidBy.includes(r.paidBy)) &&
    (!f.protocol || f.protocol.includes(r.protocol)) &&
    (!f.nodeId || f.nodeId.includes(r.node)) &&
    (!f.hosting || f.hosting.includes(n?.target === 'local' ? 'local' : 'cloud')) &&
    (!f.country || f.country.includes(n?.country ?? '??'))
  );
}

const total = (values: readonly number[]): number => values.reduce((a, b) => a + b, 0);

/** Strip = bars = payment card = hours of day = node rows = trends = CSV = the quarter hours, to the byte and the second. */
function checkViews(u: Awaited<ReturnType<typeof load>>, db: Database.Database, now: number, filters: readonly UsageFilter[], what: string): void {
  const slots = slotsOf(db);
  const sessions = db.prepare('SELECT node_id node, paid_by paidBy, protocol, started, time_to timeTo, user FROM use_sessions').all() as Array<{ node: string; paidBy: PaidBy; protocol: string; started: number; timeTo: number; user: string | null }>;
  for (const filter of filters) {
    for (const range of EARNINGS_RANGES) {
      const from = range === 'all' ? -Infinity : now - RANGE_MS[range];
      const rows = slots.filter((r) => r.ts >= from && r.ts < now && matches(r, filter));
      // Session membership uses exact timestamps. Traffic uses recorded quarter hours.
      const first = range === 'all' ? 0 : from / 1000;
      const open = sessions.filter((x) => matches({ ...x, ts: 0, rx: 0, tx: 0, mixed: 0, seconds: 0, sessions: 0 }, filter) && x.started * 1000 < now && (x.started >= first || x.timeTo > first));
      const want = {
        rx: total(rows.map((r) => r.rx)),
        tx: total(rows.map((r) => r.tx)),
        mixed: total(rows.map((r) => r.mixed)),
        seconds: total(rows.map((r) => r.seconds)),
        sessions: open.length,
      };
      const bytes = want.rx + want.tx + want.mixed;
      const at = `${what} ${range} ${JSON.stringify(filter)}`;

      for (const split of USAGE_SPLITS) {
        for (const measure of ['data', 'time'] as const) {
          if (split === 'direction' && measure === 'time') continue;
          const s = u.usageSummary({ range, split, measure, filter }, now);
          const here = `${at} ${split} ${measure}`;
          expect({ rx: s.rx, tx: s.tx, mixed: s.mixed, seconds: s.seconds, sessions: s.sessions }, `${here}: strip`).toEqual(want);
          const amount = measure === 'data' ? bytes : want.seconds;
          expect(total(s.bars.flatMap((b) => b.values)), `${here}: bars`).toBe(amount);
          expect(total(s.hours), `${here}: hours`).toBe(amount);
          const card = PAID_BY.map((k) => s.byPayment[k]);
          expect(total(card.map((c) => c.rx + c.tx + c.mixed)), `${here}: card bytes`).toBe(bytes);
          expect(total(card.map((c) => c.seconds)), `${here}: card seconds`).toBe(want.seconds);
          expect(card.map((c) => c.sessions), `${here}: card sessions`).toEqual(PAID_BY.map((k) => open.filter((x) => x.paidBy === k).length));
          expect([s.people.users, s.people.unnamed], `${here}: users`).toEqual([new Set(open.flatMap((x) => x.user ?? [])).size, open.filter((x) => x.user === null).length]);
          for (const bar of s.bars) if (bar.values.some((v) => v < 0)) throw new Error(`${here}: bar below zero`);
        }
      }
      for (const measure of ['data', 'time'] as const) {
        const nodes = u.usageByNode({ range, measure, filter }, now);
        expect(total(nodes.map((n) => n.rx + n.tx + n.mixed)), `${at} ${measure}: node rows`).toBe(bytes);
        expect(total(nodes.map((n) => n.seconds)), `${at} ${measure}: node seconds`).toBe(want.seconds);
        for (const n of nodes) expect([n.nodeId, n.sessions], `${at}: node sessions`).toEqual([n.nodeId, open.filter((x) => x.node === n.nodeId).length]);
        expect(u.usageSessions({ range, filter }, { limit: 1, offset: 0 }, now).total, `${at}: session list`).toBe(open.length);
        expect(total(nodes.flatMap((n) => n.trend)), `${at} ${measure}: trends`).toBe(measure === 'data' ? bytes : want.seconds);
        expect(total(nodes.flatMap((n) => PAID_BY.map((k) => n.byPayment[k].bytes))), `${at} ${measure}: node payment mix`).toBe(bytes);
      }
      const sheet = u.usageCsv({ range, filter }, now).trim().split('\n').slice(1).map((l) => l.split(','));
      expect(total(sheet.map((c) => Number(c[7]))), `${at}: CSV bytes`).toBe(bytes);
      expect(total(sheet.map((c) => Number(c[11]))), `${at}: CSV seconds`).toBe(want.seconds);
    }
    const all = slots.filter((r) => matches(r, filter));
    const months = u.usageMonths(filter);
    expect(total(months.map((m) => m.rx + m.tx + m.mixed)), `${what}: months ${JSON.stringify(filter)}`).toBe(total(all.map((r) => r.rx + r.tx + r.mixed)));
  }
}

// ─── A made-up fleet whose truth is known ───

interface Truth extends UsageSessionInput {
  node: string;
  endsAt: number;
  finalRx: number;
  finalTx: number;
  /** Moment (s) the node starts to report the payment type, the protocol. */
  paidKnownAt: number;
  protocolKnownAt: number;
  closedSeen: boolean;
}

function fleet(rnd: () => number, now: number, count: number, days: number): Truth[] {
  const pick = <T,>(list: readonly T[]): T => list[Math.floor(rnd() * list.length)];
  return Array.from({ length: count }, (_, i) => {
    const startedAt = Math.floor(now - rnd() * days * DAY);
    const endsAt = startedAt + Math.floor(rnd() * rnd() * 2 * DAY);
    const late = (): number => (rnd() < 0.4 ? startedAt + Math.floor(rnd() * DAY) : 0);
    return {
      id: `s${i}`, node: pick(NODES).id, paidBy: pick(['subscription', 'gb', 'hour'] as const), protocol: pick(PROTOCOLS),
      startedAt, endsAt, updatedAt: startedAt, closed: false, rx: 0, tx: 0, seconds: 0, user: rnd() < 0.8 ? `u${Math.floor(rnd() * 20)}` : undefined,
      finalRx: Math.floor(rnd() * 1e9), finalTx: Math.floor(rnd() * 2e10), paidKnownAt: late(), protocolKnownAt: late(), closedSeen: false,
    };
  });
}

/** What the node answers about a session at `at` by the app's clock, when the node's clock is `skew` seconds ahead. */
function answer(s: Truth, at: number, skew: number): UsageSessionInput {
  const closed = at >= s.endsAt;
  const part = closed ? 1 : (at - s.startedAt) / Math.max(1, s.endsAt - s.startedAt);
  return {
    id: s.id, paidBy: at >= s.paidKnownAt ? s.paidBy : 'unknown', protocol: at >= s.protocolKnownAt ? s.protocol : '',
    startedAt: s.startedAt + skew, updatedAt: Math.min(at, s.endsAt) + skew, closed, rx: Math.floor(s.finalRx * part), tx: Math.floor(s.finalTx * part),
    // The trap of per-GB sessions: `seconds` is stale while the session is open.
    seconds: closed ? s.endsAt - s.startedAt : 0, user: s.user,
  };
}

/** Readings at random moments, some far apart (app closed), up to `now`; the last one sees everything. */
function readAll(u: Awaited<ReturnType<typeof load>>, rnd: () => number, truth: Truth[], now: number, skewOf: (node: string) => number): void {
  const times: number[] = [];
  for (let t = Math.min(...truth.map((s) => s.startedAt)); t < now; t += Math.floor(rnd() < 0.2 ? rnd() * 2 * DAY : rnd() * 5 * HOUR)) times.push(t);
  for (const at of [...times, now]) {
    for (const n of NODES) {
      const rows = truth.filter((s) => s.node === n.id && s.startedAt <= at && !s.closedSeen).map((s) => {
        const a = answer(s, at, skewOf(n.id));
        // A closed session is read again only until its labels are known.
        if (a.closed && a.paidBy !== 'unknown' && a.protocol) s.closedSeen = true;
        return a;
      });
      expect(u.recordUsage(n.id, at * 1000, rows)).toBe(true);
    }
  }
}

const FILTERS: UsageFilter[] = [
  {},
  { paidBy: ['gb'] }, { paidBy: ['hour', 'unknown'] }, { protocol: ['xray', ''] }, { hosting: ['local'] }, { hosting: ['cloud'] },
  { country: ['FR'] }, { country: ['??'] }, { nodeId: [NODES[0].id, NODES[4].id] },
  { paidBy: ['subscription'], protocol: ['wireguard'] }, { paidBy: ['gb'], hosting: ['cloud'] }, { country: ['FR', 'JP'], protocol: ['openvpn', 'v2ray'] },
  { nodeId: [NODES[1].id], hosting: ['cloud'] },
  { paidBy: ['gb', 'hour'], protocol: PROTOCOLS, hosting: ['cloud'], country: ['FR'], nodeId: [NODES[0].id, NODES[2].id] },
];

/** Zones with whole, half and quarter hour offsets, each a few hours after a clock change where it has one. */
const ZONES: Array<[zone: string, now: string]> = [
  ['UTC', '2026-12-13T15:20:00Z'],
  ['Asia/Kolkata', '2026-12-13T18:40:00Z'],
  ['Asia/Kathmandu', '2026-12-13T18:20:00Z'],
  ['America/New_York', '2026-11-01T13:07:00Z'],
  ['Europe/Berlin', '2026-03-29T12:31:00Z'],
  ['America/Havana', '2026-11-01T14:00:00Z'],
  ['America/Santiago', '2026-09-06T15:10:00Z'],
  ['Australia/Lord_Howe', '2026-10-04T04:10:00Z'],
  ['Pacific/Chatham', '2026-04-05T04:50:00Z'],
];

// ─── Tests ───

describeMaybe('usage invariants', () => {
  it.each(ZONES)('%s: every figure of every view is the sum of the quarter hours', async (zone, at) => {
    process.env['TZ'] = zone;
    // Proof that the zone took effect; its name may come back as an alias (Asia/Calcutta).
    expect(new Date(at).toLocaleString('en-US')).toBe(new Date(at).toLocaleString('en-US', { timeZone: zone }));
    const rnd = random(zone.length * 7919);
    const now = Math.floor(Date.parse(at) / 1000);
    const u = await load();
    const truth = fleet(rnd, now, 160, 200);
    readAll(u, rnd, truth, now, () => 0);
    const db = await database();
    checkTables(db, zone);
    checkViews(u, db, now * 1000 + 1, zone === 'UTC' ? FILTERS : FILTERS.slice(0, 5), zone);

    // And the total is the truth: every session's final bytes, and its time up to now.
    const s = u.usageSummary({ range: 'all', split: 'none', measure: 'data', filter: {} }, now * 1000 + 1);
    expect(s.sessions).toBe(truth.length);
    const done = truth.map((t) => answer(t, now, 0));
    expect([s.rx, s.tx]).toEqual([total(done.map((d) => d.rx)), total(done.map((d) => d.tx))]);
    expect(s.seconds).toBe(total(truth.map((t) => Math.min(now, t.endsAt) - t.startedAt)));
    for (const k of ['subscription', 'gb', 'hour', 'unknown'] as const) {
      expect([k, s.byPayment[k].tx]).toEqual([k, total(done.filter((d) => d.paidBy === k).map((d) => d.tx))]);
    }
  }, 120_000);

  it('node clocks that run ahead or behind take nothing below zero', async () => {
    process.env['TZ'] = 'Asia/Kathmandu';
    for (const seed of [1, 2, 3, 4, 5, 6]) {
      vi.resetModules();
      (await import('../../src/main/services/metrics')).closeMetrics();
      await fs.rm(tmp, { recursive: true, force: true });
      await fs.mkdir(tmp, { recursive: true });
      vi.resetModules();
      const rnd = random(seed);
      const now = Math.floor(Date.parse('2026-12-13T18:20:00Z') / 1000);
      const u = await load();
      const skew = new Map(NODES.map((n) => [n.id, Math.floor((rnd() - 0.5) * 4 * HOUR)]));
      const truth = fleet(rnd, now, 120, 30);
      readAll(u, rnd, truth, now, (id) => skew.get(id) ?? 0);
      const db = await database();
      checkTables(db, `seed ${seed}`);
      checkViews(u, db, now * 1000 + 1, FILTERS.slice(0, 3), `seed ${seed}`);
      (await import('../../src/main/services/metrics')).closeMetrics();
    }
  }, 120_000);

  it('labels that arrive one after the other, while time is given back, move everything once', async () => {
    process.env['TZ'] = 'Asia/Kolkata';
    const u = await load();
    const db = await database();
    const now = Math.floor(Date.parse('2026-12-13T18:40:00Z') / 1000);
    const start = now - 3 * HOUR;
    const orders: Array<[string, Partial<UsageSessionInput>, Partial<UsageSessionInput>]> = [
      ['payment first', { paidBy: 'gb', protocol: '' }, { paidBy: 'gb', protocol: 'xray' }],
      ['protocol first', { paidBy: 'unknown', protocol: 'xray' }, { paidBy: 'gb', protocol: 'xray' }],
      ['both at once', { paidBy: 'unknown', protocol: '' }, { paidBy: 'gb', protocol: 'xray' }],
    ];
    for (const [i, [name, middle, last]] of orders.entries()) {
      const node = NODES[i].id;
      const base: UsageSessionInput = { id: 'x', paidBy: 'unknown', protocol: '', startedAt: start, updatedAt: start, closed: false, rx: 1, tx: 10, seconds: 0 };
      u.recordUsage(node, (start + HOUR) * 1000, [{ ...base, updatedAt: start + HOUR }]);
      u.recordUsage(node, (start + 2 * HOUR) * 1000, [{ ...base, ...middle, updatedAt: start + 2 * HOUR, tx: 20 }]);
      checkTables(db, `${name}, middle`);
      // The node says it lasted 50 minutes: 70 minutes already on record go back, in the reading that brings the label.
      u.recordUsage(node, now * 1000, [{ ...base, ...last, closed: true, updatedAt: start + 2 * HOUR, tx: 30, seconds: 50 * MIN }]);
      checkTables(db, name);
      const s = u.usageSummary({ range: '24h', split: 'payment', measure: 'data', filter: { nodeId: [node] } }, now * 1000 + 1);
      expect([name, s.byPayment.gb.rx, s.byPayment.gb.tx, s.byPayment.gb.seconds, s.sessions]).toEqual([name, 1, 30, 50 * MIN, 1]);
      expect([name, s.byPayment.unknown]).toEqual([name, expect.objectContaining({ rx: 0, tx: 0, seconds: 0, sessions: 0 })]);
      expect(db.prepare('SELECT COUNT(*) c FROM use_pending WHERE node_id = ?').get(node)).toEqual({ c: 0 });
    }
  });

  it('hour bars hold the bytes of their own hour on a day the clocks change', async () => {
    const cases: Array<[string, string]> = [
      ['America/New_York', '2026-11-01T13:07:00Z'], // 01:00–02:00 happens twice
      ['Europe/Berlin', '2026-03-29T12:31:00Z'],
      ['Australia/Lord_Howe', '2026-10-04T04:10:00Z'], // the clock moves by 30 minutes
    ];
    const wrong: string[] = [];
    for (const [zone, at] of cases) {
      process.env['TZ'] = zone;
      (await import('../../src/main/services/metrics')).closeMetrics();
      await fs.rm(tmp, { recursive: true, force: true });
      await fs.mkdir(tmp, { recursive: true });
      vi.resetModules();
      const u = await load();
      const now = Math.floor(Date.parse(at) / 1000);
      // One session of one minute and 1 byte in each quarter hour of the last 23 hours.
      const rows: UsageSessionInput[] = [];
      for (let t = Math.floor(now / 900) * 900 - 23 * HOUR; t < now - 900; t += 900) {
        rows.push({ id: `q${t}`, paidBy: 'gb', protocol: 'xray', startedAt: t, updatedAt: t + 30, closed: true, rx: 0, tx: 1, seconds: 60 });
      }
      u.recordUsage(NODES[0].id, now * 1000, rows);
      const s = u.usageSummary({ range: '24h', split: 'none', measure: 'data', filter: {} }, now * 1000 + 1);
      for (const b of s.bars) {
        const own = rows.filter((r) => r.startedAt * 1000 >= b.start && r.startedAt * 1000 < b.end).length;
        if (own !== total(b.values)) wrong.push(`${zone} bar ${new Date(b.start).toISOString()}: shows ${total(b.values)}, holds ${own}`);
      }
      if (total(s.bars.flatMap((b) => b.values)) !== rows.length) wrong.push(`${zone}: bars add up to ${total(s.bars.flatMap((b) => b.values))} of ${rows.length}`);
    }
    expect(wrong).toEqual([]);
  });

  it('a move to another time zone gives the same totals as filing from scratch', async () => {
    const now = Math.floor(Date.parse('2026-12-13T18:20:00Z') / 1000);
    const build = async (zone: string) => {
      process.env['TZ'] = zone;
      vi.resetModules();
      const u = await load();
      const rnd = random(42);
      readAll(u, rnd, fleet(rnd, now, 150, 120), now, () => 0);
    };
    const dump = async () => {
      const db = await database();
      const rows = (sql: string) => db.prepare(sql).all();
      return {
        days: rows('SELECT node_id, day_ts, paid_by, protocol, rx, tx, mixed, seconds, sessions FROM use_days ORDER BY 1, 2, 3, 4'),
        hours: rows('SELECT day_ts, hour, paid_by, protocol, rx, tx, mixed, seconds, sessions FROM use_hours ORDER BY 1, 2, 3, 4'),
      };
    };
    const fresh = async () => {
      (await import('../../src/main/services/metrics')).closeMetrics();
      await fs.rm(tmp, { recursive: true, force: true });
      await fs.mkdir(tmp, { recursive: true });
    };
    await build('Asia/Kathmandu');
    const scratch = await dump();
    await fresh();
    await build('America/New_York');
    (await import('../../src/main/services/metrics')).closeMetrics();
    process.env['TZ'] = 'Asia/Kathmandu';
    vi.resetModules();
    const u = await load();
    u.usageMonths();
    const moved = await dump();
    expect(moved.hours).toEqual(scratch.hours);
    expect(moved.days).toEqual(scratch.days);
    checkTables(await database(), 'moved');
  }, 60_000);

  it('a time zone change while the app is open keeps every view equal', async () => {
    process.env['TZ'] = 'America/New_York';
    const now = Math.floor(Date.parse('2026-12-13T18:20:00Z') / 1000);
    const u = await load();
    const rnd = random(7);
    readAll(u, rnd, fleet(rnd, now - DAY, 150, 60), now - DAY, () => 0);
    process.env['TZ'] = 'Asia/Kathmandu';
    u.recordUsage(NODES[0].id, now * 1000, [{ id: 'after', paidBy: 'gb', protocol: 'xray', startedAt: now - HOUR, updatedAt: now, closed: false, rx: 5, tx: 50, seconds: 0 }]);
    const db = await database();
    checkViews(u, db, now * 1000 + 1, [{}], 'moved while open');
    checkTables(db, 'moved while open');
  });

  it('a node the earnings ledger does not know is still in the table, not only in the total', async () => {
    const u = await load();
    const now = Math.floor(Date.parse('2026-12-13T18:20:00Z') / 1000);
    u.recordUsage('99999999-9999-4999-8999-999999999999', now * 1000, [{ id: 'n', paidBy: 'gb', protocol: 'xray', startedAt: now - HOUR, updatedAt: now, closed: false, rx: 5, tx: 50, seconds: 0 }]);
    const s = u.usageSummary({ range: '24h', split: 'node', measure: 'data', filter: {} }, now * 1000 + 1);
    expect(total(u.usageByNode({ range: '24h', measure: 'data', filter: {} }, now * 1000 + 1).map((r) => r.tx + r.rx))).toBe(s.rx + s.tx);
  });
});

describeMaybe('report history',()=>{
  it('carries the balance across custom UTC dates and excludes another node at every interval',async()=>{
    await load();
    const db=await database(), first=NODES[0].id, other=NODES[1].id;
    const address='11111111111111111111111111111111';
    Object.assign(store,{wallet:{address},nodeWallets:{[first]:address,[other]:address}});
    const before=Date.UTC(2026,10,28,23),during=Date.UTC(2026,10,30,12);
    for(const id of [first,other]){
      db.prepare('INSERT OR IGNORE INTO earn_nodes(node_id,moniker,first_ts) VALUES (?,?,?)').run(id,id,before);
      db.prepare('INSERT INTO earn_slots(node_id,slot_ts,earned) VALUES (?,?,?)').run(id,before,4000000);
      db.prepare('INSERT INTO earn_slots(node_id,slot_ts,earned) VALUES (?,?,?)').run(id,during,id===first?2000000:8000000);
      db.prepare('INSERT INTO earn_payouts(id,node_id,ts,amount,kind) VALUES(?,?,?,?,?)').run(id,id,during,500000,'withdraw');
      db.prepare('INSERT INTO use_slots(node_id,slot_ts,paid_by,protocol,tx,seconds,sessions) VALUES (?,?,?,?,?,?,?)').run(id,during,'gb','wireguard',id===first?600:900,30,1);
    }
    db.prepare(`INSERT INTO use_sessions(node_id,session_id,paid_by,protocol,user,started,time_to,rx,tx,read_at,closed,channel)
      VALUES(?,?,'gb','wireguard',?,?,?,0,0,?,1,?)`).run(first,'cross-boundary','Named-user',before/1000,during/1000+10,during/1000+10,'stored-channel');
    const {readReportHistory}=await import('../../src/main/services/report-history');
    for(const interval of ['hour','day','week','month'] as const){
      const q={interval,range:'all' as const,nodeId:first,from:'2026-11-29',through:'2026-12-02'};
      const e=await readReportHistory({...q,report:'earnings'});
      expect(e.rows).toHaveLength(1);expect(e.rows[0].slice(1,8)).toEqual([4,2,.5,5.5,600,1,1]);
      const u=await readReportHistory({...q,report:'usage',filter:{protocol:['wireguard']}});
      expect(u.rows[0].slice(1,9)).toEqual([600,600,0,0,30,1,1,1]);
      const excluded=await readReportHistory({...q,report:'usage',filter:{protocol:['xray']}});
      expect(excluded.rows).toEqual([]);
    }
    const u=await load();
    const query=u.usageQuery({range:'all',filter:{nodeId:[first]}});
    expect(await u.readUsageSessions(query,{search:'stored-channel',sort:'time',up:true})).toMatchObject({total:1,rows:[{channel:'stored-channel',id:'cross-boundary'}]});
    expect(await u.exportUsageCsv('sessions',query,{search:'STORED-CHANNEL'})).toContain('stored-channel');
    expect(await u.exportUsageCsv('sessions',query,{search:'missing'})).not.toContain('stored-channel');
    Object.assign(store,{wallet:{address:'22222222222222222222222222222222'}});
    for(const report of ['earnings','usage'] as const) expect((await readReportHistory({report,range:'all',interval:'month',nodeId:first})).rows).toEqual([]);
  });
});

describeMaybe('reported traffic coverage and session boundaries', () => {
  it('keeps matched earnings consistent across backfill, edits, ingestion order and wallet changes', async () => {
    await load();
    const db = await database();
    const { discardTrafficRevenue, prepareTrafficRevenue } = await import('../../src/main/services/traffic-revenue');
    const { withWalletScope } = await import('../../src/main/services/wallet-scope');
    const { readDb } = await import('../../src/main/services/earnings');
    const earning = db.prepare('INSERT INTO earn_slots(node_id,slot_ts,earned) VALUES(?,?,?)');
    const traffic = db.prepare("INSERT INTO use_slots(node_id,slot_ts,protocol,paid_by,tx) VALUES(?,?,?,'gb',?)");
    const amount = (handle = db) => (handle.prepare('SELECT COALESCE(SUM(earned),0) total FROM earn_traffic_slots').get() as {total:number}).total;
    const a = NODES[0].id, b = NODES[1].id;
    discardTrafficRevenue(db);
    earning.run(a, 900000, 3);
    traffic.run(a, 900000, 'wireguard', 1);
    traffic.run(a, 900000, 'xray', 2);
    prepareTrafficRevenue(db);
    expect(amount()).toBe(3);
    traffic.run(b, 1800000, 'xray', 4);
    earning.run(b, 1800000, 7);
    earning.run(a, 2700000, 11);
    expect(amount()).toBe(10);
    traffic.run(a, 2700000, 'xray', 1);
    expect(amount()).toBe(21);
    db.prepare("UPDATE use_slots SET tx=0 WHERE node_id=? AND protocol='wireguard'").run(a);
    expect(amount()).toBe(21);
    db.prepare("DELETE FROM use_slots WHERE node_id=? AND slot_ts=900000 AND protocol='xray'").run(a);
    expect(amount()).toBe(18);
    db.prepare('UPDATE earn_slots SET earned=13 WHERE node_id=? AND slot_ts=2700000').run(a);
    const wallet = '11111111111111111111111111111111';
    Object.assign(store, {wallet:{address:wallet}, nodeWallets:{[a]:wallet}});
    expect(await withWalletScope(() => amount(readDb()!))).toBe(13);
    Object.assign(store, {wallet:{address:'22222222222222222222222222222222'}});
    expect(await withWalletScope(() => amount(readDb()!))).toBe(0);
    db.prepare('UPDATE use_slots SET slot_ts=3600000 WHERE node_id=?').run(b);
    db.prepare('DELETE FROM earn_slots WHERE node_id=?').run(a);
    expect(amount()).toBe(0);
  });
  it('derives fleet yield from one metered node and one without any usage records', async () => {
    const u = await load(), e = await import('../../src/main/services/earnings');
    const t = Date.UTC(2026, 11, 6, 12), at = t/1000;
    e.recordReading(NODES[0] as never,t,2_000_000);
    e.recordReading(NODES[1] as never,t,8_000_000);
    u.recordUsage(NODES[0].id,t,[{ id:'s', paidBy:'gb', protocol:'wireguard', startedAt:at-60, updatedAt:at, closed:true, rx:0,tx:1e9,seconds:60 }]);
    const s=e.earningsSummary({range:'24h'},t+3600000);
    expect([s.earned,s.bytes,s.earnedWithData]).toEqual([10,1e9,2]);
  });
  it('records first partial quarter-hour membership and start-only node count',async()=>{
    const u=await load(), db=await database(), node=NODES[0].id, t=Date.UTC(2026,11,6,12);
    const sec=t/1000;
    u.recordUsage(node,t+600000,[{ id:'edge', paidBy:'gb', protocol:'xray',startedAt:sec+360,updatedAt:sec+600,closed:true,rx:15,tx:0,seconds:240,user:'demo' }]);
    const q={range:'24h' as const,filter:{nodeId:[node]}};
    const result=u.usageSessions(q,undefined,t+24*3600000+300000);
    expect(result.total).toBe(1);
    const address='11111111111111111111111111111111';
    Object.assign(store,{wallet:{address},nodeWallets:{[node]:address}});
    db.prepare("INSERT INTO use_slots(node_id,slot_ts,paid_by,protocol,rx,tx,mixed,seconds,sessions,gap) VALUES(?,?,'gb','xray',0,0,0,0,1,0)").run(node,t+86400000);
    const hist=await (await import('../../src/main/services/report-history')).readReportHistory({report:'usage',range:'all',interval:'day',nodeId:node,from:'2026-12-07',through:'2026-12-07'});
    expect(hist.rows[0].slice(6,8)).toEqual([1,1]);
  });
  it('compares a ten-minute overlap to a complete two-hour session',async()=>{
    const u=await load(), node=NODES[0].id, start=Date.UTC(2026,11,6,12)/1000, end=start+600;
    u.recordUsage(node,end*1000,[{id:'two-hours',paidBy:'gb',protocol:'wireguard',startedAt:end-7200,updatedAt:end,closed:true,rx:0,tx:1e9,seconds:7200,user:'demo'}]);
    const q={range:'24h' as const,filter:{nodeId:[node]},split:'payment' as const,measure:'data' as const};
    const now=(start+86400)*1000;
    expect([u.usageSummary(q,now).seconds,u.usageSessions(q,undefined,now).rows[0].seconds]).toEqual([600,7200]);
  });
});

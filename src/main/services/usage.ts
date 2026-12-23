import { discardTrafficRevenue, prepareTrafficRevenue } from './traffic-revenue';
import { completeSessions, deleteOldCopiesOnce } from './node-records';
import type Database from 'better-sqlite3';
import { daemonSessionList, daemonSessionPages, type DaemonSession } from './dvpnctl';
import { log } from './logger';
import type { NodeRuntime } from './node-runtime';
import { getDB } from './metrics';
import { batchWrites } from './write-batch';
import { lookAtLog } from './checkpoint-thread';
import { readStore } from './store';
import { isWalletView, walletView } from './wallet-db';
import { withWalletScope } from './wallet-scope';
import { prepareEarnings } from './earnings';
import { bucketFor, bucketStart, buildBars, nextBucket, previousWindow, rangeWindow, topKeys, type SeriesPoint, type TimeWindow } from '../../shared/earnings-range';
import { EARNINGS_RANGES, TREND_STEPS, type EarningsBar, type NodeDeployTarget } from '../../shared/types';
import {
  NO_PROTOCOL,
  NO_USAGE,
  PAID_BY,
  USAGE_EXPORTS,
  USAGE_MEASURES,
  USAGE_SLOT_S,
  USAGE_SPLITS,
  USER_SORTS, SESSION_SORTS, type SessionOptions, type UsageTableSelection,
  sessionIsOpen,
  addUsage,
  fileSession,
  paidByOf,
  usageBytes,
  type PaidBy,
  type SessionReading,
  type SessionRecord,
  type UsageExport,
  type UsageFilter,
  type UsageMeasure,
  type UsageMonth,
  type UsageNodeRow,
  type UsageQuery,
  type UsageSessionRow,
  type UsagePeople,
  type UsageSummary,
  type UsageTotals,
  type UsageUserPage,
  type UserSort,
  type UsageUsers,
} from '../../shared/usage';

/**
 * The usage ledger: bytes served and connected time per node, quarter hour, payment type and
 * protocol, kept when a node is removed. It lives in the metrics database beside the earnings ledger.
 *
 *   use_sessions  node, session → what is on record of it (the highest totals seen)
 *   use_slots     node, quarter hour, payment type, protocol → amounts; this is the record
 *   use_days      the same per local day; long ranges are read from it
 *   use_hours     the fleet per local day and hour of day: answers long ranges without reading every node
 *   use_pending   what a session whose payment type or protocol is not known has filed, so it can be
 *                 moved to the right type when the node reports it
 *   use_leases    node, lease → provider, opened, ended, and whether the end is the one on chain
 *   use_state     node → last reading, last use, and whether sessions may be missing
 *
 * The amounts are stored in the order of time (WITHOUT ROWID), because every view asks for a stretch of time.
 *
 * Names, countries and servers come from earn_nodes. Display only: nothing here signs or decides a
 * transaction.
 */

// ─── Types ───

export interface UsageSessionInput extends SessionReading {
  user?: string;
  /** The payment channel of a peer-to-peer session: its owner is the user (see recordUsers). */
  channel?: string;
  provider?: string;
  lease?: string;
  closeReason?: string;
}

export interface UsageLeaseInput {
  id: string;
  provider?: string;
  /** Whole seconds since 1970. */
  openedAt: number;
  open: boolean;
}

type Amounts = UsageTotals & { mixed: number };
const NOTHING: Readonly<Amounts> = { ...NO_USAGE, mixed: 0 };
const bytesOf = (a: Amounts): number => usageBytes(a) + a.mixed;
const add = (a: Amounts, b: Amounts): Amounts => ({ ...addUsage(a, b), mixed: a.mixed + b.mixed });
const perPayment = <T>(make: () => T): Record<PaidBy, T> => ({ subscription: make(), gb: make(), hour: make(), unknown: make() });

// ─── The daemon's answers ───

const field = (raw: Record<string, unknown>, ...names: string[]): unknown => names.map((n) => raw[n]).find((v) => v !== undefined && v !== null);
const whole = (v: unknown): number => {
  const n = typeof v === 'string' ? Number(v) : typeof v === 'number' ? v : 0;
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
};
const text = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);
/** Whole seconds, from seconds or milliseconds. */
const stamp = (v: unknown): number => {
  const n = whole(v);
  return n > 1e12 ? Math.floor(n / 1000) : n;
};

/** Rows of `node sessions`. A row without an id or a start cannot be filed and is left out. */
export function sessionInputs(rows: readonly unknown[]): UsageSessionInput[] {
  const out: UsageSessionInput[] = [];
  for (const row of rows) {
    const raw = (row ?? {}) as Record<string, unknown>;
    const usage = (field(raw, 'usage') ?? {}) as Record<string, unknown>;
    const id = text(raw.id);
    const startedAt = stamp(field(raw, 'created_at', 'createdAt'));
    if (!id || !startedAt) continue;
    const basis = field(raw, 'basis');
    out.push({
      id,
      paidBy: paidByOf(String(raw.credential ?? '').toLowerCase(), basis === undefined ? undefined : whole(basis)),
      protocol: text(raw.protocol)?.toLowerCase() ?? NO_PROTOCOL,
      startedAt,
      updatedAt: stamp(field(raw, 'updated_at', 'updatedAt')),
      // "closing" is settled already: its totals no longer change.
      closed: !sessionIsOpen(raw.status),
      rx: whole(field(usage, 'rx_bytes', 'rxBytes')),
      tx: whole(field(usage, 'tx_bytes', 'txBytes')),
      seconds: whole(usage.seconds),
      user: text(raw.user),
      channel: String(raw.credential ?? '').toLowerCase() === 'channel' ? text(raw.subject) : undefined,
      provider: text(raw.provider),
      lease: text(raw.lease),
      closeReason: text(field(raw, 'close_reason', 'closeReason')),
    });
  }
  return out;
}

/** Nodes whose image cannot list sessions by pages, and that image: asked again once the image changes. */
const noPaging = new Map<string, string>();

/**
 * Read a node's sessions and file them. Returns the rows: every open session, and the closed ones
 * the node still lists (on image 0.3.10 and later only those that changed since the last read).
 */
export async function readSessions(nodeId: string, rt: NodeRuntime, deadline?: number, signal?: AbortSignal): Promise<DaemonSession[]> {
  const since = sessionsReadTo(nodeId);
  let read = noPaging.get(nodeId) === rt.imageTag ? await daemonSessionList(rt) : await daemonSessionPages(rt, since);
  signal?.throwIfAborted();
  let full = since === undefined;
  // The node's clock went back, or the node lost its data: what changed "since then" is not all that changed.
  if (since !== undefined && read.asOf !== undefined && read.asOf < since) {
    read = await daemonSessionPages(rt);
    signal?.throwIfAborted();
    full = true;
  }
  if (read.asOf === undefined) noPaging.set(nodeId, rt.imageTag);
  const save = (rows: DaemonSession[]): boolean => recordUsage(nodeId, Date.now(), sessionInputs(rows), { complete: read.complete, asOf: read.asOf, full });
  // Saved before anything else is asked of the node: the last reading before a removal has little time.
  save(read.rows);
  const rows = await completeSessions(nodeId, rt, read.rows, Date.now(), deadline, signal);
  signal?.throwIfAborted();
  if (rows !== read.rows) save(rows);
  return rows;
}

function sessionsReadTo(nodeId: string): number | undefined {
  const handle = db();
  if (!handle) return undefined;
  try {
    return (handle.prepare('SELECT as_of a FROM use_state WHERE node_id = ? AND as_of > 0').get(nodeId) as { a: number } | undefined)?.a;
  } catch (err) {
    log.debug('usage state not read; all sessions are read again', { id: nodeId, err: (err as Error).message });
    return undefined;
  }
}

/** The leases among the rows of `node positions`. */
export function leaseInputs(rows: readonly unknown[]): UsageLeaseInput[] {
  const out: UsageLeaseInput[] = [];
  for (const row of rows) {
    const raw = (row ?? {}) as Record<string, unknown>;
    const id = text(raw.address);
    if (String(raw.kind ?? '').toLowerCase() !== 'lease' || !id) continue;
    out.push({ id, provider: text(raw.owner), openedAt: stamp(field(raw, 'opened_at', 'openedAt')), open: String(raw.status ?? '').toLowerCase() === 'open' });
  }
  return out;
}

// ─── Tables ───

let ready: Database.Database | null = null;
/** The time zone the day and hour totals are in. */
let zone = '';

const statements = new WeakMap<Database.Database, Map<string, Database.Statement>>();
/** A prepared statement, kept: preparing costs more than most of these statements take to run. */
function sql(handle: Database.Database, text: string): Database.Statement {
  let known = statements.get(handle);
  if (!known) statements.set(handle, (known = new Map()));
  let st = known.get(text);
  if (!st) known.set(text, (st = handle.prepare(text)));
  return st;
}

/** Layout of the tables. A record in an older layout is moved over, not dropped. */
const LAYOUT = '2';
const COLUMNS = ['rx', 'tx', 'mixed', 'seconds', 'sessions', 'gap'] as const;
const AMOUNTS = COLUMNS.map((c) => `${c} INTEGER NOT NULL DEFAULT 0`).join(', ');

const TOTALS = `
  CREATE TABLE IF NOT EXISTS use_days (
    node_id TEXT NOT NULL, day_ts INTEGER NOT NULL, paid_by TEXT NOT NULL, protocol TEXT NOT NULL, ${AMOUNTS},
    PRIMARY KEY (day_ts, node_id, paid_by, protocol)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS idx_use_days_node ON use_days(node_id, day_ts);
  CREATE TABLE IF NOT EXISTS use_hours (
    day_ts INTEGER NOT NULL, hour INTEGER NOT NULL, paid_by TEXT NOT NULL, protocol TEXT NOT NULL, ${AMOUNTS},
    PRIMARY KEY (day_ts, hour, paid_by, protocol)
  ) WITHOUT ROWID;`;

const SLOTS = `
  CREATE TABLE IF NOT EXISTS use_slots (
    node_id TEXT NOT NULL, slot_ts INTEGER NOT NULL, paid_by TEXT NOT NULL, protocol TEXT NOT NULL, ${AMOUNTS},
    PRIMARY KEY (slot_ts, node_id, paid_by, protocol)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS idx_use_slots_node ON use_slots(node_id, slot_ts);`;

function createTables(handle: Database.Database): void {
  handle.exec('CREATE TABLE IF NOT EXISTS use_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  const layout = (handle.prepare("SELECT value v FROM use_meta WHERE key = 'layout'").get() as { v: string } | undefined)?.v;
  const exists = (table: string): boolean => Boolean(handle.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table));
  handle.transaction(() => {
    const older = layout !== LAYOUT && exists('use_slots');
    if (older) {
      discardTrafficRevenue(handle);
      handle.exec('ALTER TABLE use_slots RENAME TO use_slots_older; DROP TABLE IF EXISTS use_days; DROP TABLE IF EXISTS use_hours;');
    }
    handle.exec(`${SLOTS}${TOTALS}
      CREATE TABLE IF NOT EXISTS use_sessions (
        node_id TEXT NOT NULL, session_id TEXT NOT NULL, paid_by TEXT NOT NULL, protocol TEXT NOT NULL,
        user TEXT, provider TEXT, lease TEXT, started INTEGER NOT NULL, time_to INTEGER NOT NULL,
        rx INTEGER NOT NULL, tx INTEGER NOT NULL, read_at INTEGER NOT NULL, closed INTEGER NOT NULL, close_reason TEXT, channel TEXT,
        PRIMARY KEY (node_id, session_id)
      );
      CREATE INDEX IF NOT EXISTS idx_use_sessions_started ON use_sessions(started);
      CREATE INDEX IF NOT EXISTS idx_use_sessions_page ON use_sessions(started DESC,session_id,node_id,time_to);
      CREATE INDEX IF NOT EXISTS idx_use_sessions_to ON use_sessions(time_to, started, node_id, paid_by, protocol, user);
      CREATE INDEX IF NOT EXISTS idx_use_sessions_user ON use_sessions(user, started);
      CREATE INDEX IF NOT EXISTS idx_use_sessions_open ON use_sessions(node_id) WHERE closed = 0;
      CREATE TABLE IF NOT EXISTS use_pending (
        node_id TEXT NOT NULL, session_id TEXT NOT NULL, slot_ts INTEGER NOT NULL, ${AMOUNTS},
        PRIMARY KEY (node_id, session_id, slot_ts)
      );
      CREATE TABLE IF NOT EXISTS use_leases (
        node_id TEXT NOT NULL, lease_id TEXT NOT NULL, provider TEXT, opened INTEGER NOT NULL, ended INTEGER,
        PRIMARY KEY (node_id, lease_id)
      );
      CREATE TABLE IF NOT EXISTS use_state (
        node_id TEXT PRIMARY KEY, read_at INTEGER NOT NULL DEFAULT 0, incomplete INTEGER NOT NULL DEFAULT 0, imported INTEGER NOT NULL DEFAULT 0
      );
    `);
    const has = (table: string, column: string): boolean => (handle.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some((c) => c.name === column);
    for (const c of ['as_of', 'import_until', 'last_used']) if (!has('use_state', c)) handle.exec(`ALTER TABLE use_state ADD COLUMN ${c} INTEGER NOT NULL DEFAULT 0`);
    if (!has('use_leases', 'exact')) handle.exec('ALTER TABLE use_leases ADD COLUMN exact INTEGER NOT NULL DEFAULT 0');
    if (!has('use_sessions', 'channel')) handle.exec('ALTER TABLE use_sessions ADD COLUMN channel TEXT');
    handle.exec('CREATE INDEX IF NOT EXISTS idx_use_sessions_channel ON use_sessions(node_id, channel) WHERE channel IS NOT NULL');
    addUserTotals(handle);
    if (older) {
      const list = `node_id, slot_ts, paid_by, protocol, ${COLUMNS.join(', ')}`;
      handle.exec(`
        INSERT INTO use_slots (${list}) SELECT ${list} FROM use_slots_older;
        DROP TABLE use_slots_older;
        UPDATE use_state SET
          last_used = COALESCE((SELECT MAX(slot_ts) FROM use_slots s WHERE s.node_id = use_state.node_id AND s.rx + s.tx + s.mixed > 0), 0),
          import_until = CASE WHEN import_until > 0 THEN import_until
            ELSE COALESCE((SELECT MIN(started) * 1000 FROM use_sessions s WHERE s.node_id = use_state.node_id), NULLIF(read_at, 0), ${Date.now()}) - ${USAGE_SLOT_S * 1000} END;
        -- Earlier bytes were only ever filed for the time before the first reading; an older build could leave some beside the session they belong to.
        UPDATE use_slots SET mixed = 0 WHERE mixed > 0 AND slot_ts > (SELECT import_until FROM use_state u WHERE u.node_id = use_slots.node_id);
        DELETE FROM use_slots WHERE rx = 0 AND tx = 0 AND mixed = 0 AND seconds = 0 AND sessions = 0;
        DELETE FROM use_meta WHERE key = 'days_zone';
      `);
      log.info('usage record moved to the new layout');
    }
    handle.prepare("INSERT OR REPLACE INTO use_meta (key, value) VALUES ('layout', ?)").run(LAYOUT);
  })();
}

/**
 * Totals of each user per node, payment and protocol, kept with the sessions by triggers. The Users list over all of
 * history grouped every session on record per view: 4.5 s at a year of 100 nodes, 1.8 M sessions (db-scale.yml, DB4b).
 * Exact: an update takes the old values out and puts the new in; a row left without sessions goes, so payments and
 * node counts stay right; the last end of the key a session left (or whose end moved back) is read again through the
 * end index, newest first (no INDEXED BY: an older layout has not made it yet). Filled once from the sessions on record when the table is made.
 */
function addUserTotals(handle: Database.Database): void {
  const made = handle.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'use_users'").get();
  const key = 'user = OLD.user AND node_id = OLD.node_id AND paid_by = OLD.paid_by AND protocol = OLD.protocol';
  const put = `INSERT INTO use_users (user, node_id, paid_by, protocol, sessions, rx, tx, seconds, last)
      SELECT NEW.user, NEW.node_id, NEW.paid_by, NEW.protocol, 1, NEW.rx, NEW.tx, NEW.time_to - NEW.started, NEW.time_to WHERE NEW.user IS NOT NULL
      ON CONFLICT(user, node_id, paid_by, protocol) DO UPDATE SET sessions = sessions + 1, rx = rx + excluded.rx, tx = tx + excluded.tx,
        seconds = seconds + excluded.seconds, last = MAX(last, excluded.last);`;
  handle.exec(`
    CREATE TABLE IF NOT EXISTS use_users (
      user TEXT NOT NULL, node_id TEXT NOT NULL, paid_by TEXT NOT NULL, protocol TEXT NOT NULL,
      sessions INTEGER NOT NULL, rx INTEGER NOT NULL, tx INTEGER NOT NULL, seconds INTEGER NOT NULL, last INTEGER NOT NULL,
      PRIMARY KEY (user, node_id, paid_by, protocol)
    ) WITHOUT ROWID;
    CREATE TRIGGER IF NOT EXISTS use_users_add AFTER INSERT ON use_sessions BEGIN ${put} END;
    CREATE TRIGGER IF NOT EXISTS use_users_change AFTER UPDATE OF user, paid_by, protocol, started, time_to, rx, tx ON use_sessions BEGIN
      UPDATE use_users SET sessions = sessions - 1, rx = rx - OLD.rx, tx = tx - OLD.tx, seconds = seconds - (OLD.time_to - OLD.started)
        WHERE OLD.user IS NOT NULL AND ${key};
      DELETE FROM use_users WHERE OLD.user IS NOT NULL AND ${key} AND sessions <= 0;
      ${put}
      UPDATE use_users SET last = COALESCE((SELECT s.time_to FROM use_sessions s
          WHERE s.user = OLD.user AND s.node_id = OLD.node_id AND s.paid_by = OLD.paid_by AND s.protocol = OLD.protocol ORDER BY s.time_to DESC LIMIT 1), 0)
        WHERE OLD.user IS NOT NULL AND ${key} AND last = OLD.time_to
          AND (NEW.time_to < OLD.time_to OR NEW.user IS NOT OLD.user OR NEW.paid_by != OLD.paid_by OR NEW.protocol != OLD.protocol);
    END;
  `);
  if (made) return;
  const t0 = performance.now();
  handle.exec(`INSERT INTO use_users (user, node_id, paid_by, protocol, sessions, rx, tx, seconds, last)
    SELECT user, node_id, paid_by, protocol, COUNT(*), SUM(rx), SUM(tx), SUM(time_to - started), MAX(time_to)
    FROM use_sessions WHERE user IS NOT NULL GROUP BY user, node_id, paid_by, protocol`);
  log.info('usage: user totals filled from the sessions on record', { ms: Math.round(performance.now() - t0) });
}

/** For the pages, the CLI and the exports: without the nodes of other wallets. */
function readDb(): Database.Database | null {
  const handle = db();
  return handle && walletView(handle);
}

function db(): Database.Database | null {
  const handle = ready?.open ? ready : getDB();
  if (!handle) return null;
  batchWrites(handle);
  // As getDB does: the kept handle skips it, and reads were the only thing that ran between rounds (once a second).
  if (handle === ready) lookAtLog(handle);
  try {
    if (ready !== handle) {
      createTables(handle);
      prepareTrafficRevenue(handle);
      if (totalsInStep(handle)) zone = timeZone();
      ready = handle;
    }
    // At the start, and when the computer moved to another time zone while the app is open.
    if (zone !== timeZone()) rebuildDays(handle);
    return handle;
  } catch (err) {
    log.error('usage ledger unavailable', { err: (err as Error).message });
    return null;
  }
}

// ─── Day and hour totals ───

const timeZone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone || String(new Date().getTimezoneOffset());

/**
 * Whether the totals can be trusted at the start. They are written in one transaction with the quarter
 * hours, so this is a guard against a file changed by something else: both totals against each other,
 * and the last days against the quarter hours (reading all of those takes seconds on a large fleet).
 */
function totalsInStep(handle: Database.Database): boolean {
  const filed = (handle.prepare("SELECT value v FROM use_meta WHERE key = 'days_zone'").get() as { v: string } | undefined)?.v;
  if (filed !== timeZone()) return false;
  const list = COLUMNS.filter((c) => c !== 'gap').map((c) => `COALESCE(SUM(${c}), 0) ${c}`).join(', ');
  const sum = (from: string, ...args: number[]): string => JSON.stringify(handle.prepare(`SELECT ${list} FROM ${from}`).get(...args));
  if (sum('use_days') !== sum('use_hours')) return false;
  const last = (handle.prepare('SELECT MAX(slot_ts) t FROM use_slots').get() as { t: number | null }).t;
  const day = last === null ? 0 : bucketStart(bucketStart(last, 'day') - 1, 'day');
  return sum('use_days WHERE day_ts >= ?', day) === sum('use_slots WHERE slot_ts >= ?', day);
}

/** Day and hour totals again from the quarter hours: first run, or the computer moved to another time zone. */
function rebuildDays(handle: Database.Database): void {
  const into = timeZone();
  const stamps = handle.prepare('SELECT DISTINCT slot_ts t FROM use_slots').all() as Array<{ t: number }>;
  const sums = COLUMNS.map((c) => (c === 'gap' ? 'MAX(s.gap)' : `SUM(s.${c})`)).join(', ');
  handle.transaction(() => {
    handle.exec(`DROP TABLE IF EXISTS use_days; DROP TABLE IF EXISTS use_hours; ${TOTALS}
      CREATE TEMP TABLE IF NOT EXISTS use_where (slot_ts INTEGER PRIMARY KEY, day_ts INTEGER, hour INTEGER); DELETE FROM use_where;`);
    const place = handle.prepare('INSERT INTO use_where VALUES (?, ?, ?)');
    for (const { t } of stamps) place.run(t, bucketStart(t, 'day'), new Date(t).getHours());
    handle.exec(`
      INSERT INTO use_days (day_ts, node_id, paid_by, protocol, ${COLUMNS.join(', ')})
        SELECT w.day_ts, s.node_id, s.paid_by, s.protocol, ${sums}
        FROM use_slots s JOIN use_where w ON w.slot_ts = s.slot_ts GROUP BY w.day_ts, s.node_id, s.paid_by, s.protocol;
      INSERT INTO use_hours (day_ts, hour, paid_by, protocol, ${COLUMNS.join(', ')})
        SELECT w.day_ts, w.hour, s.paid_by, s.protocol, ${sums}
        FROM use_slots s JOIN use_where w ON w.slot_ts = s.slot_ts GROUP BY w.day_ts, w.hour, s.paid_by, s.protocol;
      DELETE FROM use_where;
    `);
    handle.prepare("INSERT OR REPLACE INTO use_meta (key, value) VALUES ('days_zone', ?)").run(into);
  })();
  zone = into;
  statements.delete(handle);
  if (stamps.length) log.info('usage day totals built', { slots: stamps.length });
}

// ─── Writes ───

interface Amount extends Amounts {
  gap: boolean;
}

/** Amounts of one reading, added up in memory and written once per row. */
class Batch {
  private readonly rows = new Map<string, { node: string; slot: number; paidBy: PaidBy; protocol: string; a: Amount; less: boolean }>();

  /** Add (or with `sign` -1 take out) one amount. */
  add(node: string, slot: number, paidBy: PaidBy, protocol: string, a: Amount, sign: 1 | -1 = 1): void {
    const key = `${slot}|${paidBy}|${protocol}|${node}`;
    let row = this.rows.get(key);
    if (!row) this.rows.set(key, (row = { node, slot, paidBy, protocol, a: { ...NOTHING, gap: false }, less: false }));
    row.a = {
      rx: row.a.rx + a.rx * sign, tx: row.a.tx + a.tx * sign, mixed: row.a.mixed + a.mixed * sign,
      seconds: row.a.seconds + a.seconds * sign, sessions: row.a.sessions + a.sessions * sign,
      gap: row.a.gap || (a.gap && sign > 0),
    };
    // Time is given back as a negative amount when a session turns out to have ended earlier.
    if (sign < 0 || a.seconds < 0) row.less = true;
  }

  /** Write the quarter hours and both totals. Call inside a transaction. */
  write(handle: Database.Database): void {
    type Key = Array<string | number>;
    type Write = { key: Key; a: Amount; less: boolean };
    const slots: Write[] = [];
    const sums = { use_days: new Map<string, Write>(), use_hours: new Map<string, Write>() };
    // Every key occurs once in a batch. Bound each statement so a large import
    // stays within SQLite's parameter limit and needs fewer native calls.
    const put = (table: string, keyColumns: string, rows: Write[]): void => {
      const keys = `${keyColumns}, paid_by, protocol`;
      for (let start = 0; start < rows.length; start += 64) {
        const chunk = rows.slice(start, start + 64);
        const values = chunk.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ');
        const args = chunk.flatMap(({ key, a }) => [...key, a.rx, a.tx, a.mixed, a.seconds, a.sessions, a.gap ? 1 : 0]);
        sql(handle, `INSERT INTO ${table} (${keys}, ${COLUMNS.join(', ')}) VALUES ${values} ON CONFLICT(${keys}) DO UPDATE SET ${SUM_UP}`).run(...args);
      }
      // A row that came down to nothing is taken away, so it is not exported as a line of zeros.
      for (const { key, less } of rows) if (less) {
        sql(handle, `DELETE FROM ${table} WHERE (${keys}) = (?, ?, ?, ?) AND rx = 0 AND tx = 0 AND mixed = 0 AND seconds = 0 AND sessions = 0`).run(...key);
      }
    };
    const used = new Map<string, number>();
    const calendar = new Map<number, { day: number; hour: number }>();
    for (const r of this.rows.values()) {
      slots.push({ key: [r.slot, r.node, r.paidBy, r.protocol], a: r.a, less: r.less });
      if (bytesOf(r.a) > 0) used.set(r.node, Math.max(used.get(r.node) ?? 0, r.slot));
      let local = calendar.get(r.slot);
      if (!local) {
        local = { day: bucketStart(r.slot, 'day'), hour: new Date(r.slot).getHours() };
        calendar.set(r.slot, local);
      }
      const into = (table: 'use_days' | 'use_hours', key: Key): void => {
        const id = key.join('|');
        const at = sums[table].get(id);
        if (at) {
          at.a = { ...add(at.a, r.a), gap: at.a.gap || r.a.gap };
          at.less ||= r.less;
        } else sums[table].set(id, { key, a: r.a, less: r.less });
      };
      into('use_days', [local.day, r.node, r.paidBy, r.protocol]);
      into('use_hours', [local.day, local.hour, r.paidBy, r.protocol]);
    }
    put('use_slots', 'slot_ts, node_id', slots);
    put('use_days', 'day_ts, node_id', [...sums.use_days.values()]);
    put('use_hours', 'day_ts, hour', [...sums.use_hours.values()]);
    for (const [node, slot] of used) {
      sql(handle, 'INSERT INTO use_state (node_id, last_used) VALUES (?, ?) ON CONFLICT(node_id) DO UPDATE SET last_used = MAX(last_used, excluded.last_used)').run(node, slot);
    }
    this.rows.clear();
  }
}

const SUM_UP = COLUMNS.map((c) => (c === 'gap' ? 'gap = MAX(gap, excluded.gap)' : `${c} = ${c} + excluded.${c}`)).join(', ');

const ms = (seconds: number): number => seconds * 1000;

type SessionDbRow = { id: string; paidBy: PaidBy; protocol: string; startedAt: number; timeTo: number; rx: number; tx: number; readAt: number; closed: number };

const labelled = (r: Pick<SessionRecord, 'paidBy' | 'protocol'>): boolean => r.paidBy !== 'unknown' && r.protocol !== '';

/**
 * File everything a node says about its sessions, read at `nowMs`. `complete` is false when the node
 * may have left sessions out (the list of images before 0.3.10 ends at 500); a full read by pages
 * (`full` with `asOf`) has them all and clears that mark. Never throws: a status check must not fail
 * because its usage could not be saved.
 */
export function recordUsage(nodeId: string, nowMs: number, sessions: readonly UsageSessionInput[], read: { complete?: boolean; asOf?: number; full?: boolean } = {}): boolean {
  const handle = db();
  if (!handle) return false;
  const now = Math.floor(nowMs / 1000);
  try {
    handle.transaction(() => {
      const batch = new Batch();
      importEarlier(handle, batch, nodeId, sessions, now);
      const known = new Map(
        (sql(handle, `SELECT session_id id, paid_by paidBy, protocol, started startedAt, time_to timeTo, rx, tx, read_at readAt, closed, user, provider, lease, channel, close_reason closeReason FROM use_sessions WHERE node_id = ? AND session_id IN (SELECT value FROM json_each(?))`)
          .all(nodeId, JSON.stringify(sessions.map(s => s.id))) as SessionDbRow[]).map((r) => [r.id, { ...r, closed: Boolean(r.closed) } as Known]),
      );
      const save = sql(handle, `INSERT INTO use_sessions (node_id, session_id, paid_by, protocol, user, provider, lease, started, time_to, rx, tx, read_at, closed, close_reason, channel)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(node_id, session_id) DO UPDATE SET paid_by = excluded.paid_by, protocol = excluded.protocol, user = COALESCE(excluded.user, user),
          provider = COALESCE(excluded.provider, provider), lease = COALESCE(excluded.lease, lease), time_to = excluded.time_to, rx = excluded.rx, tx = excluded.tx,
          read_at = excluded.read_at, closed = excluded.closed, close_reason = COALESCE(excluded.close_reason, close_reason),
          channel = COALESCE(excluded.channel, channel)`);
      const hold = sql(handle, `INSERT INTO use_pending (node_id, session_id, slot_ts, rx, tx, mixed, seconds, sessions, gap) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(node_id, session_id, slot_ts) DO UPDATE SET ${SUM_UP}`);
      // After the clock was set back, a session must not look older than the last answer that listed it.
      const last = Math.floor(((sql(handle, 'SELECT read_at t FROM use_state WHERE node_id = ?').get(nodeId) as { t: number } | undefined)?.t ?? 0) / 1000);
      const seen: string[] = [];
      for (const s of sessions) {
        const before = known.get(s.id);
        if (before?.closed && (before.paidBy !== 'unknown' || s.paidBy === 'unknown') && (before.protocol || !s.protocol)
          && (before.user || !s.user) && (before.closeReason || !s.closeReason) && (before.channel || !s.channel)
          && (before.provider || !s.provider) && (before.lease || !s.lease)) continue;
        const { record, entries } = fileSession(before, s, now);
        // Entries go under the label on record first; a label that became known then moves all of them together.
        const at = before ?? record;
        for (const e of entries) {
          const a: Amount = { rx: e.rx, tx: e.tx, mixed: 0, seconds: e.seconds, sessions: e.started, gap: e.gap };
          batch.add(nodeId, ms(e.slot), at.paidBy, at.protocol, a);
          if (!labelled(at)) hold.run(nodeId, s.id, ms(e.slot), a.rx, a.tx, 0, a.seconds, a.sessions, a.gap ? 1 : 0);
        }
        if (before && (before.paidBy !== record.paidBy || before.protocol !== record.protocol)) relabel(handle, batch, nodeId, before, record);
        known.set(s.id, { ...before, ...record });
        if (before && sameSession(before, record, s)) {
          seen.push(s.id);
          continue;
        }
        save.run(nodeId, s.id, record.paidBy, record.protocol, s.user || null, s.provider || null, s.lease || null, record.startedAt, record.timeTo,
          record.rx, record.tx, Math.max(record.readAt, last), record.closed ? 1 : 0, s.closeReason || null, s.channel || null);
      }
      // Nothing new but the time of the reading: one statement, because saving a whole session also renews its index.
      if (seen.length) {
        sql(handle, 'UPDATE use_sessions SET read_at = MAX(read_at, ?) WHERE node_id = ? AND session_id IN (SELECT value FROM json_each(?))').run(now, nodeId, JSON.stringify(seen));
      }
      batch.write(handle);
      sql(handle, `INSERT INTO use_state (node_id, read_at, incomplete, imported, as_of) VALUES (?, ?, ?, 1, ?)
          ON CONFLICT(node_id) DO UPDATE SET read_at = MAX(read_at, excluded.read_at), imported = 1, as_of = excluded.as_of,
            incomplete = ${read.full && read.asOf ? 'excluded.incomplete' : 'MAX(incomplete, excluded.incomplete)'}`)
        .run(nodeId, nowMs, read.complete === false ? 1 : 0, read.asOf ?? 0);
    })();
    addFirstSeen(handle, nodeId);
    trimPending(handle, nowMs);
    return true;
  } catch (err) {
    seenFirst = undefined;
    notSaved(nodeId, err as Error);
    return false;
  }
}

/** One warning in 10 minutes with how many it stands for: a full disk failed every node every minute, 298 lines an hour (DB10). */
const NOT_SAVED_EVERY_MS = 600_000;
let notSavedAt = 0;
let notSavedSince = 0;
function notSaved(nodeId: string, err: Error): void {
  const now = Date.now();
  if (now - notSavedAt < NOT_SAVED_EVERY_MS) {
    notSavedSince += 1;
    log.debug('usage reading not saved', { id: nodeId, err: err.message });
    return;
  }
  log.warn('usage reading not saved', { id: nodeId, err: err.message, alsoSinceLast: notSavedSince });
  notSavedAt = now;
  notSavedSince = 0;
}

/** A session closed this long ago is not labelled any more: what it filed while waiting for one can go. */
const PENDING_KEEP_S = 90 * 86_400;
let pendingTrimmedAt = 0;

/**
 * Once a day: drops what a session of unknown payment type or protocol filed in use_pending, 90 days after it closed.
 * Its amounts are on record already (under the unknown label); the pending rows only served to move them to a label,
 * and a closed session is not filed again. Without this the queue grew with every unlabelled session, for ever.
 */
function trimPending(handle: Database.Database, nowMs: number): void {
  if (nowMs - pendingTrimmedAt < 86_400_000 && nowMs >= pendingTrimmedAt) return;
  pendingTrimmedAt = nowMs;
  try {
    const gone = sql(handle, `DELETE FROM use_pending WHERE EXISTS (SELECT 1 FROM use_sessions s
        WHERE s.node_id = use_pending.node_id AND s.session_id = use_pending.session_id AND s.closed = 1 AND s.time_to < ?)`)
      .run(Math.floor(nowMs / 1000) - PENDING_KEEP_S).changes;
    if (gone) log.info('usage: old unlabelled amounts dropped from the pending queue', { rows: gone });
  } catch (err) {
    log.debug('usage pending trim failed', { err: (err as Error).message });
  }
}

type Known = SessionRecord & { user?: string | null; provider?: string | null; lease?: string | null; closeReason?: string | null; channel?: string | null };

/** Whether a reading adds nothing to what is on record of the session, except that it was read again. */
function sameSession(a: Known, b: SessionRecord, s: UsageSessionInput): boolean {
  return a.paidBy === b.paidBy && a.protocol === b.protocol && a.startedAt === b.startedAt && a.timeTo === b.timeTo && a.rx === b.rx && a.tx === b.tx && a.closed === b.closed
    && (s.user || null) === (s.user ? a.user : null) && (s.provider || null) === (s.provider ? a.provider : null)
    && (s.lease || null) === (s.lease ? a.lease : null) && (s.channel || null) === (s.channel ? a.channel : null)
    && (s.closeReason || null) === (s.closeReason ? a.closeReason : null);
}

/** Move all a session has filed from its old label to its new one. Totals stay the same. */
function relabel(handle: Database.Database, batch: Batch, nodeId: string, from: SessionRecord, to: SessionRecord): void {
  const rows = sql(handle, 'SELECT slot_ts ts, rx, tx, mixed, seconds, sessions, gap FROM use_pending WHERE node_id = ? AND session_id = ?').all(nodeId, from.id) as Array<Amounts & { ts: number; gap: number }>;
  for (const r of rows) {
    const a: Amount = { ...r, gap: Boolean(r.gap) };
    batch.add(nodeId, r.ts, from.paidBy, from.protocol, a, -1);
    batch.add(nodeId, r.ts, to.paidBy, to.protocol, a);
  }
  if (labelled(to)) handle.prepare('DELETE FROM use_pending WHERE node_id = ? AND session_id = ?').run(nodeId, from.id);
}

/**
 * Bytes the earnings ledger recorded before this ledger first read the node, once per node. Only
 * quarter hours that ended before the oldest session the node still lists: that session's own totals
 * cover everything later. It can come out low, never double. An old image lists only its newest 500,
 * so an older session can turn up later (image 0.3.10 lists them all): what was imported for the time
 * since its start is taken out again.
 */
function importEarlier(handle: Database.Database, batch: Batch, nodeId: string, sessions: readonly UsageSessionInput[], now: number): void {
  if (!sql(handle, "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'earn_slots'").get()) return;
  const state = sql(handle, 'SELECT imported, import_until until FROM use_state WHERE node_id = ?').get(nodeId) as { imported: number; until: number } | undefined;
  // Only a session that is really listed moves the limit back; a clock that was set back does not.
  if (state?.imported && sessions.length === 0) return;
  const until = ms(sessions.reduce((min, s) => Math.min(min, s.startedAt), state?.imported ? Infinity : now)) - ms(USAGE_SLOT_S);
  if (state?.imported && until >= state.until) return;
  if (state?.imported) {
    const over = handle.prepare('SELECT slot_ts ts, paid_by k, protocol p, mixed b FROM use_slots WHERE node_id = ? AND mixed > 0 AND slot_ts > ?')
      .all(nodeId, until) as Array<{ ts: number; k: PaidBy; p: string; b: number }>;
    for (const r of over) batch.add(nodeId, r.ts, r.k, r.p, { ...NOTHING, mixed: r.b, gap: false }, -1);
  } else {
    const rows = handle.prepare('SELECT slot_ts ts, bytes b FROM earn_slots WHERE node_id = ? AND bytes > 0 AND slot_ts <= ?').all(nodeId, until) as Array<{ ts: number; b: number }>;
    for (const r of rows) batch.add(nodeId, r.ts, 'unknown', '', { ...NOTHING, mixed: r.b, gap: false });
  }
  sql(handle, `INSERT INTO use_state (node_id, imported, import_until) VALUES (?, 1, ?)
    ON CONFLICT(node_id) DO UPDATE SET imported = 1, import_until = excluded.import_until`).run(nodeId, until);
}

/**
 * Name the users of peer-to-peer sessions: the rows of `node positions` tell who owns each payment
 * channel. Image 0.3.10 names the user of every session itself; older ones never name the user of a
 * subscription. Changes no bytes and no time. Never throws.
 */
export function recordUsers(nodeId: string, positions: readonly unknown[]): void {
  const handle = db();
  if (!handle) return;
  try {
    const open = sql(handle, 'SELECT DISTINCT channel c FROM use_sessions WHERE node_id = ? AND user IS NULL AND channel IS NOT NULL').all(nodeId) as Array<{ c: string }>;
    if (open.length === 0) return;
    const owners = new Map<string, string>();
    for (const row of positions) {
      const raw = (row ?? {}) as Record<string, unknown>;
      const address = text(raw.address);
      const owner = text(raw.owner);
      if (String(raw.kind ?? '').toLowerCase() === 'channel' && address && owner) owners.set(address, owner);
    }
    const name = sql(handle, 'UPDATE use_sessions SET user = ? WHERE node_id = ? AND channel = ? AND user IS NULL');
    handle.transaction(() => {
      for (const { c } of open) if (owners.has(c)) name.run(owners.get(c), nodeId, c);
    })();
    addFirstSeen(handle, nodeId);
  } catch (err) {
    seenFirst = undefined;
    log.warn('users not saved in the usage ledger', { id: nodeId, err: (err as Error).message });
  }
}

/** Leases of providers on the node, as the node reports them at `nowMs`. The end is when one was first seen not open. */
export function recordLeases(nodeId: string, nowMs: number, leases: readonly UsageLeaseInput[]): void {
  const handle = db();
  if (!handle || leases.length === 0) return;
  const now = Math.floor(nowMs / 1000);
  try {
    const save = handle.prepare(`INSERT INTO use_leases (node_id, lease_id, provider, opened, ended) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(node_id, lease_id) DO UPDATE SET provider = COALESCE(excluded.provider, provider), ended = CASE WHEN excluded.ended IS NULL THEN NULL ELSE COALESCE(ended, excluded.ended) END`);
    handle.transaction(() => {
      for (const l of leases) if (l.openedAt > 0) save.run(nodeId, l.id, l.provider ?? null, l.openedAt, l.open ? null : Math.max(l.openedAt, now));
    })();
  } catch (err) {
    log.warn('leases not saved in the usage ledger', { id: nodeId, err: (err as Error).message });
  }
}

/** A closing lease stays on chain at least this long. */
const LEASE_READABLE_S = 2 * 3600;

/**
 * The node says that a lease is not open any more, but not since when. The chain still knows it for
 * two hours, so the end on record becomes the exact one. Never throws.
 */
export async function settleLeaseEnds(nodeId: string, read: (lease: string) => Promise<{ closeStartedAt?: number } | undefined>, nowMs = Date.now()): Promise<void> {
  const handle = db();
  if (!handle) return;
  try {
    const rows = handle.prepare('SELECT lease_id id FROM use_leases WHERE node_id = ? AND ended > ? AND exact = 0').all(nodeId, Math.floor(nowMs / 1000) - LEASE_READABLE_S) as Array<{ id: string }>;
    const leases = await Promise.all(rows.map((r) => read(r.id))); // asked together, so they share one call
    for (const [i, { id }] of rows.entries()) {
      const at = leases[i]?.closeStartedAt;
      if (at) handle.prepare('UPDATE use_leases SET ended = MAX(opened, ?), exact = 1 WHERE node_id = ? AND lease_id = ? AND ended IS NOT NULL').run(at, nodeId, id);
    }
  } catch (err) {
    log.debug('end of a lease not read from the chain; read again at the next check', { id: nodeId, err: (err as Error).message });
  }
}

/** The node left this app: its leases stop counting here. Everything on record stays. */
export function closeUsage(nodeId: string, nowMs = Date.now()): void {
  const handle = db();
  if (!handle) return;
  try {
    handle.prepare('UPDATE use_leases SET ended = MAX(opened, ?) WHERE node_id = ? AND ended IS NULL').run(Math.floor(nowMs / 1000), nodeId);
  } catch (err) {
    log.warn('usage of a removed node not closed', { id: nodeId, err: (err as Error).message });
  }
}

let prepared: Promise<void> | undefined;

/** Node names, and the bytes of nodes that were removed before this ledger existed. */
export async function prepareUsage(): Promise<void> {
  void deleteOldCopiesOnce();
  await prepareEarnings();
  if (prepared) return prepared;
  const handle = db();
  if (!handle) return;
  prepared = (async () => {
    try {
      const managed = new Set((await readStore()).nodes.map((n) => n.id));
      const now = Date.now();
      handle.transaction(() => {
        const ids = handle.prepare('SELECT DISTINCT node_id id FROM earn_slots WHERE bytes > 0').all() as Array<{ id: string }>;
        const batch = new Batch();
        for (const { id } of ids) {
          if (managed.has(id)) continue; // filed with its first reading, which says where its sessions begin
          importEarlier(handle, batch, id, [], Math.floor(now / 1000));
        }
        batch.write(handle);
      })();
    } catch (err) {
      prepared = undefined;
      log.warn('usage ledger could not be prepared', { err: (err as Error).message });
    }
  })();
  return prepared;
}

// ─── Reads ───

interface NodeMeta {
  id: string;
  moniker: string;
  country?: string;
  target?: NodeDeployTarget;
  host?: string;
  removedAt?: number;
  incomplete: boolean;
  lastUsed: number;
  readAt: number;
}

const hostingOf = (n: NodeMeta | undefined) => n?.target === 'local' ? 'local' : n?.target === 'remote' ? 'cloud' : 'unknown';

/** Every node either ledger knows. */
function nodesOnRecord(handle: Database.Database): Map<string, NodeMeta> {
  const rows = sql(handle, `SELECT s.node_id id, n.moniker, n.country, n.target, n.host, n.removed_at removedAt, COALESCE(u.incomplete, 0) incomplete, COALESCE(u.last_used, 0) lastUsed, COALESCE(u.read_at, 0) readAt
      FROM (SELECT node_id FROM earn_nodes UNION SELECT node_id FROM use_state) s
      LEFT JOIN earn_nodes n ON n.node_id = s.node_id LEFT JOIN use_state u ON u.node_id = s.node_id`)
    .all() as Array<{ id: string; moniker: string | null; country: string | null; target: string | null; host: string | null; removedAt: number | null; incomplete: number; lastUsed: number; readAt: number }>;
  return new Map(rows.map((r) => [r.id, {
    id: r.id,
    moniker: r.moniker || r.id.slice(0, 8),
    country: r.country || undefined,
    target: r.target === 'local' || r.target === 'remote' ? r.target : undefined,
    host: r.host ?? undefined,
    removedAt: r.removedAt ?? undefined,
    incomplete: Boolean(r.incomplete),
    lastUsed: r.lastUsed,
    readAt: r.readAt,
  }]));
}

/** One question to the ledger: the filter with its nodes looked up, so no query has to join. */
interface Ask {
  handle: Database.Database;
  nodes: Map<string, NodeMeta>;
  /** The nodes the filter leaves; undefined when it names none, so fleet totals can answer. */
  ids?: Set<string>;
  /** Conditions on the nodes only, and on everything. */
  nodeSql: string;
  nodeArgs: string[];
  sql: string;
  args: string[];
}

export function usageScopeSql(handle: Database.Database, f: UsageFilter): Ask {
  const nodes = nodesOnRecord(handle);
  let ids: Set<string> | undefined;
  if (f.nodeId?.length || f.hosting?.length || f.country?.length) {
    const keep = (list: readonly string[] | undefined, v: string): boolean => !list?.length || list.includes(v);
    ids = new Set([...nodes.values()].filter((n) => keep(f.hosting, hostingOf(n)) && keep(f.country, n.country ?? '??') && keep(f.nodeId, n.id)).map((n) => n.id));
  }
  // The totals over all nodes are of every wallet on this computer, so one wallet's are added up from its nodes.
  if (!ids && isWalletView(handle)) ids = new Set(nodes.keys());
  const among = (column: string, values: Iterable<string> | undefined): [string, string[]] =>
    values ? [` AND ${column} IN (SELECT value FROM json_each(?))`, [JSON.stringify([...values])]] : ['', []];
  // One node is found through its index. For many, looking up each row is far slower than reading the stretch of time; the + keeps SQLite off the index.
  const [n, nArgs] = among(ids && ids.size > 20 ? '+node_id' : 'node_id', ids);
  const [p, pArgs] = among('paid_by', f.paidBy?.length ? f.paidBy : undefined);
  const [c, cArgs] = among('protocol', f.protocol?.length ? f.protocol : undefined);
  return { handle, nodes, ids, nodeSql: n, nodeArgs: nArgs, sql: n + p + c, args: [...nArgs, ...pArgs, ...cArgs] };
}

type Part = { table: 'use_slots' | 'use_days'; w: TimeWindow };

/** A long window is read from the day totals, its two ends from the quarter hours. */
function windowParts(w: TimeWindow): Part[] {
  const first = bucketStart(w.start, 'day') === w.start ? w.start : nextBucket(w.start, 'day');
  const last = bucketStart(w.end, 'day');
  if (last - first < 2 * 86_400_000) return [{ table: 'use_slots', w }];
  return [{ table: 'use_slots', w: { start: w.start, end: first } }, { table: 'use_days', w: { start: first, end: last } }, { table: 'use_slots', w: { start: last, end: w.end } }];
}

const SUMS = 'SUM(rx) rx, SUM(tx) tx, SUM(mixed) mixed, SUM(seconds) seconds, SUM(sessions) sessions';

type AmountRow<T> = T & Amounts & { gap: number };

/**
 * Amounts of a window, grouped by the SQL expressions in `by`; `$ts` stands for the time of the row.
 * `perNode` when an expression names the node; otherwise whole days come from the fleet totals.
 */
function amounts<T>(a: Ask, w: TimeWindow, by: readonly string[], perNode = false, args: Array<string | number> = []): Array<AmountRow<T>> {
  return windowParts(w).flatMap(({ table, w: part }) => {
    const from = table === 'use_days' && !perNode && !a.ids ? 'use_hours' : table;
    const column = table === 'use_slots' ? 'slot_ts' : 'day_ts';
    return sql(a.handle, `SELECT ${by.join(', ').replace(/\$ts/g, column)}, ${SUMS}, MAX(gap) gap FROM ${from}
        WHERE ${column} >= ? AND ${column} < ?${a.sql} GROUP BY ${by.map((_, i) => i + 1).join(', ')}`)
      .all(...args, part.start, part.end, ...a.args) as Array<AmountRow<T>>;
  });
}

const pick = (a: Amounts, measure: UsageMeasure): number => (measure === 'time' ? a.seconds : bytesOf(a));

function firstRecorded(a: Ask): number | undefined {
  const day = (sql(a.handle, `SELECT MIN(day_ts) t FROM ${a.ids ? 'use_days' : 'use_hours'} WHERE 1 = 1${a.sql}`).get(...a.args) as { t: number | null }).t;
  if (day === null) return undefined;
  const slot = sql(a.handle, `SELECT MIN(slot_ts) t FROM use_slots WHERE slot_ts >= ? AND slot_ts < ?${a.sql}`).get(day, nextBucket(day, 'day'), ...a.args) as { t: number | null };
  return slot.t ?? day;
}

/** The first quarter hour of a window, in seconds: what came before it is not in the window's amounts. */
const firstSlot = (w: TimeWindow): number => Math.ceil(w.start / ms(USAGE_SLOT_S)) * USAGE_SLOT_S;

/** Sessions open when the window began. With those that started in it, they are the sessions of the window. */
function carriedIn<T>(a: Ask, w: TimeWindow, by: string): Array<T & { n: number }> {
  const from = firstSlot(w);
  return sql(a.handle, `SELECT ${by}, COUNT(*) n FROM use_sessions WHERE time_to >= ? AND started < ? AND (time_to > ? OR started >= ?)${a.sql} GROUP BY 1`)
    .all(Math.floor(w.start/1000), Math.min(from,Math.ceil(w.end/1000)), Math.floor(w.start/1000), Math.ceil(w.start/1000), ...a.args) as Array<T & { n: number }>;
}

/** Seconds of each lease inside the window, added up per node. */
function leased(a: Ask, w: TimeWindow, now: number): { byNode: Map<string, number>; seconds: number; providers: number } {
  const rows = sql(a.handle, `SELECT node_id id, lease_id lease, provider, opened, ended FROM use_leases WHERE 1 = 1${a.nodeSql}`)
    .all(...a.nodeArgs) as Array<{ id: string; lease: string; provider: string | null; opened: number; ended: number | null }>;
  const byNode = new Map<string, number>();
  const providers = new Set<string>();
  let seconds = 0;
  for (const r of rows) {
    const s = Math.min(Math.floor(w.end / 1000), r.ended ?? Math.floor(now / 1000)) - Math.max(Math.ceil(w.start / 1000), r.opened);
    if (!(s > 0)) continue;
    seconds += s;
    byNode.set(r.id, (byNode.get(r.id) ?? 0) + s);
    providers.add(r.provider ?? r.lease);
  }
  return { byNode, seconds, providers: providers.size };
}

export function emptyUsageSummary({ range, split, measure }: UsageQuery, now = Date.now()): UsageSummary {
  return {
    range, split, measure, mixed: 0, ...NO_USAGE, byPayment: perPayment(() => ({ ...NOTHING })),
    byProtocol: [], hours: Array.from({ length: 24 }, () => 0), start: now, end: now, bucket: 'day',
    keys: [], bars: [], people: {
      users: 0, fresh: 0, returning: 0, unnamed: 0, now: 0, nowUnnamed: 0, nowSessions: 0,
      nowNodes: 0, byPayment: perPayment(() => 0), bars: [],
    },
    leasedSeconds: 0, leaseProviders: 0, coversRange: false, incompleteNodes: 0,
  };
}

/** Totals, chart bars and the payment split of a range. `now` is a parameter so tests can fix the clock. */
export function usageSummary(q: UsageQuery, now = Date.now()): UsageSummary {
  const { range, split, measure, filter } = q;
  const handle = readDb();
  if (!handle) return emptyUsageSummary(q, now);
  const a = usageScopeSql(handle, filter);
  const firstAt = firstRecorded(a);
  const window = rangeWindow(range, now, firstAt);
  const bucket = bucketFor(window);
  const size = (p: { bytes: number; seconds: number }): number => (measure === 'time' ? p.seconds : p.bytes);

  // One read answers the totals, the payment card, the protocols, and the bars unless they are per node.
  const rows = amounts<{ ts: number; k: PaidBy; p: string }>(a, window, ['$ts ts', 'paid_by k', 'protocol p']);
  const byPayment = perPayment<Amounts>(() => ({ ...NOTHING }));
  const protocols = new Map<string, { protocol: string; bytes: number; seconds: number }>();
  let total: Amounts = { ...NOTHING };
  for (const r of rows) {
    if (PAID_BY.includes(r.k)) byPayment[r.k] = add(byPayment[r.k], r);
    total = add(total, r);
    const p = protocols.get(r.p) ?? { protocol: r.p, bytes: 0, seconds: 0 };
    protocols.set(r.p, { ...p, bytes: p.bytes + bytesOf(r), seconds: p.seconds + r.seconds });
  }
  for (const c of carriedIn<{ k: PaidBy }>(a, window, 'paid_by k')) {
    total.sessions += c.n;
    if (PAID_BY.includes(c.k)) byPayment[c.k].sessions += c.n;
  }

  let points: SeriesPoint[];
  let keys: string[];
  if (split === 'direction') {
    keys = total.mixed ? ['tx', 'rx', 'unknown'] : ['tx', 'rx'];
    points = rows.flatMap((r) => [
      { ts: r.ts, key: 'tx', amount: r.tx, gap: Boolean(r.gap) },
      { ts: r.ts, key: 'rx', amount: r.rx, gap: Boolean(r.gap) },
      { ts: r.ts, key: 'unknown', amount: r.mixed, gap: Boolean(r.gap) },
    ]);
  } else {
    let keyed: Array<Amounts & { ts: number; key: string; gap: number }>;
    if (split === 'node' || split === 'hosting' || split === 'country') {
      const name = new Map([...a.nodes.values()].map((n) => [n.id, split === 'node' ? n.id : split === 'hosting' ? hostingOf(n) : (n.country ?? '??')]));
      keyed = amounts<{ ts: number; id: string }>(a, window, ['$ts ts', 'node_id id'], true).map((r) => Object.assign(r, { key: name.get(r.id) ?? r.id }));
    } else {
      keyed = rows.map((r) => ({ ...r, key: split === 'payment' ? r.k : split === 'protocol' ? r.p || 'unknown' : 'all' }));
    }
    const totals = new Map<string, number>();
    for (const r of keyed) totals.set(r.key, (totals.get(r.key) ?? 0) + pick(r, measure));
    let fold = (k: string): string => k;
    // Fixed orders keep one colour per payment type and hosting; the open lists show their largest.
    if (split === 'payment') keys = PAID_BY.filter((k) => k !== 'unknown' || (totals.get(k) ?? 0) > 0);
    else if (split === 'hosting') keys = totals.has('unknown') ? ['cloud','local','unknown'] : ['cloud','local'];
    else if (split === 'none') keys = ['all'];
    else ({ keys, fold } = topKeys(totals));
    points = keyed.map((r) => ({ ts: r.ts, key: fold(r.key), amount: pick(r, measure), gap: Boolean(r.gap) && measure === 'data' }));
  }

  const before = previousWindow(range, now);
  const previous = before && firstAt !== undefined && firstAt <= before.start
    ? amounts<object>(a, before, ["'all' k"]).reduce((sum, r) => sum + pick(r, measure), 0)
    : undefined;

  const state = sql(handle, `SELECT MAX(read_at) t, COALESCE(SUM(incomplete), 0) i FROM use_state WHERE 1 = 1${a.nodeSql}`).get(...a.nodeArgs) as { t: number | null; i: number };
  const lease = leased(a, window, now);
  const bars = buildBars(points, keys, window, bucket);

  return {
    range, split, measure, bucket, keys, byPayment,
    byProtocol: [...protocols.values()].filter((p) => p.bytes > 0 || p.seconds > 0).sort((x, y) => size(y) - size(x) || x.protocol.localeCompare(y.protocol)),
    start: window.start,
    end: window.end,
    rx: total.rx,
    tx: total.tx,
    mixed: total.mixed,
    seconds: total.seconds,
    sessions: total.sessions,
    bars,
    people: usersOf(a, window, range === 'all', bars, before && firstAt !== undefined && firstAt <= before.start ? before : undefined, now),
    previous,
    hours: hoursOfDay(a, window, measure),
    leasedSeconds: lease.seconds,
    leaseProviders: lease.providers,
    firstAt,
    updatedAt: state.t || undefined,
    coversRange: firstAt !== undefined && (range === 'all' || firstAt <= window.start),
    incompleteNodes: state.i,
  };
}

// ─── Users ───

/** The sessions of a window: open when it began, or started in it. The same rule everywhere. */
function inWindow(w: TimeWindow): { sql: string; args: number[] } {
  const from = Math.floor(w.start/1000);
  return { sql: 'time_to >= ? AND started < ? AND (time_to > ? OR started >= ?)', args: [from, Math.ceil(w.end / 1000), from, Math.ceil(w.start/1000)] };
}

/** A node not read for this long does not say who is connected now. */
const NOW_LIMIT_MS = 10 * 60_000;

/** Nodes that a later check found down, or whose sessions it could not read: their last list says nothing about now. */
const unread = new Set<string>();

/** Told after every status check, so "connected now" changes here at the same moment as on the node page. */
export function noteSessionsRead(nodeId: string, read: boolean): void {
  if (read) unread.delete(nodeId);
  else unread.add(nodeId);
}

/** Users with a session that was open when its node was last read, and the open sessions without a name. */
function connectedNow(a: Ask, now: number): { users: Set<string>; unnamed: number; sessions: number; nodes: number } {
  const rows = sql(a.handle, `SELECT node_id id, user, read_at readAt FROM use_sessions WHERE closed = 0${a.sql}`).all(...a.args) as Array<{ id: string; user: string | null; readAt: number }>;
  const fresh = (n: { id: string; removedAt?: number; readAt: number }): boolean => n.removedAt === undefined && !unread.has(n.id) && Math.abs(now - n.readAt) <= NOW_LIMIT_MS;
  const users = new Set<string>();
  let unnamed = 0;
  let sessions = 0;
  for (const r of rows) {
    const n = a.nodes.get(r.id);
    // Not in the node's latest list any more: the session is over, as far as we know.
    if (!n || !fresh(n) || r.readAt < Math.floor(n.readAt / 1000)) continue;
    sessions++;
    if (r.user) users.add(r.user);
    else unnamed++;
  }
  return { users, unnamed, sessions, nodes: [...a.nodes.values()].filter((n) => (!a.ids || a.ids.has(n.id)) && fresh(n)).length };
}

/** Who is connected to one node, for its live status: the same count as on the Usage page. */
export function connectedUsers(nodeId: string, now = Date.now()): { users: string[]; unnamed: number; byId: Map<string, string> } | undefined {
  const handle = db();
  if (!handle) return undefined;
  const { users, unnamed } = connectedNow(usageScopeSql(handle, { nodeId: [nodeId] }), now);
  const named = sql(handle, 'SELECT session_id id, user FROM use_sessions WHERE node_id = ? AND closed = 0 AND user IS NOT NULL').all(nodeId) as Array<{ id: string; user: string }>;
  return { users: [...users], unnamed, byId: new Map(named.map((s) => [s.id, s.user])) };
}

/** When each user was first seen, in seconds: over the whole record and all nodes, whatever the filter. */
/** First session of every user on record. Reading all of them costs most of a summary, so it is kept and each write adds its node. */
let seenFirst: { handle: Database.Database; users: Map<string, number> } | undefined;

type FirstRow = { u: string; t: number };

function firstSeen(handle: Database.Database): ReadonlyMap<string, number> {
  if (seenFirst?.handle !== handle) {
    // Kept for the whole record only: what a wallet sees changes with the wallet.
    const rows = sql(handle, 'SELECT user u, MIN(started) t FROM use_sessions WHERE user IS NOT NULL GROUP BY user').all() as FirstRow[];
    const users = new Map(rows.map((r) => [r.u, r.t]));
    if (isWalletView(handle)) return users;
    seenFirst = { handle, users };
  }
  return seenFirst.users;
}

/** After sessions or names of a node were saved. */
function addFirstSeen(handle: Database.Database, nodeId: string): void {
  if (seenFirst?.handle !== handle) return;
  for (const r of sql(handle, 'SELECT user u, MIN(started) t FROM use_sessions WHERE node_id = ? AND user IS NOT NULL GROUP BY user').all(nodeId) as FirstRow[]) {
    const old = seenFirst.users.get(r.u);
    if (old === undefined || r.t < old) seenFirst.users.set(r.u, r.t);
  }
}

function usersOf(a: Ask, w: TimeWindow, all: boolean, bars: readonly EarningsBar[], before: TimeWindow | undefined, now: number): UsagePeople {
  const cond = inWindow(w);
  const rows = sql(a.handle, `SELECT user, paid_by k, started s, time_to e FROM use_sessions WHERE ${cond.sql}${a.sql}`).raw().all(...cond.args, ...a.args) as Array<[string | null, PaidBy, number, number]>;
  const users = new Set<string>();
  const byPayment = perPayment(() => new Set<string>());
  const perBar = bars.map(() => new Set<string>());
  let unnamed = 0;
  /** The bar a moment falls in; before the first bar counts as the first. */
  const barAt = (ts: number): number => {
    let lo = 0;
    let hi = bars.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (bars[mid].start <= ts) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  };
  for (const [user, paidBy, started, end] of rows) {
    if (!user) {
      unnamed++;
      continue;
    }
    users.add(user);
    byPayment[PAID_BY.includes(paidBy) ? paidBy : 'unknown'].add(user);
    if (bars.length === 0) continue;
    const from = barAt(ms(started));
    // A session that ended exactly when a bar begins was not open in that bar.
    for (let i = from, to = barAt(Math.max(ms(started), ms(end) - 1)); i <= to; i++) perBar[i].add(user);
  }
  // Over all time everybody is new, also when a filter leaves out where the user was first seen.
  const fresh = new Set(users);
  if (!all && users.size) {
    const first = firstSeen(a.handle);
    for (const user of users) if (ms(first.get(user) ?? 0) < w.start) fresh.delete(user);
  }
  const open = connectedNow(a, now);
  let previous: { u: number; x: number } | undefined;
  if (before) {
    const c = inWindow(before);
    previous = (sql(a.handle, `SELECT COUNT(DISTINCT user) u, COALESCE(SUM(user IS NULL), 0) x FROM use_sessions WHERE ${c.sql}${a.sql}`).get(...c.args, ...a.args) as { u: number; x: number });
  }
  return {
    users: users.size,
    fresh: fresh.size,
    returning: users.size - fresh.size,
    unnamed,
    now: open.users.size,
    nowUnnamed: open.unnamed,
    nowSessions: open.sessions,
    nowNodes: open.nodes,
    previous: previous?.u,
    previousUnnamed: previous?.x,
    byPayment: Object.fromEntries(PAID_BY.map((k) => [k, byPayment[k].size])) as Record<PaidBy, number>,
    // A new user of the range is new in the first bar they show up in, so the bars add up to the range.
    bars: bars.map((b, i) => {
      let count = 0;
      for (const u of perBar[i]) if (fresh.delete(u)) count++;
      return { ...b, values: [perBar[i].size - count, count], gap: false };
    }),
  };
}

/** The users of a range with the totals of their sessions, and the sessions that name nobody. */
export function usageUsers(q: Pick<UsageQuery, 'range' | 'filter'>, page: UsageUserPage = { limit: 50, offset: 0 }, now = Date.now()): UsageUsers {
  const handle = readDb();
  if (!handle) return { total: 0, rows: [], unnamed: { ...NO_USAGE } };
  const a = usageScopeSql(handle, q.filter);
  const cond = inWindow(rangeWindow(q.range, now, 0));
  const open = connectedNow(a, now).users;
  const search = page.search?.trim().toLowerCase();
  const predicates = cond.sql + a.sql;
  const args = [...cond.args, ...a.args];
  const named = predicates + ' AND user IS NOT NULL' + (search ? ' AND instr(lower(user), ?) > 0' : '');
  const namedArgs = search ? [...args,search] : args;
  const none = sql(handle, `SELECT COUNT(*) sessions,SUM(rx) rx,SUM(tx) tx,SUM(time_to-started) seconds FROM use_sessions WHERE user IS NULL AND ${predicates}`).get(...args) as UsageTotals;
  const sort = page.sort ?? 'data';
  const first = '(SELECT MIN(f.started) FROM use_sessions f WHERE f.user=s.user)';
  // All of history from the user totals (addUserTotals): one row per user, node, payment and protocol, not a session each.
  const kept = q.range === 'all';
  const order: Record<UserSort, string> = {
    data: 'SUM(rx+tx)', time: kept ? 'SUM(seconds)' : 'SUM(time_to-started)', sessions: kept ? 'SUM(sessions)' : 'COUNT(*)', nodes: 'COUNT(DISTINCT node_id)',
    first, last: `CASE WHEN user IN (SELECT value FROM json_each(?)) THEN 9007199254740991 ELSE MAX(${kept ? 'last' : 'time_to'}) END`,
  };
  if (kept) {
    const where = `user IS NOT NULL${a.sql}` + (search ? ' AND instr(lower(user), ?) > 0' : '');
    const whereArgs = search ? [...a.args, search] : a.args;
    const found = sql(handle, `WITH page AS MATERIALIZED (
      SELECT user, ${order[sort]} rank_value, COUNT(*) OVER () total
        FROM use_users s WHERE ${where} GROUP BY user ORDER BY rank_value ${page.up ? 'ASC' : 'DESC'}, user LIMIT ? OFFSET ?
    ), details AS (
      SELECT user, SUM(sessions) sessions, COUNT(DISTINCT node_id) nodes, SUM(rx) rx, SUM(tx) tx, SUM(seconds) seconds,
        GROUP_CONCAT(DISTINCT paid_by) paid, MAX(last) last, ${first} first
        FROM use_users s WHERE user IN (SELECT user FROM page)${a.sql} GROUP BY user
    )
    SELECT details.*, page.total FROM page JOIN details USING (user) ORDER BY rank_value ${page.up ? 'ASC' : 'DESC'}, user`)
      .all(...(sort === 'last' ? [JSON.stringify([...open])] : []), ...whereArgs, page.limit, page.offset, ...a.args) as UserRow[];
    const total = found[0]?.total ?? (page.offset > 0 || page.limit === 0
      ? (sql(handle, `SELECT COUNT(DISTINCT user) n FROM use_users WHERE ${where}`).get(...whereArgs) as { n: number }).n : 0);
    return usersOut(total, found, open, none);
  }
  const direction = page.up ? 'ASC' : 'DESC';
  // A bounded range reads only its own sessions, through the time index. Grouping by wallet made SQLite walk the wallet
  // index instead, which reads every session on record: 240-290 ms for a 24 h page at 182,000 sessions
  // (db-growth.test.ts), on the main process. All of history reads every session either way; it keeps that plan.
  // A wallet's view has use_sessions as a temp view, which takes no INDEXED BY ("no such index"): SQLite plans through it.
  const by = q.range === 'all' || isWalletView(handle) ? '' : ' INDEXED BY idx_use_sessions_to';
  // Only calculate the sort metric for every wallet. The other aggregates are
  // calculated for the wallets on this page, via the user index.
  const result = sql(handle, `WITH page AS MATERIALIZED (
    SELECT user, ${order[sort]} rank_value, COUNT(*) OVER () total
      FROM use_sessions s${by} WHERE ${named} GROUP BY user ORDER BY rank_value ${direction}, user LIMIT ? OFFSET ?
  ), details AS (
    SELECT user, COUNT(*) sessions, COUNT(DISTINCT node_id) nodes, SUM(rx) rx, SUM(tx) tx,
      SUM(time_to-started) seconds, GROUP_CONCAT(DISTINCT paid_by) paid, MAX(time_to) last, ${first} first
      FROM use_sessions s${by} WHERE user IN (SELECT user FROM page) AND ${predicates} GROUP BY user
  )
  SELECT details.*, page.total FROM page JOIN details USING (user) ORDER BY rank_value ${direction}, user`)
    .all(...(sort === 'last' ? [JSON.stringify([...open])] : []), ...namedArgs, page.limit, page.offset, ...args) as UserRow[];
  const total = result[0]?.total ?? (page.offset > 0 || page.limit === 0
    ? (sql(handle, `SELECT COUNT(DISTINCT user) n FROM use_sessions WHERE ${named}`).get(...namedArgs) as { n: number }).n : 0);
  return usersOut(total, result, open, none);
}

type UserRow = { user: string; sessions: number; nodes: number; rx: number; tx: number; seconds: number; paid: string; last: number; first: number; total: number };

function usersOut(total: number, result: UserRow[], open: ReadonlySet<string>, none: UsageTotals): UsageUsers {
  return {
    total, rows:result.map(({user,sessions,nodes,rx,tx,seconds,paid,last,first}) => ({
      user,sessions,nodes,rx,tx,seconds,paidBy:PAID_BY.filter(k => paid.split(',').includes(k)),
      firstAt:ms(first),lastAt:ms(last),connected:open.has(user),
    })),
    unnamed:none.sessions ? none : {...NO_USAGE},
  };
}

function hoursOfDay(a: Ask, w: TimeWindow, measure: UsageMeasure): number[] {
  const hours = Array.from({ length: 24 }, () => 0);
  const value = measure === 'time' ? 'seconds' : 'rx + tx + mixed';
  // Whole days come from the fleet totals unless the filter asks for certain nodes.
  for (const p of windowParts(w)) {
    if (p.table === 'use_days' && !a.ids) {
      const rows = sql(a.handle, `SELECT hour h, SUM(${value}) v FROM use_hours WHERE day_ts >= ? AND day_ts < ?${a.sql} GROUP BY hour`).all(p.w.start, p.w.end, ...a.args) as Array<{ h: number; v: number }>;
      for (const r of rows) hours[r.h] += r.v;
    } else {
      const rows = sql(a.handle, `SELECT slot_ts ts, SUM(${value}) v FROM use_slots WHERE slot_ts >= ? AND slot_ts < ?${a.sql} GROUP BY slot_ts`).all(p.w.start, p.w.end, ...a.args) as Array<{ ts: number; v: number }>;
      for (const r of rows) hours[new Date(r.ts).getHours()] += r.v;
    }
  }
  return hours;
}

/** One row per node on record that matches the filter, removed ones included. */
export function usageByNode(q: Pick<UsageQuery, 'range' | 'measure' | 'filter'>, now = Date.now()): UsageNodeRow[] {
  const handle = readDb();
  if (!handle) return [];
  const window = rangeWindow(q.range, now, 0);
  const a = usageScopeSql(handle, q.filter);
  const from = q.range === 'all' ? (firstRecorded(a) ?? window.start) : window.start;
  const step = Math.max(1, (window.end - from) / TREND_STEPS) + 1e-9;
  type Sum = { total: Amounts; byPayment: Record<PaidBy, { bytes: number; seconds: number }>; trend: number[] };
  const sums = new Map<string, Sum>();
  const rows = amounts<{ id: string; k: PaidBy; t: number }>(
    a, window, ['node_id id', 'paid_by k', `MAX(0, MIN(${TREND_STEPS - 1}, CAST(($ts - ?) / ? AS INTEGER))) t`], true, [from, step],
  );
  for (const r of rows) {
    let sum = sums.get(r.id);
    if (!sum) sums.set(r.id, (sum = { total: { ...NOTHING }, byPayment: perPayment(() => ({ bytes: 0, seconds: 0 })), trend: Array.from({ length: TREND_STEPS }, () => 0) }));
    sum.total = add(sum.total, r);
    sum.byPayment[r.k].bytes += bytesOf(r);
    sum.byPayment[r.k].seconds += r.seconds;
    sum.trend[r.t] += pick(r, q.measure);
  }
  const carried = new Map(carriedIn<{ id: string }>(a, window, 'node_id id').map((c) => [c.id, c.n]));
  const cond = inWindow(window);
  const people = new Map((sql(handle, `SELECT node_id id, COUNT(DISTINCT user) u, SUM(user IS NULL) x FROM use_sessions WHERE ${cond.sql}${a.sql} GROUP BY node_id`)
    .all(...cond.args, ...a.args) as Array<{ id: string; u: number; x: number }>).map((p) => [p.id, p]));
  const lease = leased(a, window, now);
  return [...a.nodes.values()]
    .filter((n) => !a.ids || a.ids.has(n.id))
    // A removed node that never served anything is not a row.
    .filter((n) => n.removedAt === undefined || n.lastUsed > 0 || sums.has(n.id))
    .map((n) => {
      const sum = sums.get(n.id);
      const total = sum?.total ?? NOTHING;
      return {
        nodeId: n.id,
        moniker: n.moniker,
        country: n.country,
        target: n.target,
        host: n.host,
        removedAt: n.removedAt,
        ...total,
        sessions: total.sessions + (carried.get(n.id) ?? 0),
        byPayment: sum?.byPayment ?? perPayment(() => ({ bytes: 0, seconds: 0 })),
        trend: sum?.trend ?? Array.from({ length: TREND_STEPS }, () => 0),
        lastUsedAt: n.lastUsed || undefined,
        leasedSeconds: lease.byNode.get(n.id) ?? 0,
        users: people.get(n.id)?.u ?? 0,
        unnamed: people.get(n.id)?.x ?? 0,
        incomplete: n.incomplete,
        readAt: n.readAt || undefined,
      };
    });
}

/** Sessions that were open at some time in the range, newest first, with their totals from start to end. */
export function usageSessions(q: Pick<UsageQuery, 'range' | 'filter'>, page: { limit: number; offset: number; visit?: (row: UsageSessionRow) => void } & SessionOptions = { limit: 50, offset: 0 }, now = Date.now()): { total: number; rows: UsageSessionRow[] } {
  const handle = readDb();
  if (!handle) return { total: 0, rows: [] };
  const w = rangeWindow(q.range, now, 0);
  const a = usageScopeSql(handle, q.filter);
  const start = Math.floor(w.start / 1000);
  // Through the index on the end for a stretch of time, through the one on the start for everything.
  const search = page.search?.trim().toLowerCase();
  const searchWhere = search ? " AND (instr(lower(session_id), ?) OR instr(lower(user), ?) OR instr(lower(channel), ?) OR instr(lower(provider), ?) OR instr(lower(lease), ?) OR instr(lower(protocol), ?) OR node_id IN (SELECT value FROM json_each(?)))" : '';
  const matches = search ? [...a.nodes.values()].filter(n=>n.moniker?.toLowerCase().includes(search)||n.id.toLowerCase().includes(search)).map(n=>n.id) : [];
  const order = page.sort==='time' ? '(time_to-started)' : page.sort==='data' ? '(rx+tx)' : 'started';
  const cond = `FROM use_sessions WHERE started < ?${q.range === 'all' ? '' : ' AND time_to >= ? AND (time_to > ? OR started >= ?)'}${page.user ? ' AND user = ?' : ''}${a.sql}${searchWhere}`;
  const args = [Math.ceil(w.end / 1000), ...(q.range === 'all' ? [] : [start, start, Math.ceil(w.start / 1000)]), ...(page.user ? [page.user] : []), ...a.args, ...(search ? [...Array(6).fill(search),JSON.stringify(matches)] : [])];
  const total = (sql(handle, `SELECT COUNT(*) c ${cond}`).get(...args) as { c: number }).c;
  type Found = {channel:string|null; nodeId: string; id: string; paidBy: PaidBy; protocol: string; user: string | null; provider: string | null; lease: string | null; started: number; timeTo: number; rx: number; tx: number; closed: number; readAt: number; reason: string | null };
  // Page the keys first. A late page can skip hundreds of thousands of entries
  // without loading peer, channel and payment details for the skipped rows.
  const selection = `SELECT node_id, session_id, ${order} sort_key ${cond}
    ORDER BY sort_key ${page.up ? 'ASC' : 'DESC'}, session_id, node_id LIMIT ? OFFSET ?`;
  const readAt = new Map((sql(handle, 'SELECT node_id id, read_at t FROM use_state').all() as Array<{ id: string; t: number }>).map((s) => [s.id, Math.floor(s.t / 1000)]));
  const found = sql(handle, `WITH page AS MATERIALIZED (${selection})
    SELECT s.channel, s.node_id nodeId, s.session_id id, s.paid_by paidBy, s.protocol, s.user, s.provider, s.lease,
      s.started, s.time_to timeTo, s.rx, s.tx, s.closed, s.read_at readAt, s.close_reason reason
    FROM page JOIN use_sessions s USING(node_id, session_id)
    ORDER BY page.sort_key ${page.up ? 'ASC' : 'DESC'}, page.session_id, page.node_id`);
  // The node gave a later answer without this session, or it is gone: the end was never read.
  const toRow = (f: Found): UsageSessionRow => {
    const r = { ...f, moniker: a.nodes.get(f.nodeId)?.moniker, lost: a.nodes.get(f.nodeId)?.removedAt !== undefined || f.readAt < (readAt.get(f.nodeId) ?? 0) };
    return {
      nodeId: r.nodeId,
      moniker: r.moniker ?? r.nodeId.slice(0, 8),
      id: r.id,
      paidBy: r.paidBy,
      protocol: r.protocol,
      user: r.user ?? undefined,
      provider: r.provider ?? undefined,
      lease: r.lease ?? undefined,
      channel:r.channel ?? undefined,
      startedAt: ms(r.started),
      endedAt: r.closed || r.lost ? ms(r.timeTo) : undefined,
      lost: !r.closed && r.lost,
      rx: r.rx,
      tx: r.tx,
      seconds: r.timeTo - r.started,
      closeReason: r.reason ?? undefined,
    };
  };
  // An export visits each row as it is read and keeps none (DB4c: all of a year of 100 nodes held 2.7 GB). The read
  // runs to its end in this one synchronous call, so no snapshot outlives it (DB8).
  if (page.visit) {
    for (const f of found.iterate(...args, page.limit, page.offset) as IterableIterator<Found>) page.visit(toRow(f));
    return { total, rows: [] };
  }
  return { total, rows: (found.all(...args, page.limit, page.offset) as Found[]).map(toRow) };
}

const pad = (n: number): string => String(n).padStart(2, '0');
const localDay = (ts: number): string => {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

/** The whole record by calendar month in local time, newest first. */
export function usageMonths(filter: UsageFilter = {}): UsageMonth[] {
  const handle = readDb();
  if (!handle) return [];
  const a = usageScopeSql(handle, filter);
  const rows = sql(handle, `SELECT day_ts ts, paid_by k, ${SUMS} FROM ${a.ids ? 'use_days' : 'use_hours'} WHERE 1 = 1${a.sql} GROUP BY day_ts, paid_by ORDER BY day_ts`)
    .all(...a.args) as Array<Amounts & { ts: number; k: PaidBy }>;
  const months = new Map<string, UsageMonth & { from: number; to: number }>();
  for (const r of rows) {
    const month = localDay(r.ts).slice(0, 7);
    let m = months.get(month);
    if (!m) months.set(month, (m = { month, ...NOTHING, byPayment: perPayment(() => ({ bytes: 0, seconds: 0 })), nodes: 0, from: r.ts, to: r.ts }));
    Object.assign(m, add(m, r), { to: r.ts });
    m.byPayment[r.k].bytes += bytesOf(r);
    m.byPayment[r.k].seconds += r.seconds;
  }
  const used = sql(handle, `SELECT COUNT(DISTINCT node_id) c FROM use_days WHERE day_ts >= ? AND day_ts <= ? AND (rx + tx + mixed > 0 OR seconds > 0)${a.sql}`);
  return [...months.values()]
    .map(({ from, to, ...m }) => ({ ...m, nodes: (used.get(from, to, ...a.args) as { c: number }).c }))
    .sort((a, b) => b.month.localeCompare(a.month));
}

/** Bytes per node and local day or quarter hour in a window, for the Earnings page ("Data sold"). Removed nodes included. */
export function servedBytes(w: TimeWindow, per: 'day' | 'slot'): Array<{ nodeId: string; ts: number; bytes: number }> {
  const handle = readDb();
  if (!handle) return [];
  const [table, column] = per === 'day' ? ['use_days', 'day_ts'] : ['use_slots', 'slot_ts'];
  return handle
    .prepare(`SELECT node_id nodeId, ${column} ts, SUM(rx + tx + mixed) bytes FROM ${table} WHERE ${column} >= ? AND ${column} < ? GROUP BY node_id, ${column} HAVING bytes > 0`)
    .all(w.start, w.end) as Array<{ nodeId: string; ts: number; bytes: number }>;
}

/** A summary needs one total and can skip grouping all traffic by node. */
export function servedTotal(w: TimeWindow, per:'day'|'slot', nodeId?:string):number {
  if(w.start===w.end) return 0;
  const handle=readDb();
  if(!handle) return 0;
  const [table,column]=per==='day'?['use_days','day_ts']:['use_slots','slot_ts'];
  return (sql(handle,`SELECT COALESCE(SUM(rx+tx+mixed),0) bytes FROM ${table} WHERE ${column}>=? AND ${column}<?${nodeId?' AND node_id=?':''}`)
    .get(w.start,w.end,...(nodeId?[nodeId]:[])) as {bytes:number}).bytes;
}

/** The same bytes added up per node by the database, for totals over a large fleet. */
export function servedByNode(w: TimeWindow, per: 'day' | 'slot', nodeId?: string): Array<{ nodeId: string; bytes: number }> {
  const handle = readDb();
  if (!handle) return [];
  const [table, column] = per === 'day' ? ['use_days', 'day_ts'] : ['use_slots', 'slot_ts'];
  return sql(handle, `SELECT node_id nodeId, SUM(rx + tx + mixed) bytes FROM ${table} WHERE ${column} >= ? AND ${column} < ?${nodeId ? ' AND node_id = ?' : ''} GROUP BY node_id`)
    .all(w.start, w.end, ...(nodeId ? [nodeId] : [])) as Array<{ nodeId: string; bytes: number }>;
}

/** The same bytes of all nodes together, one row per local day on record. */
export function servedByDay(nodeId?: string): Array<{ ts: number; bytes: number }> {
  const handle = readDb();
  if (!handle) return [];
  return sql(handle, 'SELECT day_ts ts, SUM(rx + tx + mixed) bytes FROM use_days'+(nodeId?' WHERE node_id = ?':'')+' GROUP BY day_ts').all(...(nodeId?[nodeId]:[])) as Array<{ ts: number; bytes: number }>;
}

/** Nodes whose record of data begins after `from`, with its first local day. */
export function dataSince(from: number): Array<{ nodeId: string; since: number }> {
  const handle = readDb();
  if (!handle) return [];
  return sql(handle, 'SELECT node_id nodeId, MIN(day_ts) since FROM use_days GROUP BY node_id HAVING since > ?').all(from) as Array<{ nodeId: string; since: number }>;
}

// ─── What the window and the CLI call ───

const oneOf = <T extends string>(what: string, v: unknown, allowed: readonly T[]): T => {
  if (!allowed.includes(v as T)) throw new Error(`The ${what} must be one of ${allowed.join(' | ')}.`);
  return v as T;
};

const PROTOCOLS = ['wireguard', 'amneziawg', 'v2ray', 'xray', 'openvpn', 'hysteria2', ''] as const;

/** A query as typed by a caller; anything unknown is refused. */
export function usageQuery(v: unknown): UsageQuery {
  const q = (v ?? {}) as Record<string, unknown>;
  const f = (q.filter ?? {}) as Record<string, unknown>;
  const list = (what: string, values: unknown, check: (x: unknown) => string): string[] | undefined => {
    if (values === undefined) return undefined;
    if (!Array.isArray(values) || values.length > 2000) throw new Error(`The ${what} filter must be a list.`);
    return values.length ? [...new Set(values.map(check))] : undefined;
  };
  const query: UsageQuery = {
    range: oneOf('range', q.range ?? '30d', EARNINGS_RANGES),
    split: oneOf('split', q.split ?? 'payment', USAGE_SPLITS),
    measure: oneOf('measure', q.measure ?? 'data', USAGE_MEASURES),
    filter: {
      paidBy: list('payment', f.paidBy, (x) => oneOf('payment type', x, PAID_BY)) as PaidBy[] | undefined,
      protocol: list('protocol', f.protocol, (x) => oneOf('protocol', x, PROTOCOLS)),
      hosting: list('hosting', f.hosting, (x) => oneOf('hosting', x, ['cloud', 'local','unknown'])) as UsageFilter['hosting'],
      country: list('country', f.country, (x) => {
        if (typeof x !== 'string' || !/^([A-Za-z]{2}|\?\?)$/.test(x)) throw new Error('A country must be a two-letter code.');
        return x.toUpperCase();
      }),
      nodeId: list('node', f.nodeId, (x) => {
        if (typeof x !== 'string' || !/^[0-9a-f-]{36}$/i.test(x)) throw new Error('Invalid node id.');
        return x;
      }),
    },
  };
  if (query.split === 'direction' && query.measure === 'time') throw new Error('Time has no direction: choose another split, or the data measure.');
  return query;
}

export const usageExport = (v: unknown): UsageExport => oneOf('table', v, USAGE_EXPORTS);

const limited = (what: string, v: unknown, fallback: number, min: number, max: number): number => {
  if (v === undefined || v === null) return fallback;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) throw new Error(what === 'limit' ? `The limit must be a whole number from ${min} to ${max}.` : `The offset must be a whole number from ${min} to ${max}.`);
  return v;
};

/**
 * A read for the page, the CLI or an export fails when the record cannot be opened: an empty answer
 * would be shown as "nothing used". Writes stay silent, so a broken record never stops a status check.
 */
export async function withUsageScope<T>(read: () => T): Promise<T> {
  return withWalletScope(async () => {
    await prepareUsage();
    if (!db()) throw new Error('The usage record could not be opened.');
    return read();
  });
}

export async function readUsageSummary(q: UsageQuery, endAt?: number): Promise<UsageSummary> {
  return withUsageScope(() => usageSummary(q, endAt));
}

export async function readUsageNodes(q: UsageQuery, endAt?: number): Promise<UsageNodeRow[]> {
  return withUsageScope(() => usageByNode(q, endAt));
}

/** A wallet address, or part of one, as typed by a caller. */
const address = (what: string, v: unknown, whole: boolean): string | undefined => {
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v !== 'string' || !(whole ? /^[1-9A-HJ-NP-Za-km-z]{32,44}$/ : /^[0-9A-Za-z]{1,44}$/).test(v)) throw new Error(`The ${what} is not a wallet address.`);
  return v;
};

export async function readUsageUsers(q: UsageQuery, page: { limit?: unknown; offset?: unknown; sort?: unknown; up?: unknown; search?: unknown } = {}, endAt?: number): Promise<UsageUsers> {
  return withUsageScope(() => usageUsers(q, {
    limit: limited('limit', page.limit, 50, 1, 500),
    offset: limited('offset', page.offset, 0, 0, 100_000_000),
    sort: oneOf('sort', page.sort ?? 'data', USER_SORTS),
    up: page.up === true,
    search: address('search', page.search, false),
  }, endAt));
}

function sessionOptions(page: {sort?:unknown;search?:unknown;up?:unknown}):SessionOptions {
  if(page.search!==undefined && (typeof page.search!=='string'||page.search.length>160)) throw new Error('Invalid session search.');
  return {sort:oneOf('sort',page.sort??'started',SESSION_SORTS),search:page.search as string|undefined,up:page.up===true};
}

export async function readUsageSessions(q: UsageQuery, page: { limit?: unknown; offset?: unknown; user?: unknown;sort?:unknown;search?:unknown;up?:unknown } = {}, endAt?: number): Promise<{ total: number; rows: UsageSessionRow[] }> {
  return withUsageScope(() => usageSessions(q, { limit: limited('limit', page.limit, 50, 1, 500), offset: limited('offset', page.offset, 0, 0, 100_000_000), ...sessionOptions(page),user: address('user', page.user, true) }, endAt));
}

export async function readUsageMonths(q: UsageQuery): Promise<UsageMonth[]> {
  return withUsageScope(() => usageMonths(q.filter));
}

/** Whether anything is on record for the node, so a typed id that is neither on record nor managed can be refused. */
export async function usageKnowsNode(nodeId: string): Promise<boolean> {
  return withUsageScope(() => Boolean(readDb()?.prepare('SELECT 1 FROM use_days WHERE node_id = ? LIMIT 1').get(nodeId)));
}

/** The CSV of an export; with `out`, handed out in chunks as it is made (sessions: as read) and '' returned. */
export async function exportUsageCsv(what: UsageExport, q: UsageQuery, selection: UsageTableSelection = {}, endAt = Date.now(), out?: (chunk: string) => void): Promise<string> {
  return withUsageScope(() => {
    if (what === 'sessions') return usageSessionsCsv(q, endAt, sessionOptions(selection), out);
    const text = what === 'users' ? usageUsersCsv(q,endAt,{sort:oneOf('sort',selection.sort??'data',USER_SORTS),search:address('search',selection.search,false),up:selection.up===true}) : what === 'months' ? usageMonthsCsv(q.filter) : usageCsv(q,endAt);
    if (!out) return text;
    out(text);
    return '';
  });
}

// ─── Export ───

const cell = (v: string | number | undefined): string => {
  const s = v === undefined ? '' : String(v);
  // A leading = + - @ would run as a formula when the file is opened in a spreadsheet; some also read one after a TAB or CR.
  const safe = /^[=+\-@\t\r]/.test(s) && typeof v !== 'number' ? `'${s}` : s;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

export const reportCsv = (head: string[], rows: Iterable<Array<string | number | undefined>>): string => {
  const lines = [head.join(',')];
  for (const r of rows) lines.push(r.map(cell).join(','));
  return `${lines.join('\n')}\n`;
};

const AMOUNT_HEAD = ['data_bytes', 'downloaded_by_users_bytes', 'uploaded_by_users_bytes', 'direction_not_recorded_bytes', 'connected_seconds', 'sessions_started'];
const amountCells = (a: Amounts): number[] => [bytesOf(a), a.tx, a.rx, a.mixed, a.seconds, a.sessions];

/** Usage per local day, node, payment type and protocol. */
export function usageCsv(q: Pick<UsageQuery, 'range' | 'filter'>, now = Date.now()): string {
  const head = ['date', 'node', 'hosting', 'country', 'server', 'payment', 'protocol', ...AMOUNT_HEAD,
    'node_id', 'range', 'from_utc', 'through_exclusive_utc', 'filters'];
  const handle = readDb();
  if (!handle) return reportCsv(head, []);
  const a = usageScopeSql(handle, q.filter);
  const window = rangeWindow(q.range, now, 0);
  const scope = [q.range, new Date(window.start).toISOString(), new Date(window.end).toISOString(), JSON.stringify(q.filter)];
  type Key = { id: string; k: PaidBy; p: string };
  const days = new Map<string, Key & { day: string; a: Amounts }>();
  for (const r of amounts<Key & { ts: number }>(a, window, ['$ts ts', 'node_id id', 'paid_by k', 'protocol p'], true)) {
    const day = localDay(r.ts);
    const key = [day, r.id, r.k, r.p].join('\u0000');
    const at = days.get(key);
    if (at) at.a = add(at.a, r);
    else days.set(key, { day, id: r.id, k: r.k, p: r.p, a: add(NOTHING, r) });
  }
  return reportCsv(head, [...days.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, d]) => {
    const m = a.nodes.get(d.id);
    return [d.day, m?.moniker ?? d.id.slice(0, 8), hostingOf(m), m?.country ?? '', m?.host ?? '', d.k, d.p || 'unknown', ...amountCells(d.a), d.id, ...scope];
  }));
}

/** Lines of a CSV handed out in chunks of about 1 MB: the export never holds the whole file. */
function csvWriter(head: string[], out: (chunk: string) => void): { row: (r: Array<string | number | undefined>) => void; end: () => void } {
  let buffer = `${head.join(',')}\n`;
  return {
    row: (r) => {
      buffer += `${r.map(cell).join(',')}\n`;
      if (buffer.length >= 1_048_576) {
        out(buffer);
        buffer = '';
      }
    },
    end: () => {
      if (buffer) out(buffer);
      buffer = '';
    },
  };
}

/** The sessions CSV, as text (screens, tests) or written out as it is read (an export to a file: `out`). */
export function usageSessionsCsv(q: Pick<UsageQuery, 'range' | 'filter'>, now = Date.now(), selection:SessionOptions={}, out?: (chunk: string) => void): string {
  const parts: string[] = [];
  const csv = csvWriter(SESSION_HEAD, out ?? ((chunk) => void parts.push(chunk)));
  const scope = [q.range, new Date(rangeWindow(q.range,now,0).start).toISOString(), new Date(now).toISOString(), JSON.stringify(q.filter)];
  usageSessions(q, { ...selection, limit: -1, offset: 0, visit: (r) => csv.row([new Date(r.startedAt).toISOString(), r.endedAt ? new Date(r.endedAt).toISOString() : '', r.moniker, r.paidBy, r.protocol || 'unknown', r.user, r.provider, r.tx, r.rx, r.seconds, r.closeReason, r.id, r.lease, r.channel, r.nodeId, r.lost?'yes':'no', 'full_session', ...scope]) }, now);
  csv.end();
  return parts.join('');
}

const SESSION_HEAD = ['started', 'ended', 'node', 'payment', 'protocol', 'user', 'provider', 'downloaded_by_user_bytes', 'uploaded_by_user_bytes', 'connected_seconds', 'close_reason', 'session', 'lease', 'channel', 'node_id', 'end_estimated','amount_scope','range','from_utc','through_exclusive_utc','filters'];

/** One line per user, and a last one without an address for the sessions that name nobody. */
export function usageUsersCsv(q: Pick<UsageQuery, 'range' | 'filter'>, now = Date.now(), selection:Omit<UsageUserPage,'limit'|'offset'>={}): string {
  const { rows, unnamed } = usageUsers(q, { ...selection, limit: Number.MAX_SAFE_INTEGER, offset: 0 }, now);
  const line = (user: string, nodes: number | undefined, paid: string, u: UsageTotals, first?: number, last?: number, open?: boolean): Array<string | number | undefined> =>
    [user, nodes, paid, usageBytes(u), u.tx, u.rx, u.seconds, u.sessions, first ? new Date(first).toISOString() : '', last ? new Date(last).toISOString() : '', open === undefined ? '' : open ? 'yes' : 'no','full_session', q.range, new Date(rangeWindow(q.range,now,0).start).toISOString(),new Date(now).toISOString(),JSON.stringify(q.filter)];
  return reportCsv(
    ['user', 'nodes', 'payment', 'data_bytes', 'downloaded_by_user_bytes', 'uploaded_by_user_bytes', 'connected_seconds', 'sessions', 'first_session', 'last_session', 'connected_now','amount_scope','range','from_utc','through_exclusive_utc','filters'],
    [...rows.map((u) => line(u.user, u.nodes, u.paidBy.join(' '), u, u.firstAt, u.lastAt, u.connected)), ...(!selection.search && unnamed.sessions ? [line('not reported', undefined, '', unnamed)] : [])],
  );
}

export function usageMonthsCsv(filter: UsageFilter = {}): string {
  return reportCsv(
    ['month', ...AMOUNT_HEAD, ...PAID_BY.flatMap((k) => [`${k}_bytes`, `${k}_seconds`]), 'nodes_used'],
    usageMonths(filter).map((m) => [m.month, ...amountCells(m), ...PAID_BY.flatMap((k) => [m.byPayment[k].bytes, m.byPayment[k].seconds]), m.nodes]),
  );
}

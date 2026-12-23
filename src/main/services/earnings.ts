import { statement } from './sql-cache';
import { prepareTrafficRevenue } from './traffic-revenue';
import type Database from 'better-sqlite3';
import { log } from './logger';
import { getDB } from './metrics';
import { batchWrites } from './write-batch';
import { lookAtLog } from './checkpoint-thread';
import { isWalletView, walletView } from './wallet-db';
import { withWalletScope } from './wallet-scope';
import { readStore } from './store';
import { readProgramParams } from './chain-read';
import { servedByDay, servedByNode, servedTotal, servedBytes } from './usage';
import { NO_LEDGER, SLOT_MS, fileReading, fileSample, fileWithdrawal, slotOf, type LedgerState } from '../../shared/earned';
import { PAYMENT_TYPES, sortSlots, type ChainPayment, type PaymentType, type SortedSlot } from '../../shared/payments';
import { bucketFor, bucketStart, buildBars, nextBucket, previousWindow, rangeWindow, topKeys, type SeriesPoint, type TimeWindow } from '../../shared/earnings-range';
import {
  EARNINGS_RANGES,
  EARNINGS_SPLITS,
  type AppEvent,
  type DeployedNode,
  type EarningsNodeRow,
  type EarningsQuery,
  type EarningsRange,
  type EarningsSummary,
  type ReceiptAmounts,
  type ReceiptFeeReport,
  type ReceiptFeeSource,
  type ReceiptTotals,
  type NodeDeployTarget,
  type Payout,
  type PayoutKind,
  EARNINGS_EXPORTS,
  TREND_STEPS,
  type EarningsExport,
  type LedgerExport,
  type EarningsMonth,
} from '../../shared/types';

/**
 * The earnings ledger: what every node earned and when, and every payout to the wallet.
 *
 * The chain keeps only what a node holds NOW, so history has to be recorded as it happens: each
 * reading's increase is filed under the quarter hour it was read in (`earn_slots`). Unlike the raw
 * samples in metrics.ts, the ledger is kept when a node is removed, so totals never drop.
 *
 *   earn_slots    node, quarter hour → base units earned, bytes served, gap flag
 *   earn_state    node → running total (the EarnedState of shared/earned.ts) and last reading time
 *   earn_nodes    node → name, country, hosting, server; kept after removal
 *   earn_payouts  every transfer of earnings out of a node
 *   earn_payments every payment collected on chain, P2P or from a subscription provider (filled by payments.ts)
 *   earn_sorted   node, quarter hour → how much of earn_slots came from each of the two; earn_sorted_days per day
 *
 * Amounts are stored in base units and returned in display tDVPN. Display only: nothing here
 * signs or decides a transaction.
 */

const BASE = 1_000_000;
const display = (base: number): number => base / BASE;

type NodeMeta = Pick<DeployedNode, 'id' | 'moniker' | 'name' | 'country' | 'target' | 'host'>;

// ─── Tables ───

let ready: Database.Database | null = null;
let readyZone: string | undefined;

/** The database with the earnings tables, for payments.ts; null when it cannot be opened. */
export const earningsDb = (): Database.Database | null => db();

/** For the pages, the CLI and the exports: without the nodes of other wallets. */
export function readDb(): Database.Database | null {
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
    if (ready === handle) {
      const zone = timeZone();
      if (zone !== readyZone) {
        rebuildDays(handle);
        readyZone = zone;
      }
      return handle;
    }
    handle.exec(`
      CREATE TABLE IF NOT EXISTS earn_slots (
        node_id TEXT    NOT NULL,
        slot_ts INTEGER NOT NULL,
        earned  INTEGER NOT NULL DEFAULT 0,
        bytes   INTEGER NOT NULL DEFAULT 0,
        gap     INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (node_id, slot_ts)
      );
      CREATE INDEX IF NOT EXISTS idx_earn_slots_ts ON earn_slots(slot_ts);
      CREATE TABLE IF NOT EXISTS earn_state (
        node_id    TEXT PRIMARY KEY,
        total      INTEGER NOT NULL DEFAULT 0,
        last       INTEGER NOT NULL DEFAULT 0,
        zero_since INTEGER NOT NULL DEFAULT 0,
        last_at    INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS earn_nodes (
        node_id    TEXT PRIMARY KEY,
        moniker    TEXT NOT NULL DEFAULT '',
        country    TEXT,
        target     TEXT,
        host       TEXT,
        first_ts   INTEGER NOT NULL,
        removed_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS earn_payouts (
        id      TEXT PRIMARY KEY,
        node_id TEXT    NOT NULL,
        ts      INTEGER NOT NULL,
        amount  INTEGER NOT NULL,
        tx      TEXT,
        kind    TEXT    NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_earn_payouts_ts ON earn_payouts(ts);
      CREATE TABLE IF NOT EXISTS earn_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS earn_days (
        node_id TEXT NOT NULL,
        day_ts INTEGER NOT NULL,
        earned INTEGER NOT NULL DEFAULT 0,
        bytes INTEGER NOT NULL DEFAULT 0,
        gap INTEGER NOT NULL DEFAULT 0,
        last_slot INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (node_id, day_ts)
      );
      CREATE INDEX IF NOT EXISTS idx_earn_days_ts ON earn_days(day_ts);
      CREATE TABLE IF NOT EXISTS earn_payments (
        node_id TEXT NOT NULL, signature TEXT NOT NULL, idx INTEGER NOT NULL, ts INTEGER NOT NULL, type TEXT NOT NULL, position TEXT NOT NULL,
        paid INTEGER NOT NULL, fee INTEGER NOT NULL, net INTEGER NOT NULL, cumulative INTEGER NOT NULL,
        PRIMARY KEY (node_id, signature, idx)
      );
      CREATE INDEX IF NOT EXISTS idx_earn_payments_ts ON earn_payments(ts);
      CREATE INDEX IF NOT EXISTS idx_earn_payments_position ON earn_payments(position, ts);
      CREATE TABLE IF NOT EXISTS earn_stream_receipts (
        node_id TEXT NOT NULL, signature TEXT NOT NULL, idx INTEGER NOT NULL, PRIMARY KEY (node_id, signature, idx)
      );
      CREATE TABLE IF NOT EXISTS earn_direct_parts (
        node_id TEXT NOT NULL, slot_ts INTEGER NOT NULL, signature TEXT NOT NULL, idx INTEGER NOT NULL, amount INTEGER NOT NULL,
        PRIMARY KEY (node_id, slot_ts, signature, idx)
      );
      CREATE INDEX IF NOT EXISTS idx_earn_direct_slot ON earn_direct_parts(slot_ts);
      CREATE TABLE IF NOT EXISTS earn_receipt_gaps (
        node_id TEXT NOT NULL, signature TEXT NOT NULL, ts INTEGER,
        reason TEXT NOT NULL, PRIMARY KEY (node_id, signature)
      );
      CREATE TABLE IF NOT EXISTS earn_positions (position TEXT PRIMARY KEY, type TEXT NOT NULL, payer TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS earn_scan (node_id TEXT PRIMARY KEY, address TEXT NOT NULL, last_signature TEXT, scanned_at INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS earn_sorted (
        node_id TEXT NOT NULL, slot_ts INTEGER NOT NULL, p2p INTEGER NOT NULL DEFAULT 0, subscription INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (node_id, slot_ts)
      );
      CREATE INDEX IF NOT EXISTS idx_earn_sorted_ts ON earn_sorted(slot_ts);
      CREATE TABLE IF NOT EXISTS earn_sorted_days (
        node_id TEXT NOT NULL, day_ts INTEGER NOT NULL, p2p INTEGER NOT NULL DEFAULT 0, subscription INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (node_id, day_ts)
      );
      CREATE INDEX IF NOT EXISTS idx_earn_sorted_days_ts ON earn_sorted_days(day_ts);
      CREATE TABLE IF NOT EXISTS earn_dayhours (day_ts INTEGER NOT NULL, hour INTEGER NOT NULL, earned INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day_ts, hour));
    `);
    if (!handle.prepare("SELECT 1 FROM pragma_table_info('earn_payouts') WHERE name='destination'").get()) {
      handle.exec('ALTER TABLE earn_payouts ADD COLUMN destination TEXT');
    }
    const columns = handle.prepare("SELECT name FROM pragma_table_info('earn_state')").all() as Array<{ name: string }>;
    if (!columns.some((c) => c.name === 'last_fees')) handle.exec('ALTER TABLE earn_state ADD COLUMN last_fees INTEGER NOT NULL DEFAULT -1');
    backfillSamples(handle);
    if (!metaGet(handle, 'first_ts_v2')) {
      // first_ts once held the node's creation time. It is the time of the first reading: the first
      // amount on record when there is one, else unknown (0) until the next reading sets it.
      handle.exec(`UPDATE earn_nodes SET first_ts = COALESCE((SELECT MIN(t) FROM (
        SELECT MIN(slot_ts) t FROM earn_slots s WHERE s.node_id = earn_nodes.node_id
        UNION ALL SELECT MIN(ts) FROM node_samples m WHERE m.node_id = earn_nodes.node_id)), 0)`);
      metaSet(handle, 'first_ts_v2', '1');
    }
    if (!daysInStep(handle)) rebuildDays(handle);
    if (!metaGet(handle, 'direct_parts_v1')) {
      handle.transaction(() => {
        const nodes = handle.prepare("SELECT DISTINCT node_id id FROM earn_payments WHERE type = 'p2p'").all() as { id: string }[];
        for (const { id } of nodes) sortNodeEarnings(handle, id);
        metaSet(handle, 'direct_parts_v1', '1');
      })();
    }
    prepareTrafficRevenue(handle);
    ready = handle;
    readyZone = timeZone();
    return ready;
  } catch (err) {
    log.error('earnings ledger unavailable', { err: (err as Error).message });
    return null;
  }
}

const metaGet = (handle: Database.Database, key: string): string | undefined =>
  (handle.prepare('SELECT value FROM earn_meta WHERE key = ?').get(key) as { value: string } | undefined)?.value;

const metaSet = (handle: Database.Database, key: string, value: string): void => {
  handle.prepare('INSERT OR REPLACE INTO earn_meta (key, value) VALUES (?, ?)').run(key, value);
};

// ─── Writes ───

const SLOT_ADD = `INSERT INTO earn_slots (node_id, slot_ts, earned, bytes, gap) VALUES (?, ?, ?, ?, ?)
  ON CONFLICT(node_id, slot_ts) DO UPDATE SET earned = earned + excluded.earned, bytes = bytes + excluded.bytes, gap = MAX(gap, excluded.gap)`;
const DAY_ADD = `INSERT INTO earn_days (node_id, day_ts, earned, bytes, gap, last_slot) VALUES (?, ?, ?, ?, ?, ?)
  ON CONFLICT(node_id, day_ts) DO UPDATE SET earned = earned + excluded.earned, bytes = bytes + excluded.bytes, gap = MAX(gap, excluded.gap), last_slot = MAX(last_slot, excluded.last_slot)`;
const HOUR_ADD = 'INSERT INTO earn_dayhours (day_ts, hour, earned) VALUES (?, ?, ?) ON CONFLICT(day_ts, hour) DO UPDATE SET earned = earned + excluded.earned';

/**
 * One amount into the ledger. The quarter hours are the record; the same amount also goes into the
 * totals per local day (earn_days, earn_dayhours), which long ranges are read from: a fleet of a
 * thousand nodes files millions of quarter hours in a few months. Call inside a transaction.
 */
function addSlot(handle: Database.Database, nodeId: string, slot: number, earned: number, bytes: number, gap: boolean): void {
  const day = bucketStart(slot, 'day');
  statement(handle, SLOT_ADD).run(nodeId, slot, earned, bytes, gap ? 1 : 0);
  statement(handle, DAY_ADD).run(nodeId, day, earned, bytes, gap ? 1 : 0, earned > 0 ? slot : 0);
  if (earned > 0) handle.prepare(HOUR_ADD).run(day, new Date(slot).getHours(), earned);
}

const timeZone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone || String(new Date().getTimezoneOffset());

/** The day totals were built in this time zone and add up to the quarter hours. */
function daysInStep(handle: Database.Database): boolean {
  if (metaGet(handle, 'days_zone') !== timeZone()) return false;
  const sum = (table: string): { e: number; b: number } =>
    handle.prepare(`SELECT COALESCE(SUM(earned), 0) e, COALESCE(SUM(bytes), 0) b FROM ${table}`).get() as { e: number; b: number };
  const [slots, days] = [sum('earn_slots'), sum('earn_days')];
  return slots.e === days.e && slots.b === days.b;
}

/** Build the day totals again from the quarter hours: first run, or the computer moved to another time zone. */
function rebuildDays(handle: Database.Database): void {
  type Day = { e: number; b: number; g: number; last: number };
  const nodes = new Map<string, Map<number, Day>>();
  const hours = new Map<number, number[]>();
  const where = new Map<number, { day: number; hour: number }>();
  const slots = handle.prepare('SELECT node_id id, slot_ts ts, earned e, bytes b, gap g FROM earn_slots').iterate() as IterableIterator<{ id: string; ts: number; e: number; b: number; g: number }>;
  for (const r of slots) {
    let at = where.get(r.ts);
    if (!at) where.set(r.ts, (at = { day: bucketStart(r.ts, 'day'), hour: new Date(r.ts).getHours() }));
    let days = nodes.get(r.id);
    if (!days) nodes.set(r.id, (days = new Map()));
    let d = days.get(at.day);
    if (!d) days.set(at.day, (d = { e: 0, b: 0, g: 0, last: 0 }));
    d.e += r.e;
    d.b += r.b;
    d.g = Math.max(d.g, r.g);
    if (r.e > 0) {
      d.last = Math.max(d.last, r.ts);
      let h = hours.get(at.day);
      if (!h) hours.set(at.day, (h = NO_HOURS()));
      h[at.hour] += r.e;
    }
  }
  handle.transaction(() => {
    handle.exec('DELETE FROM earn_days; DELETE FROM earn_dayhours;');
    const day = handle.prepare('INSERT INTO earn_days (node_id, day_ts, earned, bytes, gap, last_slot) VALUES (?, ?, ?, ?, ?, ?)');
    for (const [id, days] of nodes) for (const [ts, d] of days) day.run(id, ts, d.e, d.b, d.g, d.last);
    const hour = handle.prepare('INSERT INTO earn_dayhours (day_ts, hour, earned) VALUES (?, ?, ?)');
    for (const [ts, h] of hours) h.forEach((e, i) => e > 0 && hour.run(ts, i, e));
    handle.exec('DELETE FROM earn_sorted_days');
    const sorted = handle.prepare('SELECT node_id id, slot_ts slot, p2p, subscription FROM earn_sorted').all() as Array<{ id: string } & SortedSlot>;
    const addSortedDay = sortedDayWriter(handle);
    for (const r of sorted) addSortedDay(r.id, r);
    metaSet(handle, 'days_zone', timeZone());
  })();
  if (nodes.size) log.info('earnings day totals built', { nodes: nodes.size });
}

/** Adds sorted quarter hours to their day. Compiled once per sort: per quarter hour it cost seconds on a large ledger. */
function sortedDayWriter(handle: Database.Database): (nodeId: string, s: SortedSlot) => void {
  const add = handle.prepare(
    `INSERT INTO earn_sorted_days (node_id, day_ts, p2p, subscription) VALUES (?, ?, ?, ?)
     ON CONFLICT(node_id, day_ts) DO UPDATE SET p2p = p2p + excluded.p2p, subscription = subscription + excluded.subscription`,
  );
  return (nodeId, s) => add.run(nodeId, bucketStart(s.slot, 'day'), s.p2p, s.subscription);
}

/** Split a node's entries by payment type again, from its payments. Call after new payments or readings. */
export function sortEarnings(nodeId: string): void {
  const handle = db();
  if (!handle) return;
  sortNodeEarnings(handle, nodeId);
}

function sortNodeEarnings(handle: Database.Database, nodeId: string): void {
  const slots = handle.prepare('SELECT slot_ts slot, earned FROM earn_slots WHERE node_id = ? AND earned > 0').all(nodeId) as Array<{ slot: number; earned: number }>;
  const payments = handle.prepare('SELECT ts at, net, type, signature, idx FROM earn_payments WHERE node_id = ?').all(nodeId) as Array<Pick<ChainPayment, 'at' | 'net' | 'type' | 'signature'> & { idx: number }>;
  handle.transaction(() => {
    handle.prepare('DELETE FROM earn_direct_parts WHERE node_id = ?').run(nodeId);
    const part = handle.prepare('INSERT INTO earn_direct_parts (node_id, slot_ts, signature, idx, amount) VALUES (?, ?, ?, ?, ?)');
    const sorted = sortSlots(slots, payments, SLOT_MS, (slot, p, amount) => {
      if (p.type === 'p2p') part.run(nodeId, slot, p.signature, p.idx, amount);
    });
    handle.prepare('DELETE FROM earn_sorted WHERE node_id = ?').run(nodeId);
    handle.prepare('DELETE FROM earn_sorted_days WHERE node_id = ?').run(nodeId);
    const save = handle.prepare('INSERT INTO earn_sorted (node_id, slot_ts, p2p, subscription) VALUES (?, ?, ?, ?)');
    const addSortedDay = sortedDayWriter(handle);
    for (const s of sorted) {
      save.run(nodeId, s.slot, s.p2p, s.subscription);
      addSortedDay(nodeId, s);
    }
  })();
}

/** Earned by a node and not yet known to be P2P or from a subscription, in base units. */
export function unsortedEarned(nodeId: string): number {
  const handle = db();
  if (!handle) return 0;
  const r = handle
    .prepare('SELECT COALESCE((SELECT SUM(earned) FROM earn_days WHERE node_id = ?), 0) - COALESCE((SELECT SUM(p2p + subscription) FROM earn_sorted_days WHERE node_id = ?), 0) u')
    .get(nodeId, nodeId) as { u: number };
  return Math.max(0, r.u);
}

/** For tests that fill the quarter hours directly. */
export function rebuildEarningsDays(): void {
  const handle = db();
  if (handle) rebuildDays(handle);
}

const NO_HOURS = (): number[] => Array.from({ length: 24 }, () => 0);

const STATE_SAVE = 'INSERT OR REPLACE INTO earn_state (node_id, total, last, zero_since, last_at, last_fees) VALUES (?, ?, ?, ?, ?, ?)';
const saveState = (handle: Database.Database, nodeId: string, s: LedgerState): void => {
  handle.prepare(STATE_SAVE).run(nodeId, s.total, s.last, s.zeroSince ? 1 : 0, s.lastAt, s.fees);
};

/** The chain slot of the newest reading filed per node: an answer from a lagging RPC server is older and is dropped. */
const lastSlots = new Map<string, number>();
/** Nodes whose first reading time is already on record (this run). */
const firstSeen = new Set<string>();
/** Nodes removed in this run, and when: a status check still in flight must not bring them back. */
const removedNow = new Map<string, number>();
/** A check that was running when its node was removed ends within this time. A reading after it means the node was added again. */
const LATE_CHECK_MS = 3 * 60_000;
/** The program's fee rate, once read. */
let feeRateBps: number | undefined;

/** The program's fee rate in basis points, as last read from the chain. */
export function noteFeeRate(bps: number): void {
  if (Number.isFinite(bps) && bps >= 0) feeRateBps = bps;
}

const states = new Map<string, { state: LedgerState; savedAt: number }>();
const knownMeta = new Map<string, string>();
/** A reading that changes nothing is saved at most this often; its time is only needed to spot a gap after a restart. */
const IDLE_SAVE_MS = 10 * 60_000;

function loadState(handle: Database.Database, nodeId: string): LedgerState {
  const cached = states.get(nodeId);
  if (cached) return cached.state;
  const r = handle.prepare('SELECT total, last, zero_since z, last_at a, last_fees f FROM earn_state WHERE node_id = ?').get(nodeId) as
    | { total: number; last: number; z: number; a: number; f: number }
    | undefined;
  const state: LedgerState = r ? { total: r.total, last: r.last, zeroSince: Boolean(r.z), lastAt: r.a, fees: r.f } : NO_LEDGER;
  states.set(nodeId, { state, savedAt: r ? r.a : 0 });
  return state;
}

function saveNode(handle: Database.Database, node: NodeMeta, ts: number): void {
  const moniker = node.moniker || node.name || '';
  const sig = [moniker, node.country ?? '', node.target, node.host ?? ''].join('\u0000');
  if (knownMeta.get(node.id) === sig) return;
  handle
    .prepare(
      `INSERT INTO earn_nodes (node_id, moniker, country, target, host, first_ts) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(node_id) DO UPDATE SET moniker = excluded.moniker,
         country = COALESCE(NULLIF(excluded.country, ''), earn_nodes.country), target = excluded.target, host = excluded.host`,
    )
    .run(node.id, moniker, node.country?.toUpperCase() ?? null, node.target, node.host ?? null, ts);
  knownMeta.set(node.id, sig);
}

/**
 * File a reading of the node's on-chain revenue (base units), taken now. Returns everything the
 * node has earned on record, in base units; undefined when the ledger is unavailable. Safe to call
 * from every status check: the same value twice adds nothing.
 */
export function recordReading(node: NodeMeta, ts: number, revenue: number, read: { slot?: number; fees?: number; raiseOnly?: boolean } = {}): number | undefined {
  const handle = db();
  if (!handle) return undefined;
  try {
    const before = loadState(handle, node.id);
    const removedAt = removedNow.get(node.id);
    if (removedAt !== undefined) {
      // Removed while this check was running: the removal filed the last reading itself.
      if (ts - removedAt < LATE_CHECK_MS) return before.total;
      // Read again long after: the node was added back under the same id (Reconnect server).
      removedNow.delete(node.id);
      handle.prepare('UPDATE earn_nodes SET removed_at = NULL WHERE node_id = ?').run(node.id);
    }
    // A reading with no chain slot (taken through the node image) cannot be told from an old answer when it is lower.
    if (read.raiseOnly && revenue < before.last) return before.total;
    if (read.slot !== undefined) {
      const newest = lastSlots.get(node.id);
      // An older view of the chain than one already filed: counting it would add a withdrawn amount again.
      if (newest !== undefined && read.slot < newest) return before.total;
      lastSlots.set(node.id, read.slot);
    }
    const { state, entry } = fileReading(before, ts, revenue, { fees: read.fees, feeBps: feeRateBps });
    const changed = state.total !== before.total || state.last !== before.last || state.zeroSince !== before.zeroSince || state.fees !== before.fees;
    const savedAt = states.get(node.id)?.savedAt ?? 0;
    if (changed || ts - savedAt > IDLE_SAVE_MS) {
      handle.transaction(() => {
        saveNode(handle, node, ts);
        if (!firstSeen.has(node.id)) {
          handle.prepare('UPDATE earn_nodes SET first_ts = ? WHERE node_id = ? AND first_ts = 0').run(ts, node.id);
          firstSeen.add(node.id);
        }
        if (entry) addSlot(handle, node.id, entry.slot, entry.earned, 0, entry.gap);
        saveState(handle, node.id, state);
      })();
      states.set(node.id, { state, savedAt: ts });
    } else {
      states.set(node.id, { state, savedAt });
    }
    return state.total;
  } catch (err) {
    log.debug('earnings reading not saved', { id: node.id, err: (err as Error).message });
    return undefined;
  }
}

/**
 * This app just withdrew the node's revenue (all of it: the program pays out the whole amount). The
 * next reading then starts from zero, so earnings collected since are counted and the withdrawn amount is not. Readings
 * of the chain as it was up to `slot` are dropped from here on: they still show the old amount.
 */
export function recordWithdrawal(nodeId: string, slot?: number): void {
  const handle = db();
  if (!handle) return;
  try {
    const state = fileWithdrawal(loadState(handle, nodeId));
    saveState(handle, nodeId, state);
    states.set(nodeId, { state, savedAt: Date.now() });
    if (slot !== undefined) lastSlots.set(nodeId, Math.max(lastSlots.get(nodeId) ?? 0, slot + 1));
  } catch (err) {
    log.warn('withdrawal not filed in the earnings ledger', { id: nodeId, err: (err as Error).message });
  }
}

/** Everything the node has earned on record, in base units, without a new reading. */
export function lifetimeEarned(nodeId: string): number | undefined {
  const handle = db();
  if (!handle) return undefined;
  try {
    return loadState(handle, nodeId).total;
  } catch (err) {
    log.debug('earnings total not read', { id: nodeId, err: (err as Error).message });
    return undefined;
  }
}

/** Earned on record and not yet paid out, in display tDVPN; undefined when the ledger is unavailable. */
export function unpaidEarned(nodeId: string): number | undefined {
  const handle = db();
  if (!handle) return undefined;
  try {
    const paid = (handle.prepare('SELECT COALESCE(SUM(amount), 0) a FROM earn_payouts WHERE node_id = ?').get(nodeId) as { a: number }).a;
    return Math.max(0, display(loadState(handle, nodeId).total - paid));
  } catch (err) {
    log.debug('unpaid earnings not read', { id: nodeId, err: (err as Error).message });
    return undefined;
  }
}

/** Bytes the node served since the last poll. */
export function recordTraffic(nodeId: string, ts: number, bytes: number): void {
  if (!(bytes > 0)) return;
  const handle = db();
  if (!handle) return;
  try {
    handle.transaction(() => addSlot(handle, nodeId, slotOf(ts), 0, Math.round(bytes), false))();
  } catch (err) {
    log.debug('earnings traffic not saved', { id: nodeId, err: (err as Error).message });
  }
}

export interface PayoutRecord {
  destination?: string;
  /** Stable id: recording the same payout twice keeps one row. */
  id: string;
  node: NodeMeta;
  at: number;
  /** Display tDVPN. */
  amountDVPN: number;
  txHash?: string;
  kind: PayoutKind;
}

/** Earnings that left a node: a withdrawal, or the part of a removal sweep beyond the bond. */
export function recordPayout(p: PayoutRecord): void {
  if (!(p.amountDVPN > 0)) return;
  const handle = db();
  if (!handle) return;
  try {
    handle.transaction(() => {
      if (!handle.prepare('SELECT 1 FROM earn_nodes WHERE node_id = ?').get(p.node.id)) saveNode(handle, p.node, p.at);
      handle
        .prepare('INSERT OR IGNORE INTO earn_payouts (id, node_id, ts, amount, tx, kind, destination) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(p.id, p.node.id, p.at, Math.round(p.amountDVPN * BASE), p.txHash ?? null, p.kind, p.destination ?? null);
    })();
  } catch (err) {
    log.warn('payout not recorded', { id: p.node.id, err: (err as Error).message });
  }
}

/** Keep the node's last known metadata with its ledger when it leaves the app. */
export function markRemoved(node: NodeMeta | string, at = Date.now()): void {
  const nodeId = typeof node === 'string' ? node : node.id;
  removedNow.set(nodeId, at);
  states.delete(nodeId);
  try {
    const handle = db();
    if (!handle) return;
    handle.transaction(() => {
      if (typeof node !== 'string') saveNode(handle, node, 0);
      handle.prepare('UPDATE earn_nodes SET removed_at = ? WHERE node_id = ? AND removed_at IS NULL').run(at, nodeId);
    })();
  } catch (err) {
    log.debug('earnings removal not saved', { id: nodeId, err: (err as Error).message });
  } finally {
    knownMeta.delete(nodeId);
  }
}

// ─── One-time import of what was recorded before the ledger existed ───

/** The raw samples of metrics.ts, folded the way readings are filed now. Runs once. */
function backfillSamples(handle: Database.Database): void {
  if (metaGet(handle, 'samples_imported')) return;
  // One node at a time: sqlite cannot write while a read of the same connection is still open.
  const ids = (handle.prepare('SELECT DISTINCT node_id id FROM node_samples').all() as Array<{ id: string }>).map((r) => r.id);
  const samples = handle.prepare('SELECT ts, earnings_udvpn e, transfer_in i, transfer_out o FROM node_samples WHERE node_id = ? ORDER BY ts');
  let nodes = 0;
  handle.transaction(() => {
    for (const id of ids) {
      const rows = samples.all(id) as Array<{ ts: number; e: number; i: number | null; o: number | null }>;
      if (!rows.length) continue;
      let state = NO_LEDGER;
      for (const r of rows) {
        const filed = fileSample(state, r.ts, r.e);
        state = filed.state;
        const bytes = (r.i ?? 0) + (r.o ?? 0);
        if (filed.entry || bytes > 0) addSlot(handle, id, filed.entry?.slot ?? slotOf(r.ts), filed.entry?.earned ?? 0, bytes, Boolean(filed.entry?.gap));
      }
      saveState(handle, id, state);
      handle.prepare('INSERT OR IGNORE INTO earn_nodes (node_id, first_ts) VALUES (?, ?)').run(id, rows[0].ts);
      nodes++;
    }
    metaSet(handle, 'samples_imported', String(Date.now()));
  })();
  if (nodes) log.info('earnings ledger built from saved samples', { nodes });
}

const titleMoniker = (e: AppEvent): string =>
  /^Revenue withdrawn from (.+)$/.exec(e.title)?.[1] ?? /^Swept (.+)'s key back to the wallet$/.exec(e.title)?.[1] ?? '';

let prepared: Promise<void> | undefined;

/**
 * Names of the nodes in the store, and the payouts the event log still holds. The node part runs at
 * every start (names change); the payouts are imported once.
 */
export function prepareEarnings(): Promise<void> {
  if (prepared) return prepared;
  const handle = db();
  if (!handle) return Promise.resolve();
  prepared = (async () => {
    try {
      const store = await readStore();
      const importPayouts = !metaGet(handle, 'events_imported');
      handle.transaction(() => {
        const managed = new Set(store.nodes.map((n) => n.id));
        // The time of the first reading is not known yet (0): a node's creation time is not when it was first read.
        for (const n of store.nodes) saveNode(handle, n, 0);
        const back = handle.prepare('UPDATE earn_nodes SET removed_at = NULL WHERE node_id = ? AND removed_at IS NOT NULL');
        for (const id of managed) if (!removedNow.has(id)) back.run(id);
        // On record but no longer in the app (its samples were imported after it was removed): it is a removed node.
        const open = handle.prepare('SELECT node_id id FROM earn_nodes WHERE removed_at IS NULL').all() as Array<{ id: string }>;
        const gone = handle.prepare('UPDATE earn_nodes SET removed_at = COALESCE((SELECT NULLIF(last_at, 0) FROM earn_state st WHERE st.node_id = earn_nodes.node_id), ?) WHERE node_id = ?');
        for (const { id } of open) if (!managed.has(id)) gone.run(Date.now(), id);
        // Nodes with nothing on record: removed before the ledger existed.
        const unknown = new Set<string>();
        const bonded = new Set(store.events.filter((e) => e.kind === 'bond-withdrawn' && e.relatedNodeId).map((e) => e.relatedNodeId!));
        const unpaid = handle.prepare('SELECT COALESCE((SELECT total FROM earn_state WHERE node_id = ?), 0) - COALESCE((SELECT SUM(amount) FROM earn_payouts WHERE node_id = ?), 0) u');
        // Oldest first, so each payout is held to what the node had earned and not yet paid at that point.
        const events = [...store.events].sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
        for (const e of events) {
          const kind: PayoutKind | undefined = e.kind === 'withdraw-sent' ? 'withdraw' : e.kind === 'funds-swept' ? 'sweep' : undefined;
          if (!kind || !e.relatedNodeId || !(e.amountDVPN && e.amountDVPN > 0)) continue;
          // After the first import this runs again at every start, for one case: the app was closed
          // between a payout's transaction and its ledger row. Only events that carry their
          // transaction are taken (it is the row's id, so nothing is kept twice), and only for
          // nodes the ledger already knows.
          if (!importPayouts && (!e.txHash || !handle.prepare('SELECT 1 FROM earn_state WHERE node_id = ?').get(e.relatedNodeId))) continue;
          const at = Date.parse(e.timestamp);
          const wanted = Math.round(e.amountDVPN * BASE);
          if (importPayouts && !managed.has(e.relatedNodeId) && (unknown.has(e.relatedNodeId) || !handle.prepare('SELECT 1 FROM earn_state WHERE node_id = ?').get(e.relatedNodeId))) {
            // A revenue withdrawal of a node that was never read: the withdrawal is the only proof of
            // what it earned, so the same amount goes on record as earned at that moment (a striped bar).
            unknown.add(e.relatedNodeId);
            // A sweep also brings back funding (a failed deploy). It is earnings only when the node's bond came
            // back too: the node was registered, and the event's amount is already what was swept beyond the bond.
            if (kind === 'withdraw' || bonded.has(e.relatedNodeId)) {
              const s = loadState(handle, e.relatedNodeId);
              const state: LedgerState = { ...s, total: s.total + wanted, lastAt: Math.max(s.lastAt, at) };
              addSlot(handle, e.relatedNodeId, slotOf(at), wanted, 0, true);
              saveState(handle, e.relatedNodeId, state);
              states.set(e.relatedNodeId, { state, savedAt: Date.now() });
            }
          }
          if (!managed.has(e.relatedNodeId)) {
            // A node removed before the ledger existed: its name is only in the event's title.
            handle
              .prepare('INSERT OR IGNORE INTO earn_nodes (node_id, moniker, first_ts, removed_at) VALUES (?, ?, ?, ?)')
              .run(e.relatedNodeId, titleMoniker(e), 0, at);
          }
          // A node key can also hold funding that came back; only what the ledger has as earned and unpaid is a payout.
          // A sweep counts only for a node that earned.
          if (kind === 'sweep' && !(loadState(handle, e.relatedNodeId).total > 0)) continue;
          const amount = Math.min(wanted, (unpaid.get(e.relatedNodeId, e.relatedNodeId) as { u: number }).u);
          if (!(amount > 0)) continue;
          // The same id a live payout gets (its transaction), so one payout is never kept twice.
          handle
            .prepare('INSERT OR IGNORE INTO earn_payouts (id, node_id, ts, amount, tx, kind) VALUES (?, ?, ?, ?, ?, ?)')
            .run(e.txHash ?? e.id, e.relatedNodeId, at, amount, e.txHash ?? null, kind);
        }
        if (importPayouts) metaSet(handle, 'events_imported', String(Date.now()));
      })();
    } catch (err) {
      prepared = undefined;
      log.warn('earnings ledger could not be prepared', { err: (err as Error).message });
    }
  })();
  return prepared;
}

// ─── Reads ───

const KEY_SQL: Record<Exclude<NonNullable<EarningsQuery['split']>, 'payment'>, string> = {
  hosting: "CASE WHEN n.target = 'local' THEN 'local' WHEN n.target = 'remote' THEN 'cloud' ELSE 'unknown' END",
  country: "COALESCE(NULLIF(n.country, ''), '??')",
  none: "'all'",
};

function firstRecorded(handle: Database.Database, nodeId?: string): number | undefined {
  const r = handle
    .prepare(`SELECT MIN(first_ts) t FROM earn_nodes WHERE first_ts > 0${nodeId ? ' AND node_id = ?' : ''}`)
    .get(...(nodeId ? [nodeId] : [])) as { t: number | null };
  return r.t ?? undefined;
}

/**
 * A long window cut at local midnights: the whole days in the middle are read from the day totals,
 * the two ends from the quarter hours. Undefined for a short window, which is read from the quarter hours.
 */
function cut(w: TimeWindow): { head: TimeWindow; days: TimeWindow; tail: TimeWindow } | undefined {
  const first = bucketStart(w.start, 'day') === w.start ? w.start : nextBucket(w.start, 'day');
  const last = bucketStart(w.end, 'day');
  if (last - first < 2 * 86_400_000) return undefined;
  return { head: { start: w.start, end: first }, days: { start: first, end: last }, tail: { start: last, end: w.end } };
}

/** Data sold in a window per node, from the usage record: the same bytes the Usage page shows. */
function served(w: TimeWindow): ReturnType<typeof servedBytes> {
  const parts = cut(w);
  return parts ? [...servedBytes(parts.head, 'slot'), ...servedBytes(parts.days, 'day'), ...servedBytes(parts.tail, 'slot')] : servedBytes(w, 'slot');
}

/** The same, added up per node. */
function soldByNode(w: TimeWindow, nodeId?: string): Map<string, number> {
  const parts = cut(w);
  const rows = parts
    ? [...servedByNode(parts.head, 'slot', nodeId), ...servedByNode(parts.days, 'day', nodeId), ...servedByNode(parts.tail, 'slot', nodeId)]
    : servedByNode(w, 'slot', nodeId);
  const sold = new Map<string, number>();
  for (const r of rows) sold.set(r.nodeId, (sold.get(r.nodeId) ?? 0) + r.bytes);
  return sold;
}

/** Revenue observed in quarter hours with recorded traffic on the same node. */
function trafficPeriodRevenue(handle: Database.Database, window: TimeWindow, nodeId?: string): Map<string,number> {
  // The usage ledger can be unavailable independently of earnings. Its initializer
  // also refreshes the wallet views when it adds the index on a fresh installation.
  if (!handle.prepare("SELECT 1 FROM main.sqlite_master WHERE name='earn_traffic_slots' AND type='table'").get()) return new Map();
  const totals = new Map<string, number>();
  const add = (table: 'earn_traffic_slots' | 'earn_traffic_days', start: number, end: number) => {
    if (start >= end) return;
    const column = table === 'earn_traffic_days' ? 'day_ts' : 'slot_ts';
    const rows = handle.prepare(`SELECT node_id id,SUM(earned) amount FROM ${table}
      WHERE ${column} >= ? AND ${column} < ? ${nodeId ? 'AND node_id = ?' : ''} GROUP BY node_id`)
      .all(start, end, ...(nodeId ? [nodeId] : [])) as Array<{id:string; amount:number}>;
    for (const row of rows) totals.set(row.id, (totals.get(row.id) ?? 0) + row.amount);
  };
  const day = 86_400_000;
  const firstDay = Math.ceil(window.start / day) * day;
  const lastDay = Math.floor(window.end / day) * day;
  if (firstDay >= lastDay || nodeId) add('earn_traffic_slots', window.start, window.end);
  else {
    add('earn_traffic_slots', window.start, firstDay);
    add('earn_traffic_days', firstDay, lastDay);
    add('earn_traffic_slots', lastDay, window.end);
  }
  return totals;
}

/** The amounts per payment type beside the ledger rows `s` they belong to. */
const sortedJoin = (table: string, column: string): string =>
  `LEFT JOIN ${table === 'earn_slots' ? 'earn_sorted' : 'earn_sorted_days'} y ON y.node_id = s.node_id AND y.${column} = s.${column}`;
const amountOf = (type?: PaymentType): string => (type ? `COALESCE(y.${type}, 0)` : 's.earned');

/** Earned in a window from both payment types, in one read. */
function sumOfTypes(handle: Database.Database, w: TimeWindow, nodeId?: string): Record<PaymentType, number> {
  const from = (table: string, column: string, x: TimeWindow): Record<PaymentType, number> =>
    handle
      .prepare(`SELECT COALESCE(SUM(p2p), 0) p2p, COALESCE(SUM(subscription), 0) subscription FROM ${table} WHERE ${column} >= ? AND ${column} < ?${nodeId ? ' AND node_id = ?' : ''}`)
      .get(x.start, x.end, ...(nodeId ? [nodeId] : [])) as Record<PaymentType, number>;
  const parts = nodeId ? undefined : cut(w);
  const sums = parts ? [from('earn_sorted', 'slot_ts', parts.head), from('earn_sorted_days', 'day_ts', parts.days), from('earn_sorted', 'slot_ts', parts.tail)] : [from('earn_sorted', 'slot_ts', w)];
  return { p2p: sums.reduce((a, r) => a + r.p2p, 0), subscription: sums.reduce((a, r) => a + r.subscription, 0) };
}

/** Earned in a window from one payment type. */
function sumOfType(handle: Database.Database, w: TimeWindow, type: PaymentType, nodeId?: string): number {
  const from = (table: string, column: string, x: TimeWindow): number =>
    (handle
      .prepare(`SELECT COALESCE(SUM(${type}), 0) e FROM ${table} WHERE ${column} >= ? AND ${column} < ?${nodeId ? ' AND node_id = ?' : ''}`)
      .get(x.start, x.end, ...(nodeId ? [nodeId] : [])) as { e: number }).e;
  const parts = nodeId ? undefined : cut(w);
  return parts
    ? from('earn_sorted', 'slot_ts', parts.head) + from('earn_sorted_days', 'day_ts', parts.days) + from('earn_sorted', 'slot_ts', parts.tail)
    : from('earn_sorted', 'slot_ts', w);
}

function sumIn(handle: Database.Database, w: TimeWindow, nodeId?: string): number {
  const from = (table: string, column: string, x: TimeWindow): number =>
    (handle
      .prepare(`SELECT COALESCE(SUM(earned), 0) e FROM ${table} WHERE ${column} >= ? AND ${column} < ?${nodeId ? ' AND node_id = ?' : ''}`)
      .get(x.start, x.end, ...(nodeId ? [nodeId] : [])) as { e: number }).e;
  const parts = nodeId ? undefined : cut(w);
  const sums = parts ? [from('earn_slots', 'slot_ts', parts.head), from('earn_days', 'day_ts', parts.days), from('earn_slots', 'slot_ts', parts.tail)] : [from('earn_slots', 'slot_ts', w)];
  return sums.reduce((a, e) => a + e, 0);
}

/** Compare each node at the same cutoff, so an excess on one node cannot cancel a gap on another. */
function reconcileReceipts(handle: Database.Database, w: TimeWindow, nodeId?: string): NonNullable<EarningsSummary['receiptReconciliation']> {
  const restriction = nodeId ? ' AND node_id = ?' : '';
  const one = nodeId ? [nodeId] : [];
  const read = (table: string, stamp: string, amount: string, bounds: TimeWindow) =>
    handle.prepare(`SELECT node_id id, SUM(${amount}) amount FROM ${table}
      WHERE ${stamp} >= ? AND ${stamp} < ? AND ${amount} > 0${restriction} GROUP BY node_id`)
      .all(bounds.start, bounds.end, ...one) as Array<{ id: string; amount: number }>;
  const parts = nodeId ? undefined : cut(w);
  const ledger = parts
    ? [...read('earn_slots', 'slot_ts', 'earned', parts.head), ...read('earn_days', 'day_ts', 'earned', parts.days), ...read('earn_slots', 'slot_ts', 'earned', parts.tail)]
    : read('earn_slots', 'slot_ts', 'earned', w);
  const difference = new Map<string, number>();
  for (const { id, amount } of ledger) difference.set(id, (difference.get(id) ?? 0) + amount);
  for (const { id, amount } of read('earn_payments', 'ts', 'net', w)) difference.set(id, (difference.get(id) ?? 0) - amount);
  let matchedNodes = 0;
  for (const amount of difference.values()) if (amount === 0) matchedNodes++;
  return { matchedNodes, nodes: difference.size };
}

export const emptyEarningsSummary = (range: EarningsRange, now = Date.now()): EarningsSummary => ({
  hours: NO_HOURS(),
  coversRange: false,
  byType: { p2p: 0, subscription: 0, unsorted: 0 },
  range, start: now, end: now, bucket: 'day', keys: [], bars: [], earned: 0, bytes: 0, paid: 0, payouts: 0, lifetime: 0,
});

const RECEIPT_AMOUNTS = 'COUNT(*) count, COALESCE(SUM(p.paid), 0) paid, COALESCE(SUM(p.fee), 0) fee, COALESCE(SUM(p.net), 0) net';
const RECEIPT_TYPE = "CASE WHEN p.type IN ('p2p', 'subscription') THEN p.type ELSE 'unknown' END";

/** Streams are hourly. Vouchers need consistent terms from a complete reading of the node's channel. */
function directBillingCtes(handle: Database.Database): string {
  const hasSessions = handle.prepare("SELECT 1 FROM pragma_table_info('use_sessions') WHERE name='channel'").get();
  return `terms AS (
    ${hasSessions ? `SELECT s.node_id, s.channel, MIN(s.started) * 1000 first_at, u.read_at,
        CASE WHEN MIN(s.paid_by) = MAX(s.paid_by) THEN MIN(s.paid_by) END basis
      FROM (SELECT DISTINCT node_id, position FROM parts WHERE type = 'p2p' AND NOT stream) p
      JOIN use_sessions s ON s.node_id = p.node_id AND s.channel = p.position
      JOIN use_state u ON u.node_id = s.node_id AND u.incomplete = 0
      GROUP BY s.node_id, s.channel` : 'SELECT NULL node_id, NULL channel, NULL first_at, NULL read_at, NULL basis WHERE 0'}
  ), classified AS (
    SELECT p.*, CASE WHEN p.stream OR t.basis = 'hour' THEN 'hour' WHEN t.basis = 'gb' THEN 'gb' ELSE 'unknown' END billing
    FROM parts p LEFT JOIN terms t ON t.node_id = p.node_id AND t.channel = p.position AND p.ts BETWEEN t.first_at AND t.read_at
  )`;
}

function receiptFeesByNode(handle: Database.Database, window: TimeWindow, nodeId?: string) {
  const groups = handle.prepare(`
    WITH parts AS (
      SELECT p.node_id, p.position, p.ts, p.paid, p.fee, p.net, ${RECEIPT_TYPE} type, h.idx IS NOT NULL AS stream
      FROM earn_payments p LEFT JOIN earn_stream_receipts h USING (node_id, signature, idx)
      WHERE p.ts >= ? AND p.ts < ? ${nodeId ? 'AND p.node_id = ?' : ''}
    ), ${directBillingCtes(handle)}
    SELECT p.node_id nodeId, n.moniker, n.removed_at removedAt,
      CASE WHEN p.type = 'p2p' AND p.billing IN ('gb', 'hour') THEN p.billing ELSE p.type END method, ${RECEIPT_AMOUNTS}
    FROM classified p LEFT JOIN earn_nodes n ON n.node_id = p.node_id
    GROUP BY p.node_id, method
  `).all(window.start, window.end, ...(nodeId ? [nodeId] : [])) as Array<ReceiptAmounts & {
    nodeId: string; moniker: string | null; removedAt: number | null; method: ReceiptFeeSource['method'];
  }>;
  const nodes = new Map<string, ReceiptFeeReport['byNode'][number] & { sources: ReceiptFeeSource[] }>();
  const empty = (): ReceiptAmounts => ({ count: 0, paid: 0, fee: 0, net: 0 });
  const direct = { gb: empty(), hour: empty(), unknown: empty() };
  for (const group of groups) {
    const { nodeId: id, moniker, removedAt, method, count, fee } = group;
    const row = nodes.get(id) ?? {
      nodeId: id, moniker: moniker || id.slice(0, 8), removedAt: removedAt ?? undefined, count: 0, paid: 0, fee: 0, net: 0, sources: [],
    };
    for (const key of ['count', 'paid', 'fee', 'net'] as const) row[key] += group[key];
    row.sources.push({ method, count, fee: display(fee) });
    nodes.set(id, row);
    if (method === 'gb' || method === 'hour' || method === 'p2p') {
      const billing = direct[method === 'p2p' ? 'unknown' : method];
      for (const key of ['count', 'paid', 'fee', 'net'] as const) billing[key] += group[key];
    }
  }
  return {
    byNode: [...nodes.values()].sort((a, b) => b.fee - a.fee || b.paid - a.paid || a.nodeId.localeCompare(b.nodeId))
      .map(row => ({ ...row, ...receiptAmounts(row) })),
    directAmountsByBilling: { gb: receiptAmounts(direct.gb), hour: receiptAmounts(direct.hour), unknown: receiptAmounts(direct.unknown) },
  };
}

function receiptAmounts(row: ReceiptAmounts): ReceiptAmounts {
  return { count: row.count, paid: display(row.paid), fee: display(row.fee), net: display(row.net) };
}

function receiptTotals(handle: Database.Database, window: TimeWindow, nodeId?: string, type?: PaymentType): ReceiptTotals {
  const node = nodeId ? [nodeId] : [];
  const windowArgs = [window.start, window.end, ...node];
  const row = handle.prepare(`SELECT ${RECEIPT_AMOUNTS}, COUNT(DISTINCT p.node_id) nodes FROM earn_payments p
    WHERE p.ts >= ? AND p.ts < ? ${nodeId ? 'AND p.node_id = ?' : ''} ${type ? 'AND p.type = ?' : ''}`)
    .get(...windowArgs, ...(type ? [type] : [])) as ReceiptAmounts & { nodes: number };
  const gaps = handle.prepare(`SELECT COUNT(CASE WHEN ts IS NOT NULL THEN 1 END) inPeriod,
    COUNT(CASE WHEN ts IS NULL THEN 1 END) undated FROM earn_receipt_gaps
    WHERE (ts IS NULL OR (ts >= ? AND ts < ?))${nodeId ? ' AND node_id = ?' : ''}`)
    .get(...windowArgs) as ReceiptTotals['gaps'];
  return { ...receiptAmounts(row), nodes: row.nodes, gaps };
}

/** Read the fee report only when requested. All amounts come from the same wallet-scoped ledger snapshot. */
export function readReceiptFees({ range, nodeId }: Pick<EarningsQuery, 'range' | 'nodeId'>, end = Date.now()): ReceiptFeeReport | null {
  const handle = readDb();
  if (!handle) return null;
  const window = rangeWindow(range, end, 0);
  const nodeFilter = nodeId ? 'AND p.node_id = ?' : '';
  const nodeArgs = nodeId ? [nodeId] : [];
  const read = handle.transaction((): ReceiptFeeReport => {
    const receipts = receiptTotals(handle, window, nodeId);
    if (!receipts.count) return { receipts, bucket: bucketFor(window), keys: [], bars: [], amounts: [], byPayment: [], byNode: [] };

    const scope = `p.ts >= ? AND p.ts < ? ${nodeFilter}`;
    const bounds = [window.start, window.end, ...nodeArgs];
    const sourceRows = handle.prepare(`SELECT ${RECEIPT_TYPE} type, ${RECEIPT_AMOUNTS}, MIN(p.ts) first
      FROM earn_payments p WHERE ${scope} GROUP BY 1`).all(...bounds) as Array<ReceiptAmounts & {
      type: ReceiptFeeReport['keys'][number]; first: number;
    }>;
    const byPayment = sourceRows.map(row => ({ ...receiptAmounts(row), type: row.type }));
    const keys = [...PAYMENT_TYPES, 'unknown' as const].filter(type => byPayment.some(row => row.type === type));
    const { byNode, directAmountsByBilling } = receiptFeesByNode(handle, window, nodeId);

    const chartWindow = range === 'all' ? { ...window, start: Math.min(...sourceRows.map(row => row.first)) } : window;
    const bucket = bucketFor(chartWindow);
    const bars = buildBars([], keys, chartWindow, bucket);
    // Let SQLite sum integer base units within local calendar boundaries, including partial periods and clock changes.
    const periods = bars.map(bar => [bar.start, Math.max(bar.start, chartWindow.start), Math.min(bar.end, end)]);
    const points = handle.prepare(`SELECT json_extract(period.value, '$[0]') start, ${RECEIPT_TYPE} type, ${RECEIPT_AMOUNTS}
      FROM json_each(?) period CROSS JOIN earn_payments p
      WHERE p.ts >= json_extract(period.value, '$[1]') AND p.ts < json_extract(period.value, '$[2]') ${nodeFilter}
      GROUP BY 1, 2`).all(JSON.stringify(periods), ...nodeArgs) as Array<ReceiptAmounts & { start: number; type: ReceiptFeeReport['keys'][number] }>;
    const indexes = new Map(bars.map((bar, i) => [bar.start, i]));
    const sums = bars.map((): ReceiptAmounts => ({ count: 0, paid: 0, fee: 0, net: 0 }));
    for (const point of points) {
      const index = indexes.get(point.start);
      if (index === undefined) continue;
      bars[index].values[keys.indexOf(point.type)] = display(point.fee);
      // Added in base units, shown once: the parts must add up to the totals exactly.
      for (const part of ['count', 'paid', 'fee', 'net'] as const) sums[index][part] += point[part];
    }
    return { receipts, bucket, keys, bars, amounts: sums.map(receiptAmounts), byPayment,
      ...(keys.includes('p2p') && {
        directAmountsByBilling,
        directFeesByBilling: { gb: directAmountsByBilling.gb.fee, hour: directAmountsByBilling.hour.fee, unknown: directAmountsByBilling.unknown.fee },
      }), byNode };
  });
  return read();
}

/** Totals and chart bars of a range. `now` is a parameter so tests can fix the clock. */
export function earningsSummary(q: EarningsQuery, now = Date.now()): EarningsSummary {
  const handle = readDb();
  if (!handle) return emptyEarningsSummary(q.range, now);
  const split = q.split ?? 'hosting';
  const type = q.payment;
  const one = q.nodeId ? [q.nodeId] : [];
  const firstAt = firstRecorded(handle, q.nodeId);
  const firstEarning = (handle
    .prepare(`SELECT MIN(slot_ts) t FROM earn_slots WHERE earned > 0${q.nodeId ? ' AND node_id = ?' : ''}`)
    .get(...one) as { t: number | null }).t ?? undefined;
  const window = rangeWindow(q.range, now, firstEarning ?? firstAt);
  const bucket = bucketFor(window);

  type Point = { ts: number; k: string; e: number; g: number };
  const read = (table: string, column: string, w: TimeWindow): Point[] => {
    if (split === 'payment') {
      // A ledger row holds up to three amounts: P2P, subscriptions, and what no known payment explains yet.
      const found = handle
        .prepare(
          `SELECT s.${column} ts, SUM(s.earned) e, SUM(COALESCE(y.p2p, 0)) p, SUM(COALESCE(y.subscription, 0)) l, MAX(s.gap) g
           FROM ${table} s ${sortedJoin(table, column)}
           WHERE s.${column} >= ? AND s.${column} < ? AND s.earned > 0${q.nodeId ? ' AND s.node_id = ?' : ''} GROUP BY s.${column}`,
        )
        .all(w.start, w.end, ...one) as Array<{ ts: number; e: number; p: number; l: number; g: number }>;
      return found
        .flatMap((r) => [
          { ts: r.ts, k: 'p2p', e: r.p, g: r.g },
          { ts: r.ts, k: 'subscription', e: r.l, g: r.g },
          { ts: r.ts, k: 'unsorted', e: r.e - r.p - r.l, g: r.g },
        ])
        .filter((r) => r.e > 0 && (!type || r.k === type));
    }
    return handle
      .prepare(
        `SELECT s.${column} ts, ${KEY_SQL[split]} k, SUM(${amountOf(type)}) e, MAX(s.gap) g
         FROM ${table} s LEFT JOIN earn_nodes n ON n.node_id = s.node_id ${type ? sortedJoin(table, column) : ''}
         WHERE s.${column} >= ? AND s.${column} < ? AND ${amountOf(type)} > 0${q.nodeId ? ' AND s.node_id = ?' : ''}
         GROUP BY s.${column}, k`,
      )
      .all(w.start, w.end, ...one) as Point[];
  };
  // One node is a few thousand quarter hours at most; the fleet is read by day where the window allows.
  const parts = q.nodeId ? undefined : cut(window);
  const ends = parts ? [...read('earn_slots', 'slot_ts', parts.head), ...read('earn_slots', 'slot_ts', parts.tail)] : read('earn_slots', 'slot_ts', window);
  const rows = parts ? [...ends, ...read('earn_days', 'day_ts', parts.days)] : ends;

  let keys: string[];
  let fold = (k: string): string => k;
  if (split === 'hosting') keys = rows.some(r => r.k === 'unknown') ? ['cloud','local','unknown'] : ['cloud','local'];
  else if (split === 'payment') keys = type ? [type] : rows.some((r) => r.k === 'unsorted') ? ['p2p', 'subscription', 'unsorted'] : ['p2p', 'subscription'];
  else if (split === 'none') keys = ['all'];
  else {
    const totals = new Map<string, number>();
    for (const r of rows) totals.set(r.k, (totals.get(r.k) ?? 0) + r.e);
    ({ keys, fold } = topKeys(totals));
  }
  const points: SeriesPoint[] = rows.map((r) => ({ ts: r.ts, key: fold(r.k), amount: display(r.e), gap: Boolean(r.g) }));

  // All time: everything on record, also data served before the first payment (the chart starts at that payment).
  const full = q.range === 'all' ? { start: 0, end: window.end } : window;
  // The chart rows already hold every amount of the range, unless they were read for one payment type only.
  const inRange = type ? sumIn(handle, full, q.nodeId) : rows.reduce((a, r) => a + r.e, 0);
  const trafficParts=cut(full);
  const bytes=trafficParts ? servedTotal(trafficParts.head,'slot',q.nodeId)+servedTotal(trafficParts.days,'day',q.nodeId)+servedTotal(trafficParts.tail,'slot',q.nodeId) : servedTotal(full,'slot',q.nodeId);
  const byType = sumOfTypes(handle, full, q.nodeId);
  const receipts = receiptTotals(handle, full, q.nodeId, type);
  const before = previousWindow(q.range, now);
  // Compared only when the whole earlier period was being recorded; otherwise the change would be made up.
  const previousEarned = before && firstAt !== undefined && firstAt <= before.start ? display(type ? sumOfType(handle, before, type, q.nodeId) : sumIn(handle, before, q.nodeId)) : undefined;
  const paid = handle
    .prepare(`SELECT COALESCE(SUM(amount), 0) a, COUNT(*) c FROM earn_payouts WHERE ts >= ? AND ts < ?${q.nodeId ? ' AND node_id = ?' : ''}`)
    .get(q.range === 'all' ? 0 : window.start, window.end + 1, ...one) as { a: number; c: number };
  const state = handle.prepare(`SELECT COALESCE(SUM(total), 0) t, MAX(last_at) u FROM earn_state${q.nodeId ? ' WHERE node_id = ?' : ''}`).get(...one) as { t: number; u: number | null };
  const lifetime = state.t;
  const hours = NO_HOURS();
  for (const r of ends) hours[new Date(r.ts).getHours()] += r.e;
  // The hours of the whole days are kept for all payments together, so they are not given per type.
  if (parts && !type && isWalletView(handle)) {
    // The hours kept per day are of all wallets together: this wallet's are added up from its nodes.
    const slots = handle.prepare('SELECT slot_ts ts, SUM(earned) e FROM earn_slots WHERE slot_ts >= ? AND slot_ts < ? AND earned > 0 GROUP BY slot_ts').all(parts.days.start, parts.days.end) as Array<{ ts: number; e: number }>;
    for (const r of slots) hours[new Date(r.ts).getHours()] += r.e;
  } else if (parts && !type) {
    const whole = handle.prepare('SELECT hour h, SUM(earned) e FROM earn_dayhours WHERE day_ts >= ? AND day_ts < ? GROUP BY hour').all(parts.days.start, parts.days.end) as Array<{ h: number; e: number }>;
    for (const r of whole) hours[r.h] += r.e;
  }

  return {
    range: q.range,
    start: window.start,
    end: window.end,
    bucket,
    keys,
    bars: buildBars(points, keys, window, bucket),
    earned: display(type ? byType[type] : inRange),
    byType: { p2p: display(byType.p2p), subscription: display(byType.subscription), unsorted: display(inRange - byType.p2p - byType.subscription) },
    previousEarned,
    receipts,
    ...(q.range === 'all' && !type ? { receiptReconciliation: reconcileReceipts(handle, full, q.nodeId) } : {}),
    earnedWithData: type ? undefined : display([...trafficPeriodRevenue(handle, full, q.nodeId).values()].reduce((a,b) => a+b,0)),
    bytes,
    paid: display(paid.a),
    payouts: paid.c,
    lifetime: display(lifetime),
    firstAt,
    updatedAt: state.u || undefined,
    hours: hours.map(display),
    coversRange: q.range === 'all' ? firstAt !== undefined : firstAt !== undefined && firstAt <= window.start,
  };
}

/** Match allocated net revenue to the recorded billing basis for that node and channel. */
function directBillingByNode(handle: Database.Database, window: TimeWindow, nodeId?: string) {
  const found = handle.prepare(`
    WITH parts AS (
      SELECT a.node_id, a.amount, p.ts, p.position, p.type, h.idx IS NOT NULL AS stream
      FROM earn_direct_parts a JOIN earn_payments p USING (node_id, signature, idx)
      LEFT JOIN earn_stream_receipts h USING (node_id, signature, idx)
      WHERE a.slot_ts >= ? AND a.slot_ts < ?${nodeId ? ' AND a.node_id = ?' : ''}
    ), ${directBillingCtes(handle)}
    SELECT node_id id,
      SUM(CASE WHEN billing = 'gb' THEN amount ELSE 0 END) gb,
      SUM(CASE WHEN billing = 'hour' THEN amount ELSE 0 END) hour
    FROM classified GROUP BY node_id
  `).all(window.start, window.end, ...(nodeId ? [nodeId] : [])) as { id: string; gb: number; hour: number }[];
  return new Map(found.map(r => [r.id, { gb: display(r.gb), hour: display(r.hour) }]));
}

/** One row per node on record, removed ones included, with what it earned in the range. */
export function earningsByNode(range: EarningsRange, now = Date.now(), nodeId?: string): EarningsNodeRow[] {
  const handle = readDb();
  if (!handle) return [];
  const window = rangeWindow(range, now, 0);
  const ids = nodeId ? [nodeId] : [];
  const onlyNode = nodeId ? ' AND node_id = ?' : '';
  const rows = handle
    .prepare(
      `SELECT n.node_id id, n.moniker, n.country, n.target, n.host, n.removed_at removedAt, COALESCE(st.total, 0) lifetime
       FROM earn_nodes n LEFT JOIN earn_state st ON st.node_id = n.node_id${nodeId ? ' WHERE n.node_id = ?' : ''}`,
    )
    .all(...ids) as Array<{ id: string; moniker: string; country: string | null; target: string | null; host: string | null; removedAt: number | null; lifetime: number }>;
  if (!rows.length) return [];
  const last = new Map(
    (handle.prepare(`SELECT node_id id, MAX(last_slot) t FROM earn_days WHERE last_slot > 0${onlyNode} GROUP BY node_id`).all(...ids) as Array<{ id: string; t: number }>).map((r) => [r.id, r.t]),
  );
  // The trend line: the range cut into equal steps. Each amount is read once and counts for the node's total too.
  // Keep the fleet trend boundaries when reading the same row by ID.
  const from = range === 'all'
    ? (handle.prepare('SELECT MIN(slot_ts) t FROM earn_slots WHERE earned > 0').get() as { t: number | null }).t ?? window.start
    : window.start;
  // A real number, so the database divides without rounding down first.
  const step = Math.max(1, (window.end - from) / TREND_STEPS) + 1e-9;
  const sums = new Map<string, { earned: number; trend: number[] }>();
  const add = (table: string, column: string, w: TimeWindow): void => {
    // Added up by the database, one row per node and step, so a large fleet is not walked row by row here.
    const found = handle
      .prepare(
        `SELECT node_id id, MAX(0, MIN(${TREND_STEPS - 1}, CAST((${column} - ?) / ? AS INTEGER))) k, SUM(earned) e
         FROM ${table} WHERE ${column} >= ? AND ${column} < ?${onlyNode} GROUP BY node_id, k`,
      )
      .all(from, step, w.start, w.end, ...ids) as Array<{ id: string; k: number; e: number }>;
    for (const r of found) {
      let sum = sums.get(r.id);
      if (!sum) sums.set(r.id, (sum = { earned: 0, trend: Array.from({ length: TREND_STEPS }, () => 0) }));
      sum.earned += r.e;
      sum.trend[r.k] += r.e;
    }
  };
  const types = new Map<string, { p2p: number; subscription: number }>();
  const addTypes = (table: string, column: string, w: TimeWindow): void => {
    const found = handle
      .prepare(`SELECT node_id id, SUM(p2p) p, SUM(subscription) l FROM ${table} WHERE ${column} >= ? AND ${column} < ?${onlyNode} GROUP BY node_id`)
      .all(w.start, w.end, ...ids) as Array<{ id: string; p: number; l: number }>;
    for (const r of found) {
      const sum = types.get(r.id) ?? { p2p: 0, subscription: 0 };
      types.set(r.id, { p2p: sum.p2p + r.p, subscription: sum.subscription + r.l });
    }
  };
  const parts = cut(window);
  for (const w of parts ? [parts.head, parts.tail] : [window]) addTypes('earn_sorted', 'slot_ts', w);
  if (parts) addTypes('earn_sorted_days', 'day_ts', parts.days);
  if (parts) {
    add('earn_slots', 'slot_ts', parts.head);
    add('earn_days', 'day_ts', parts.days);
    add('earn_slots', 'slot_ts', parts.tail);
  } else add('earn_slots', 'slot_ts', window);
  const sold = soldByNode(window, nodeId);
  const billing = directBillingByNode(handle, window, nodeId);
  const covered = trafficPeriodRevenue(handle, window, nodeId);
  return rows
    // A removed node with nothing on record (a failed deploy, a node from before the ledger) is not a row.
    .filter((r) => r.removedAt === null || r.lifetime > 0)
    .map((r) => ({
      nodeId: r.id,
      moniker: r.moniker || `${r.id.slice(0, 8)}`,
      country: r.country ?? undefined,
      target: (r.target === 'local' || r.target === 'remote' ? r.target : undefined) as NodeDeployTarget | undefined,
      host: r.host ?? undefined,
      removedAt: r.removedAt ?? undefined,
      earned: display(sums.get(r.id)?.earned ?? 0),
      p2p: display(types.get(r.id)?.p2p ?? 0),
      directBilling: billing.get(r.id) ?? { gb: 0, hour: 0 },
      subscription: display(types.get(r.id)?.subscription ?? 0),
      bytes: sold.get(r.id) ?? 0,
      earnedWithData: display(covered.get(r.id) ?? 0),
      lifetime: display(r.lifetime),
      lastEarnedAt: last.get(r.id),
      trend: (sums.get(r.id)?.trend ?? Array.from({ length: TREND_STEPS }, () => 0)).map(display),
    }));
}

/** The whole record by calendar month in local time, newest first. */
export function earningsMonths(nodeId?: string): EarningsMonth[] {
  const handle = readDb();
  if (!handle) return [];
  const ids = nodeId ? [nodeId] : [];
  const only = nodeId ? ' WHERE node_id = ?' : '';
  const MONTH = "strftime('%Y-%m', %s / 1000, 'unixepoch', 'localtime')";
  const months = new Map<string, EarningsMonth>();
  const at = (month: string): EarningsMonth => {
    let m = months.get(month);
    if (!m) months.set(month, (m = { month, earned: 0, bytes: 0, paid: 0, payouts: 0, nodes: 0, opening: 0, closing: 0 }));
    return m;
  };
  // Added up per day by the database (a short list), then per month here; the nodes that earned are counted per month.
  const days = handle.prepare('SELECT day_ts t, SUM(earned) e FROM earn_days'+only+' GROUP BY day_ts ORDER BY day_ts').all(...ids) as Array<{ t: number; e: number }>;
  const monthOf = (ts: number): string => localDay(ts).slice(0, 7);
  const spans = new Map<string, { e: number; from: number; to: number }>();
  for (const d of days) {
    const m = monthOf(d.t);
    const span = spans.get(m);
    if (span) Object.assign(span, { e: span.e + d.e, to: d.t });
    else spans.set(m, { e: d.e, from: d.t, to: d.t });
  }
  const earners = handle.prepare('SELECT COUNT(DISTINCT node_id) n FROM earn_days WHERE day_ts >= ? AND day_ts <= ? AND earned > 0'+(nodeId?' AND node_id = ?':''));
  // Base units while adding up, so the running balance has no rounding in it.
  const base = new Map<string, { e: number; p: number }>();
  for (const [m, v] of spans) {
    Object.assign(at(m), { earned: display(v.e), nodes: (earners.get(v.from, v.to, ...ids) as { n: number }).n });
    base.set(m, { e: v.e, p: 0 });
  }
  for (const r of servedByDay(nodeId)) at(monthOf(r.ts)).bytes += r.bytes;
  const paid = handle.prepare(`SELECT ${MONTH.replace('%s', 'ts')} m, SUM(amount) a, COUNT(*) c FROM earn_payouts${only} GROUP BY m`).all(...ids) as Array<{ m: string; a: number; c: number }>;
  for (const r of paid) {
    Object.assign(at(r.m), { paid: display(r.a), payouts: r.c });
    base.set(r.m, { e: base.get(r.m)?.e ?? 0, p: r.a });
  }
  // The statement: what was unpaid when each month began and ended, oldest month first.
  let unpaid = 0;
  for (const m of [...months.values()].sort((a, b) => a.month.localeCompare(b.month))) {
    const b = base.get(m.month) ?? { e: 0, p: 0 };
    m.opening = display(unpaid);
    unpaid += b.e - b.p;
    m.closing = display(unpaid);
  }
  return [...months.values()].filter((m) => m.earned > 0 || m.bytes > 0 || m.payouts > 0).sort((a, b) => b.month.localeCompare(a.month));
}

/** Payouts of a range, newest first. */
export function payoutList(range: EarningsRange, now = Date.now(), nodeId?: string): Payout[] {
  const handle = readDb();
  if (!handle) return [];
  const window = rangeWindow(range, now, 0);
  const rows = handle
    .prepare(
      `SELECT p.id, p.node_id nodeId, COALESCE(n.moniker, '') moniker, n.country, p.ts at, p.amount, p.tx, p.kind, p.destination
       FROM earn_payouts p LEFT JOIN earn_nodes n ON n.node_id = p.node_id
       WHERE p.ts >= ? AND p.ts <= ?${nodeId?' AND p.node_id = ?':''} ORDER BY p.ts DESC`,
    )
    .all(window.start, window.end, ...(nodeId ? [nodeId] : [])) as Array<{
      id: string; nodeId: string; moniker: string; country: string | null; at: number;
      amount: number; tx: string | null; destination: string | null; kind: string;
    }>;
  return rows.map((r) => ({
    id: r.id,
    nodeId: r.nodeId,
    moniker: r.moniker || r.nodeId.slice(0, 8),
    country: r.country ?? undefined,
    at: r.at,
    amount: display(r.amount),
    txHash: r.tx ?? undefined,
    destination: r.destination ?? undefined,
    kind: r.kind === 'sweep' ? 'sweep' : 'withdraw',
  }));
}

// ─── What the window and the CLI call ───

/** A range as typed by a caller; anything else is refused. */
export function earningsRange(v: unknown): EarningsRange {
  if (!EARNINGS_RANGES.includes(v as EarningsRange)) throw new Error(`The range must be one of ${EARNINGS_RANGES.join(' | ')}.`);
  return v as EarningsRange;
}

export function earningsQuery(v: unknown): EarningsQuery {
  const q = (v ?? {}) as Record<string, unknown>;
  if (q.split !== undefined && !EARNINGS_SPLITS.includes(q.split as never)) throw new Error(`The split must be one of ${EARNINGS_SPLITS.join(' | ')}.`);
  if (q.nodeId !== undefined && (typeof q.nodeId !== 'string' || !/^[0-9a-f-]{36}$/i.test(q.nodeId))) throw new Error('Invalid node id.');
  if (q.payment !== undefined && !PAYMENT_TYPES.includes(q.payment as never)) throw new Error(`The payment type must be one of ${PAYMENT_TYPES.join(' | ')}.`);
  return { payment: q.payment as PaymentType | undefined, range: earningsRange(q.range), split: q.split as EarningsQuery['split'], nodeId: q.nodeId as string | undefined };
}

/** The summary, with the program's fee rate when Solana can be read (the totals do not need it). */
/**
 * A read for the page, the CLI or an export fails when the record cannot be opened (file damaged,
 * locked or unwritable): an empty answer would be shown as "0 earned". Writes stay silent, so a
 * broken record never stops a withdrawal.
 */
export function mustOpen(): void {
  if (!db()) throw new Error('The earnings record could not be opened.');
}

export async function withEarningsScope<T>(read: () => T | Promise<T>): Promise<T> {
  return withWalletScope(async () => {
    await prepareEarnings();
    mustOpen();
    return read();
  });
}

/** Every node on record with its first reading, for naming their wallets (wallet-scope.ts). */
export async function ledgerNodes(): Promise<Array<{ id: string; at: number }>> {
  await prepareEarnings();
  return (db()?.prepare('SELECT node_id id, first_ts at FROM earn_nodes').all() ?? []) as Array<{ id: string; at: number }>;
}

export async function readEarnings(q: EarningsQuery, endAt = Date.now()): Promise<EarningsSummary> {
  return withEarningsScope(async () => {
    const summary = earningsSummary(q, endAt);
    try {
      summary.feeBps = (await readProgramParams()).feeBps;
      noteFeeRate(summary.feeBps);
    } catch (err) {
      log.debug('fee rate not read; earnings shown without it', { err: (err as Error).message });
    }
    return summary;
  });
}

export async function readEarningsNodes(range: EarningsRange, endAt = Date.now(), nodeId?: string): Promise<EarningsNodeRow[]> {
  return withEarningsScope(() => earningsByNode(range, endAt, nodeId));
}

export async function readPayouts(range: EarningsRange, nodeId?: string, endAt = Date.now()): Promise<Payout[]> {
  return withEarningsScope(() => payoutList(range, endAt, nodeId));
}

export async function readEarningsMonths(nodeId?: string): Promise<EarningsMonth[]> {
  return withEarningsScope(() => earningsMonths(nodeId));
}

/** Which table to export, as typed by a caller; anything else is refused. */
export function earningsExport(v: unknown): EarningsExport {
  if (typeof v === 'string' && (EARNINGS_EXPORTS as readonly string[]).includes(v)) return v as EarningsExport;
  throw new Error(`export must be one of ${EARNINGS_EXPORTS.join(' | ')}`);
}

/** The CSV of one of the page's tables. */
export async function exportCsv(what: LedgerExport, range: EarningsRange, nodeId?: string, endAt = Date.now()): Promise<string> {
  return withEarningsScope(() => what === 'payouts' ? payoutsCsv(range, endAt, nodeId) : what === 'months' ? monthsCsv(nodeId) : earningsCsv(range, endAt, nodeId));
}

// ─── Export ───

export const cell = (v: string | number | undefined): string => {
  const s = v === undefined ? '' : String(v);
  // A leading = + - @ would run as a formula when the file is opened in a spreadsheet; some also read one after a TAB or CR.
  const safe = /^[=+\-@\t\r]/.test(s) && typeof v !== 'number' ? `'${s}` : s;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

const localDay = (ts: number): string => {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

/** Earnings per node per local day, as CSV. */
export function earningsCsv(range: EarningsRange, now = Date.now(), nodeId?: string): string {
  const handle = readDb();
  const lines = [['date', 'node', 'hosting', 'country', 'server', 'earned_tdvpn', 'data_bytes', 'node_id'].join(',')];
  if (!handle) return `${lines[0]}\n`;
  const window = rangeWindow(range, now, 0);
  type Row = { id: string; ts: number; e: number; moniker: string | null; country: string | null; target: string | null; host: string | null };
  const read = (table: string, column: string, w: TimeWindow): IterableIterator<Row> =>
    handle
      .prepare(
        `SELECT s.node_id id, s.${column} ts, s.earned e, n.moniker, n.country, n.target, n.host
         FROM ${table} s LEFT JOIN earn_nodes n ON n.node_id = s.node_id
         WHERE s.${column} >= ? AND s.${column} < ?${nodeId?' AND s.node_id = ?':''} ORDER BY s.${column}, s.node_id`,
      )
      .iterate(w.start, w.end, ...(nodeId?[nodeId]:[])) as IterableIterator<Row>;
  const days = new Map<string, { day: string; r: Row; e: number; b: number }>();
  const names = new Map<number, string>();
  const fold = (rows: IterableIterator<Row>): void => {
    for (const r of rows) {
      let day = names.get(r.ts);
      if (!day) names.set(r.ts, (day = localDay(bucketStart(r.ts, 'day'))));
      const key = `${day}\u0000${r.id}`;
      const row = days.get(key);
      if (row) row.e += r.e;
      else days.set(key, { day, r, e: r.e, b: 0 });
    }
  };
  const parts = cut(window);
  if (parts) {
    fold(read('earn_slots', 'slot_ts', parts.head));
    fold(read('earn_days', 'day_ts', parts.days));
    fold(read('earn_slots', 'slot_ts', parts.tail));
  } else fold(read('earn_slots', 'slot_ts', window));
  // The data of each day, also of a day without a payment.
  const about = handle.prepare('SELECT node_id id, moniker, country, target, host FROM earn_nodes WHERE node_id = ?');
  for (const s of served(window)) {
    if (nodeId && s.nodeId !== nodeId) continue;
    const day = localDay(bucketStart(s.ts, 'day'));
    const key = `${day}\u0000${s.nodeId}`;
    let row = days.get(key);
    if (!row) {
      const node = about.get(s.nodeId) as Omit<Row, 'ts' | 'e'> | undefined;
      days.set(key, (row = { day, r: { id: s.nodeId, moniker: null, country: null, target: null, host: null, ...node, ts: s.ts, e: 0 }, e: 0, b: 0 }));
    }
    row.b += s.bytes;
  }
  for (const { day, r, e, b } of [...days.values()].sort((x, y) => x.day.localeCompare(y.day))) {
    lines.push([day, cell(r.moniker || r.id.slice(0, 8)), r.target === 'local' ? 'local' : r.target === 'remote' ? 'cloud' : 'unknown', cell(r.country ?? ''), cell(r.host ?? ''), display(e).toFixed(6), b, cell(r.id)].join(','));
  }
  return `${lines.join('\n')}\n`;
}

/** Payouts as CSV. */
export function payoutsCsv(range: EarningsRange, now = Date.now(), nodeId?: string): string {
  const lines = [['time', 'node', 'kind', 'amount_tdvpn', 'transaction', 'node_id','destination'].join(',')];
  for (const p of payoutList(range, now, nodeId)) {
    lines.push([new Date(p.at).toISOString(), cell(p.moniker), p.kind, p.amount.toFixed(6), cell(p.txHash ?? ''), cell(p.nodeId), cell(p.destination ?? '')].join(','));
  }
  return `${lines.join('\n')}\n`;
}

/** The monthly statement as CSV. */
export function monthsCsv(nodeId?: string): string {
  const lines = [['month', 'unpaid_at_start_tdvpn', 'earned_tdvpn', 'withdrawn_tdvpn', 'unpaid_at_end_tdvpn', 'withdrawals', 'data_bytes', 'nodes_earning'].join(',')];
  for (const m of earningsMonths(nodeId)) lines.push([m.month, m.opening.toFixed(6), m.earned.toFixed(6), m.paid.toFixed(6), m.closing.toFixed(6), m.payouts, m.bytes, m.nodes].join(','));
  return `${lines.join('\n')}\n`;
}

// ─── Withdrawals made before this computer read the node ───
// A node recovered from the chain or from a server is read here for the first time: what it earned and
// paid out before that is only in the chain's history (past-withdrawals.ts reads it).

/** One move of tDVPN on a node key, from its history on Solana. */
export interface PastMove {
  /** The transaction. */
  sig: string;
  /** Time of its block (epoch ms). */
  at: number;
  /** earned: withdraw_node_revenue took revenue out of the node. paid: the key sent tDVPN to another address. */
  kind: 'earned' | 'paid';
  /** Base units. */
  base: number;
  destination?: string;
}

/**
 * The moves of node-key transactions already read (`past_tx:<operator>:<sig>`, [] for one without moves). A finished
 * transaction never changes, so it is fetched from the chain once, also when the rest of its history was not.
 * Per key: the same transaction can be a payout for one node key and nothing for another (a key paying a key).
 */
export function pastTxRead(operator: string, sigs: readonly string[]): Map<string, PastMove[]> {
  const out = new Map<string, PastMove[]>();
  const handle = db();
  if (!handle || !sigs.length) return out;
  try {
    for (let i = 0; i < sigs.length; i += 500) {
      const part = sigs.slice(i, i + 500);
      const prefix = `past_tx:${operator}:`;
      const rows = handle.prepare(`SELECT key, value FROM earn_meta WHERE key IN (${part.map(() => '?').join(',')})`).all(...part.map((s) => prefix + s)) as Array<{ key: string; value: string }>;
      for (const r of rows) out.set(r.key.slice(prefix.length), JSON.parse(r.value) as PastMove[]);
    }
  } catch (err) {
    log.debug('read node-key transactions not listed', { err: (err as Error).message });
  }
  return out;
}

/** Keep what was read of these transactions, in one write. */
export function keepPastTx(operator: string, read: ReadonlyArray<[sig: string, moves: PastMove[]]>): void {
  const handle = db();
  if (!handle || !read.length) return;
  try {
    const put = handle.prepare('INSERT OR REPLACE INTO earn_meta (key, value) VALUES (?, ?)');
    handle.transaction(() => {
      for (const [sig, moves] of read) put.run(`past_tx:${operator}:${sig}`, JSON.stringify(moves));
    })();
  } catch (err) {
    log.debug('read node-key transactions not kept, read again later', { err: (err as Error).message });
  }
}

/** Looks at a node's history so far that left something unread (1, 2, …). */
export function pastTry(nodeId: string): number {
  const handle = db();
  if (!handle) return 1;
  try {
    const n = Number(metaGet(handle, `past_tries:${nodeId}`) ?? 0) + 1;
    metaSet(handle, `past_tries:${nodeId}`, String(n));
    return n;
  } catch (err) {
    log.debug('node history look not counted', { err: (err as Error).message });
    return 1;
  }
}

/** Nodes read on this computer whose history from before is not on record yet, with the time of their first reading. */
export function pastNotRead(ids: readonly string[]): Array<{ id: string; firstAt: number }> {
  const handle = db();
  if (!handle) return [];
  try {
    const first = handle.prepare('SELECT first_ts f FROM earn_nodes WHERE node_id = ?');
    return ids
      .map((id) => ({ id, firstAt: (first.get(id) as { f: number } | undefined)?.f ?? 0 }))
      .filter((n) => n.firstAt > 0 && !metaGet(handle, `past_read:${n.id}`));
  } catch (err) {
    log.debug('nodes with an unread past not listed', { err: (err as Error).message });
    return [];
  }
}

/**
 * Put on record what a node earned and paid out before its first reading on this computer. Each withdrawal of
 * revenue is filed as earned at the time of its block, as a gap (earned over a time not known), and each transfer
 * out of the key as a payout, held to what was earned and not paid at that point. Moves from the first reading on
 * are the app's own and are skipped. Every move is kept by its transaction, so filing the same history twice adds
 * nothing. `complete`: the whole history was read; only then is the node not read again. Returns the rows added.
 */
export function recordPastMoves(nodeId: string, moves: readonly PastMove[], complete: boolean): number {
  const handle = db();
  if (!handle) return 0;
  try {
    let added = 0;
    handle.transaction(() => {
      const first = (handle.prepare('SELECT first_ts f FROM earn_nodes WHERE node_id = ?').get(nodeId) as { f: number } | undefined)?.f ?? 0;
      if (!(first > 0)) return;
      let unpaid = 0;
      for (const m of [...moves].sort((a, b) => a.at - b.at)) {
        if (!(m.at < first) || !(m.base > 0)) continue;
        if (m.kind === 'earned') {
          unpaid += m.base;
          if (metaGet(handle, `past:${m.sig}`)) continue;
          metaSet(handle, `past:${m.sig}`, nodeId);
          addSlot(handle, nodeId, slotOf(m.at), m.base, 0, true);
          const s = loadState(handle, nodeId);
          const state: LedgerState = { ...s, total: s.total + m.base };
          saveState(handle, nodeId, state);
          states.set(nodeId, { state, savedAt: states.get(nodeId)?.savedAt ?? 0 });
          added++;
        } else {
          const amount = Math.min(m.base, unpaid);
          if (!(amount > 0)) continue;
          unpaid -= amount;
          // The transaction is the id a live payout gets too: one payout is never kept twice.
          added += handle
            .prepare('INSERT OR IGNORE INTO earn_payouts (id, node_id, ts, amount, tx, kind, destination) VALUES (?, ?, ?, ?, ?, ?, ?)')
            .run(m.sig, nodeId, m.at, amount, m.sig, 'withdraw', m.destination ?? null).changes;
        }
      }
      if (complete) metaSet(handle, `past_read:${nodeId}`, String(Date.now()));
    })();
    return added;
  } catch (err) {
    states.delete(nodeId);
    log.warn('earlier withdrawals not filed', { id: nodeId, err: (err as Error).message });
    return 0;
  }
}

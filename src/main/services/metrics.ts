import { statement } from './sql-cache';
import { afterCommit, batchWrites, flushWrites } from './write-batch';
import { checkpointIfGrown, lookAtLog, startCheckpoints, stopCheckpoints } from './checkpoint-thread';
import Database from 'better-sqlite3';
import { app } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import { log } from './logger';
import { closeWalletView } from './wallet-db';
import type { MetricsSample, MetricsWindow } from '../../shared/types';

/**
 * SQLite-backed time-series of per-node samples.
 *
 *   schema: node_samples(
 *     node_id TEXT, ts INTEGER, peers INTEGER, bytes_in INTEGER,
 *     bytes_out INTEGER, earnings_udvpn INTEGER, chain_height INTEGER,
 *     reachable INTEGER)
 *
 * Inserts happen once per minute per node via the poller in poller.ts. The
 * renderer queries `history(nodeId, '24h')` and renders it via BarChart.
 */

let db: Database.Database | null = null;
let dbFailed = false;
export function closeMetrics(): void {
  flushWrites();
  afterCommit(undefined);
  stopCheckpoints();
  optimize(db, 'close');
  // What the checkpoint thread had not copied yet: at quit (its own connection may not be closed yet, and SQLite
  // checkpoints at close only on the last one).
  if (db?.open) {
    try {
      db.pragma('wal_checkpoint(PASSIVE)');
    } catch (err) {
      log.debug('metrics: checkpoint at close failed', { err: (err as Error).message });
    }
  }
  closeWalletView();
  trimmedAt = 0;
  trimAfter = '';
  if (db?.open) db.close();
  db = null;
  dbFailed = false;
}

/** `PRAGMA optimize`: nearly always a no-op; ANALYZE with SQLite's own time limit where the statistics are old. */
function optimize(handle: Database.Database | null, when: string, mask = ''): void {
  if (!handle?.open) return;
  try {
    handle.pragma(mask ? `optimize=${mask}` : 'optimize');
  } catch (err) {
    log.debug('metrics: optimize failed', { when, err: (err as Error).message });
  }
}

/** The metrics database; null when the sqlite binding cannot load (the time series is then off). */
export function getDB(): Database.Database | null {
  if (db) {
    batchWrites(db);
    lookAtLog(db);
    return db;
  }
  if (dbFailed) return null;
  let instance: Database.Database | undefined;
  try {
    const dir = path.join(app.getPath('userData'), 'metrics');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'metrics.sqlite');
    const opened = new Database(file);
    instance = opened;
    // Reports repeatedly scan date and node indexes on the same ledger: a 32 MB page cache (2 MB made the users
    // export of 6 months 4x slower). No memory map: 256 MB of it added ~140 MB to the app's memory at 6 months and
    // no read was faster (db-growth.test.ts, data efficiency pass 3, DB9).
    opened.pragma('cache_size = -32768');
    opened.pragma('journal_mode = WAL');
    // After a checkpoint the log file is cut back to 4 MB; without it the file kept the size of the biggest write ever
    // (18 MB after the trims, db-growth.test.ts; data efficiency pass 3).
    opened.pragma('journal_size_limit = 4194304');
    opened.exec(`
      CREATE TABLE IF NOT EXISTS node_samples (
        node_id         TEXT    NOT NULL,
        ts              INTEGER NOT NULL,
        peers           INTEGER NOT NULL DEFAULT 0,
        bytes_in        INTEGER NOT NULL DEFAULT 0,
        bytes_out       INTEGER NOT NULL DEFAULT 0,
        earnings_udvpn  INTEGER NOT NULL DEFAULT 0,
        chain_height    INTEGER,
        reachable       INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (node_id, ts)
      );
      -- The primary key indexes (node_id, ts) already, read in either direction. A second index on the same columns
      -- (idx_samples_node_ts, until 2026-12-22) was 42% of the samples on disk and one more write per sample.
      DROP INDEX IF EXISTS idx_samples_node_ts;
    `);
    opened.transaction(() => {
      const columns = opened.pragma('table_info(node_samples)') as Array<{ name: string }>;
      for (const name of ['transfer_in', 'transfer_out']) {
        if (!columns.some(column => column.name === name)) {
          opened.exec(`ALTER TABLE node_samples ADD COLUMN ${name} INTEGER`);
        }
      }
    })();
    db = opened;
    // Checkpoints in a worker thread from now on (checkpoint-thread.ts): their disk flush held the main process up
    // to 0.9 s on a slow disk. If the thread cannot start, the main connection keeps checkpointing as before.
    afterCommit(startCheckpoints(opened, file) ? checkpointIfGrown : undefined);
    // Statistics for the query planner, as SQLite advises a connection that stays open (sqlite.org pragma.html): a
    // limited ANALYZE of tables that need it now, and `optimize` after each daily trim and at close.
    optimize(db, 'open', '0x10002');
    batchWrites(db);
    return db;
  } catch (err) {
    instance?.close();
    // A missing native module needs a restart. Filesystem errors and SQLite locks
    // can clear while the app is open, so the next read must be able to retry.
    const code = (err as NodeJS.ErrnoException).code;
    dbFailed = code === 'ERR_DLOPEN_FAILED' || code === 'MODULE_NOT_FOUND' || (err as Error).message.includes('Could not locate the bindings file');
    log.error('metrics DB unavailable', {
      err: (err as Error).message,
      code,
    });
    return null;
  }
}

/** The longest chart window is 30 days (windowToMs): older samples are never read again, but for lastRevenue. */
const KEEP_SAMPLES_MS = 32 * 86_400_000;
const TRIM_EVERY_MS = 86_400_000;
/** A pass deletes at most this much of each node's oldest samples, and when more is left runs again after TRIM_AGAIN_MS. */
const TRIM_DAY_MS = 86_400_000;
const TRIM_AGAIN_MS = 60_000;
/**
 * A pass stops after this long and the next one starts at the following node. A day of every node in one pass held the
 * main process 5.5 s at 100 nodes (db-scale.yml, a year of 100 nodes): the daily trim alone is that size there.
 */
const TRIM_PASS_MS = 200;
let trimmedAt = 0;
/** The node the next pass starts after, so every node gets its turn. */
let trimAfter = '';

/**
 * Drops samples older than KEEP_SAMPLES_MS, once a day (the first time after start), keeping each node's last reading
 * with revenue (lastRevenue falls back to it). Never before earnings.ts has imported the old samples into the ledger.
 */
function trimSamples(handle: Database.Database, now: number): void {
  if (now - trimmedAt < TRIM_EVERY_MS) return;
  trimmedAt = now;
  try {
    const imported = handle.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'earn_meta'").get()
      && handle.prepare("SELECT 1 FROM earn_meta WHERE key = 'samples_imported'").get();
    if (!imported) return;
    // Node by node, through the primary key (node_id, ts): one statement over the whole table read every row of it, a pause of
    // the main process that grew with the table (db-growth.test.ts). The node ids are walked by index too.
    const nodes = handle.prepare(
      `WITH RECURSIVE n(id) AS (SELECT MIN(node_id) FROM node_samples
         UNION ALL SELECT (SELECT MIN(node_id) FROM node_samples WHERE node_id > n.id) FROM n WHERE n.id IS NOT NULL)
       SELECT id FROM n WHERE id IS NOT NULL`,
    ).pluck().all() as string[];
    const cutoff = now - KEEP_SAMPLES_MS;
    // The last reading with revenue is kept only when nothing newer has revenue: looked for from the newest row back,
    // which nearly always ends at once (it read all 32 days of each node).
    const recent = handle.prepare(
      'SELECT 1 FROM node_samples WHERE node_id = ? AND ts >= ? AND earnings_udvpn > 0 ORDER BY ts DESC LIMIT 1',
    ).pluck();
    const keep = handle.prepare(
      'SELECT MAX(ts) FROM node_samples WHERE node_id = ? AND ts < ? AND earnings_udvpn > 0',
    ).pluck();
    // The kept row is left out, or a node whose only old row is the kept one would read as behind for ever.
    const oldest = handle.prepare('SELECT MIN(ts) FROM node_samples WHERE node_id = ? AND ts != ?').pluck();
    const drop = handle.prepare('DELETE FROM node_samples WHERE node_id = ? AND ts < ? AND ts != ?');
    let gone = 0;
    let behind = false;
    const began = performance.now();
    const at = nodes.findIndex((id) => id > trimAfter);
    const turn = at < 0 ? nodes : [...nodes.slice(at), ...nodes.slice(0, at)];
    trimAfter = '';
    for (const id of turn) {
      if (performance.now() - began > TRIM_PASS_MS) {
        behind = true;
        break;
      }
      trimAfter = id;
      // At most one day a node a pass: after a week away the catch-up was one pause of seconds (db-growth.test.ts).
      const kept = recent.get(id, cutoff) ? -1 : ((keep.get(id, cutoff) as number | null) ?? -1);
      const first = oldest.get(id, kept) as number | null;
      if (first === null || first >= cutoff) continue;
      const upTo = Math.min(cutoff, first + TRIM_DAY_MS);
      if (upTo < cutoff) behind = true;
      gone += drop.run(id, upTo, kept).changes;
    }
    // Still behind: the next pass in a minute, not tomorrow.
    if (behind) trimmedAt = now - TRIM_EVERY_MS + TRIM_AGAIN_MS;
    if (gone) log.info('metrics: old samples trimmed', { rows: gone, keptDays: KEEP_SAMPLES_MS / 86_400_000, behind });
    if (!behind) {
      trimAfter = '';
      optimize(handle, 'daily');
    }
  } catch (err) {
    log.debug('metrics trim failed', { err: (err as Error).message });
  }
}

export function recordSample(sample: MetricsSample): void {
  const handle = getDB();
  if (!handle) return; // disabled (sqlite bindings unavailable)
  trimSamples(handle, Date.now());
  try {
    const stmt = statement(handle,
      `INSERT OR REPLACE INTO node_samples
        (node_id, ts, peers, bytes_in, bytes_out, earnings_udvpn, chain_height, reachable, transfer_in, transfer_out)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    stmt.run(
      sample.nodeId,
      sample.ts,
      sample.peers,
      sample.bytesIn,
      sample.bytesOut,
      sample.earningsUdvpn,
      sample.chainHeight ?? null,
      sample.reachable ? 1 : 0,
      sample.transfer?.received ?? null,
      sample.transfer?.sent ?? null,
    );
  } catch (err) {
    log.debug('metrics insert failed', { err: (err as Error).message });
  }
}

/** The last revenue this app read from chain for a node (zero samples can be failed reads, so they are skipped). */
export function lastRevenue(nodeId: string): { dvpn: number; at: string } | undefined {
  const handle = getDB();
  if (!handle) return undefined;
  try {
    const r = statement(handle, 'SELECT ts, earnings_udvpn e FROM node_samples WHERE node_id = ? AND earnings_udvpn > 0 ORDER BY ts DESC LIMIT 1').get(nodeId) as { ts: number; e: number } | undefined;
    return r ? { dvpn: r.e / 1_000_000, at: new Date(r.ts).toISOString() } : undefined;
  } catch (err) {
    log.debug('metrics revenue read failed', { err: (err as Error).message });
    return undefined;
  }
}

/** Drop all samples for a node (called when the node is removed). Its earnings ledger is kept (earnings.ts). */
/** Gap between the passes of a removal: other work runs in between. */
const PURGE_AGAIN_MS = 1_000;

/**
 * A removed node's samples go a day a pass, newest first, so its pages are empty at once. In one delete, 32 days of
 * minute samples held the main process 1.2 s (db-growth.test.ts, data efficiency pass 3). A pass that finds the
 * database closed stops; what is left goes with the daily trim.
 */
export function purgeNode(nodeId: string): void {
  const handle = db ?? getDB();
  if (!handle?.open) return;
  try {
    const newest = statement(handle, 'SELECT MAX(ts) FROM node_samples WHERE node_id = ?').pluck().get(nodeId) as number | null;
    if (newest === null) return;
    statement(handle, 'DELETE FROM node_samples WHERE node_id = ? AND ts > ?').run(nodeId, newest - TRIM_DAY_MS);
    if (statement(handle, 'SELECT 1 FROM node_samples WHERE node_id = ? LIMIT 1').get(nodeId)) {
      setTimeout(() => {
        if (db === handle) purgeNode(nodeId);
      }, PURGE_AGAIN_MS).unref?.();
    }
  } catch (err) {
    log.debug('metrics purge failed', { err: (err as Error).message });
  }
}

export function history(nodeId: string, window: MetricsWindow, now = Date.now()): MetricsSample[] {
  const handle = getDB();
  if (!handle) return [];
  const windowMs = windowToMs(window);
  const since = now - windowMs;
  const rows = handle
    .prepare(
      `SELECT node_id, ts, peers, bytes_in, bytes_out, earnings_udvpn, chain_height, reachable, transfer_in, transfer_out
       FROM node_samples
       WHERE node_id = ? AND ts >= ?
       ORDER BY ts ASC`,
    )
    .all(nodeId, since) as Array<{
    node_id: string;
    ts: number;
    peers: number;
    bytes_in: number;
    bytes_out: number;
    earnings_udvpn: number;
    chain_height: number | null;
    reachable: number;
    transfer_in: number | null;
    transfer_out: number | null;
  }>;

  return rows.map((r) => ({
    nodeId: r.node_id,
    ts: r.ts,
    peers: r.peers,
    bytesIn: r.bytes_in,
    bytesOut: r.bytes_out,
    earningsUdvpn: r.earnings_udvpn,
    chainHeight: r.chain_height ?? undefined,
    reachable: Boolean(r.reachable),
    transfer: r.transfer_in != null && r.transfer_out != null
      ? { received: r.transfer_in, sent: r.transfer_out } : undefined,
  }));
}

function windowToMs(window: MetricsWindow): number {
  switch (window) {
    case '1h':
      return 60 * 60 * 1000;
    case '24h':
      return 24 * 60 * 60 * 1000;
    case '7d':
      return 7 * 24 * 60 * 60 * 1000;
    case '30d':
      return 30 * 24 * 60 * 60 * 1000;
    default:
      throw new Error(`Invalid metrics window: ${String(window)}`);
  }
}

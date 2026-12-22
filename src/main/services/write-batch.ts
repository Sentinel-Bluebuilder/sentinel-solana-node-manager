// ─── Write batch ───
// The writers of one status round (samples, earnings readings, traffic, sessions) each committed on their own: every
// commit wrote each page it touched as a whole 4 KB frame to the write-ahead log and flushed it to disk. Pages that the
// writers of a round share were written again and again: 92 MB an hour for 20 nodes (db-growth.test.ts, data
// efficiency pass 3). Now, while a status round runs, the first use opens a transaction and it is committed within
// BATCH_MS and when the round ends; each writer's own transaction becomes a savepoint inside it. A crash loses at most
// BATCH_MS of readings. Outside a round every write commits on its own, as before.
import type Database from 'better-sqlite3';
import { log } from './logger';

export const BATCH_MS = 2_000;

let open: { handle: Database.Database; timer: NodeJS.Timeout } | undefined;
let rounds = 0;
let committed: ((handle: Database.Database) => void) | undefined;

/** Called after each batch is committed (metrics.ts: hands a grown write-ahead log to the checkpoint thread). */
export function afterCommit(fn: ((handle: Database.Database) => void) | undefined): void {
  committed = fn;
}

/** Runs a status round with its writes batched; commits what is left when the last round ends. */
export async function inWriteBatch<T>(round: () => Promise<T>): Promise<T> {
  rounds++;
  try {
    return await round();
  } finally {
    rounds--;
    if (rounds === 0) flushWrites();
  }
}

/** Called by each accessor of the metrics database before its handle is used. */
export function batchWrites(handle: Database.Database): void {
  if (rounds === 0) return;
  if (open?.handle === handle && handle.inTransaction) return;
  if (open && open.handle !== handle) flushWrites();
  if (handle.inTransaction) return; // a transaction of its own: not ours to commit
  try {
    handle.exec('BEGIN');
  } catch (err) {
    log.warn('metrics: write batch not opened, writes commit one by one', { err: (err as Error).message });
    return;
  }
  const timer = setTimeout(flushWrites, BATCH_MS);
  timer.unref?.();
  open = { handle, timer };
}

/** Commits the open batch: before another connection reads, before the database closes, and on its timer. */
export function flushWrites(): void {
  const batch = open;
  if (!batch) return;
  open = undefined;
  clearTimeout(batch.timer);
  // SQLite may have rolled it back itself (a full disk): then there is nothing to commit.
  if (!batch.handle.open || !batch.handle.inTransaction) return;
  try {
    batch.handle.exec('COMMIT');
    committed?.(batch.handle);
  } catch (err) {
    log.warn('metrics: write batch not saved', { err: (err as Error).message });
    try {
      if (batch.handle.inTransaction) batch.handle.exec('ROLLBACK');
    } catch (rollbackErr) {
      log.warn('metrics: write batch not rolled back', { err: (rollbackErr as Error).message });
    }
  }
}

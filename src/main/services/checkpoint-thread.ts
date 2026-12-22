// ─── Checkpoint thread ───
// A checkpoint copies the write-ahead log into the database file and flushes it to disk. SQLite runs one on the
// connection that commits once the log passes 1,000 pages: here the main process, every few rounds and after each
// trim pass. Its flush held the main process 450-860 ms a time on a Windows runner (32 ms Linux, 130 ms Mac), while
// the round itself took 15-20 ms (db-scale 51026399828, data efficiency pass 3). Now a worker thread with its own
// connection checkpoints in the background, as sqlite.org/wal.html describes; the main connection only past 64 MB.
// If the thread cannot start or fails, the main connection checkpoints again as before: nothing waits on it.
import type Database from 'better-sqlite3';
import { Worker } from 'node:worker_threads';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import { log } from './logger';

/** SQLite's own automatic checkpoint point: 1,000 pages of 4 KB. The thread checkpoints from here. */
export const CHECKPOINT_BYTES = 1_000 * 4_096;
/**
 * The main connection still checkpoints past 64 MB of log: a backstop for writes that commit outside a status round
 * (imports, rebuilds) faster than the thread is asked. Without it the log grew to 1.95 GB in db-growth.test.ts.
 */
export const BACKSTOP_PAGES = 16_384;
/** The log's size is read at most this often when a writer takes the database. */
const LOOK_EVERY_MS = 1_000;
let lookedAt = 0;

// Plain CommonJS run with `eval`: no build entry of its own, so the same code runs from the bundle, in dev and in tests.
const WORKER = `
const { parentPort, workerData } = require('node:worker_threads');
const Database = require(workerData.module);
parentPort.postMessage({ ready: true });
// 1 while no connection is open: the thread holds the file only while it checkpoints.
const idle = new Int32Array(workerData.idle);
parentPort.on('message', (msg) => {
  if (msg === 'close') {
    parentPort.close();
    return;
  }
  Atomics.store(idle, 0, 0);
  let db;
  try {
    db = new Database(workerData.file, { fileMustExist: true });
    db.pragma('busy_timeout = 0');
    const [row] = db.pragma('wal_checkpoint(PASSIVE)');
    parentPort.postMessage({ done: true, busy: row.busy, log: row.log, copied: row.checkpointed });
  } catch (err) {
    parentPort.postMessage({ done: true, error: err.message });
  } finally {
    try {
      if (db) db.close();
    } finally {
      Atomics.store(idle, 0, 1);
      Atomics.notify(idle, 0);
    }
  }
});
`;

type Reply = { ready?: boolean; done?: boolean; busy?: number; log?: number; copied?: number; error?: string };

let thread: {
  worker: Worker;
  handle: Database.Database;
  file: string;
  running: boolean;
  /** A commit asked while a checkpoint ran: look again when it ends (it copied only what was committed before). */
  again: boolean;
  /** SQLite loaded in the thread: 'loaded' once it said so, 'told' once the log has the line. */
  loaded: '' | 'loaded' | 'told';
  waiting: Array<() => void>;
  /** 1 while the thread has no connection open (it opens one for each checkpoint). */
  idle: Int32Array;
} | undefined;

/** At close the main process waits this long at most for a running checkpoint's connection to close. */
const CLOSE_WAIT_MS = 5_000;
/** Checkpoints that fail in a row before the main connection takes them back. */
const FAILS_BEFORE_FALLBACK = 3;

/** Where better-sqlite3 loads from, for the thread to load the same copy. */
function sqliteModule(): string {
  const req = typeof require === 'function' ? require : createRequire(import.meta.url);
  return req.resolve('better-sqlite3');
}

/** The main connection stops checkpointing and the thread takes over. Returns false (and changes nothing) if it cannot. */
export function startCheckpoints(handle: Database.Database, file: string, module = sqliteModule()): boolean {
  stopCheckpoints();
  let worker: Worker;
  const idle = new Int32Array(new SharedArrayBuffer(4));
  idle[0] = 1;
  try {
    worker = new Worker(WORKER, { eval: true, workerData: { module, file, idle: idle.buffer } });
  } catch (err) {
    log.warn('metrics: checkpoint thread not started; the main process checkpoints', { err: (err as Error).message });
    return false;
  }
  worker.unref();
  const own = { worker, handle, file, running: false, again: false, loaded: '' as '' | 'loaded' | 'told', waiting: [] as Array<() => void>, idle };
  thread = own;
  handle.pragma(`wal_autocheckpoint = ${BACKSTOP_PAGES}`);
  let failed = 0;
  worker.on('message', (reply: Reply) => {
    // Written later, from the main connection's next look (checkpointIfGrown): a log line from this callback could
    // land after the caller closed the database and removed its folder (CI: ENOTEMPTY in the unit tests' cleanup).
    if (reply.ready && !own.loaded) own.loaded = 'loaded';
    if (!reply.done) return;
    own.running = false;
    failed = reply.error ? failed + 1 : 0;
    if (reply.error) log.debug('metrics: checkpoint failed; tried again at the next commit', { err: reply.error, failed });
    if (failed >= FAILS_BEFORE_FALLBACK) {
      for (const done of own.waiting.splice(0)) done();
      fallBack(`${failed} checkpoints failed: ${reply.error}`);
      void worker.terminate();
      return;
    }
    if (own.again && !reply.error) {
      own.again = false;
      checkpointIfGrown(handle);
      if (own.running) return; // the waiting callers wait for this one too
    }
    for (const done of own.waiting.splice(0)) done();
  });
  const fallBack = (why: string): void => {
    if (thread !== own) return;
    thread = undefined;
    for (const done of own.waiting.splice(0)) done();
    if (!handle.open) return;
    try {
      handle.pragma('wal_autocheckpoint = 1000');
    } catch (err) {
      log.warn('metrics: automatic checkpoints not restored', { err: (err as Error).message });
    }
    log.warn('metrics: checkpoint thread stopped; the main process checkpoints', { why });
  };
  worker.on('error', (err) => fallBack(err.message));
  worker.on('exit', (code) => fallBack(`exit ${code}`));
  return true;
}

/** When a writer takes the database: the same as after a commit, at most once a second. */
export function lookAtLog(handle: Database.Database): void {
  // Inside a transaction the commit hook looks: a checkpoint now would copy only what was committed before it, and
  // the log could not restart (db-growth.test.ts: it grew 4 MB a pass, then the 64 MB backstop ran on the main process).
  if (handle.inTransaction) return;
  const now = Date.now();
  if (now - lookedAt < LOOK_EVERY_MS) return;
  lookedAt = now;
  checkpointIfGrown(handle);
}

/** After a commit: hands the log to the thread once it has grown past SQLite's own checkpoint point. */
export function checkpointIfGrown(handle: Database.Database): void {
  const own = thread;
  if (!own || own.handle !== handle) return;
  if (own.loaded === 'loaded') {
    own.loaded = 'told';
    // The line that shows SQLite loads in the thread in a packaged app (asar): live-checks packaged-ssh2.
    log.info('metrics: checkpoints in a background thread');
  }
  if (own.running) {
    own.again = true;
    return;
  }
  let size = 0;
  try {
    size = fs.statSync(`${own.file}-wal`, { throwIfNoEntry: false })?.size ?? 0;
  } catch (err) {
    log.debug('metrics: write-ahead log size unread', { err: (err as Error).message });
    return;
  }
  // Past the cap only: after a restart the file stays at the 4 MB it is cut back to (journal_size_limit) and is
  // written again from its start; it grows past 4 MB once that much is new, SQLite's own 1,000 pages.
  if (size <= CHECKPOINT_BYTES) return;
  own.running = true;
  own.worker.postMessage('checkpoint');
}

/** Resolves when the running checkpoint (if any) has ended; for close and tests. */
export function checkpointSettled(): Promise<void> {
  const own = thread;
  if (!own?.running) return Promise.resolve();
  return new Promise((done) => own.waiting.push(done));
}

/** Whether the thread checkpoints (false: the main connection does, at SQLite's 1,000 pages). */
export function checkpointsInBackground(): boolean {
  return thread !== undefined;
}

/**
 * Stops the thread. A checkpoint still running is waited for (at most CLOSE_WAIT_MS), so the database file is free
 * when this returns: Windows would not delete it otherwise (EBUSY), and SQLite checkpoints at close only on the last
 * connection. An idle thread holds no connection: a database closed without this call is free too.
 */
export function stopCheckpoints(): void {
  const own = thread;
  if (!own) return;
  thread = undefined;
  for (const done of own.waiting.splice(0)) done();
  own.worker.removeAllListeners('exit');
  own.worker.removeAllListeners('error');
  own.worker.on('error', (err) => log.debug('metrics: checkpoint thread stop', { err: err.message }));
  own.worker.postMessage('close');
  if (Atomics.wait(own.idle, 0, 0, CLOSE_WAIT_MS) === 'timed-out') {
    log.warn('metrics: checkpoint thread did not close in time', { ms: CLOSE_WAIT_MS });
  }
  if (own.handle.open) {
    try {
      own.handle.pragma('wal_autocheckpoint = 1000');
    } catch (err) {
      log.debug('metrics: automatic checkpoints not restored at stop', { err: (err as Error).message });
    }
  }
}

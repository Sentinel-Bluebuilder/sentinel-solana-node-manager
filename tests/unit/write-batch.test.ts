// The write batch of a status round (write-batch.ts): what is saved, when, and what a failure loses. Every check
// reads through a second connection, as the wallet view and a restarted app do: only committed rows count.
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const warn = vi.fn();
vi.mock('../../src/main/services/logger', () => ({ log: { info: vi.fn(), warn: (...a: unknown[]) => warn(...a), debug: vi.fn(), error: vi.fn() } }));

type Batch = typeof import('../../src/main/services/write-batch');
let b: Batch;
let dir: string;
let file: string;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let db: any;

const open = () => {
  const Database = require('better-sqlite3');
  const handle = new Database(file);
  handle.pragma('journal_mode = WAL');
  return handle;
};
/** Rows another connection sees: what is on disk. */
const saved = (): number => {
  const other = open();
  try {
    return (other.prepare('SELECT COUNT(*) c FROM t').get() as { c: number }).c;
  } finally {
    other.close();
  }
};
/** One writer, as the ledgers write: the accessor joins the batch, the write is its own transaction. */
const write = (v: number): void => {
  b.batchWrites(db);
  db.transaction(() => db.prepare('INSERT INTO t (v) VALUES (?)').run(v))();
};

beforeEach(async () => {
  vi.resetModules();
  warn.mockReset();
  b = await import('../../src/main/services/write-batch');
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'write-batch-'));
  file = path.join(dir, 'm.sqlite');
  db = open();
  db.exec('CREATE TABLE t (v INTEGER)');
});

afterEach(() => {
  vi.useRealTimers();
  b.flushWrites();
  if (db.open) db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('the write batch of a status round', () => {
  it('commits outside a round at once, as before the batch', () => {
    write(1);
    expect(db.inTransaction).toBe(false);
    expect(saved()).toBe(1);
  });

  it('holds a round\'s writes in one transaction and commits them when the round ends', async () => {
    await b.inWriteBatch(async () => {
      write(1);
      write(2);
      expect(db.inTransaction).toBe(true);
      expect(saved()).toBe(0);
    });
    expect(db.inTransaction).toBe(false);
    expect(saved()).toBe(2);
  });

  it(`commits within ${2_000} ms while a long round is still running`, async () => {
    vi.useFakeTimers();
    let release!: () => void;
    const round = b.inWriteBatch(() => new Promise<void>((ok) => { release = ok; write(1); }));
    expect(saved()).toBe(0);
    vi.advanceTimersByTime(b.BATCH_MS);
    expect(saved()).toBe(1);
    // The next write opens a new batch: also bounded.
    write(2);
    expect(saved()).toBe(1);
    vi.advanceTimersByTime(b.BATCH_MS);
    expect(saved()).toBe(2);
    release();
    await round;
    expect(db.inTransaction).toBe(false);
  });

  it('two rounds side by side commit once the last one ends', async () => {
    let endFirst!: () => void;
    const first = b.inWriteBatch(() => new Promise<void>((ok) => { endFirst = ok; write(1); }));
    let endSecond!: () => void;
    const second = b.inWriteBatch(() => new Promise<void>((ok) => { endSecond = ok; write(2); }));
    endFirst();
    await first;
    expect(saved()).toBe(0);
    endSecond();
    await second;
    expect(saved()).toBe(2);
  });

  it('a round that throws still commits what it wrote, and the error reaches the caller', async () => {
    await expect(b.inWriteBatch(async () => {
      write(1);
      throw new Error('node gone');
    })).rejects.toThrow('node gone');
    expect(saved()).toBe(1);
  });

  it('a writer whose own transaction fails loses only its rows, not the round\'s', async () => {
    await b.inWriteBatch(async () => {
      write(1);
      b.batchWrites(db);
      expect(() => db.transaction(() => {
        db.prepare('INSERT INTO t (v) VALUES (?)').run(2);
        throw new Error('bad row');
      })()).toThrow('bad row');
      write(3);
    });
    const other = open();
    expect((other.prepare('SELECT v FROM t ORDER BY v').all() as Array<{ v: number }>).map((r) => r.v)).toEqual([1, 3]);
    other.close();
  });

  it('a commit that fails rolls back, is logged once, and the next round saves', async () => {
    await b.inWriteBatch(async () => {
      write(1);
      const exec = db.exec.bind(db);
      db.exec = (text: string) => {
        if (text === 'COMMIT') throw new Error('SQLITE_FULL: database or disk is full');
        return exec(text);
      };
    });
    delete db.exec;
    expect(db.inTransaction).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(saved()).toBe(0);
    await b.inWriteBatch(async () => write(2));
    expect(saved()).toBe(1);
  });

  it('a transaction the caller opened itself is left to the caller', async () => {
    db.exec('BEGIN');
    await b.inWriteBatch(async () => write(1));
    expect(db.inTransaction).toBe(true);
    expect(saved()).toBe(0);
    db.exec('COMMIT');
    expect(saved()).toBe(1);
  });

  it('a read on another connection commits the round\'s writes first (the wallet view)', async () => {
    vi.doMock('../../src/main/services/wallet-scope', () => ({ scopedNodeIds: () => new Set(['n']) }));
    const { walletView, closeWalletView } = await import('../../src/main/services/wallet-db');
    db.exec('CREATE TABLE s (node_id TEXT)');
    await b.inWriteBatch(async () => {
      b.batchWrites(db);
      db.prepare("INSERT INTO s VALUES ('n')").run();
      const view = walletView(db);
      expect((view.prepare('SELECT COUNT(*) c FROM s').get() as { c: number }).c).toBe(1);
    });
    closeWalletView();
  });

  it('a read through the wallet view leaves the WAL free: a truncating checkpoint completes after it (sqlite.org wal.html, checkpoint starvation)', async () => {
    vi.doMock('../../src/main/services/wallet-scope', () => ({ scopedNodeIds: () => new Set(['n']) }));
    const { walletView, closeWalletView } = await import('../../src/main/services/wallet-db');
    db.exec('CREATE TABLE s (node_id TEXT, v INTEGER)');
    db.pragma('wal_autocheckpoint = 0');
    const add = db.prepare("INSERT INTO s VALUES ('n', ?)");
    for (let i = 0; i < 5_000; i++) add.run(i);
    const view = walletView(db);
    let n = 0;
    // As the exports read: an iterator run to its end in one go.
    for (const _ of view.prepare('SELECT v FROM s').iterate()) n++;
    expect(n).toBe(5_000);
    // A partly read iterator is ended by break (return), which resets the statement and ends its read.
    for (const _ of view.prepare('SELECT v FROM s').iterate()) break;
    const [result] = db.pragma('wal_checkpoint(TRUNCATE)') as Array<{ busy: number; log: number; checkpointed: number }>;
    expect(result).toEqual({ busy: 0, log: 0, checkpointed: 0 });
    expect(fs.statSync(`${file}-wal`).size).toBe(0);
    // Control: an iterator left half read holds its snapshot, and the same checkpoint cannot finish.
    add.run(1);
    const open = view.prepare('SELECT v FROM s').iterate();
    open.next();
    add.run(2);
    expect((db.pragma('wal_checkpoint(TRUNCATE)') as Array<{ busy: number }>)[0].busy).toBe(1);
    open.return?.();
    closeWalletView();
  });

  it('closing the database in a round saves the round (closeMetrics)', async () => {
    await b.inWriteBatch(async () => {
      write(1);
      b.flushWrites(); // what closeMetrics does before it closes
      db.close();
    });
    expect(saved()).toBe(1);
  });

  it('a process killed in a round loses only that open batch, and the file stays sound', () => {
    // A child writes 5 committed rounds, then a 6th that it never commits, and is killed.
    const script = `
      const Database = require(${JSON.stringify(require.resolve('better-sqlite3'))});
      const db = new Database(${JSON.stringify(file)});
      db.pragma('journal_mode = WAL');
      for (let r = 0; r < 6; r++) {
        db.exec('BEGIN');
        for (let i = 0; i < 100; i++) db.prepare('INSERT INTO t (v) VALUES (?)').run(r * 100 + i);
        if (r < 5) db.exec('COMMIT');
      }
      process.kill(process.pid, 'SIGKILL');`;
    db.close();
    spawnSync(process.execPath, ['-e', script], { stdio: 'ignore' });
    db = open();
    expect(db.pragma('quick_check', { simple: true })).toBe('ok');
    expect(saved()).toBe(500);
  });
});

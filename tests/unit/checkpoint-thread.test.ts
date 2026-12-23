import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import { statSync } from 'node:fs';

// ─── Checkpoints off the main process (data efficiency pass 3) ───
// db-scale 51026399828, a year of 20 nodes: a trim pass took 15-20 ms on a Windows runner and the checkpoint the main
// connection ran after it 450-860 ms (Linux 32 ms, Mac 130 ms). A worker thread checkpoints; the main connection only
// past 64 MB, and the log stays bounded. If the thread fails, the main connection checkpoints again at 1,000 pages.

vi.mock('electron', () => ({
  app: {
    getPath: () => {
      const dir = process.env['SENTINEL_TEST_USERDATA'];
      if (!dir) throw new Error('SENTINEL_TEST_USERDATA not set');
      return dir;
    },
  },
}));

let tmp: string;

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'sentinel-checkpoint-'));
  process.env['SENTINEL_TEST_USERDATA'] = tmp;
  vi.resetModules();
});

afterEach(async () => {
  (await import('../../src/main/services/metrics')).closeMetrics();
  // The thread's connection closes on its own message: give it a moment before the folder goes.
  await new Promise((done) => setTimeout(done, 200));
  await fs.rm(tmp, { recursive: true, force: true });
  delete process.env['SENTINEL_TEST_USERDATA'];
});

const MIN = 60_000;

describe('checkpoints run in a worker thread, not in the main process', () => {
  it('the main connection checkpoints only as a backstop past 64 MB of log', async () => {
    const { getDB } = await import('../../src/main/services/metrics');
    const { checkpointsInBackground, BACKSTOP_PAGES } = await import('../../src/main/services/checkpoint-thread');
    const db = getDB()!;
    expect(BACKSTOP_PAGES * 4_096).toBe(64 * 1_048_576);
    expect(db.pragma('wal_autocheckpoint', { simple: true })).toBe(BACKSTOP_PAGES);
    expect(checkpointsInBackground()).toBe(true);
  });

  it('keeps the write-ahead log bounded through rounds that write 24 MB', async () => {
    const { getDB, recordSample } = await import('../../src/main/services/metrics');
    const { inWriteBatch } = await import('../../src/main/services/write-batch');
    const { checkpointSettled, CHECKPOINT_BYTES } = await import('../../src/main/services/checkpoint-thread');
    getDB();
    const wal = path.join(tmp, 'metrics', 'metrics.sqlite-wal');
    let most = 0;
    let ts = Date.now() - 30 * 86_400_000;
    for (let round = 0; round < 40; round++) {
      await inWriteBatch(async () => {
        for (let i = 0; i < 2_000; i++) {
          recordSample({ nodeId: `n${i % 50}`, ts: (ts += MIN), peers: i, bytesIn: i, bytesOut: i, earningsUdvpn: 0, reachable: true });
        }
      });
      await checkpointSettled();
      most = Math.max(most, statSync(wal).size);
    }
    // One round's pages on top of the checkpoint point, and the 4 MB the log is cut back to after a reset.
    expect(most).toBeLessThan(CHECKPOINT_BYTES + 8 * 1_048_576);
    expect(statSync(path.join(tmp, 'metrics', 'metrics.sqlite')).size).toBeGreaterThan(1_048_576);
  }, 60_000);

  it('restarts the log between rounds a minute apart: a check inside a round does not take the turn of its commit', async () => {
    const { getDB, recordSample } = await import('../../src/main/services/metrics');
    const { inWriteBatch } = await import('../../src/main/services/write-batch');
    const { checkpointSettled, CHECKPOINT_BYTES } = await import('../../src/main/services/checkpoint-thread');
    getDB();
    const wal = path.join(tmp, 'metrics', 'metrics.sqlite-wal');
    const sizes: number[] = [];
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      let ts = Date.now() - 20 * 86_400_000;
      for (let round = 0; round < 16; round++) {
        // As the app: a status round each minute, its writers taking the database inside the round's transaction.
        vi.setSystemTime(Date.now() + 61_000);
        await inWriteBatch(async () => {
          for (let i = 0; i < 24_000; i++) recordSample({ nodeId: `n${i % 40}`, ts: (ts += MIN), peers: i, bytesIn: i, bytesOut: i, earningsUdvpn: 0, reachable: true });
        });
        await checkpointSettled();
        sizes.push(statSync(wal).size);
      }
    } finally {
      vi.useRealTimers();
    }
    // Each round writes ~2-3 MB: the log restarts once copied, so it never holds much more than one round past 4 MB.
    // With the round's own commit skipped it grew by a round each minute (20+ MB after 8 rounds).
    expect(Math.max(...sizes.slice(4))).toBeLessThan(CHECKPOINT_BYTES + 4 * 1_048_576);
  }, 60_000);

  it('gives checkpoints back to the main connection when the thread fails', async () => {
    const Database = (await import('better-sqlite3')).default;
    const { startCheckpoints, checkpointsInBackground } = await import('../../src/main/services/checkpoint-thread');
    const file = path.join(tmp, 'other.sqlite');
    const handle = new Database(file);
    try {
      handle.pragma('journal_mode = WAL');
      // The thread cannot load SQLite: it fails at start.
      expect(startCheckpoints(handle, file, path.join(tmp, 'missing', 'better-sqlite3.js'))).toBe(true);
      for (let i = 0; i < 100 && checkpointsInBackground(); i++) await new Promise((done) => setTimeout(done, 50));
      expect(checkpointsInBackground()).toBe(false);
      expect(handle.pragma('wal_autocheckpoint', { simple: true })).toBe(1000);
    } finally {
      handle.close();
    }
  });

  it('writes nothing on its own after the database opens: the thread loading is told at the next look of the main connection', async () => {
    // CI 51050851454 (7200bb7): the line logged from the thread's message landed after short tests had closed the
    // database and removed its folder (ENOTEMPTY, 'SENTINEL_TEST_USERDATA not set'), on all 3 OS.
    const info = vi.fn();
    vi.doMock('../../src/main/services/logger', () => ({ log: { info, warn: vi.fn(), debug: vi.fn(), error: vi.fn() } }));
    const { getDB } = await import('../../src/main/services/metrics');
    getDB();
    await new Promise((done) => setTimeout(done, 1_200));
    const told = () => info.mock.calls.filter(([m]) => /background thread/.test(String(m))).length;
    expect(told()).toBe(0);
    getDB();
    expect(told()).toBe(1);
    await new Promise((done) => setTimeout(done, 1_200));
    getDB();
    expect(told()).toBe(1);
    vi.doUnmock('../../src/main/services/logger');
  }, 30_000);

  it('tells it from a read of the Earnings page too, which keeps its handle (live-checks 51068360678: never told)', async () => {
    const info = vi.fn();
    vi.doMock('../../src/main/services/logger', () => ({ log: { info, warn: vi.fn(), debug: vi.fn(), error: vi.fn() } }));
    const earnings = await import('../../src/main/services/earnings');
    earnings.earningsDb();
    await new Promise((done) => setTimeout(done, 1_200));
    earnings.earningsDb();
    expect(info.mock.calls.filter(([m]) => /background thread/.test(String(m))).length).toBe(1);
    vi.doUnmock('../../src/main/services/logger');
  }, 30_000);

  it('holds no connection between checkpoints: a database closed without stopping the thread can be deleted', async () => {
    const { getDB, recordSample } = await import('../../src/main/services/metrics');
    const { inWriteBatch } = await import('../../src/main/services/write-batch');
    const { checkpointSettled } = await import('../../src/main/services/checkpoint-thread');
    getDB();
    let ts = Date.now() - 10 * 86_400_000;
    for (let round = 0; round < 6; round++) {
      await inWriteBatch(async () => {
        for (let i = 0; i < 3_000; i++) recordSample({ nodeId: `n${i % 30}`, ts: (ts += MIN), peers: i, bytesIn: i, bytesOut: i, earningsUdvpn: 0, reachable: true });
      });
      await checkpointSettled();
    }
    // As some tests and a crash would leave it: the main connection closed, the thread never told.
    getDB()!.close();
    await fs.rm(path.join(tmp, 'metrics'), { recursive: true });
  }, 60_000);
});

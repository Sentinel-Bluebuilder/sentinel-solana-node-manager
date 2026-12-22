// Trouble around reading an older node's database: while pages are opened, the connection is slow,
// the node changes its image, or two nodes are read at once. The cases without trouble are in node-records.test.ts.
import Database from 'better-sqlite3';
import { execFile } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, truncateSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const warned: string[] = [];
vi.mock('../../src/main/services/logger', () => ({ log: { info: vi.fn(), debug: vi.fn(), error: vi.fn(), warn: (_m: string, x?: { err?: string }) => void warned.push(x?.err ?? '') } }));
vi.mock('electron', () => ({ app: { getPath: () => process.env['SENTINEL_TEST_USERDATA'] } }));
vi.mock('../../src/main/services/store', () => ({ readStore: async () => ({ nodes: [], events: [] }) }));
vi.mock('../../src/main/services/chain-read', () => ({ readProgramParams: async () => ({ feeBps: 200 }) }));
const list = vi.hoisted(() => ({ rows: [] as unknown[] }));
vi.mock('../../src/main/services/dvpnctl', async (real) => ({
  ...(await real<object>()),
  daemonSessionList: async () => ({ rows: structuredClone(list.rows), complete: true }),
  daemonSessionPages: async () => ({ rows: structuredClone(list.rows), complete: true }),
}));

// ─── A node ───

interface Session { id: string; user: string; closed?: boolean; reason?: string }
let tmp: string;
const pack = (b: Buffer): string => gzipSync(b).toString('base64');

/** What the node sends: its database with these sessions, each paid with a ticket of its user. */
function copyOf(sessions: readonly Session[], change = ''): { exitCode: number; output: string } {
  const file = join(mkdtempSync(join(tmp, 'node-')), 'data.db');
  const db = new Database(file);
  db.exec(`CREATE TABLE sessions (id TEXT, credential TEXT, subject TEXT, status TEXT, basis INTEGER, price INTEGER, close_reason TEXT, peer_request BLOB, PRIMARY KEY (id));
    CREATE TABLE tickets (hash TEXT, user TEXT, provider TEXT, lease TEXT, subscription TEXT);
    CREATE TABLE positions (address TEXT, owner TEXT, provider TEXT);`);
  // One transaction: a commit per row waits for the disk each time, which took 108 s for 2000 sessions on a
  // Windows runner (the app's own work in that test was 1.7 s).
  db.transaction(() => {
    for (const s of sessions) {
      db.prepare("INSERT INTO sessions VALUES (?, 'ticket', ?, ?, 1, 2000, ?, ?)").run(s.id, `h-${s.id}`, s.closed ? 'closed' : 'active', s.reason ?? '', Buffer.from('{"type":"wireguard"}'));
      db.prepare("INSERT INTO tickets VALUES (?, ?, 'P', 'L', 'S')").run(`h-${s.id}`, s.user);
    }
  })();
  if (change) db.exec(change);
  db.close();
  const data = readFileSync(file);
  return { exitCode: 0, output: `0 ${data.length}\n\n${pack(data)}\n` };
}
const row = (id: string, status = 'active') => ({ id, credential: 'ticket', status, subject: 'x' });
type Exec = (cmd: string[], timeoutMs?: number) => Promise<{ exitCode: number; output: string }>;
const runtime = (exec: Exec, imageTag = 'old') => ({ imageTag, exec }) as never;
const usersOf = (rows: readonly object[]): Array<string | undefined> => rows.map((r) => (r as { user?: string }).user);
const records = () => import('../../src/main/services/node-records');

beforeEach(() => {
  vi.resetModules();
  warned.length = 0;
  tmp = mkdtempSync(join(tmpdir(), 'nrf-test-'));
  process.env['SENTINEL_TEST_USERDATA'] = tmp;
});
afterEach(async () => {
  vi.useRealTimers();
  (await import('../../src/main/services/metrics')).closeMetrics();
  rmSync(tmp, { recursive: true, force: true });
});

// ─── The usage record after both writes ───

describe('a session that closes', () => {
  it('gets its close reason, also when its user is already on record', async () => {
    const start = Date.now();
    vi.useFakeTimers({ toFake: ['Date'], now: start });
    const u = await import('../../src/main/services/usage');
    await u.prepareUsage();
    const at = Math.floor(start / 1000) - 600;
    const listed = (status: string) => ({ ...row('s1', status), created_at: at, updated_at: at + 300, usage: { rx_bytes: 5, tx_bytes: 7, seconds: 300 } });
    const read = (): unknown => (getDB()!.prepare("SELECT user, paid_by paidBy, closed, close_reason reason FROM use_sessions WHERE session_id = 's1'").get());
    const { getDB } = await import('../../src/main/services/metrics');

    list.rows = [listed('active')];
    await u.readSessions('n', runtime(async () => copyOf([{ id: 's1', user: 'U1' }])));
    expect(read(), 'while it is open').toEqual({ user: 'U1', paidBy: 'subscription', closed: 0, reason: null });

    vi.setSystemTime(start + 3_600_000);
    list.rows = [listed('closed')];
    const rows = await u.readSessions('n', runtime(async () => copyOf([{ id: 's1', user: 'U1', closed: true, reason: 'idle' }])));
    expect(rows[0], 'the rows of the check').toMatchObject({ user: 'U1', close_reason: 'idle' });
    expect(read(), 'on record').toEqual({ user: 'U1', paidBy: 'subscription', closed: 1, reason: 'idle' });
  });
});

// ─── Pages opened meanwhile ───

describe('the Usage page opened while a copy is being read', () => {
  it('does not delete the copy', async () => {
    const u = await import('../../src/main/services/usage');
    await u.prepareUsage();
    const m = await records();
    const answer = copyOf(Array.from({ length: 2000 }, (_, i) => ({ id: `s${i}`, user: `U${i}` })));
    let copies = 0;
    const unnamed: string[] = [];
    for (let i = 0; i < 100; i++) {
      warned.length = 0;
      const reading = m.completeSessions(`n${i}`, runtime(async () => { copies++; return answer; }), [row('s1')]);
      // One read of the page at some moment of the copy: every read of the page begins with prepareUsage.
      await new Promise((done) => setTimeout(done, Math.random() * 25));
      void u.prepareUsage();
      if (usersOf(await reading)[0] !== 'U1') unnamed.push(warned.join('; '));
    }
    expect({ copies, unnamed }, 'one copy for each of 100 nodes').toEqual({ copies: 100, unnamed: [] });
    // A correctness check, not a timing one. It was slow on Windows only because of copyOf's per-row commits.
  }, 150_000);
});

// ─── Slow connection ───

describe('a connection too slow for the copy', () => {
  it('ends well inside the 90 s of a status check, which also has to read the rest', async () => {
    const m = await records();
    await m.deleteOldCopiesOnce(); // file work, which the stopped clock would not wait for
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'performance'] });
    const began = Date.now();
    const slow: Exec = (_cmd, timeoutMs = 60_000) => new Promise((_, reject) => setTimeout(() => reject(new Error('remote command timed out')), timeoutMs));
    let ended: number | undefined;
    const reading = m.completeSessions('n', runtime(slow), [row('s1')]).then(() => { ended = Date.now() - began; });
    await vi.advanceTimersByTimeAsync(300_000);
    await reading;
    expect(ended! / 1000).toBeLessThanOrEqual(30);
  });
});

// ─── The limit ───

describe('the size limit', () => {
  it('a log that was large for a while does not turn the node off for good', async () => {
    const m = await records();
    const rows = [row('s1')];
    let large = true;
    const rt = runtime(async () => (large ? { exitCode: 3, output: '0 1\n' } : copyOf([{ id: 's1', user: 'U1' }])));
    expect(usersOf(await m.completeSessions('n', rt, rows, 0))).toEqual([undefined]);
    large = false;
    expect(usersOf(await m.completeSessions('n', rt, rows, 24 * 3_600_000)), 'a day later').toEqual(['U1']);
  });

  it.skipIf(process.platform === 'win32').each([[128 * 1024 * 1024, 0], [128 * 1024 * 1024 + 1, 3]])('the command itself: %i bytes end with code %i', async (bytes, code) => {
    const m = await records();
    const dir = mkdtempSync(join(tmp, 'big-'));
    closeSync(openSync(join(dir, 'data.db'), 'w'));
    truncateSync(join(dir, 'data.db'), bytes);
    const codes: number[] = [];
    const sent: number[] = [];
    await m.completeSessions('n', runtime((cmd) => new Promise((done) => {
      execFile('sh', ['-c', cmd[2]!.replace('/root/.dvpnd', dir)], { maxBuffer: 1e9 }, (err, stdout) => {
        codes.push(err ? Number(err.code) : 0);
        sent.push(stdout.length);
        done({ exitCode: 3, output: '' });
      });
    })), [row('s1')]);
    expect(codes).toEqual([code]);
    if (code) expect(sent[0], 'nothing but the sizes is sent').toBeLessThan(30);
  }, 60_000);
});

// ─── The image changes ───

describe('a node that gets another image while it is read', () => {
  it('the container goes away: the rows stay, and the new image names the user itself', async () => {
    const m = await records();
    const rows = [row('s1')];
    const gone = runtime(async () => ({ exitCode: 1, output: 'Error response from daemon: No such container' }));
    expect(await m.completeSessions('n', gone, rows, 0)).toBe(rows);
    const named = [{ ...row('s1'), basis: 1, user: 'U1' }];
    expect(await m.completeSessions('n', runtime(async () => { throw new Error('must not be asked'); }, 'new'), named, 60_000)).toBe(named);
  });

  it('the second try reaches the new image: the same session, the same user', async () => {
    const m = await records();
    let n = 0;
    const rt = runtime(async () => (n++ ? copyOf([{ id: 's1', user: 'U1' }, { id: 's2', user: 'U2' }]) : { exitCode: 1, output: '' }));
    expect(usersOf(await m.completeSessions('n', rt, [row('s1')], 0))).toEqual(['U1']);
  });

  it('a layout that cannot be read on one image is tried again on the next, also when it changed during the copy', async () => {
    const m = await records();
    const rows = [row('s1')];
    const rt = runtime(async () => copyOf([{ id: 's1', user: 'U1' }], 'ALTER TABLE sessions DROP COLUMN price'));
    expect(await m.completeSessions('n', rt, rows, 0)).toBe(rows);
    expect(usersOf(await m.completeSessions('n', runtime(async () => copyOf([{ id: 's1', user: 'U1' }]), 'newer'), rows, 300_000))).toEqual(['U1']);
  });
});

// ─── Two nodes ───

describe('two nodes on one server', () => {
  it('never mix their users, though read at the same moment with the same session ids', async () => {
    const m = await records();
    const answers = ['A', 'B'].map((n) => copyOf(Array.from({ length: 50 }, (_, i) => ({ id: `s${i}`, user: `${n}${i}` }))));
    const rows = Array.from({ length: 50 }, (_, i) => row(`s${i}`));
    for (let round = 0; round < 20; round++) {
      const both = await Promise.all(answers.map((a, n) => m.completeSessions(`${n}-${round}`, runtime(async () => {
        await new Promise((done) => setTimeout(done, Math.random() * 4));
        return a;
      }), rows)));
      expect(both.map(usersOf)).toEqual(['A', 'B'].map((n) => rows.map((_, i) => `${n}${i}`)));
    }
    expect(readdirSync(tmpdir()).filter((f) => f.startsWith('snm-records-'))).toEqual([]);
  }, 30_000);
});

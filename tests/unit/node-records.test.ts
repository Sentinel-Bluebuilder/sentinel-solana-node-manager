// Users, payment types and protocols of an older node, read from a copy of its database.
import Database from 'better-sqlite3';
import { mkdirSync, utimesSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Its own temp folder: node-records-faults.test.ts runs at the same time and makes copies of its own, which the
// "nothing left behind" checks here would count.
const ownTmp = mkdtempSync(join(tmpdir(), 'nr-own-'));
process.env.TMPDIR = ownTmp;
process.env.TMP = ownTmp;
process.env.TEMP = ownTmp;

vi.mock('../../src/main/services/logger', () => ({ log: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() } }));

type Mod = typeof import('../../src/main/services/node-records');
let m: Mod;
let file: string;
let node: Database.Database;
let reads: number;
let answer: (() => { exitCode: number; output: string }) | undefined;

const pack = (b: Buffer): string => gzipSync(b).toString('base64');
const copy = (wal = readFileSync(`${file}-wal`), data = readFileSync(file)): string => `${wal.length} ${data.length}\n${wal.length ? pack(wal) : ''}\n${pack(data)}\n`;
const rt = {
  imageTag: 'old',
  exec: async () => {
    reads++;
    return answer ? answer() : { exitCode: 0, output: copy() };
  },
} as never;

const add = (id: string, credential: string, subject: string, over: { status?: string; basis?: number; type?: string; reason?: string } = {}): void => {
  node.prepare('INSERT OR REPLACE INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, credential, subject, over.status ?? 'active', over.basis ?? 1, 2000, over.reason ?? '', Buffer.from(JSON.stringify({ type: over.type ?? 'wireguard', payload: { secret: 'x' } })));
};
const row = (id: string, credential: string, status = 'active') => ({ id, credential, status, subject: 'hash' });
const leftovers = (): string[] => readdirSync(tmpdir()).filter((f) => f.startsWith('snm-records-'));

beforeEach(async () => {
  vi.resetModules();
  m = await import('../../src/main/services/node-records');
  reads = 0;
  answer = undefined;
  file = join(mkdtempSync(join(tmpdir(), 'nr-test-')), 'data.db');
  node = new Database(file);
  // Like a running node: new rows are in the write-ahead log only.
  node.pragma('journal_mode = WAL');
  node.pragma('wal_autocheckpoint = 0');
  node.exec(`CREATE TABLE sessions (id TEXT, credential TEXT, subject TEXT, status TEXT, basis INTEGER, price INTEGER, close_reason TEXT, peer_request BLOB, PRIMARY KEY (id));
    CREATE TABLE tickets (hash TEXT, user TEXT, provider TEXT, lease TEXT, subscription TEXT);
    CREATE TABLE positions (address TEXT, owner TEXT, provider TEXT);
    INSERT INTO tickets VALUES ('h1', 'U1', 'P1', 'L1', 'S1'), ('h2', 'U2', 'P1', 'L1', 'S2');
    INSERT INTO positions VALUES ('c1', 'U1', '');`);
});

afterEach(() => {
  node.close();
  rmSync(dirname(file), { recursive: true, force: true });
});

describe('details of sessions from the database of an older node', () => {
  it('names the user of tickets and channels, the payment type and the protocol, also from the write-ahead log', async () => {
    add('a', 'ticket', 'h1');
    add('b', 'ticket', 'h2', { type: 'xray' });
    add('c', 'channel', 'c1', { basis: 2 });
    const out = await m.completeSessions('n', rt, [row('a', 'ticket'), row('b', 'ticket'), row('c', 'channel')]);
    expect(out.map((r) => [(r as never as { user: string }).user, (r as never as { protocol: string }).protocol, (r as never as { basis: number }).basis])).toEqual([['U1', 'wireguard', 1], ['U2', 'xray', 1], ['U1', 'wireguard', 2]]);
    expect(out[0]).toMatchObject({ provider: 'P1', lease: 'L1', subscription: 'S1', subject: 'hash', status: 'active' });
    expect(JSON.stringify(out)).not.toContain('secret');
    expect(leftovers()).toEqual([]);
  });

  it('copies the database once, and again only for a new session or one that closed', async () => {
    add('a', 'ticket', 'h1');
    const later = Date.now() + 3_600_000;
    await m.completeSessions('n', rt, [row('a', 'ticket')]);
    await m.completeSessions('n', rt, [row('a', 'ticket')], later);
    expect(reads).toBe(1);
    add('a', 'ticket', 'h1', { status: 'closed', reason: 'idle' });
    add('b', 'ticket', 'h2');
    const out = await m.completeSessions('n', rt, [row('a', 'ticket', 'closed'), row('b', 'ticket')], later);
    expect(reads).toBe(2);
    expect(out).toMatchObject([{ user: 'U1', close_reason: 'idle' }, { user: 'U2' }]);
    await m.completeSessions('n', rt, [row('a', 'ticket', 'closed'), row('b', 'ticket')], 2 * later);
    expect(reads).toBe(2);
  });

  it('copies a large database at most 64 MB an hour, however fast the copy is (data efficiency pass 3)', async () => {
    // The next copy waited 50 times as long as the last one took. On this computer's Docker a copy is quick, so an
    // 8 MB database of a busy node on an older image was copied again for every new session: ~60 copies, ~480 MB an
    // hour. Now the bytes count too.
    node.exec('CREATE TABLE pad (b BLOB)');
    const fill = node.prepare('INSERT INTO pad VALUES (randomblob(1048576))');
    for (let i = 0; i < 8; i++) fill.run();
    node.pragma('wal_checkpoint(TRUNCATE)');
    let bytes = 0;
    answer = () => {
      const output = copy();
      bytes += Number(output.split('\n')[0]!.split(' ').reduce((a, b) => a + Number(b), 0));
      return { exitCode: 0, output };
    };
    const start = Date.now();
    const rows: Array<ReturnType<typeof row>> = [];
    for (let minute = 0; minute < 60; minute++) {
      const id = `s${minute}`;
      add(id, 'ticket', 'h1');
      rows.push(row(id, 'ticket'));
      await m.completeSessions('n', rt, rows, start + minute * 60_000);
    }
    expect(bytes).toBeGreaterThan(8 * 1048576); // it did copy
    expect(bytes).toBeLessThanOrEqual(64 * 1048576 + 9 * 1048576); // the budget, plus the first copy
  }, 120_000);

  it('does not copy again at every check for a session the database does not have', async () => {
    add('a', 'ticket', 'h1');
    const rows = [row('a', 'ticket'), row('x', 'ticket')];
    for (const at of [0, 60_000, 299_000]) expect(await m.completeSessions('n', rt, rows, at)).toMatchObject([{ user: 'U1' }, { id: 'x' }]);
    expect(reads).toBe(1);
    await m.completeSessions('n', rt, rows, 300_000);
    expect(reads).toBe(2);
  });

  it('gives up on an image with another layout or a database that is too large, for a day or until the image changes', async () => {
    const rows = [row('a', 'ticket')];
    answer = () => ({ exitCode: 3, output: '0 999999999\n' });
    for (const at of [0, 4e7, 8e7]) expect(await m.completeSessions('n', rt, rows, at)).toBe(rows);
    expect(reads).toBe(1);
    answer = undefined;
    node.exec('ALTER TABLE sessions DROP COLUMN price');
    for (const at of [0, 8e7]) expect(await m.completeSessions('m', rt, rows, at)).toBe(rows);
    expect(reads).toBe(2);
    node.exec('ALTER TABLE sessions ADD COLUMN price INTEGER');
    node.prepare("INSERT INTO sessions (id, credential, subject, status, basis, price, close_reason, peer_request) VALUES ('a', 'ticket', 'h1', 'active', 1, 0, '', '{}')").run();
    expect(await m.completeSessions('m', { ...(rt as object), imageTag: 'new' } as never, rows, 8.1e7)).toMatchObject([{ user: 'U1' }]);
  });

  it('deletes copies an ended app left behind', async () => {
    const left = join(tmpdir(), 'snm-records-left');
    mkdirSync(left, { recursive: true });
    await m.deleteOldCopies();
    expect(leftovers(), 'a new one can be in use by another app').toHaveLength(1);
    utimesSync(left, new Date(Date.now() - 3_600_000), new Date(Date.now() - 3_600_000));
    await m.deleteOldCopies();
    expect(leftovers()).toEqual([]);
  });

  it('does not touch the node when its image reports everything', async () => {
    const rows = [{ ...row('a', 'ticket'), basis: 1, user: 'U9' }];
    expect(await m.completeSessions('n', rt, rows)).toBe(rows);
    expect(reads).toBe(0);
  });

  it.each([
    ['the command fails', () => ({ exitCode: 1, output: '' })],
    ['the copy is cut off', () => ({ exitCode: 0, output: copy(Buffer.alloc(0), readFileSync(file).subarray(0, 5000)) })],
    ['it is no database', () => ({ exitCode: 0, output: copy(Buffer.alloc(0), Buffer.from('nothing')) })],
    ['it is not base64 of a gzip', () => ({ exitCode: 0, output: '0 9\n\nsh: gzip: not found\n' })],
    ['its log is missing in the copy', () => ({ exitCode: 0, output: `500 9\n\n${pack(readFileSync(file))}\n` })],
  ])('keeps the rows as they were when %s, waits five minutes, and works after that', async (_name, bad) => {
    add('a', 'ticket', 'h1');
    node.pragma('wal_checkpoint(FULL)');
    const rows = [row('a', 'ticket')];
    answer = bad;
    expect(await m.completeSessions('n', rt, rows, 0)).toEqual(rows);
    expect(await m.completeSessions('n', rt, rows, 299_000)).toEqual(rows);
    expect(reads).toBe(3); // three tries at once, then none
    answer = undefined;
    expect(await m.completeSessions('n', rt, rows, 300_000)).toMatchObject([{ user: 'U1' }]);
    expect(leftovers()).toEqual([]);
  });

  it('leaves a session without a ticket on record unnamed, and never names one of another kind', async () => {
    add('a', 'ticket', 'gone');
    add('b', 'channel', 'c1');
    const out = await m.completeSessions('n', rt, [row('a', 'ticket'), row('b', 'ticket')]);
    expect(out[0]).not.toHaveProperty('user');
    expect(out[1]).toEqual(row('b', 'ticket'));
  });
});

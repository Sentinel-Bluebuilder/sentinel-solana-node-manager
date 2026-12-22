// ─── What an older node knows but does not report ───
// Images before 0.3.10 save the user, payment type, protocol and close reason of every session, but
// leave them out of their session list. Without them a subscription user has no name and cannot be
// counted. They are read from the node's own database: a copy is taken through the container, only
// the fields below are read from it, and the copy is deleted at once. The node is not changed and
// not restarted.

import Database from 'better-sqlite3';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import type { NodeRuntime } from './node-runtime';
import { log } from './logger';

export interface RecordedSession {
  id: string;
  open: boolean;
  credential: string;
  basis: number;
  price: number;
  close_reason: string;
  protocol: string | null;
  user: string | null;
  provider: string | null;
  lease: string | null;
  subscription: string | null;
}

/** A larger database is not copied: the copy would hold up the app and the connection to the server. */
const MAX_BYTES = 128 * 1024 * 1024;
/** After a failed read it is not tried again at every check. */
const RETRY_MS = 5 * 60_000;
/** A copy may take at most this share of the time, so a big database is copied less often. */
const COPY_SHARE = 1 / 50;
/**
 * Bytes a node's copies may take an hour. The time share alone let a quick copy (this computer's Docker) repeat for
 * every new session: an 8 MB database ~60 times, ~480 MB an hour (data efficiency pass 3).
 */
const COPY_BYTES_PER_HOUR = 64 * 1024 * 1024;
const TRIES = 3;
/** For all tries together. A status check has 90 s for everything it reads, over the same connection. */
const READ_MS = 30_000;
/** With less time than this the copy waits for the next check. */
const MIN_READ_MS = 5_000;
/** A database that is too large or has another layout is looked at again after this. */
const UNREADABLE_MS = 24 * 3_600_000;
/** Copies younger than this can belong to another app on this computer that is reading one now. */
const LEFT_BEHIND_MS = 10 * 60_000;
const TEMP_PREFIX = 'snm-records-';

// First the sizes, then both files. A node that writes meanwhile can spoil the copy; the check below then refuses it.
const COPY = 'cd /root/.dvpnd || exit 1; s=""; t=0; for f in data.db-wal data.db; do n=0; if [ -f $f ]; then n=$(($(wc -c < $f))); fi; s="$s $n"; t=$((t+n)); done; echo $s; '
  + `if [ $t -gt ${MAX_BYTES} ]; then exit 3; fi; `
  + 'for f in data.db-wal data.db; do if [ -f $f ]; then gzip -c $f | base64 | tr -d "\\n"; fi; echo; done';

const QUERY = `
  SELECT s.id, s.status = 'active' open, s.credential, s.basis, s.price, s.close_reason,
    json_extract(CAST(s.peer_request AS TEXT), '$.type') protocol,
    COALESCE(t.user, p.owner) user, COALESCE(t.provider, p.provider) provider, t.lease, t.subscription
  FROM sessions s
    LEFT JOIN tickets t ON s.credential = 'ticket' AND t.hash = s.subject
    LEFT JOIN positions p ON s.credential = 'channel' AND p.address = s.subject`;

/** The sessions in a copy of the node's database. Throws when the copy is damaged or has another layout. */
export async function readRecordedSessions(wal: Buffer, data: Buffer): Promise<Map<string, RecordedSession>> {
  const dir = await fs.mkdtemp(join(tmpdir(), TEMP_PREFIX));
  try {
    const file = join(dir, 'data.db');
    await fs.writeFile(file, data, { mode: 0o600 });
    if (wal.length) await fs.writeFile(`${file}-wal`, wal, { mode: 0o600 });
    const handle = new Database(file, { fileMustExist: true });
    try {
      const check = handle.pragma('quick_check', { simple: true });
      if (check !== 'ok') throw new Error(`the copy is damaged: ${String(check).slice(0, 120)}`);
      return new Map((handle.prepare(QUERY).all() as Array<Omit<RecordedSession, 'open'> & { open: number }>).map((r) => [r.id, { ...r, open: Boolean(r.open) }]));
    } finally {
      handle.close();
    }
  } finally {
    // A virus scanner can hold the file for a moment. What was read is good all the same.
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
      .catch((err: unknown) => log.warn('copy of a node database not deleted; deleted at the next start', { dir, err: (err as Error).message }));
  }
}

/** Copies left behind when the app was ended in the middle of reading one. */
export async function deleteOldCopies(): Promise<void> {
  try {
    for (const name of await fs.readdir(tmpdir())) {
      if (!name.startsWith(TEMP_PREFIX)) continue;
      const path = join(tmpdir(), name);
      try {
        if (Date.now() - (await fs.stat(path)).mtimeMs > LEFT_BEHIND_MS) await fs.rm(path, { recursive: true, force: true });
      } catch (err) {
        log.debug('old copy of a node database not deleted', { name, err: (err as Error).message });
      }
    }
  } catch (err) {
    log.warn('old copies of node databases not deleted', { err: (err as Error).message });
  }
}

let cleaned: Promise<void> | undefined;
/** Once per run of the app, before its first copy: later it could hit a copy being read. */
export const deleteOldCopiesOnce = (): Promise<void> => (cleaned ??= deleteOldCopies());

/** Trying again soon will not help: the database is too large, or of an image with another layout. */
class NotReadable extends Error {}

async function copyOnce(rt: NodeRuntime, timeoutMs: number): Promise<{ sessions: Map<string, RecordedSession>; bytes: number }> {
  const { exitCode, output } = await rt.exec(['sh', '-c', COPY], timeoutMs);
  if (exitCode === 3) throw new NotReadable('the database of the node is too large to copy');
  const [sizes = '', wal = '', data = ''] = output.split(/\r?\n/);
  const [walSize = NaN, dataSize = NaN] = sizes.trim().split(' ').map(Number);
  if (exitCode !== 0 || !(dataSize > 0) || !data) throw new Error(`the database of the node could not be copied (exit ${exitCode})`);
  const unpack = (text: string): Buffer => (text.trim() ? gunzipSync(Buffer.from(text, 'base64'), { maxOutputLength: 2 * MAX_BYTES }) : Buffer.alloc(0));
  const walData = unpack(wal);
  if (walSize > 0 && walData.length === 0) throw new Error('the log of the database is missing in the copy');
  try {
    return { sessions: await readRecordedSessions(walData, unpack(data)), bytes: walSize + dataSize };
  } catch (err) {
    if (/no such (column|table|function)/.test((err as Error).message)) throw new NotReadable((err as Error).message);
    throw err;
  }
}

/** A copy taken while the node moved its log is refused; the next one is nearly always good. */
async function copyRecords(rt: NodeRuntime, limitMs: number): Promise<{ sessions: Map<string, RecordedSession>; bytes: number }> {
  const began = performance.now();
  for (let n = 1; ; n++) {
    try {
      return await copyOnce(rt, Math.ceil(limitMs - (performance.now() - began)));
    } catch (err) {
      // A copy that took long takes as long again: that is for the next check, not this one.
      if (err instanceof NotReadable || n === TRIES || performance.now() - began > limitMs / 3) throw err;
    }
  }
}

interface Kept {
  /** Only sessions the node lists. Null = listed, but not in the copy. */
  sessions: Map<string, RecordedSession | null>;
  /** No new copy before this time. */
  next: number;
}
const kept = new Map<string, Kept>();
/** Nodes whose database cannot be read: with which image, and when to look again. */
const unreadable = new Map<string, { image: string; until: number }>();

type Row = Record<string, unknown>;
const bare = (r: Row): boolean => r.basis === undefined && typeof r.id === 'string';

/**
 * Session rows of a node, completed from its database where its image leaves fields out. The
 * database is read again only for a session not seen before, or one that closed since. Never
 * throws: without it the rows are as the node gave them (the same array), and the app says what is
 * not known. A copy ends by `deadline`, so that it never uses up the caller's time.
 */
export async function completeSessions<T extends object>(nodeId: string, rt: NodeRuntime, rows: T[], now = Date.now(), deadline = Infinity, signal?: AbortSignal): Promise<T[]> {
  signal?.throwIfAborted();
  const short = rows.filter((r) => bare(r as Row)) as Row[];
  if (short.length === 0) {
    if (rows.length > 0) kept.delete(nodeId);
    return rows;
  }
  let have = kept.get(nodeId);
  const missing = short.some((r) => {
    const known = have?.sessions.get(r.id as string);
    return !known || (known.open && String(r.status ?? '').toLowerCase() !== 'active');
  });
  const no = unreadable.get(nodeId);
  const limitMs = Math.min(READ_MS, deadline - Date.now());
  if (missing && limitMs >= MIN_READ_MS && now >= (have?.next ?? 0) && !(no?.image === rt.imageTag && now < no.until)) {
    await deleteOldCopiesOnce();
    signal?.throwIfAborted();
    const began = performance.now();
    try {
      const { sessions: all, bytes } = await copyRecords(rt, limitMs);
      signal?.throwIfAborted();
      const sessions = new Map(short.map((r) => [r.id as string, all.get(r.id as string) ?? null]));
      const lost = [...sessions.values()].includes(null);
      const paced = Math.max(Math.round((performance.now() - began) / COPY_SHARE), Math.round((bytes / COPY_BYTES_PER_HOUR) * 3_600_000));
      have = { sessions, next: now + Math.max(lost ? RETRY_MS : 0, paced) };
    } catch (err) {
      signal?.throwIfAborted();
      if (err instanceof NotReadable) unreadable.set(nodeId, { image: rt.imageTag, until: now + UNREADABLE_MS });
      have = { sessions: have?.sessions ?? new Map(), next: now + RETRY_MS };
      log.warn('details of sessions not read from the database of the node', { id: nodeId, err: (err as Error).message });
    }
    kept.set(nodeId, have);
  }
  const from = have?.sessions;
  if (!from || ![...from.values()].some(Boolean)) return rows;
  return rows.map((r) => {
    const raw = r as Row;
    const more = bare(raw) ? from.get(raw.id as string) : undefined;
    // The same session, not only the same id.
    if (!more || more.credential !== String(raw.credential ?? '').toLowerCase()) return r;
    const { open: _open, id: _id, credential: _credential, ...fields } = more;
    return { ...r, ...Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== null && v !== '')) };
  });
}

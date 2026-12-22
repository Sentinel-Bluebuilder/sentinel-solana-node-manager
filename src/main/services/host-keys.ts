import { app } from 'electron';
import fs from 'node:fs/promises';
import path from 'node:path';
import { log } from './logger';
import { writeWholeFile } from './atomic-file';

/**
 * Lightweight TOFU (trust-on-first-use) record for SSH host keys.
 *
 * First contact records the host key's SHA-256; a later connection that
 * presents a DIFFERENT key is refused by ssh.ts's hostVerifier (and logged
 * with both fingerprints) until the user runs ssh.forgetHostKey after
 * checking the host out of band.
 */

type HostKeyMap = Record<string, { sha256: string; firstSeen: string; lastSeen: string }>;

let cache: HostKeyMap | null = null;

function file(): string {
  return path.join(app.getPath('userData'), 'known-hosts.json');
}

async function load(): Promise<HostKeyMap> {
  if (cache) return cache;
  try {
    const raw = await fs.readFile(file(), 'utf8');
    const read = JSON.parse(raw) as unknown;
    // A damaged entry would stop every login to its server; a damaged file every login at all.
    if (!read || typeof read !== 'object' || Array.isArray(read)) throw new Error('not a list of servers');
    cache = Object.fromEntries(Object.entries(read as HostKeyMap).filter(([, v]) => typeof v?.sha256 === 'string' && typeof v.lastSeen === 'string'));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') log.warn('known-hosts unreadable, starting empty', { err: (err as Error).message });
    cache = {};
  }
  return cache;
}

let saving: Promise<void> = Promise.resolve();

/**
 * One save at a time, each from its own temporary file: two logins at once shared one name, so the second
 * rename found nothing and that server's key was not kept (seen live, round 2).
 */
function save(): Promise<void> {
  saving = saving.then(writeList);
  return saving;
}

async function writeList(): Promise<void> {
  if (!cache) return;
  try {
    // Whole or not at all: a half written list would forget every server's key.
    await writeWholeFile(file(), JSON.stringify(cache, null, 2));
  } catch (err) {
    log.warn('failed to persist known-hosts', { err: String(err) });
  }
}

/** One entry per server however its name was typed: a name is the same in any case, and spaces around it are no part of it. */
const keyOf = (host: string, port: number): string => `${host.trim().toLowerCase()}:${port}`;

/** The entry of a server: under its plain name, else as it was typed before names were made plain (2026-12-16). */
function entryKey(map: HostKeyMap, host: string, port: number): string {
  const plain = keyOf(host, port);
  const typed = `${host}:${port}`;
  return map[plain] || !map[typed] ? plain : typed;
}

export async function knownHostKey(host: string, port: number): Promise<string | null> {
  const map = await load();
  return map[entryKey(map, host, port)]?.sha256 ?? null;
}

export async function rememberHostKey(
  host: string,
  port: number,
  sha256: string,
): Promise<{ status: 'new' | 'match' | 'changed'; previous?: string }> {
  const map = await load();
  const key = entryKey(map, host, port);
  const now = new Date().toISOString();
  const existing = map[key];
  if (!existing) {
    map[key] = { sha256, firstSeen: now, lastSeen: now };
    await save();
    return { status: 'new' };
  }
  if (existing.sha256 === sha256) {
    existing.lastSeen = now;
    await save();
    return { status: 'match' };
  }
  const previous = existing.sha256;
  log.warn('SSH host key changed — possible MITM or host re-keyed', {
    host,
    port,
    previous,
    current: sha256,
  });
  // Do NOT auto-overwrite the stored fingerprint. We keep the original
  // first-seen value so the connection is blocked at the verifier layer
  // until the user explicitly trusts the new key (forgetHostKey + reconnect).
  return { status: 'changed', previous };
}

/**
 * Drop the stored fingerprint for a host so the next connection treats it
 * as TOFU-fresh. Use after a user explicitly accepts a new host key, or
 * when retiring a host.
 */
export async function forgetHostKey(host: string, port: number): Promise<void> {
  const map = await load();
  delete map[keyOf(host, port)];
  delete map[`${host}:${port}`];
  await save();
}

/**
 * NM032: every server this app has ever logged in to (host:port → when last seen). After a lost
 * node list this is the user's server list: the Reconnect window offers these hosts.
 */
export async function listKnownHosts(): Promise<Array<{ host: string; port: number; lastSeen: string }>> {
  const map = await load();
  return Object.entries(map)
    .map(([k, v]) => {
      const i = k.lastIndexOf(':');
      return { host: k.slice(0, i), port: Number(k.slice(i + 1)) || 22, lastSeen: v.lastSeen };
    })
    .sort((a, b) => b.lastSeen.localeCompare(a.lastSeen));
}

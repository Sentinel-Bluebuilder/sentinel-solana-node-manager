import { app, safeStorage } from 'electron';
import { createCipheriv, createDecipheriv, randomBytes, randomUUID, scrypt } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { log } from './logger';

/**
 * The optional app password (owner, 2026-12-15). The keychain of the computer protects from other users,
 * not from other programs of the same user; the password does.
 *
 * One random key (the data key) encrypts every secret the app keeps: the wallet, the node keys and the
 * saved server logins. The password only encrypts the data key, so a new password rewrites one small file.
 * The keychain encryption stays around all of it.
 *
 *  - A secret says itself whether it is under the password (`pw1:`), so a change that was cut off halfway
 *    leaves nothing unreadable: both kinds open while the app is unlocked, and the next unlock finishes it.
 *  - While the app is locked no secret is written: a new one must never land on disk without the password.
 *  - The password file is the only way to the data key, so it is kept twice.
 */

export const MIN_PASSWORD = 8;
const MAX_PASSWORD = 1024;
const PREFIX = 'pw1:';
const FILE = 'app-password.json';
const COPY = 'app-password.bak.json';
const COST = { N: 2 ** 17, r: 8, p: 1 }; // OWASP Password Storage for scrypt: 128 MB, about a second here

interface PasswordFile { v: 1; N: number; r: number; p: number; salt: string; key: string }

/** Writes every stored secret again, the way it should be now. The caller knows where they are. */
export type Reseal = () => Promise<void>;

export class AppLockedError extends Error {
  constructor() {
    super('The app is locked. Enter the app password first.');
    this.name = 'AppLockedError';
  }
}

let file: PasswordFile | null = null;
let dataKey: Buffer | null = null;
/** The password is being taken off: new secrets are already written without it. */
let leaving = false;
let queue: Promise<unknown> = Promise.resolve();
let waiting: (() => void)[] = [];

function one<T>(run: () => Promise<T>): Promise<T> {
  const result = queue.then(run);
  queue = result.catch((err: unknown) => log.debug('app password step failed', { err: (err as Error).message }));
  return result;
}

function resume(): void {
  const go = waiting;
  waiting = [];
  go.forEach((f) => f());
}

export const passwordOn = (): boolean => file !== null;
export const isLocked = (): boolean => file !== null && dataKey === null;
export const passwordStatus = (): { on: boolean; locked: boolean } => ({ on: passwordOn(), locked: isLocked() });

/** Resolves at once when the app is not locked. */
export function whenUnlocked(): Promise<void> {
  return isLocked() ? new Promise((resolve) => waiting.push(resolve)) : Promise.resolve();
}

// ─── Encryption ───

function encrypt(key: Buffer, data: Buffer): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([c.update(data), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]).toString('base64');
}

function decrypt(key: Buffer, text: string): Buffer {
  const raw = Buffer.from(text, 'base64');
  const d = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12), { authTagLength: 16 });
  d.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([d.update(raw.subarray(28)), d.final()]);
}

/** In place of `safeStorage.encryptString`: the same, and under the app password when there is one. */
export function sealText(text: string): Buffer {
  if (!file) return safeStorage.encryptString(text);
  if (!dataKey) throw new AppLockedError();
  return safeStorage.encryptString(leaving ? text : PREFIX + encrypt(dataKey, Buffer.from(text, 'utf8')));
}

/** In place of `safeStorage.decryptString`. Opens secrets saved with and without the password. */
export function openText(blob: Buffer): string {
  if (isLocked()) throw new AppLockedError();
  const text = safeStorage.decryptString(blob);
  if (!text.startsWith(PREFIX)) return text;
  if (!dataKey) throw new Error('This secret is protected by an app password that is no longer on this computer.');
  return decrypt(dataKey, text.slice(PREFIX.length)).toString('utf8');
}

/** Whether a stored secret is under an app password. Works while the app is locked. */
export const underPassword = (blob: Buffer): boolean => safeStorage.decryptString(blob).startsWith(PREFIX);

/** The secret as it should be stored now; undefined when it already is. */
export function resealed(blob: Buffer): Buffer | undefined {
  return underPassword(blob) === (passwordOn() && !leaving) ? undefined : sealText(openText(blob));
}

// ─── The password file ───

function checkNew(password: unknown): string {
  if (typeof password !== 'string' || [...password].length < MIN_PASSWORD) throw new Error('The password needs at least 8 characters.');
  if (password.length > MAX_PASSWORD) throw new Error('This password is too long.');
  return password;
}

function passwordKey(password: string, f: Pick<PasswordFile, 'salt' | 'N' | 'r' | 'p'>): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password.normalize('NFKC'), Buffer.from(f.salt, 'base64'), 32, { N: f.N, r: f.r, p: f.p, maxmem: 256 * 1024 * 1024 },
      (err, key) => (err ? reject(err) : resolve(key)));
  });
}

async function wrap(password: string, key: Buffer): Promise<PasswordFile> {
  const base = { v: 1 as const, ...COST, salt: randomBytes(16).toString('base64') };
  return { ...base, key: encrypt(await passwordKey(password, base), key) };
}

// ─── Wrong guesses ───
// The lock screen and the command line (security.unlock, the CLI login) all ask through here. scrypt alone
// allows about one guess a second, forever; after FREE_GUESSES wrong ones in a row each further guess waits.
const FREE_GUESSES = 5;
const GUESS_WAIT_MS = 60_000;
export const TOO_MANY_GUESSES = 'Too many wrong passwords. Wait a minute and try again.';
let wrongInRow = 0;
let guessesFrom = 0;

/** Test hook: a fresh count. */
export function resetGuesses(): void {
  wrongInRow = 0;
  guessesFrom = 0;
}

async function unwrap(password: unknown, f: PasswordFile): Promise<Buffer> {
  if (!f.key) throw new Error('The password file is damaged, so no password can open it. Use "Forgot password?" to start again.');
  if (Date.now() < guessesFrom) throw new Error(TOO_MANY_GUESSES);
  const wrong = (why: string): Error => {
    wrongInRow += 1;
    if (wrongInRow >= FREE_GUESSES) guessesFrom = Date.now() + GUESS_WAIT_MS;
    log.info('app password refused', { why, wrongInRow });
    return new Error('Wrong password.');
  };
  if (typeof password !== 'string' || !password || password.length > MAX_PASSWORD) throw wrong('empty or too long');
  const key = await passwordKey(password, f);
  try {
    const opened = decrypt(key, f.key);
    wrongInRow = 0;
    guessesFrom = 0;
    return opened;
  } catch (err) {
    throw wrong((err as Error).name);
  }
}

const at = (name: string): string => path.join(app.getPath('userData'), name);

/** Written to a second file, flushed, then put in place: a cut-off write never damages the old one. */
export async function writeSafely(target: string, data: string | Buffer): Promise<void> {
  const stage = `${target}.${randomUUID()}.tmp`;
  try {
    const fh = await fs.open(stage, 'wx', 0o600);
    try {
      await fh.writeFile(data);
      await fh.sync();
    } finally {
      await fh.close();
    }
    await fs.rename(stage, target);
  } finally {
    await fs.rm(stage, { force: true });
  }
}

async function saveFile(f: PasswordFile): Promise<void> {
  await writeSafely(at(FILE), JSON.stringify(f));
  await writeSafely(at(COPY), JSON.stringify(f));
}

async function dropFile(): Promise<void> {
  await fs.rm(at(COPY), { force: true });
  await fs.rm(at(FILE), { force: true });
}

/** undefined = not there. A damaged file throws: it must never be taken for "no password". */
async function readFile(name: string): Promise<PasswordFile | undefined> {
  let raw: string;
  try {
    raw = await fs.readFile(at(name), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
  const f = JSON.parse(raw) as PasswordFile | null;
  // Fixed numbers: a changed file must not ask for endless memory.
  if (f?.v !== 1 || f.N !== COST.N || f.r !== COST.r || f.p !== COST.p || !f.salt || !f.key) throw new Error(`${name} is damaged`);
  return f;
}

/** Once, before anything reads a secret. */
export async function initAppPassword(): Promise<void> {
  dataKey = null;
  file = null;
  leaving = false;
  let damaged = false;
  for (const name of [FILE, COPY]) {
    if (file) break;
    try {
      file = (await readFile(name)) ?? null;
    } catch (err) {
      damaged = true;
      log.error('app password file unreadable', { name, err: (err as Error).message });
    }
  }
  // Both gone bad: the person sees the lock and what to do, not an app that lost its wallet.
  if (!file && damaged) file = { v: 1, ...COST, salt: '', key: '' };
}

// ─── Who is signed in elsewhere ───
// The command line logs in with the password once per connection. Locking the app, or setting or changing its
// password, signs those connections out: a program connected before stays out after (audit 2026-12-16).
const signOutListeners = new Set<() => void>();
export function onSignOut(fn: () => void): () => void {
  signOutListeners.add(fn);
  return () => void signOutListeners.delete(fn);
}
function signOutEverywhere(): void {
  for (const fn of signOutListeners) {
    try {
      fn();
    } catch (err) {
      log.warn('sign-out listener failed', { err: (err as Error).message });
    }
  }
}

// ─── What a person can do ───

export function setPassword(next: unknown, current: unknown, reseal: Reseal): Promise<void> {
  return one(async () => {
    const password = checkNew(next);
    if (isLocked()) throw new AppLockedError();
    if (file) {
      const changed = await wrap(password, await unwrap(current, file));
      await saveFile(changed);
      file = changed;
      log.info('app password changed');
      signOutEverywhere();
      return;
    }
    if (!safeStorage.isEncryptionAvailable()) throw new Error('This computer has no OS keychain, so a password cannot be added.');
    const key = randomBytes(32);
    const made = await wrap(password, key);
    // No secret goes under a key that is not proven to come back.
    if (!(await unwrap(password, made)).equals(key)) throw new Error('The password could not be set. Nothing was changed.');
    await saveFile(made);
    dataKey = key;
    file = made;
    log.info('app password set');
    signOutEverywhere();
    await reseal();
  });
}

export function removePassword(current: unknown, reseal: Reseal): Promise<void> {
  return one(async () => {
    if (!file) return;
    if (isLocked()) throw new AppLockedError();
    dataKey = await unwrap(current, file);
    leaving = true;
    try {
      await reseal(); // throws when one secret could not be written: then the password stays
      await dropFile();
      dataKey.fill(0);
      dataKey = null;
      file = null;
      log.info('app password removed');
    } finally {
      leaving = false;
    }
  });
}

export function unlock(password: unknown, reseal: Reseal): Promise<void> {
  return one(async () => {
    if (!file || dataKey) return;
    dataKey = await unwrap(password, file);
    log.info('app unlocked');
    await saveFile(file).catch((err: unknown) => log.warn('app password copy not renewed', { err: (err as Error).message }));
    // Finishes a change that was cut off. The app opens either way; the next unlock tries again.
    await reseal().catch((err: unknown) => log.warn('some secrets are not under the app password yet', { err: (err as Error).message }));
    resume();
  });
}

/**
 * Proves the person knows the app password without changing anything: the command line asks for it before it
 * runs a single command (cli-server.ts). Throws "Wrong password." or the wait message.
 */
export function checkPassword(password: unknown): Promise<void> {
  return one(async () => {
    if (!file) return;
    (await unwrap(password, file)).fill(0);
  });
}

export function lock(): Promise<void> {
  return one(async () => {
    if (!file) throw new Error('No app password is set.');
    dataKey?.fill(0);
    dataKey = null;
    log.info('app locked');
    signOutEverywhere();
  });
}

/**
 * The password is forgotten. Nothing is destroyed: what it protected goes into a folder, where the
 * password still opens it, and the app starts again without a wallet.
 */
export function forgetPassword(putAside: (folder: string) => Promise<void>): Promise<{ folder: string }> {
  return one(async () => {
    if (!isLocked()) throw new Error('The app is not locked.');
    const folder = at(`locked-${new Date().toISOString().replace(/[:.]/g, '-')}`);
    await fs.mkdir(folder, { recursive: true, mode: 0o700 });
    for (const name of [FILE, COPY]) {
      await fs.copyFile(at(name), path.join(folder, name)).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== 'ENOENT') throw err;
      });
    }
    await putAside(folder);
    await dropFile();
    file = null;
    log.warn('app password forgotten; what it protected was put aside', { folder });
    resume();
    return { folder };
  });
}

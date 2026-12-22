import { BrowserWindow, app, ipcMain, safeStorage } from 'electron';
import fs from 'node:fs/promises';
import path from 'node:path';
import { IPC, type AppLockStatus } from '../../shared/types';
import {
  forgetPassword,
  isLocked,
  lock,
  passwordOn,
  passwordStatus,
  removePassword,
  resealed,
  setPassword,
  underPassword,
  unlock,
  writeSafely,
} from './app-password';
import { deploysRunning } from './deploy';
import { log } from './logger';
import { KEYPAIR_BACKUP_PREFIX } from './node-backup';
import { readStore, writeStore } from './store';
import { putWalletAside, resealWallet } from './wallet';

/** The app password applied to everything the app keeps (app-password.ts holds the password itself). */

type Blobs = Record<string, string | undefined>;

const split = (blob: string): { prefix: string; data: Buffer } => {
  const prefix = blob.startsWith(KEYPAIR_BACKUP_PREFIX) ? KEYPAIR_BACKUP_PREFIX : '';
  return { prefix, data: Buffer.from(blob.slice(prefix.length), 'base64') };
};

/** Returns how many changed. One that the keychain cannot open was unreadable before and stays as it is. */
function resealBlobs(blobs: Blobs | undefined): number {
  let changed = 0;
  for (const [id, blob] of Object.entries(blobs ?? {})) {
    if (!blobs || !blob) continue;
    const { prefix, data } = split(blob);
    try {
      const next = resealed(data);
      if (!next) continue;
      blobs[id] = prefix + next.toString('base64');
      changed += 1;
    } catch (err) {
      log.warn('a stored secret could not be read, so it was left as it is', { id, err: (err as Error).message });
    }
  }
  return changed;
}

/**
 * Copies of the app's data in its folder hold the same secrets: the rolling backup, a damaged file kept aside,
 * a copy made before an update (also one folder down).
 */
async function storeCopies(): Promise<string[]> {
  const root = app.getPath('userData');
  const isCopy = (name: string) => /^store\..*json/.test(name) && !name.endsWith('.tmp');
  const found: string[] = [];
  for (const entry of await fs.readdir(root, { withFileTypes: true })) {
    if (entry.isFile() && isCopy(entry.name) && entry.name !== 'store.json') found.push(path.join(root, entry.name));
    // `locked-…` belongs to a forgotten password and is never touched.
    if (!entry.isDirectory() || !entry.name.startsWith('before-')) continue;
    for (const name of await fs.readdir(path.join(root, entry.name))) if (isCopy(name)) found.push(path.join(root, entry.name, name));
  }
  return found;
}

async function resealCopies(): Promise<void> {
  for (const file of await storeCopies()) {
    let copy: { nodeBackups?: Blobs; sshVault?: Blobs } | null;
    try {
      copy = JSON.parse(await fs.readFile(file, 'utf8')) as typeof copy;
    } catch (err) {
      log.warn('an old copy of the app data is unreadable, so its secrets were left as they are', { file: path.basename(file), err: (err as Error).message });
      continue;
    }
    if (copy && resealBlobs(copy.nodeBackups) + resealBlobs(copy.sshVault) > 0) await writeSafely(file, JSON.stringify(copy, null, 2));
  }
}

export async function resealEverything(): Promise<void> {
  // A keychain that is away for a moment must not look like "nothing to do".
  if (!safeStorage.isEncryptionAvailable()) throw new Error('The OS keychain is unavailable.');
  await resealWallet();
  const store = await readStore();
  if (resealBlobs(store.nodeBackups) + resealBlobs(store.sshVault) > 0) await writeStore(store);
  await resealCopies();
}

async function putAside(folder: string): Promise<void> {
  await fs.copyFile(path.join(app.getPath('userData'), 'store.json'), path.join(folder, 'store.json')).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== 'ENOENT') throw err;
  });
  await putWalletAside(folder);
  const store = await readStore();
  // Without its backup a node is found again from the wallet's phrase or its server, like on a new computer.
  for (const blobs of [store.nodeBackups, store.sshVault ?? {}] as Blobs[]) {
    for (const [id, blob] of Object.entries(blobs)) if (blob && underPassword(split(blob).data)) delete blobs[id];
  }
  await writeStore(store);
}

// ─── For the window and the command line ───

async function telling<T>(change: Promise<T>): Promise<T> {
  try {
    return await change;
  } finally {
    for (const win of BrowserWindow.getAllWindows()) win.webContents.send(IPC.SECURITY_CHANGED, passwordStatus());
  }
}

export const securityStatus = (): AppLockStatus => passwordStatus();

export async function unlockApp(password: unknown): Promise<AppLockStatus> {
  await telling(unlock(password, resealEverything));
  return passwordStatus();
}

export async function lockApp(): Promise<AppLockStatus> {
  // A deploy that has paid still signs with the keys.
  if (passwordOn() && !isLocked() && deploysRunning()) throw new Error('A node is being deployed. Lock the app when it is finished.');
  await telling(lock());
  return passwordStatus();
}

export async function setAppPassword(next: unknown, current?: unknown): Promise<AppLockStatus> {
  await telling(setPassword(next, current, resealEverything));
  return passwordStatus();
}

export async function removeAppPassword(current: unknown): Promise<AppLockStatus> {
  await telling(removePassword(current, resealEverything));
  return passwordStatus();
}

export const forgetAppPassword = (): Promise<{ folder: string }> => telling(forgetPassword(putAside));

export function registerSecurityIpc(): void {
  ipcMain.handle(IPC.SECURITY_STATUS, () => securityStatus());
  ipcMain.handle(IPC.SECURITY_UNLOCK, (_e, password: unknown) => unlockApp(password));
  ipcMain.handle(IPC.SECURITY_LOCK, () => lockApp());
  ipcMain.handle(IPC.SECURITY_SET_PASSWORD, (_e, next: unknown, current: unknown) => setAppPassword(next, current));
  ipcMain.handle(IPC.SECURITY_REMOVE_PASSWORD, (_e, current: unknown) => removeAppPassword(current));
  ipcMain.handle(IPC.SECURITY_FORGET_PASSWORD, () => forgetAppPassword());
}

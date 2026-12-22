import { app } from 'electron';
import fs from 'node:fs/promises';
import path from 'node:path';
import { log } from './logger';

const LIMIT_MS = 180_000; // 67 seconds were measured on a busy PC

/**
 * Windows: the key that `safeStorage` encrypts with lives in the file "Local State", which Electron
 * writes about 10 seconds after the very first start. Anything encrypted before that is lost for good
 * when the app or the computer dies in between, so the first secret waits for the file.
 * macOS and Linux keep the key in the keychain, which is written at once.
 */
export async function osKeySaved(limitMs = LIMIT_MS): Promise<void> {
  if (process.platform !== 'win32') return;
  const file = path.join(app.getPath('userData'), 'Local State');
  const end = Date.now() + limitMs;
  for (;;) {
    try {
      const state = JSON.parse(await fs.readFile(file, 'utf8')) as { os_crypt?: { encrypted_key?: string } };
      if (state.os_crypt?.encrypted_key) return;
    } catch (err) {
      log.debug('the encryption key of this computer is not on disk yet', { err: (err as Error).message });
    }
    if (Date.now() >= end) throw new Error('This computer could not save its encryption key. Check the free disk space and try again.');
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

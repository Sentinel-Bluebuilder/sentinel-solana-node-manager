// ─── Wrong app passwords slow down after five in a row (audit 2026-12-16) ───
// The lock screen and the command line both guess through here; before, guesses were only as slow as scrypt.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({
  app: { getPath: () => h.dir },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (s: string) => Buffer.from(`os:${s}`),
    decryptString: (b: Buffer) => b.toString().slice(3),
  },
}));
vi.mock('../../src/main/services/logger', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

it('refuses even the right password for a minute after five wrong ones, then opens', async () => {
  h.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'snm-guesses-'));
  const pw = await import('../../src/main/services/app-password');
  await pw.initAppPassword();
  await pw.setPassword('right password', undefined, async () => undefined);
  for (let i = 0; i < 5; i++) await expect(pw.checkPassword(`wrong ${i}`)).rejects.toThrow('Wrong password.');
  await expect(pw.checkPassword('right password')).rejects.toThrow(pw.TOO_MANY_GUESSES);
  await expect(pw.unlock('right password', async () => undefined)).resolves.toBeUndefined(); // not locked: nothing asked
  const now = Date.now();
  vi.spyOn(Date, 'now').mockReturnValue(now + 61_000);
  await expect(pw.checkPassword('right password')).resolves.toBeUndefined();
  // One right answer starts the count again.
  await expect(pw.checkPassword('wrong again')).rejects.toThrow('Wrong password.');
  await expect(pw.checkPassword('right password')).resolves.toBeUndefined();
  vi.restoreAllMocks();
  fs.rmSync(h.dir, { recursive: true, force: true });
}, 60_000);

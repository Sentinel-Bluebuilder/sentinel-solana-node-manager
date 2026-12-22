import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => '.', getAppPath: () => '.', on: () => undefined, isPackaged: false }, safeStorage: {}, BrowserWindow: { getAllWindows: () => [] } }));
vi.mock('../../src/main/services/host-keys', () => ({ knownHostKey: async () => null, rememberHostKey: async () => undefined }));

// W31: through the real connection call. The library refuses such a key before it connects, so no server is needed.
describe('Test connection with a key file that cannot be used', () => {
  const test = async (privateKey: string) => {
    const { testSSHConnection } = await import('../../src/main/services/ssh');
    return testSSHConnection({ host: '127.0.0.1', port: 1, username: 'u', privateKey });
  };

  it('text that is no key', async () => {
    expect(await test('hello')).toMatchObject({ ok: false, message: 'This key file could not be read. Choose your private key (not the .pub file).' });
  });

  it('a key with a passphrase, none typed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'snm-key-'));
    try {
      const file = join(dir, 'k');
      execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', 'test-only', '-f', file]);
      expect(await test(readFileSync(file, 'utf8'))).toMatchObject({ ok: false, message: 'This key file has a passphrase. Enter it and try again.' });
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});

// ─── A server is trusted the first time, and a changed key is refused afterwards (owner's choice, 2026-12-16) ───
import crypto from 'node:crypto';
import { expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp/snm-host-keys' } }));
vi.mock('../../src/main/services/logger', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
const remembered = vi.hoisted(() => [] as string[]);
vi.mock('../../src/main/services/host-keys', () => ({
  knownHostKey: async () => null,
  rememberHostKey: async (_host: string, _port: number, sha: string) => void remembered.push(sha),
}));

import { buildConnectConfig } from '../../src/main/services/ssh';

const creds = { host: '203.0.113.7', port: 22, username: 'root', password: 'x' };
const keyA = crypto.randomBytes(51);
const keyB = crypto.randomBytes(51);
const sha = (k: Buffer): string => crypto.createHash('sha256').update(k).digest('base64');
const verify = (expected: string | null, key: Buffer): boolean =>
  (buildConnectConfig(creds, expected).hostVerifier as (k: Buffer) => boolean)(key);

it('first contact: the key is let in and remembered', () => {
  expect(verify(null, keyA)).toBe(true);
  expect(remembered).toContain(sha(keyA));
});

it('the same key again is let in; another key is refused', () => {
  expect(verify(sha(keyA), keyA)).toBe(true);
  expect(verify(sha(keyA), keyB)).toBe(false);
});

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const s = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => s.dir } }));
vi.mock('../../src/main/services/logger', () => ({ log: { info: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));

afterEach(async () => {
  await fs.rm(s.dir, { recursive: true, force: true, maxRetries: 3 }).catch((err: unknown) => console.warn('test folder not removed', (err as Error).message));
});

beforeEach(async () => {
  s.dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hosts-'));
  vi.resetModules();
});

it.each(['null', '[]', '"x"', '{"a:22":', '{"a:22":null}', '{"a:22":{}}'])('a damaged list of server keys (%s) does not stop every SSH login', async (text) => {
  await fs.writeFile(path.join(s.dir, 'known-hosts.json'), text);
  const keys = await import('../../src/main/services/host-keys');
  expect(await keys.knownHostKey('a', 22)).toBeNull();
  expect(await keys.rememberHostKey('a', 22, 'one')).toMatchObject({ status: 'new' });
  expect(await keys.rememberHostKey('a', 22, 'two')).toMatchObject({ status: 'changed' });
  vi.resetModules();
  const again = await import('../../src/main/services/host-keys');
  expect(await again.knownHostKey('a', 22)).toBe('one');
});

it('many logins at once: every server key is kept, and no temporary file is left (seen live, round 2)', async () => {
  const keys = await import('../../src/main/services/host-keys');
  const hosts = Array.from({ length: 40 }, (_, i) => `10.0.0.${i}`);
  await Promise.all(hosts.map((h, i) => keys.rememberHostKey(h, 22, `key-${i}`)));
  await Promise.all(hosts.map((h, i) => keys.rememberHostKey(h, 22, `key-${i}`))); // and the "seen again" saves
  vi.resetModules();
  const again = await import('../../src/main/services/host-keys');
  for (const [i, h] of hosts.entries()) expect(await again.knownHostKey(h, 22)).toBe(`key-${i}`);
  expect((await fs.readdir(s.dir)).filter((f) => f.endsWith('.new'))).toEqual([]);
  const { log } = await import('../../src/main/services/logger');
  expect(vi.mocked(log.warn).mock.calls.filter(([m]) => m === 'failed to persist known-hosts')).toEqual([]);
});

it('one key per server however its name is typed (worker A sweep 2026-12-16)', async () => {
  const keys = await import('../../src/main/services/host-keys');
  expect(await keys.rememberHostKey(' Node.Example.com ', 22, 'one')).toMatchObject({ status: 'new' });
  // Another spelling of the same server is the same server: a different key there is refused, not trusted anew.
  expect(await keys.rememberHostKey('node.example.COM', 22, 'evil')).toMatchObject({ status: 'changed', previous: 'one' });
  expect(await keys.knownHostKey('NODE.example.com', 22)).toBe('one');
  vi.resetModules();
  const again = await import('../../src/main/services/host-keys');
  expect(await again.knownHostKey('node.example.com', 22)).toBe('one');
  expect(JSON.parse(await fs.readFile(path.join(s.dir, 'known-hosts.json'), 'utf8'))).toHaveProperty(['node.example.com:22']);
  await again.forgetHostKey('Node.Example.com', 22);
  expect(await again.knownHostKey('node.example.com', 22)).toBeNull();
});

it('an entry saved under a mixed-case name before still counts (worker A sweep 2026-12-16)', async () => {
  const at = new Date().toISOString();
  await fs.writeFile(path.join(s.dir, 'known-hosts.json'), JSON.stringify({ 'Node.Example.com:22': { sha256: 'old', firstSeen: at, lastSeen: at } }));
  const keys = await import('../../src/main/services/host-keys');
  expect(await keys.knownHostKey('Node.Example.com', 22)).toBe('old');
  expect(await keys.rememberHostKey('Node.Example.com', 22, 'other')).toMatchObject({ status: 'changed', previous: 'old' });
  expect(await keys.rememberHostKey('Node.Example.com', 22, 'old')).toMatchObject({ status: 'match' });
  await keys.forgetHostKey('Node.Example.com', 22);
  expect(await keys.knownHostKey('Node.Example.com', 22)).toBeNull();
});

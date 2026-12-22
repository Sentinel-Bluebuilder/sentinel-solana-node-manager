// ─── The CLI server opens with a long or non-ASCII home folder (C9, Mac, 12-22) ───
// A home of "/Users/runner/work/_temp/c9/Jörg Ñoño 测试 Пользователь" made the socket path
// <home>/.sentinel-node-manager-solana/cli.sock 118 bytes: macOS allows 104 (Linux 108), each non-ASCII letter takes
// 2-3 bytes, and the server failed with "listen EINVAL", no CLI at all. When the home path is too long the socket
// goes to a short folder of the user's own (0700, owned by them) and the discovery file names it as before.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ home: '', userData: '' }));
vi.mock('electron', () => ({ app: { getPath: () => h.userData }, BrowserWindow: { getAllWindows: () => [] } }));
vi.mock('node:os', async (load) => {
  const actual = await load<typeof import('node:os')>();
  return { ...actual, default: { ...actual.default, homedir: () => h.home } };
});
vi.mock('../../src/main/services/store', () => ({ readStore: async () => ({ wallet: { address: 'wallet-a' } }) }));
vi.mock('../../src/main/services/cli-registry', () => ({ runCommand: async () => ({ ok: true, text: '' }) }));
vi.mock('../../src/main/services/app-password', () => ({
  passwordOn: () => false,
  onSignOut: () => () => undefined,
  checkPassword: async () => undefined,
}));
vi.mock('../../src/main/services/logger', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() } }));

const { startCliServer, stopCliServer } = await import('../../src/main/services/cli-server');

let root = '';
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'snm-sock-'));
  h.userData = path.join(root, 'data');
  await fs.mkdir(h.userData);
});

afterEach(async () => {
  await stopCliServer();
  await fs.rm(root, { recursive: true, force: true });
});

const unix = process.platform !== 'win32';

it.runIf(unix)('opens the socket under a short home folder as before', async () => {
  // macOS's own temp folder is already ~50 bytes: a short home of its own.
  h.home = await fs.mkdtemp('/tmp/snm-h-');
  try {
    const state = await startCliServer();
    expect(state.endpoint).toBe(path.join(h.home, '.sentinel-node-manager-solana', 'cli.sock'));
  } finally {
    await stopCliServer();
    await fs.rm(h.home, { recursive: true, force: true });
  }
});

it.runIf(unix)('opens the socket when the home path is too long for one (non-ASCII, spaces)', async () => {
  h.home = path.join(root, 'c9', 'Jörg Ñoño 测试 Пользователь', 'Ünïcödé Ordner mit Leerzeichen');
  await fs.mkdir(h.home, { recursive: true });
  const state = await startCliServer();
  expect(state.status).toBe('app-active');
  expect(state.endpoint).toBeTruthy();
  const sock = state.endpoint as string;
  expect(Buffer.byteLength(sock)).toBeLessThan(104);
  // The folder is the user's own and closed to others; the socket too.
  const dir = await fs.lstat(path.dirname(sock));
  expect(dir.isDirectory()).toBe(true);
  expect(dir.uid).toBe(process.getuid?.());
  expect(dir.mode & 0o777).toBe(0o700);
  expect((await fs.stat(sock)).mode & 0o777).toBe(0o600);
  const saved = JSON.parse(await fs.readFile(path.join(h.userData, 'cli-endpoint.json'), 'utf8')) as { endpoint?: string };
  expect(saved.endpoint).toBe(sock);
});

it.runIf(unix)('refuses a short folder another user made first', async () => {
  h.home = path.join(root, 'c9', 'Jörg Ñoño 测试 Пользователь', 'Ünïcödé Ordner mit Leerzeichen');
  await fs.mkdir(h.home, { recursive: true });
  const first = await startCliServer();
  const dir = path.dirname(first.endpoint as string);
  await stopCliServer();
  // Planted: the short folder is a link to somewhere else. The server must not follow it.
  await fs.rm(dir, { recursive: true, force: true });
  const elsewhere = path.join(root, 'elsewhere');
  await fs.mkdir(elsewhere);
  await fs.symlink(elsewhere, dir);
  await expect(startCliServer()).rejects.toThrow(/not a private folder/);
  expect(await fs.readdir(elsewhere)).toEqual([]);
  await fs.rm(dir, { force: true });
});

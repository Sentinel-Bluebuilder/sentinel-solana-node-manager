// ─── The CLI server's discovery file is written whole or not at all (phase 4b-A/G, 12-22) ───
// A client read it while the app was writing it: "cli-endpoint.json unreadable: Unexpected end of JSON input"
// (CLI on each OS, macOS, run 50877795029). The file goes to a temporary name first and is renamed over.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ home: '', writes: [] as string[] }));
vi.mock('electron', () => ({ app: { getPath: () => h.home }, BrowserWindow: { getAllWindows: () => [] } }));
vi.mock('node:os', async (load) => {
  const actual = await load<typeof import('node:os')>();
  return { ...actual, default: { ...actual.default, homedir: () => h.home } };
});
vi.mock('node:fs/promises', async (load) => {
  const actual = await load<typeof import('node:fs/promises')>();
  // Every write the server makes, by file name: the discovery file itself must never be written in place.
  const writeFile = (async (file: Parameters<typeof actual.writeFile>[0], ...rest: unknown[]) => {
    h.writes.push(path.basename(String(file)));
    return (actual.writeFile as (...a: unknown[]) => Promise<void>)(file, ...rest);
  }) as typeof actual.writeFile;
  return { ...actual, writeFile, default: { ...actual, writeFile } };
});
vi.mock('node:fs', async (load) => {
  const actual = await load<typeof import('node:fs')>();
  const wrap = <F extends (...a: never[]) => unknown>(fn: F): F =>
    ((file: unknown, ...rest: unknown[]) => {
      h.writes.push(path.basename(String(file)));
      return (fn as unknown as (...a: unknown[]) => unknown)(file, ...rest);
    }) as unknown as F;
  const promises = { ...actual.promises, writeFile: wrap(actual.promises.writeFile) };
  const writeFileSync = wrap(actual.writeFileSync);
  return { ...actual, promises, writeFileSync, default: { ...actual, promises, writeFileSync } };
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

beforeEach(async () => {
  h.home = await fs.mkdtemp(path.join(os.tmpdir(), 'snm-endpoint-'));
  h.writes = [];
});

afterEach(async () => {
  await stopCliServer();
  await fs.rm(h.home, { recursive: true, force: true });
});

it('writes cli-endpoint.json under another name and renames it over', async () => {
  await startCliServer();
  const file = path.join(h.home, 'cli-endpoint.json');
  const saved = JSON.parse(await fs.readFile(file, 'utf8')) as { endpoint?: string; pid?: number };
  expect(saved.pid).toBe(process.pid);
  expect(saved.endpoint).toBeTruthy();
  expect(h.writes).not.toContain('cli-endpoint.json');
  expect(h.writes.some((w) => w.startsWith('cli-endpoint.json.'))).toBe(true);
  if (process.platform !== 'win32') expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
  expect((await fs.readdir(h.home)).filter((f) => f.startsWith('cli-endpoint.json.'))).toEqual([]);
});

// M2 (TEST-LIST): auto-update is off in this app. The updater must say so on every path and never fetch anything:
// no updater package, no publish channel in the build config (electron-builder would then write app-update.yml into
// the app and the app could be pointed at the Cosmos app's releases), no import of an updater anywhere in src/.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const handlers = new Map<string, (...a: unknown[]) => unknown>();
vi.mock('electron', () => ({
  ipcMain: { handle: (ch: string, fn: (...a: unknown[]) => unknown) => void handlers.set(ch, fn) },
  net: { request: vi.fn(() => { throw new Error('updater must not use the network'); }), fetch: vi.fn(async () => { throw new Error('updater must not use the network'); }) },
}));

const root = join(__dirname, '..', '..');

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? files(p) : /\.(ts|tsx|mjs|js)$/.test(n) ? [p] : [];
  });
}

describe('M2: updater is off and never fetches', () => {
  const realFetch = globalThis.fetch;
  let fetchSpy: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    fetchSpy = vi.fn(async () => { throw new Error('updater must not use the network'); });
    globalThis.fetch = fetchSpy as unknown as typeof fetch;
  });
  afterEach(() => { globalThis.fetch = realFetch; });

  it('ships no updater package', () => {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as Record<string, Record<string, string> | undefined>;
    const deps = { ...pkg.dependencies, ...pkg.devDependencies, ...pkg.optionalDependencies };
    for (const name of ['electron-updater', 'update-electron-app', 'electron-differential-updater']) expect(deps[name], name).toBeUndefined();
  });

  it('has no publish channel in the build config (no app-update.yml in the app)', () => {
    const yml = readFileSync(join(root, 'electron-builder.yml'), 'utf8');
    const live = yml.split(/\r?\n/).filter((l) => !/^\s*#/.test(l));
    // Said outright: with no line at all electron-builder takes the repository from package.json and writes the file.
    expect(live.filter((l) => /^\s*publish\s*:/.test(l))).toEqual(['publish: null']);
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { build?: { publish?: unknown } };
    expect(pkg.build?.publish).toBeUndefined();
  });

  it('no source file imports an updater or electron autoUpdater', () => {
    const hits = files(join(root, 'src')).filter((f) => {
      const s = readFileSync(f, 'utf8');
      return /from\s+['"](electron-updater|update-electron-app)['"]|require\(['"]electron-updater['"]\)|\bautoUpdater\b/.test(s);
    });
    expect(hits).toEqual([]);
  });

  it('status, check and install all say it is off, with no network call', async () => {
    const u = await import('../../src/main/services/updater');
    const off = /disabled/i;
    expect(u.getUpdaterState()).toMatchObject({ stage: 'idle', error: expect.stringMatching(off) });
    expect(await u.checkForUpdatesNow()).toMatchObject({ stage: 'idle', error: expect.stringMatching(off) });
    expect(u.installPendingUpdate()).toEqual({ ok: false, error: expect.stringMatching(off) });

    u.startUpdater();
    const { IPC_UPDATER } = await import('../../src/shared/updater-types');
    for (const ch of Object.values(IPC_UPDATER)) {
      const fn = handlers.get(ch);
      if (!fn) continue; // push-only channels (onChanged) have no handler
      const r = (await fn()) as { error?: string };
      expect(r.error, ch).toMatch(off);
    }
    expect(handlers.size).toBeGreaterThanOrEqual(3);

    const { net } = await import('electron');
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(net.request).not.toHaveBeenCalled();
    expect(net.fetch).not.toHaveBeenCalled();
  });
});

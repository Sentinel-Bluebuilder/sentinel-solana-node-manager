import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

// Files the app keeps: settings, the relay's state, RPC counts, known server keys. Two writers at once, and a write
// read back while it happens, must leave one whole file with every change in it (round 3, P3–P5).

vi.mock('electron', () => ({
  app: { getPath: (k: string) => (k === 'home' ? '/home/test' : (process.env['SENTINEL_TEST_USERDATA'] ?? '')) },
}));
vi.mock('../../src/main/services/logger', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

let tmp: string;
beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'snm-atomic-'));
  process.env['SENTINEL_TEST_USERDATA'] = tmp;
  vi.resetModules();
});
afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
  delete process.env['SENTINEL_TEST_USERDATA'];
});

const leftovers = async (): Promise<string[]> => (await fs.readdir(tmp)).filter((f) => f.endsWith('.new'));

describe('settings', () => {
  it('20 changes at once: every one is kept, on disk and in memory', async () => {
    const { getSettings, updateSettings } = await import('../../src/main/services/settings');
    await getSettings();
    await Promise.all([
      ...Array.from({ length: 10 }, (_, i) => updateSettings({ priorityFeeMicroLamports: 1000 + i })),
      updateSettings({ seenOnboarding: true }),
      updateSettings({ minimizeToTrayOnClose: true }),
      updateSettings({ dockerSocket: '' }),
      ...Array.from({ length: 7 }, (_, i) => updateSettings({ rpcMaxPerSecond: 3 + i })),
    ]);
    const disk = JSON.parse(await fs.readFile(path.join(tmp, 'settings.json'), 'utf8')) as Record<string, unknown>;
    const mem = await getSettings();
    for (const s of [disk, mem as unknown as Record<string, unknown>]) {
      expect(s).toMatchObject({ priorityFeeMicroLamports: 1009, seenOnboarding: true, minimizeToTrayOnClose: true, rpcMaxPerSecond: 9 });
    }
    expect(await leftovers()).toEqual([]);
  });

  it('a change that is refused does not stop the next one', async () => {
    const { getSettings, updateSettings } = await import('../../src/main/services/settings');
    const bad = updateSettings({ priorityFeeMicroLamports: -1 });
    const good = updateSettings({ seenOnboarding: true });
    await expect(bad).rejects.toThrow();
    await expect(good).resolves.toMatchObject({ seenOnboarding: true });
    expect((await getSettings()).priorityFeeMicroLamports).toBe(0);
  });
});

describe('the relay state file', () => {
  it('40 saves at once: the last one is on disk, whole, and no temporary file is left', async () => {
    const { writeWhole } = await import('../../src/main/services/relay-state');
    const file = path.join(tmp, 'relay.json');
    const texts = Array.from({ length: 40 }, (_, i) => JSON.stringify({ n: i, pad: 'x'.repeat(5000 + i) }));
    await Promise.all(texts.map((t) => writeWhole(file, t)));
    expect(await fs.readFile(file, 'utf8')).toBe(texts[39]);
    expect(await leftovers()).toEqual([]);
  });
});

describe('writeWholeFile', () => {
  // Windows refuses a rename while the file is open: the write waits for a gap between two reads (renameOver).
  it('a reader sees the old file or the new one, never a part', { timeout: 60_000 }, async () => {
    const { writeWholeFile } = await import('../../src/main/services/atomic-file');
    const file = path.join(tmp, 'a.json');
    const versions = Array.from({ length: 30 }, (_, i) => `${i}:${'y'.repeat(200_000)}`);
    await writeWholeFile(file, versions[0]!);
    let stop = false;
    const torn: string[] = [];
    // Windows: while a rename replaces the file, an open fails for a moment (EPERM, EBUSY, or ENOENT while the old
    // file is pending delete). A reader there tries again; what it must never see is part of a file. A reader that
    // opens the file every 2 ms leaves the rename no gap for 10 s on a shared runner (CI 12-20), so it pauses 10 ms.
    const pause = process.platform === 'win32' ? 10 : 2;
    const reader = (async () => {
      while (!stop) {
        let got: string;
        try {
          got = await fs.readFile(file, 'utf8');
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code ?? '';
          if (!(process.platform === 'win32' && ['EPERM', 'EBUSY', 'EACCES', 'ENOENT'].includes(code))) throw err;
          await new Promise((res) => setTimeout(res, pause));
          continue;
        }
        if (!versions.includes(got)) torn.push(got.slice(0, 12));
        await new Promise((res) => setTimeout(res, pause));
      }
    })();
    for (const v of versions.slice(1)) await writeWholeFile(file, v);
    stop = true;
    await reader;
    expect(torn).toEqual([]);
  });

  // On Windows a rename onto a folder is EPERM, which renameOver tries again for 10 s before it fails.
  it('a write that fails leaves the old file and no temporary file', { timeout: 30_000 }, async () => {
    const { writeWholeFile } = await import('../../src/main/services/atomic-file');
    const file = path.join(tmp, 'b.json');
    await writeWholeFile(file, 'old');
    await fs.mkdir(path.join(tmp, 'b.json.dir'));
    await expect(writeWholeFile(path.join(tmp, 'b.json.dir'), 'new')).rejects.toThrow();
    expect(await fs.readFile(file, 'utf8')).toBe('old');
    expect(await leftovers()).toEqual([]);
  });

  it('jobs for one key run one at a time, in order, and a failure does not stop the next', async () => {
    const { inTurn } = await import('../../src/main/services/atomic-file');
    const seen: string[] = [];
    let running = 0;
    const job = (name: string, fail = false) => async () => {
      running += 1;
      expect(running).toBe(1);
      await new Promise((r) => setTimeout(r, 5));
      seen.push(name);
      running -= 1;
      if (fail) throw new Error(name);
    };
    const all = [inTurn('k', job('a')), inTurn('k', job('b', true)), inTurn('k', job('c'))];
    const out = await Promise.allSettled(all);
    expect(seen).toEqual(['a', 'b', 'c']);
    expect(out.map((o) => o.status)).toEqual(['fulfilled', 'rejected', 'fulfilled']);
  });
});

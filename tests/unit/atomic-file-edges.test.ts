import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/main/services/logger', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
const { inTurn, renameOver, turnsHeld, writeWholeFile } = await import('../../src/main/services/atomic-file');

// ─── The edges of whole-file writes (round 3, P3–P5): Windows retries, file mode, errors, the turn map ───

const realPlatform = process.platform;
const setPlatform = (p: string) => Object.defineProperty(process, 'platform', { value: p, configurable: true });
const coded = (code: string) => Object.assign(new Error(code), { code });
let dir = '';

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'snm-atomic-edges-'));
});
afterEach(async () => {
  vi.restoreAllMocks();
  setPlatform(realPlatform);
  await fs.rm(dir, { recursive: true, force: true });
});

describe('renaming over a file another program holds open', () => {
  it('on Windows a busy file is tried again with growing pauses, up to 0.1 s each', async () => {
    setPlatform('win32');
    let fails = 8;
    const rename = vi.spyOn(fs, 'rename').mockImplementation(async () => {
      if (fails-- > 0) throw coded('EPERM');
    });
    const pauses: number[] = [];
    const realSetTimeout = globalThis.setTimeout;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number) => {
      pauses.push(ms ?? 0);
      return realSetTimeout(fn, 0);
    }) as typeof setTimeout);
    await renameOver('a', 'b');
    expect(rename).toHaveBeenCalledTimes(9);
    expect(pauses).toEqual([20, 40, 80, 100, 100, 100, 100, 100]);
  });

  // CI 50751029226 (Windows): a reader that holds the file open most of the time left 0.5 s pauses only ~25 tries in
  // 10 s, none of them in a gap. Short pauses give ~100 tries in the same wait.
  it('on Windows the 10 s wait holds at least 90 tries', async () => {
    setPlatform('win32');
    let clock = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => clock);
    const rename = vi.spyOn(fs, 'rename').mockRejectedValue(coded('EPERM'));
    const realSetTimeout = globalThis.setTimeout;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number) => {
      clock += ms ?? 0;
      return realSetTimeout(fn, 0);
    }) as typeof setTimeout);
    await expect(renameOver('a', 'b')).rejects.toMatchObject({ code: 'EPERM' });
    expect(rename.mock.calls.length).toBeGreaterThanOrEqual(90);
  });

  it.each(['EPERM', 'EACCES', 'EBUSY'])('on Windows %s is a busy file', async (code) => {
    setPlatform('win32');
    let fails = 1;
    vi.spyOn(fs, 'rename').mockImplementation(async () => {
      if (fails-- > 0) throw coded(code);
    });
    await expect(renameOver('a', 'b')).resolves.toBeUndefined();
  });

  it('on Windows any other error fails at once', async () => {
    setPlatform('win32');
    const rename = vi.spyOn(fs, 'rename').mockRejectedValue(coded('ENOENT'));
    await expect(renameOver('a', 'b')).rejects.toMatchObject({ code: 'ENOENT' });
    expect(rename).toHaveBeenCalledTimes(1);
  });

  it('elsewhere a busy file fails at once: no program holds a file that way there', async () => {
    setPlatform('linux');
    const rename = vi.spyOn(fs, 'rename').mockRejectedValue(coded('EPERM'));
    await expect(renameOver('a', 'b')).rejects.toMatchObject({ code: 'EPERM' });
    expect(rename).toHaveBeenCalledTimes(1);
  });

  it('on Windows it gives up after the wait it was given', async () => {
    setPlatform('win32');
    const rename = vi.spyOn(fs, 'rename').mockRejectedValue(coded('EBUSY'));
    const t0 = Date.now();
    await expect(renameOver('a', 'b', 150)).rejects.toMatchObject({ code: 'EBUSY' });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(150);
    expect(Date.now() - t0).toBeLessThan(1_500);
    expect(rename.mock.calls.length).toBeGreaterThan(2);
  });
});

describe('writing a whole file', () => {
  it('keeps the mode it is given', async () => {
    if (realPlatform === 'win32') return; // Windows has no such mode bits
    const file = path.join(dir, 'secret.json');
    await writeWholeFile(file, '{}', { mode: 0o600 });
    expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
  });

  it('creates the folder when it is missing', async () => {
    const file = path.join(dir, 'a', 'b', 'c.json');
    await writeWholeFile(file, 'x');
    expect(await fs.readFile(file, 'utf8')).toBe('x');
  });

  it('a full disk is said in plain words, and no temporary file is left', async () => {
    const file = path.join(dir, 'settings.json');
    vi.spyOn(fs, 'rename').mockRejectedValueOnce(coded('ENOSPC'));
    await expect(writeWholeFile(file, 'x')).rejects.toThrow('This computer is out of disk space: settings.json could not be saved. Free some space and try again.');
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it('any other error passes through as it is, and no temporary file is left', async () => {
    const file = path.join(dir, 'settings.json');
    const err = coded('EXDEV');
    vi.spyOn(fs, 'rename').mockRejectedValueOnce(err);
    await expect(writeWholeFile(file, 'x')).rejects.toBe(err);
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it('two writes at the same moment use two temporary files', async () => {
    const names: string[] = [];
    const real = fs.writeFile.bind(fs);
    vi.spyOn(fs, 'writeFile').mockImplementation(async (f, d, o) => {
      names.push(String(f));
      return real(f as string, d as string, o as never);
    });
    await Promise.all([writeWholeFile(path.join(dir, 'f'), '1'), writeWholeFile(path.join(dir, 'f'), '2')]);
    expect(new Set(names).size).toBe(2);
  });
});

describe('jobs in turn', () => {
  it('a finished key is forgotten, a busy one is kept', async () => {
    const start = turnsHeld();
    let release!: () => void;
    const slow = inTurn('k1', () => new Promise<void>((r) => (release = r)));
    await inTurn('k2', async () => 'done');
    await new Promise((r) => setTimeout(r, 0));
    expect(turnsHeld()).toBe(start + 1);
    release();
    await slow;
    await new Promise((r) => setTimeout(r, 0));
    expect(turnsHeld()).toBe(start);
  });

  it('a job queued behind a busy one keeps the key until it is done', async () => {
    let release!: () => void;
    const first = inTurn('k3', () => new Promise<void>((r) => (release = r)));
    const second = inTurn('k3', async () => 2);
    await new Promise((r) => setTimeout(r, 0)); // the first job starts on the next turn of the loop
    release();
    await first;
    expect(await second).toBe(2);
    await new Promise((r) => setTimeout(r, 0));
    expect(turnsHeld()).toBe(0);
  });
});

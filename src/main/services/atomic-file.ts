import { promises as fs } from 'node:fs';
import path from 'node:path';
import { log } from './logger';

// ─── Whole files ───
// A file the app writes is read by the app at its next start, or by a container while it runs. Written in place, a
// crash or a second writer leaves half of it; two writers sharing one temporary name lose one of the two (seen live
// for known-hosts, round 2). Every write goes to its own temporary file and is renamed over the old one.

let count = 0;
const turns = new Map<string, Promise<unknown>>();

/**
 * Renames `from` over `to`. On Windows a reader that has the file open (Docker Desktop's file sharing, an antivirus
 * scan) makes the rename fail for a moment: it is tried again for up to `waitMs`. Pauses stay short (0.1 s at most):
 * a reader that holds the file most of the time leaves only brief gaps, and longer pauses gave too few tries to hit
 * one (CI 50751029226).
 */
export async function renameOver(from: string, to: string, waitMs = 10_000): Promise<void> {
  const until = Date.now() + waitMs;
  for (let delay = 20; ; delay = Math.min(delay * 2, 100)) {
    try {
      await fs.rename(from, to);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(code ?? '') || Date.now() > until) throw err;
      await new Promise((r) => setTimeout(r, delay));
    }
  }
}

/** Runs `job` once every earlier job for the same `key` has finished, failed or not. */
export function inTurn<T>(key: string, job: () => Promise<T>): Promise<T> {
  const run = (turns.get(key) ?? Promise.resolve()).then(job, job);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  turns.set(key, tail);
  void tail.then(() => {
    if (turns.get(key) === tail) turns.delete(key);
  });
  return run;
}

/** Keys with a job still running or waiting: the map must not keep finished ones (tests). */
export const turnsHeld = (): number => turns.size;

/** Writes `text` to `file` whole or not at all. */
export async function writeWholeFile(file: string, text: string, opts: { mode?: number } = {}): Promise<void> {
  const next = `${file}.${process.pid}.${(count += 1)}.new`;
  try {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(next, text, { encoding: 'utf8', mode: opts.mode });
    await renameOver(next, file);
  } catch (err) {
    await fs.rm(next, { force: true }).catch((rmErr: unknown) => log.debug('temporary file not removed', { file: next, err: String(rmErr) }));
    if ((err as NodeJS.ErrnoException).code === 'ENOSPC') {
      log.warn('disk full', { file, err: (err as Error).message });
      throw new Error(`This computer is out of disk space: ${path.basename(file)} could not be saved. Free some space and try again.`);
    }
    throw err;
  }
}

import os from 'node:os';
import { log } from './logger';

/**
 * Memory programs can still get, in bytes. On Windows and Linux Node already reports that. On a Mac it reports
 * only pages nothing uses at all: file caches, which macOS gives back on demand, looked like used memory.
 */
export function freeMemoryBytes(): number {
  const free = os.freemem();
  if (process.platform !== 'darwin' || typeof process.getSystemMemoryInfo !== 'function') return free;
  try {
    const m = process.getSystemMemoryInfo(); // kilobytes
    const available = (m.free + (m.fileBacked ?? 0) + (m.purgeable ?? 0)) * 1024;
    return Number.isFinite(available) ? Math.min(os.totalmem(), Math.max(free, available)) : free;
  } catch (err) {
    log.debug('memory details not read', { err: (err as Error).message });
    return free;
  }
}

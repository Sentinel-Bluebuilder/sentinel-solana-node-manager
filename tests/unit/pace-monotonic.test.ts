import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/snm-test', getVersion: () => '0.0.0', on: () => undefined, isPackaged: false },
  safeStorage: { isEncryptionAvailable: () => false },
  BrowserWindow: { getAllWindows: () => [] },
}));

// ─── Paced commands keep their pace across a clock change ───
// A16-3 (CI chaos46 51374059557): with the machine clock set back 1 h, every nodes.test was refused "run too often":
// the pace counted wall-clock time, so (now - last) was minus one hour and the bucket stayed empty for that hour.
// The window's paced buttons (ipc.ts rateOk) counted the same way.

describe('command pace on monotonic time', () => {
  it('a turn taken just before the wall clock goes back does not empty the bucket for an hour', async () => {
    const { paceTurn } = await import('../../src/main/services/cli-registry');
    const pace = { burst: 2, perSecond: 0.05 };
    const t0 = performance.now();
    expect(paceTurn('test.a', pace, t0)).toBe(true);
    expect(paceTurn('test.a', pace, t0)).toBe(true);
    expect(paceTurn('test.a', pace, t0 + 1_000)).toBe(false);
    const wall = vi.spyOn(Date, 'now').mockReturnValue(Date.now() - 3_600_000);
    try {
      expect(paceTurn('test.a', pace, t0 + 21_000)).toBe(true);
    } finally {
      wall.mockRestore();
    }
  });

  it('neither pace reads the wall clock', () => {
    const cli = readFileSync(path.join(__dirname, '../../src/main/services/cli-registry.ts'), 'utf8');
    const ipc = readFileSync(path.join(__dirname, '../../src/main/ipc.ts'), 'utf8');
    const body = (src: string, start: string) => src.slice(src.indexOf(start), src.indexOf('\n}\n', src.indexOf(start)));
    expect(body(cli, 'export function paceTurn')).not.toMatch(/Date\.now/);
    expect(body(ipc, 'function rateOk')).not.toMatch(/Date\.now/);
    expect(body(ipc, 'function rateOk')).toMatch(/performance\.now/);
  });
});

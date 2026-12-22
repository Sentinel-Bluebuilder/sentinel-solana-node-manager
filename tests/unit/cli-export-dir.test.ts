// ─── CLI exports go to a new private folder each (worker A sweep 2026-12-16) ───
// They went to fixed folders under the shared temp dir (sentinel-dvpn-earnings …): on Linux another user of the
// computer could make that folder first, then read or swap the exports.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/snm-test', getVersion: () => '0.0.0', on: () => undefined, isPackaged: false },
  safeStorage: { isEncryptionAvailable: () => false },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('../../src/main/services/earnings-export', () => ({ exportEarningsTable: async () => 'time,node\n' }));
vi.mock('../../src/main/services/wallet-scope', async (original) => ({
  ...(await original<typeof import('../../src/main/services/wallet-scope')>()),
  assertWalletScope: async () => undefined,
}));

const { MAIN_COMMANDS, exportDir } = await import('../../src/main/services/cli-registry');

describe('where an export is written', () => {
  it('is a folder made new for it, never the fixed shared name', async () => {
    // Made first by "another user": an export must not land in it.
    const planted = path.join(os.tmpdir(), 'sentinel-dvpn-earnings');
    await fs.mkdir(planted, { recursive: true });
    const cmd = MAIN_COMMANDS.find((c) => c.name === 'earnings.export')!;
    const a = (await cmd.exec({ positional: [], flags: {}, bools: new Set() } as never)) as { path: string };
    const b = (await cmd.exec({ positional: [], flags: {}, bools: new Set() } as never)) as { path: string };
    try {
      expect(path.dirname(a.path)).not.toBe(planted);
      expect(path.dirname(a.path)).not.toBe(path.dirname(b.path));
      expect(path.basename(path.dirname(a.path))).toMatch(/^sentinel-dvpn-earnings-.{6}$/);
      expect(await fs.readFile(a.path, 'utf8')).toBe('time,node\n');
      if (process.platform !== 'win32') {
        expect((await fs.stat(path.dirname(a.path))).mode & 0o777).toBe(0o700);
        expect((await fs.stat(a.path)).mode & 0o777).toBe(0o600);
      }
    } finally {
      for (const p of [a.path, b.path]) await fs.rm(path.dirname(p), { recursive: true, force: true });
    }
  });

  it('exportDir makes a new folder every time', async () => {
    const one = await exportDir('sentinel-dvpn-usage');
    const two = await exportDir('sentinel-dvpn-usage');
    expect(one).not.toBe(two);
    await Promise.all([one, two].map((d) => fs.rm(d, { recursive: true, force: true })));
  });
});

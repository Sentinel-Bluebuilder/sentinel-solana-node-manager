import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IPC, type WalletState } from '../../src/shared/types';
import { newMnemonic } from '../../src/main/services/keys';

// ─── The window's console errors reach app.log: scrubbed, capped, rate limited, never throwing ───

const handlers = new Map<string, (...parameters: unknown[]) => unknown>();
const lines: Array<[string, string]> = [];
let tmp: string;
const store = { wallet: { address: '9enW4xCJrmytnEC6VsJYPbcT2ng3QTUwUkAHSrKR9Xrj' } as WalletState, nodes: [], events: [] };

vi.mock('electron', () => ({
  app: { getPath: () => tmp, on: () => undefined, getVersion: () => '0.0.0', isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
  safeStorage: { isEncryptionAvailable: () => true, encryptString: (v: string) => Buffer.from(v), decryptString: (v: Buffer) => v.toString() },
  ipcMain: { handle: (channel: string, handler: (...parameters: unknown[]) => unknown) => handlers.set(channel, handler) },
  dialog: { showSaveDialog: vi.fn() },
  shell: { showItemInFolder: vi.fn(), openExternal: vi.fn() },
}));
vi.mock('../../src/main/services/logger', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/main/services/logger')>();
  const note = (level: string) => (msg: string) => void lines.push([level, msg]);
  return { ...real, log: { info: note('info'), warn: note('warn'), debug: note('debug'), error: note('error') } };
});
vi.mock('../../src/main/services/store', () => ({ readStore: async () => store, writeStore: vi.fn(async () => undefined) }));

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'sentinel-renderer-log-'));
  vi.resetModules();
  handlers.clear();
  lines.length = 0;
  (await import('../../src/main/ipc')).registerIpcHandlers();
});
afterEach(async () => {
  (await import('../../src/main/services/metrics')).closeMetrics();
  await fs.rm(tmp, { recursive: true, force: true });
});

describe('SYSTEM_RENDERER_LOG', () => {
  it('writes the line to app.log without a recovery phrase in it, and cuts a long one', async () => {
    const send = handlers.get(IPC.SYSTEM_RENDERER_LOG)!;
    const phrase = newMnemonic();
    expect(await send({}, 'error', `restore failed for ${phrase}`)).toBe(true);
    expect(await send({}, 'warn', 'x'.repeat(50_000))).toBe(true);
    const written = lines.filter(([, m]) => m.startsWith('renderer: '));
    expect(written.map(([l]) => l)).toEqual(['error', 'warn']);
    expect(written[0][1]).not.toContain(phrase.split(' ').slice(0, 3).join(' '));
    expect(written[1][1].length).toBeLessThan(1_100);
  });

  it('drops anything else without throwing, and a flood after the first lines', async () => {
    const send = handlers.get(IPC.SYSTEM_RENDERER_LOG)!;
    for (const [level, text] of [['info', 'x'], ['error', 42], ['error', ''], ['__proto__', 'x']] as const) {
      expect(await send({}, level, text)).toBe(false);
    }
    const kept = (await Promise.all(Array.from({ length: 200 }, () => send({}, 'error', 'loop')))).filter(Boolean).length;
    expect(kept).toBeLessThanOrEqual(25);
    expect(kept).toBeGreaterThan(0);
  });
});

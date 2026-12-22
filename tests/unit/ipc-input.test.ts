import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IPC, type WalletState } from '../../src/shared/types';
import { keypairFromMnemonic, newMnemonic } from '../../src/main/services/keys';

// ─── IPC handlers treat the renderer as untrusted: each payload is checked before it reaches a service ───

const WALLET = '9enW4xCJrmytnEC6VsJYPbcT2ng3QTUwUkAHSrKR9Xrj';
const NODE = '11111111-1111-4111-8111-111111111111';
const handlers = new Map<string, (...parameters: unknown[]) => unknown>();
const phrase = newMnemonic();
const operator = keypairFromMnemonic(phrase).publicKey.toBase58();

let tmp: string;
const store = {
  wallet: null as WalletState | null,
  nodes: [] as Array<Record<string, unknown>>,
  events: [] as unknown[],
  nodeWallets: {} as Record<string, string>,
  verifiedNodeWallets: {} as Record<string, string>,
  retiredNodeOwners: {} as Record<string, string>,
  nodeBackups: {} as Record<string, string>,
};
const writeStore = vi.fn(async () => undefined);

vi.mock('electron', () => ({
  app: { getPath: () => tmp, on: () => undefined, getVersion: () => '0.0.0', isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (value: string) => Buffer.from(value, 'utf8'),
    decryptString: (value: Buffer) => value.toString('utf8'),
  },
  ipcMain: { handle: (channel: string, handler: (...parameters: unknown[]) => unknown) => handlers.set(channel, handler) },
  dialog: { showSaveDialog: vi.fn() },
  shell: { showItemInFolder: vi.fn(), openExternal: vi.fn() },
}));
vi.mock('../../src/main/services/logger', () => ({ log: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() } }));
vi.mock('../../src/main/services/store', () => ({ readStore: async () => store, writeStore }));

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'sentinel-ipc-input-'));
  vi.resetModules();
  handlers.clear();
  writeStore.mockClear();
  store.wallet = { address: WALLET } as WalletState;
  store.nodes = [{ id: NODE, moniker: 'alpha', operatorAddress: operator, target: 'local', status: 'running' }];
  store.nodeWallets = { [NODE]: WALLET };
  store.nodeBackups = { [NODE]: 'the-real-key-backup' };
  (await import('../../src/main/ipc')).registerIpcHandlers();
});
afterEach(async () => {
  (await import('../../src/main/services/metrics')).closeMetrics();
  await fs.rm(tmp, { recursive: true, force: true });
});

describe('node key backup', () => {
  it('never replaces a node key with text that is not that node’s own phrase', async () => {
    const backup = handlers.get(IPC.NODES_BACKUP_MNEMONIC)!;
    expect(await backup({}, NODE, 'not a phrase at all')).toMatchObject({ ok: false });
    expect(await backup({}, NODE, newMnemonic())).toEqual({ ok: false, error: 'That phrase is not the key of this node.' });
    expect(await backup({}, NODE, `${phrase} `.repeat(60))).toMatchObject({ ok: false });
    expect(store.nodeBackups[NODE]).toBe('the-real-key-backup');
    expect(writeStore).not.toHaveBeenCalled();

    expect(await backup({}, NODE, phrase)).toEqual({ ok: true });
    expect(Buffer.from(store.nodeBackups[NODE], 'base64').toString('utf8')).toContain(phrase);
  });
});

describe('QR code', () => {
  it('draws only shapes, whatever the text, and refuses what is not a short text', async () => {
    const qr = handlers.get(IPC.WALLET_QR)!;
    const svg = String(await qr({}, '"><script>alert(1)</script><img src=x onerror=alert(1)>'));
    expect(svg).not.toMatch(/script|onerror|<img|alert/i);
    expect([...svg.matchAll(/<(\w+)/g)].map((m) => m[1]).every((tag) => tag === 'svg' || tag === 'path')).toBe(true);
    expect(() => qr({}, 'x'.repeat(257))).toThrow('Nothing to show as a QR code.');
    expect(() => qr({}, { toString: () => WALLET })).toThrow('Nothing to show as a QR code.');
  });
});

describe('live system figures', () => {
  it('stop after a reload stops the sampler, and a closed window lets go of its own', async () => {
    const { EventEmitter } = await import('node:events');
    const windowOf = (id: number) => Object.assign(new EventEmitter(), { id });
    const start = handlers.get(IPC.SYSTEM_LIVE_STATS_START)!;
    const stop = handlers.get(IPC.SYSTEM_LIVE_STATS_STOP)!;
    vi.useFakeTimers();
    try {
      const main = windowOf(1);
      start({ sender: main });
      start({ sender: main }); // the same window, reloaded
      expect(vi.getTimerCount()).toBeGreaterThan(0);
      stop({ sender: main });
      expect(vi.getTimerCount()).toBe(0);

      const other = windowOf(2);
      start({ sender: main });
      start({ sender: other });
      stop({ sender: main });
      expect(vi.getTimerCount()).toBeGreaterThan(0);
      other.emit('destroyed');
      expect(vi.getTimerCount()).toBe(0);
      expect(main.listenerCount('destroyed')).toBe(1);
    } finally {
      (await import('../../src/main/services/live-stats')).stopAllLiveStats();
      vi.useRealTimers();
    }
  });
});

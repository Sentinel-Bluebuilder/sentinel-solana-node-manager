// ─── nodes.backupMnemonic keeps the node's signing key unless given that node's own phrase (audit 2026-12-16) ───
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { WalletState } from '../../src/shared/types';
import { keypairFromMnemonic, newMnemonic } from '../../src/main/services/keys';

const WALLET = '9enW4xCJrmytnEC6VsJYPbcT2ng3QTUwUkAHSrKR9Xrj';
const NODE = '11111111-1111-4111-8111-111111111111';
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
  app: { getPath: () => tmp, on: () => undefined, getVersion: () => '0.0.0', isPackaged: false, getAppPath: () => '.' },
  BrowserWindow: { getAllWindows: () => [] },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (value: string) => Buffer.from(value, 'utf8'),
    decryptString: (value: Buffer) => value.toString('utf8'),
  },
  ipcMain: { handle: vi.fn() },
  dialog: { showSaveDialog: vi.fn() },
  shell: { showItemInFolder: vi.fn(), openExternal: vi.fn() },
}));
vi.mock('../../src/main/services/logger', () => ({ log: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() } }));
vi.mock('../../src/main/services/store', () => ({ readStore: async () => store, writeStore }));

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'sentinel-cli-backup-'));
  vi.resetModules();
  writeStore.mockClear();
  store.wallet = { address: WALLET } as WalletState;
  store.nodes = [{ id: NODE, moniker: 'alpha', operatorAddress: operator, target: 'local', status: 'running' }];
  store.nodeWallets = { [NODE]: WALLET };
  store.nodeBackups = { [NODE]: 'the-real-key-backup' };
});
afterEach(async () => {
  (await import('../../src/main/services/metrics')).closeMetrics();
  await fs.rm(tmp, { recursive: true, force: true });
});

it('refuses another valid phrase, and takes only the node’s own', async () => {
  const { runCommand } = await import('../../src/main/services/cli-registry');
  const other = await runCommand(`nodes.backupMnemonic ${NODE} --mnemonic "${newMnemonic()}"`, WALLET);
  expect(other.text).toContain('That phrase is not the key of this node.');
  expect(store.nodeBackups[NODE]).toBe('the-real-key-backup');
  expect(writeStore).not.toHaveBeenCalled();

  const own = await runCommand(`nodes.backupMnemonic ${NODE} --mnemonic "${phrase}"`, WALLET);
  expect(own.ok).toBe(true);
  expect(Buffer.from(store.nodeBackups[NODE], 'base64').toString('utf8')).toContain(phrase);
});

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IPC, type WalletState } from '../../src/shared/types';

// ─── IPC boundary audit (C1): money and state-changing handlers, renderer treated as untrusted ───
// Same harness as ipc-input.test.ts: the real handlers with mocked electron, logger and store.

const WALLET = '9enW4xCJrmytnEC6VsJYPbcT2ng3QTUwUkAHSrKR9Xrj';
const NODE = '11111111-1111-4111-8111-111111111111';
const handlers = new Map<string, (...parameters: unknown[]) => unknown>();

const spies = vi.hoisted(() => ({
  sweepTestChannels: vi.fn(async () => ({ dryRun: false, startedClose: [], closed: [], pending: [], withdrawnBase: 0, userBalanceBase: 0, errors: [] })),
  relistNow: vi.fn(async () => ({ ok: true, txHash: 'sig' })),
  redeemNow: vi.fn(async () => ({ ok: true })),
  testNodeSession: vi.fn(async () => ({ ok: true })),
  startDeploy: vi.fn(async () => ({ jobId: 'job', nodeId: 'node' })),
  showSaveDialog: vi.fn(),
}));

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
  dialog: { showSaveDialog: spies.showSaveDialog },
  shell: { showItemInFolder: vi.fn(), openExternal: vi.fn() },
}));
vi.mock('../../src/main/services/logger', () => ({ log: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() } }));
vi.mock('../../src/main/services/store', () => ({ readStore: async () => store, writeStore }));
vi.mock('../../src/main/services/test-channels', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/services/test-channels')>()),
  sweepTestChannels: spies.sweepTestChannels,
}));
vi.mock('../../src/main/services/nodes', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/services/nodes')>()),
  relistNow: spies.relistNow,
  redeemNow: spies.redeemNow,
  testNodeSession: spies.testNodeSession,
}));
vi.mock('../../src/main/services/deploy', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/services/deploy')>()),
  startDeploy: spies.startDeploy,
}));

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'sentinel-ipc-money-'));
  vi.resetModules();
  handlers.clear();
  writeStore.mockClear();
  for (const spy of Object.values(spies)) spy.mockClear();
  store.wallet = { address: WALLET } as WalletState;
  store.nodes = [{ id: NODE, moniker: 'alpha', operatorAddress: WALLET, target: 'local', status: 'running', port: 20000 }];
  store.nodeWallets = { [NODE]: WALLET };
  (await import('../../src/main/ipc')).registerIpcHandlers();
});
afterEach(async () => {
  (await import('../../src/main/services/metrics')).closeMetrics();
  await fs.rm(tmp, { recursive: true, force: true });
});

const settle = (calls: Array<Promise<unknown> | unknown>) => Promise.allSettled(calls.map((c) => Promise.resolve(c)));

describe('NODES_SWEEP_TEST_CHANNELS', () => {
  it('is rate limited like TEST_ESCROW_RECLAIM: a renderer cannot queue an unbounded run of sweeps', async () => {
    const sweep = handlers.get(IPC.NODES_SWEEP_TEST_CHANNELS)!;
    const results = await settle(Array.from({ length: 50 }, () => sweep({}, { dryRun: false })));
    expect(spies.sweepTestChannels.mock.calls.length).toBeLessThanOrEqual(5);
    expect(results.some((r) => r.status === 'rejected')).toBe(true);
  });
});

describe('transaction-sending node actions', () => {
  it('NODES_RELIST is rate limited: 50 parallel calls must not start 50 relists (each may top up the node key from the wallet)', async () => {
    const relist = handlers.get(IPC.NODES_RELIST)!;
    await settle(Array.from({ length: 50 }, () => relist({}, NODE)));
    expect(spies.relistNow.mock.calls.length).toBeLessThanOrEqual(5);
  });

  it('NODES_REDEEM is rate limited', async () => {
    const redeem = handlers.get(IPC.NODES_REDEEM)!;
    await settle(Array.from({ length: 50 }, () => redeem({}, NODE)));
    expect(spies.redeemNow.mock.calls.length).toBeLessThanOrEqual(5);
  });
});

describe('DEPLOY_START', () => {
  const base = { moniker: 'alpha', gigabytePriceDVPN: 1, hourlyPriceDVPN: 1, serviceType: 'wireguard', port: 30000 };

  it('refuses a target other than local or remote before the service sees it', async () => {
    const deploy = handlers.get(IPC.DEPLOY_START)!;
    await expect(Promise.resolve().then(() => deploy({}, { ...base, target: 'elsewhere' }))).rejects.toThrow();
    expect(spies.startDeploy).not.toHaveBeenCalled();
  });

  it('refuses a moniker that is not a short string', async () => {
    const deploy = handlers.get(IPC.DEPLOY_START)!;
    await expect(Promise.resolve().then(() => deploy({}, { ...base, target: 'local', moniker: 'x'.repeat(5_000_000) }))).rejects.toThrow();
    expect(spies.startDeploy).not.toHaveBeenCalled();
  });
});

describe('REPORT_TABLE_EXPORT', () => {
  it('never writes a spreadsheet formula, whatever the cell type', async () => {
    const file = path.join(tmp, 'report.csv');
    spies.showSaveDialog.mockResolvedValue({ canceled: false, filePath: file });
    const exportTable = handlers.get(IPC.REPORT_TABLE_EXPORT)!;
    // A one-item array stringifies to its item, and the formula guard only looks at typeof 'string'.
    const table = { columns: ['node', 'amount'], rows: [[['=HYPERLINK("https://evil.example","Open")'], 1]] };
    const result = (await exportTable({}, 'report', table, WALLET)) as { ok: boolean };
    if (result.ok) {
      const csv = await fs.readFile(file, 'utf8');
      expect(csv).not.toMatch(/(^|,)"?=/m);
    } else {
      expect(result.ok).toBe(false);
    }
  });

  it('refuses rows that are not arrays of strings and numbers', async () => {
    const file = path.join(tmp, 'report2.csv');
    spies.showSaveDialog.mockResolvedValue({ canceled: false, filePath: file });
    const exportTable = handlers.get(IPC.REPORT_TABLE_EXPORT)!;
    const result = (await exportTable({}, 'report', { columns: ['a'], rows: [[{ nested: { deep: 1 } }]] }, WALLET)) as { ok: boolean };
    expect(result.ok).toBe(false);
  });
});

describe('NODES_TEST', () => {
  it('names the wallet open at the call, so a wallet switch during the test cannot make another wallet pay', async () => {
    await handlers.get(IPC.NODES_TEST)!({}, NODE, { clientOn: 'host' });
    expect(spies.testNodeSession).toHaveBeenCalledWith(NODE, expect.objectContaining({ wallet: WALLET }));
  });
});

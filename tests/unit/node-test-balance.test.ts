// ─── A node test with too little tDVPN for its escrow is refused plainly, before any client runs (rc8 chaos 50947100372) ───
// Lanes 0-2: three deploys locked the wallet's tDVPN in bonds, and every later Test node failed with the client daemon's
// raw "token-2022 error: InsufficientFunds ... run sentinel-dvpn wallet approve-delegate" text, which names a command the
// app's user never runs. The test now reads the wallet first and says what is missing; no Docker container is started.
import { beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ dvpnBase: 0n, lamports: 50_000_000, runs: 0, reads: [] as Array<{ address: string; maxAgeMs?: number }>, readFails: false }));

vi.mock('electron', () => ({
  app: { getPath: () => '.', getVersion: () => '0', isPackaged: false, on: () => undefined },
  safeStorage: { isEncryptionAvailable: () => false },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('../../src/main/services/logger', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('../../src/main/services/store', () => ({ readStore: async () => ({ wallet: { address: 'Bal1111111111111111111111111111111111111111' } }), writeStore: vi.fn() }));
vi.mock('../../src/main/services/events', () => ({ addEvent: async () => undefined }));
vi.mock('../../src/main/services/wallet', () => ({
  appKeypair: async () => ({ publicKey: { toBase58: () => 'Bal1111111111111111111111111111111111111111' } }),
  fetchBalances: async (address: string, age: { maxAgeMs?: number } = {}) => {
    h.reads.push({ address, maxAgeMs: age.maxAgeMs });
    if (h.readFails) throw new Error('no RPC server answered');
    return { sol: h.lamports / 1e9, lamports: h.lamports, dvpn: Number(h.dvpnBase) / 1e6, dvpnBase: h.dvpnBase, hasTokenAccount: true };
  },
}));
vi.mock('../../src/main/services/test-channels', () => ({ autoSweepTestChannels: async () => undefined, recordTestChannel: async () => undefined, walletChannelsTo: async () => new Set() }));
vi.mock('../../src/main/services/node-runtime', () => ({
  withRuntime: async () => {
    h.runs++;
    throw new Error('stop here: the client would run now');
  },
}));
vi.mock('../../src/main/services/node-manager', () => ({
  getNode: async (id: string) => ({ id, moniker: 'n', target: 'local', serviceType: 'wireguard', port: 20000, protocols: ['wireguard'] }),
  chainNode: async () => ({ status: 1, address: 'NodePda', uri: 'https://34.1.2.3:20000', revenue: 0, protocols: 1 }),
  getSSH: () => undefined,
  redeemNow: async () => undefined,
  nodeAnswersOnHost: async () => true,
  nodePorts: () => [20000],
  withHostRuntime: async () => {
    h.runs++;
    throw new Error('stop here: the client would run now');
  },
}));

const { testNode } = await import('../../src/main/services/node-test');
const ID = '0b7c1d2e-3f40-4a5b-8c6d-7e8f9a0b1c2d';

beforeEach(() => {
  h.dvpnBase = 0n;
  h.lamports = 50_000_000;
  h.runs = 0;
  h.reads = [];
  h.readFails = false;
});

it('refuses with the amounts when the wallet holds less tDVPN than the escrow, and runs no client', async () => {
  h.dvpnBase = 974n; // what lane 0 had left: 0.000974 tDVPN
  const r = await testNode(ID);
  expect(r.ok).toBe(false);
  expect(r.error).toMatch(/needs 0\.2 tDVPN/);
  expect(r.error).toMatch(/0\.000974 tDVPN/);
  expect(r.error).not.toMatch(/approve-delegate|token-2022|InsufficientFunds/);
  expect(h.runs).toBe(0);
});

it('reads the paying wallet with no cached age (fetchBalances defaults to fresh: a money decision)', async () => {
  h.dvpnBase = 0n;
  await testNode(ID);
  expect(h.reads).toEqual([{ address: 'Bal1111111111111111111111111111111111111111', maxAgeMs: undefined }]);
});

it('refuses with too little SOL for the channel rent and fees', async () => {
  h.dvpnBase = 5_000_000n;
  h.lamports = 1_000;
  const r = await testNode(ID);
  expect(r.error).toMatch(/SOL/);
  expect(h.runs).toBe(0);
});

it('goes on to the client when the wallet can pay the escrow', async () => {
  h.dvpnBase = 200_000n;
  const r = await testNode(ID);
  expect(r.error).toMatch(/stop here: the client would run now/);
  expect(h.runs).toBe(1);
});

it('goes on to the client when the balance cannot be read (the client says why if it cannot pay)', async () => {
  h.readFails = true;
  const r = await testNode(ID);
  expect(r.error).toMatch(/stop here: the client would run now/);
  expect(h.runs).toBe(1);
});

// ─── The node test pays from the wallet it was started for (worker B finding, fixed 2026-12-16) ───
// appKeypair() was called with no expected wallet: a wallet switch during the test made the new wallet pay a channel
// on the old wallet's node.
import { beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ asked: [] as Array<string | undefined>, wallet: 'WalletA111111111111111111111111111111111111' }));

vi.mock('electron', () => ({
  app: { getPath: () => '.', getVersion: () => '0', isPackaged: false, on: () => undefined },
  safeStorage: { isEncryptionAvailable: () => false },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('../../src/main/services/logger', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('../../src/main/services/store', () => ({ readStore: async () => ({ wallet: { address: h.wallet } }), writeStore: vi.fn() }));
vi.mock('../../src/main/services/events', () => ({ addEvent: async () => undefined }));
vi.mock('../../src/main/services/wallet', () => ({
  appKeypair: async (expected?: string) => {
    h.asked.push(expected);
    throw new Error('stop here: nothing is paid in this test');
  },
}));
vi.mock('../../src/main/services/test-channels', () => ({ autoSweepTestChannels: async () => undefined, recordTestChannel: async () => undefined, walletChannelsTo: async () => new Set() }));
vi.mock('../../src/main/services/node-manager', () => ({
  getNode: async (id: string) => ({ id, moniker: 'n', target: 'local', serviceType: 'wireguard', port: 20000, protocols: ['wireguard'] }),
  chainNode: async () => ({ status: 1, address: 'NodePda', uri: 'https://34.1.2.3:20000', revenue: 0, protocols: 1 }),
  getSSH: () => undefined,
  redeemNow: async () => undefined,
  nodeAnswersOnHost: async () => true,
  nodePorts: () => [20000],
}));

const { testNode } = await import('../../src/main/services/node-test');

beforeEach(() => {
  h.asked = [];
  h.wallet = 'WalletA111111111111111111111111111111111111';
});

it('asks for the wallet that was open when the test began', async () => {
  const run = testNode('0b7c1d2e-3f40-4a5b-8c6d-7e8f9a0b1c2d');
  h.wallet = 'WalletB111111111111111111111111111111111111'; // switched while the test runs
  await run;
  expect(h.asked).toEqual(['WalletA111111111111111111111111111111111111']);
});

it('asks for the wallet the window or the command line named', async () => {
  await testNode('0b7c1d2e-3f40-4a5b-8c6d-7e8f9a0b1c2d', { wallet: 'WalletC111111111111111111111111111111111111' });
  expect(h.asked).toEqual(['WalletC111111111111111111111111111111111111']);
});

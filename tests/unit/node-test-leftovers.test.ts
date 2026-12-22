// ─── A node test leaves nothing of its client in the node folder (mac lane 11, run 50861661364) ───
// When the client container never ran its EXIT trap (Docker error), the finally block removed the keys but left
// test-client-*/ctl/config.toml, which holds the RPC URL with its key, in the node's home for good.
import { expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ files: new Set<string>() }));

vi.mock('electron', () => ({
  app: { getPath: () => '.', getVersion: () => '0', isPackaged: false, on: () => undefined },
  safeStorage: { isEncryptionAvailable: () => false },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('../../src/main/services/logger', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('../../src/main/services/store', () => ({ readStore: async () => ({ wallet: { address: 'WalletA111111111111111111111111111111111111' } }), writeStore: vi.fn() }));
vi.mock('../../src/main/services/events', () => ({ addEvent: async () => undefined }));
vi.mock('../../src/main/services/wallet', async () => {
  const { Keypair } = await import('@solana/web3.js');
  return {
    appKeypair: async () => Keypair.generate(),
    // Enough to pay the escrow: the test is about the client's files.
    fetchBalances: async () => ({ sol: 1, lamports: 1_000_000_000, dvpn: 5, dvpnBase: 5_000_000n, hasTokenAccount: true }),
  };
});
vi.mock('../../src/main/services/solana-client', () => ({ pickRPC: async () => 'https://devnet.example/?api-key=SECRET' }));
vi.mock('../../src/main/services/cli-probe', () => ({ cliLayoutOf: async () => 'current' }));
vi.mock('../../src/main/services/test-channels', () => ({ autoSweepTestChannels: async () => undefined, recordTestChannel: async () => undefined, walletChannelsTo: async () => new Set() }));
vi.mock('../../src/main/services/node-manager', () => ({
  getNode: async (id: string) => ({ id, moniker: 'n', target: 'local', serviceType: 'wireguard', port: 20000, protocols: ['wireguard'] }),
  chainNode: async () => ({ status: 1, address: 'NodePda', uri: 'https://34.1.2.3:20000', revenue: 0, protocols: 1 }),
  getSSH: () => undefined,
  redeemNow: async () => undefined,
  nodeAnswersOnHost: async () => true,
  nodePorts: () => [20000],
}));
vi.mock('../../src/main/services/node-runtime', () => ({
  withRuntime: async (_node: unknown, _ssh: unknown, fn: (rt: unknown) => Promise<unknown>) =>
    fn({
      kind: 'local',
      label: 'this machine',
      writeFile: async (rel: string) => void h.files.add(rel),
      removeFile: async (rel: string) => void h.files.delete(rel),
      containerIp: async () => '172.17.0.2',
      runOnce: async () => {
        throw new Error('docker: container could not start');
      },
    }),
}));

const { testNode } = await import('../../src/main/services/node-test');

it('removes every file it wrote for the client when the client container never ran', async () => {
  const r = await testNode('0b7c1d2e-3f40-4a5b-8c6d-7e8f9a0b1c2d');
  expect(r.ok).toBe(false);
  expect(r.error).toMatch(/could not start/);
  expect([...h.files]).toEqual([]);
});

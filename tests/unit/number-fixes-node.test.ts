import { PublicKey } from '@solana/web3.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppEvent } from '../../src/shared/types';

// Figures that were wrong on 2026-12-14: what a sweep says it sent, the price of a lease, and the time of a check.
// The real node manager runs; chain, wallet, ledgers and container are stand-ins.

const KEY = '42tTD4uQeZ1PAeq4bUCCfPUzsZFRWnW4knCbyp9F1gBh';
const APP = 'FS4xGCdswkAUsy3fXXkjo315HQqa2shMDTzGstQ7yw8S';
const ID = '00000000-0000-4000-8000-000000000001';
const s = vi.hoisted(() => ({
  store: { wallet: { address: '' }, nodes: [] as unknown[], nodeWallets: {} as Record<string, string>, nodeBackups: {} as Record<string, string>, logs: {}, events: [] as unknown[] },
  lamports: 0,
  fee: 5000,
  sent: [] as string[],
  positions: [] as unknown[],
}));

vi.mock('electron', () => ({ app: { getPath: () => '/tmp/snm-fixes', isPackaged: true }, BrowserWindow: { getAllWindows: () => [] }, safeStorage: { isEncryptionAvailable: () => true } }));
vi.mock('../../src/main/services/logger', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('../../src/main/services/store', () => ({ readStore: async () => s.store, writeStore: async () => undefined, updateStore: async (fn: (x: unknown) => unknown) => fn(s.store) }));
vi.mock('../../src/main/services/settings', () => ({ getSettings: async () => ({ priorityFeeMicroLamports: 0, nodeRefreshIntervalSec: 60 }) }));
vi.mock('../../src/main/services/node-backup', () => ({ keypairFromBackup: () => ({ publicKey: new PublicKey(KEY), secretKey: new Uint8Array(64) }) }));
vi.mock('../../src/main/services/payments', () => ({ checkPayments: () => undefined, resumePayments: async () => undefined }));
vi.mock('../../src/main/services/wallet', async (original) => ({
  ...(await original<object>()),
  fetchBalances: async () => ({ sol: s.lamports / 1e9, lamports: s.lamports, dvpn: 0, dvpnBase: 0n, hasTokenAccount: false }),
  refreshWalletBalance: async () => undefined,
  appKeypair: async () => ({ publicKey: new PublicKey(APP) }),
}));
vi.mock('../../src/main/services/solana-client', async (original) => ({
  ...(await original<object>()),
  connection: async () => ({
    getLatestBlockhash: async () => ({ blockhash: APP, lastValidBlockHeight: 1 }),
    getFeeForMessage: async () => ({ value: s.fee }),
  }),
  sendTx: async (ixs: Array<{ data: Buffer }>, _payer: unknown, _signers: unknown, label: string) => {
    // A system transfer is a 4-byte tag and the lamports.
    s.sent.push(`${label}: ${ixs[0]!.data.readBigUInt64LE(4)}`);
    return { signature: 'sig', slot: 1, feeLamports: s.fee };
  },
}));
vi.mock('../../src/main/services/chain-read', async (original) => ({
  ...(await original<object>()),
  readLease: async () => undefined,
  readProgramParams: async () => ({ feeBps: 200, nodeListingTtlSeconds: 86_400 }),
  readNodeAccount: async () => ({ slot: 1, readAt: Date.now(), node: null }),
}));
vi.mock('../../src/main/services/usage', async (original) => ({
  ...(await original<object>()),
  readSessions: async () => [],
  noteSessionsRead: () => undefined,
  recordLeases: () => undefined,
  recordUsers: () => undefined,
  connectedUsers: () => undefined,
  settleLeaseEnds: async () => undefined,
}));
vi.mock('../../src/main/services/node-runtime', async (original) => ({
  ...(await original<object>()),
  openRuntime: async () => ({
    kind: 'local', label: 'x', imageTag: 'x', logs: async () => [], isRunning: async () => true, startedAtMs: async () => Date.now() - 60_000, close: async () => undefined, dispose: async () => undefined,
  }),
}));
vi.mock('../../src/main/services/dvpnctl', async (original) => ({ ...(await original<object>()), daemonPositions: async () => s.positions }));

const { liveStatus, sweepNodeKey } = await import('../../src/main/services/node-manager');

beforeEach(() => {
  s.store.nodeWallets[ID] = APP;
  s.store.wallet.address = APP;
  s.store.nodes = [{ id: ID, moniker: 'a', target: 'local', status: 'online', operatorAddress: KEY, nodePda: KEY, registeredOnChain: true, balanceDVPN: 0, balanceSOL: 0, createdAt: new Date().toISOString() }];
  s.store.nodeBackups = { [ID]: 'sealed' };
  s.store.events = [];
  Object.assign(s, { lamports: 0, fee: 5000, sent: [], positions: [] });
});

describe('the entry of a sweep names the SOL that was sent', () => {
  const entry = () => (s.store.events as AppEvent[]).find((e) => e.kind === 'funds-swept')?.subtitle;
  it.each([
    ['after the base fee', 50_000_000, 5000, ['sweep SOL: 49995000'], '0 tDVPN, 0.049995 SOL'],
    ['after a priority fee', 50_000_000, 25_000, ['sweep SOL: 49975000'], '0 tDVPN, 0.049975 SOL'],
    ['nothing when the rest does not pay the fee', 4000, 5000, [], '0 tDVPN, 0 SOL'],
  ])('%s', async (_what, lamports, fee, sent, text) => {
    Object.assign(s, { lamports, fee });
    await sweepNodeKey(ID);
    expect(s.sent).toEqual(sent);
    expect(entry()).toBe(text);
  });
});

describe('the status of a node', () => {
  it('gives what is left of the deposit as the price of a lease', async () => {
    s.positions = [{ kind: 'lease', address: 'lease-1', provider: 'p', escrow: 2_928_000, redeemed: 91_551, openedAt: 1_797_200_763 }];
    const { linkedPlans } = await liveStatus(ID);
    expect(linkedPlans).toHaveLength(1);
    expect(linkedPlans[0]).toMatchObject({ id: 'lease-1', price: 2.836449, escrowDVPN: 2.928, redeemedDVPN: 0.091551 });
  });
  it('carries the time of the check, so an old one shows its age', async () => {
    const before = Date.now();
    const { checkedAt } = await liveStatus(ID);
    expect(checkedAt).toBeGreaterThanOrEqual(before);
    expect(checkedAt).toBeLessThanOrEqual(Date.now());
  });
});

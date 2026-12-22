import { PublicKey } from '@solana/web3.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeployedNode } from '../../src/shared/types';

// "Clear stuck" never deletes the key of a node whose bond is on chain, whatever the record says (W21, devnet,
// 2026-12-13: 1 tDVPN lost after the app was killed during open_node). The real code runs; chain and wallet are stand-ins.

const KEY = '42tTD4uQeZ1PAeq4bUCCfPUzsZFRWnW4knCbyp9F1gBh';
const APP = 'FS4xGCdswkAUsy3fXXkjo315HQqa2shMDTzGstQ7yw8S';
const ID = '00000000-0000-4000-8000-000000000001';
const s = vi.hoisted(() => ({
  store: { wallet: { address: '' }, nodes: [] as unknown[], nodeWallets: {} as Record<string, string>, nodeBackups: {} as Record<string, string>, logs: {}, events: [] as unknown[] },
  /** Answers of the node account read, in order; the last one stays. */
  chain: [] as Array<'exists' | 'missing' | 'unknown'>,
  held: { dvpnBase: 0n, lamports: 0 },
  /** What the removal did, in order. */
  steps: [] as string[],
  tokenAccount: false,
}));

vi.mock('electron', () => ({ app: { getPath: () => '/tmp/snm-stuck', isPackaged: true }, BrowserWindow: { getAllWindows: () => [] }, safeStorage: { isEncryptionAvailable: () => true } }));
vi.mock('../../src/main/services/logger', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('../../src/main/services/docker', async (original) => ({
  ...(await original<object>()),
  localCtlImageTag: async () => 'fixture-image',
}));
vi.mock('../../src/main/services/store', () => ({ readStore: async () => s.store, writeStore: async () => undefined, updateStore: async (fn: (x: unknown) => unknown) => fn(s.store) }));
vi.mock('../../src/main/services/account-cache', async (original) => ({
  ...(await original<object>()),
  readAccount: async () => {
    const a = s.chain.length > 1 ? s.chain.shift() : s.chain[0];
    if (a === 'unknown') throw new Error('no RPC answered');
    return { info: a === 'exists' ? { lamports: 2_074_080 } : null };
  },
}));
vi.mock('../../src/main/services/node-backup', () => ({ keypairFromBackup: () => ({ publicKey: new PublicKey(KEY), secretKey: new Uint8Array(64) }) }));
vi.mock('../../src/main/services/wallet', async (original) => ({
  ...(await original<object>()),
  fetchBalances: async () => ({ sol: 0, dvpn: 0, ...s.held, hasTokenAccount: s.tokenAccount || s.held.dvpnBase > 0n }),
  refreshWalletBalance: async () => undefined,
  appKeypair: async () => ({ publicKey: new PublicKey(APP) }),
}));
vi.mock('../../src/main/services/solana-client', async (original) => ({
  ...(await original<object>()),
  sendTx: async (_ixs: unknown, _payer: unknown, _signers: unknown, label: string) => {
    s.steps.push(label);
    s.tokenAccount = true;
    return { signature: 'sig', slot: 1, feeLamports: 5000 };
  },
}));
vi.mock('../../src/main/services/node-runtime', async (original) => ({
  ...(await original<object>()),
  openRuntime: async () => ({ kind: 'local', label: 'x', imageTag: 'x', close: async () => undefined, dispose: async () => undefined, fileExists: async () => true, readFile: async () => '', writeFile: async () => undefined, removeFile: async () => undefined, prepare: async () => undefined }),
}));
vi.mock('../../src/main/services/dvpnctl', async (original) => ({
  ...(await original<object>()),
  showNode: async () => ({ status: 2, revenue: 0 }),
  programParams: async () => ({ unbondingSeconds: 3600, vault: KEY, feeBps: 0 }),
  closeNode: async () => void s.steps.push(s.tokenAccount ? 'close' : 'close without token account'),
  showUnbonding: async () => ({ address: KEY, closedAt: Math.floor(Date.now() / 1000), amount: 1_000_000 }),
}));

const { advanceRemoval, reapStuckNow } = await import('../../src/main/services/node-manager');
const left = () => s.store.nodes as DeployedNode[];

beforeEach(() => {
  s.store.wallet.address = APP;
  s.store.nodeWallets[ID] = APP;
  s.store.nodes = [{ id: ID, moniker: 'a', target: 'local', status: 'loading', operatorAddress: KEY, nodePda: KEY, chainNodeId: 'ab', registeredOnChain: false, removalStage: undefined } as Partial<DeployedNode>];
  s.store.nodeBackups = { [ID]: 'sealed' };
  s.held = { dvpnBase: 0n, lamports: 0 };
  s.steps = [];
  s.store.events = [];
  s.tokenAccount = false;
});

describe('Clear stuck', () => {
  it('removes a node that is on chain the normal way and keeps its key', async () => {
    s.chain = ['exists'];
    await reapStuckNow();
    expect(left()).toHaveLength(1);
    expect(left()[0].registeredOnChain).toBe(true);
    expect(left()[0].removalStage).toBeTruthy();
    expect(s.store.nodeBackups[ID]).toBe('sealed');
  });

  it('keeps everything while the chain cannot be read', async () => {
    s.chain = ['unknown'];
    expect(await reapStuckNow()).toBe(0);
    expect(left()).toHaveLength(1);
    expect(left()[0].removalStage).toBeUndefined();
    expect(s.store.nodeBackups[ID]).toBe('sealed');
  });

  it('keeps the key when the node appears on chain only after the first look', async () => {
    s.chain = ['missing', 'missing', 'exists'];
    await reapStuckNow();
    expect(left()).toHaveLength(1);
    expect(left()[0].removalStage).toBeTruthy();
    expect(s.store.nodeBackups[ID]).toBe('sealed');
  });

  it('still drops a node that never reached the chain', async () => {
    s.chain = ['missing'];
    expect(await reapStuckNow()).toBe(1);
    expect(left()).toHaveLength(0);
  });
});

// An earlier version swept the key and closed its token account, then the close failed for want of it (W22).
it('creates the key\'s token account again before it closes the node', async () => {
  s.chain = ['exists'];
  s.held = { dvpnBase: 0n, lamports: 10_000_000 };
  Object.assign(left()[0], { removalStage: 'close', registeredOnChain: true });
  await advanceRemoval(ID);
  expect(s.steps.slice(0, 2)).toEqual(['node token account', 'close']);
  expect(s.store.events.map((e) => (e as { title: string }).title)).toContain('Fee top-up for a');
});

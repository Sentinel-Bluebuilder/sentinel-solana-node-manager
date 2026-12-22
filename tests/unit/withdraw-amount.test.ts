import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppEvent, DeployedNode } from '../../src/shared/types';

// What a withdrawal reports is what was sent, and only money that reached the app wallet is entered as received.
// The real withdrawFromNode runs; chain, wallet and ledger are stand-ins.

const s = vi.hoisted(() => ({
  store: { wallet: { address: 'FS4xGCdswkAUsy3fXXkjo315HQqa2shMDTzGstQ7yw8S' }, nodes: [] as unknown[], nodeBackups: { '00000000-0000-4000-8000-000000000001': 'sealed' }, logs: {}, events: [] },
  held: 0,
  revenue: 0,
  entry: undefined as undefined | Partial<AppEvent>,
  payouts: [] as Array<{ amountDVPN: number }>,
}));
const KEY = '42tTD4uQeZ1PAeq4bUCCfPUzsZFRWnW4knCbyp9F1gBh';
const OTHER = '9n55vesUGh1xzmZH3cEEtou8aNwDVz64KSQH9GqaYpCw';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp/snm-withdraw', isPackaged: true }, BrowserWindow: { getAllWindows: () => [] }, safeStorage: { isEncryptionAvailable: () => true } }));
vi.mock('../../src/main/services/logger', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('../../src/main/services/store', () => ({ readStore: async () => s.store, writeStore: async () => undefined, updateStore: async (fn: (x: unknown) => unknown) => fn(s.store) }));
vi.mock('../../src/main/services/node-backup', () => ({ keypairFromBackup: () => ({ publicKey: { toBase58: () => KEY } }) }));
vi.mock('../../src/main/services/chain-read', async (original) => ({ ...(await original<object>()), readNodeAccount: async () => ({ node: { revenue: s.revenue }, slot: 1, readAt: 1 }) }));
vi.mock('../../src/main/services/program-tx', () => ({
  withdrawRevenueDirect: async () => {
    s.held += s.revenue / 1e6;
    s.revenue = 0;
    return 'sig1';
  },
}));
vi.mock('../../src/main/services/earnings', () => ({
  recordReading: () => undefined, recordWithdrawal: () => undefined, unpaidEarned: () => 1000, recordPayout: (p: { amountDVPN: number }) => void s.payouts.push(p),
}));
vi.mock('../../src/main/services/wallet', async (original) => ({
  ...(await original<object>()),
  appKeypair: async () => ({ publicKey: { toBase58: () => s.store.wallet.address } }),
  fetchBalances: async () => ({ sol: 1, lamports: 1e9, dvpn: s.held, dvpnBase: BigInt(Math.round(s.held * 1e6)), hasTokenAccount: true }),
  sendFrom: async (_kp: unknown, _to: string, _amount: number, _sol: number, _memo: string, entry: Partial<AppEvent>) => {
    s.entry = entry;
    return { ok: true, txHash: 'sig2' };
  },
}));

const { leaseLink, withdrawFromNode } = await import('../../src/main/services/node-manager');
const ID = '00000000-0000-4000-8000-000000000001';

beforeEach(() => {
  s.store.nodes = [{ id: ID, moniker: 'a', target: 'local', operatorAddress: KEY, nodePda: KEY, balanceDVPN: 0, balanceSOL: 1, registeredOnChain: true } as Partial<DeployedNode>];
  Object.assign(s, { held: 0, revenue: 0, entry: undefined, payouts: [] });
});

describe('withdrawFromNode', () => {
  it('returns what was sent, which can be more than the screen showed', async () => {
    Object.assign(s, { held: 0.5, revenue: 2_345_678 });
    const r = await withdrawFromNode(ID, '');
    expect(r).toMatchObject({ ok: true, txHash: 'sig2' });
    expect(r.amountDVPN).toBeCloseTo(2.845678, 9);
    expect(s.entry?.amountDVPN).toBeCloseTo(2.845678, 9);
    expect(s.payouts).toHaveLength(1);
  });

  it('returns the smaller amount when the node holds less than was asked for', async () => {
    s.revenue = 1_000_000;
    expect((await withdrawFromNode(ID, '', 5)).amountDVPN).toBe(1);
  });

  it('works in whole base units: the amount reported is the amount sent, and less than one unit is refused', async () => {
    s.revenue = 5_000_000;
    expect((await withdrawFromNode(ID, '', 1.2345678)).amountDVPN).toBe(1.234568);
    expect(s.payouts[0].amountDVPN).toBe(1.234568);
    for (const tiny of [0.0000001, 0, -1, Number.NaN]) {
      s.entry = undefined;
      expect((await withdrawFromNode(ID, '', tiny)).ok, `${tiny}`).toBe(false);
      expect(s.entry).toBeUndefined();
    }
  });

  it('names no amount when nothing was sent', async () => {
    const r = await withdrawFromNode(ID, '');
    expect(r.ok).toBe(false);
    expect(r.amountDVPN).toBeUndefined();
  });

  it('enters nothing as received when the money went to another address', async () => {
    s.revenue = 1_500_000;
    const r = await withdrawFromNode(ID, OTHER, 1.5);
    expect(r).toMatchObject({ ok: true, amountDVPN: 1.5 });
    expect(s.entry?.amountDVPN).toBe(0);
    expect(s.entry?.subtitle).toContain('1.5 tDVPN');
    expect(s.payouts[0].amountDVPN).toBe(1.5);
  });
});

describe('withdrawFromNode while the bond sits on the node key', () => {
  it('sends nothing during a removal: the returned bond would leave as earnings', async () => {
    Object.assign(s, { held: 1.25 }); // bond 1 + earnings 0.25, back on the key before the sweep
    (s.store.nodes[0] as Partial<DeployedNode>).removalStage = 'sweep';
    const r = await withdrawFromNode(ID, OTHER);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/being removed/);
    expect(s.entry).toBeUndefined();
    expect(s.payouts).toHaveLength(0);
  });

  it('sends nothing while the node is being deployed: the bond waits on the key for open_node', async () => {
    Object.assign(s, { held: 1 });
    const { markDeploying } = await import('../../src/main/services/node-manager');
    markDeploying(ID, true);
    try {
      const r = await withdrawFromNode(ID, OTHER);
      expect(r.ok).toBe(false);
      expect(r.error).toMatch(/still being deployed/);
      expect(s.entry).toBeUndefined();
    } finally {
      markDeploying(ID, false);
    }
  });
});

describe('leaseLink', () => {
  it('gives what is left of the deposit as the price, with the deposit and the collected part beside it', () => {
    const lease = { address: 'lease', provider: 'p', node: KEY, escrow: 2_928_000, redeemed: 91_551, openedAt: 1_797_200_763 };
    expect(leaseLink(lease)).toMatchObject({ price: 2.836449, escrowDVPN: 2.928, redeemedDVPN: 0.091551 });
    // A tool that does not say what was collected: the deposit, and nothing made up.
    expect(leaseLink({ ...lease, redeemed: undefined })).toMatchObject({ price: 2.928, redeemedDVPN: undefined });
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PublicKey } from '@solana/web3.js';
import { getAssociatedTokenAddressSync, TOKEN_2022_PROGRAM_ID } from '@solana/spl-token';
import { createRequire } from 'node:module';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import type { ParsedTransactionWithMeta } from '@solana/web3.js';

// Earnings a recovered node withdrew before this computer knew it: read from the key's history (past-withdrawals.ts),
// filed in the ledger (earnings.ts recordPastMoves). The ledger part needs better-sqlite3 for this runtime.

function sqliteLoads(): boolean {
  try {
    const Database = createRequire(import.meta.url)('better-sqlite3');
    new Database(':memory:').close();
    return true;
  } catch (err) {
    console.warn(`[past-withdrawals.test] ledger part SKIPPED: better-sqlite3 cannot load here (${(err as Error).message.split('\n')[0]})`);
    return false;
  }
}
const describeLedger = sqliteLoads() ? describe : describe.skip;

vi.mock('electron', () => ({
  app: {
    getPath: () => {
      const dir = process.env['SENTINEL_TEST_USERDATA'];
      if (!dir) throw new Error('SENTINEL_TEST_USERDATA not set');
      return dir;
    },
  },
  safeStorage: { isEncryptionAvailable: () => false },
}));
const store = { nodes: [] as unknown[], events: [] as unknown[] };
vi.mock('../../src/main/services/store', () => ({ readStore: async () => store }));
vi.mock('../../src/main/services/chain-read', () => ({ readProgramParams: async () => ({ feeBps: 200 }) }));
// The chain, counted: the history of the node key and each of its transactions.
const chainFake = {
  sigs: [] as Array<{ signature: string; blockTime: number; err: null }>,
  /** History of one address, where it differs from `sigs`. */
  sigsOf: new Map<string, Array<{ signature: string; blockTime: number; err: null }>>(),
  txs: new Map<string, ParsedTransactionWithMeta | null>(),
  txCalls: 0,
  sigCalls: 0,
  /** Signatures whose read throws (refused, timed out) instead of answering. */
  failing: new Set<string>(),
};
vi.mock('../../src/main/services/solana-client', () => ({
  RPC_QUERY_TIMEOUT_MS: 1000,
  withRpcTimeout: (fn: () => Promise<unknown>) => fn(),
  withRetry: (fn: () => Promise<unknown>) => fn(),
  connection: async () => ({
    getSignaturesForAddress: async (key: { toBase58(): string }) => {
      chainFake.sigCalls++;
      return chainFake.sigsOf.get(key.toBase58()) ?? chainFake.sigs;
    },
    getTokenAccountsByOwner: async () => ({ value: [] }),
    getParsedTransaction: async (sig: string) => {
      chainFake.txCalls++;
      if (chainFake.failing.has(sig)) throw new Error('429 Too Many Requests');
      return chainFake.txs.get(sig) ?? null;
    },
  }),
}));

const PROGRAM = 'J52dyXW3a6mkatvrQct3fo6dA9vqUtcsdBt5gGqrTBXs';
const MINT = 'Hen2LVP6KooGaXEvdSyCHWghsEY4gLLn7wix8z6zHFSa';
const KEY = 'NodeKey1111111111111111111111111111111111111';
const VAULT = 'Vau1t11111111111111111111111111111111111111';
const WALLET = 'Wa11et1111111111111111111111111111111111111';
const T = 1_790_000_000; // seconds

type Bal = [index: number, owner: string, amount: number];
function tx(opts: { pre: Bal[]; post: Bal[]; logs?: string[]; err?: unknown; time?: number; mint?: string }): ParsedTransactionWithMeta {
  const b = ([accountIndex, owner, amount]: Bal) => ({ accountIndex, owner, mint: opts.mint ?? MINT, uiTokenAmount: { amount: String(amount), decimals: 6, uiAmount: amount / 1e6 } });
  return {
    blockTime: opts.time ?? T,
    slot: 1,
    transaction: { signatures: ['s'], message: { accountKeys: [], instructions: [], recentBlockhash: '' } },
    meta: { err: opts.err ?? null, fee: 5000, preBalances: [], postBalances: [], preTokenBalances: opts.pre.map(b), postTokenBalances: opts.post.map(b), logMessages: opts.logs ?? [] },
  } as unknown as ParsedTransactionWithMeta;
}
const PROGRAM_LOGS = (name: string) => [`Program ${PROGRAM} invoke [1]`, `Program log: Instruction: ${name}`, `Program ${PROGRAM} success`];

describe('reading a node key transaction', () => {
  it('a withdrawal of revenue to the key is earned, nothing paid', async () => {
    const { movesOfTx } = await import('../../src/main/services/past-withdrawals');
    const moves = movesOfTx(tx({ pre: [[1, VAULT, 900_000], [2, KEY, 0]], post: [[1, VAULT, 0], [2, KEY, 900_000]], logs: PROGRAM_LOGS('WithdrawNodeRevenue') }), KEY, 'w1');
    expect(moves).toEqual([{ sig: 'w1', at: T * 1000, kind: 'earned', base: 900_000 }]);
  });

  it('sending from the key to the wallet is a payout to that wallet', async () => {
    const { movesOfTx } = await import('../../src/main/services/past-withdrawals');
    const moves = movesOfTx(tx({ pre: [[1, KEY, 900_000], [2, WALLET, 5]], post: [[1, KEY, 0], [2, WALLET, 900_005]] }), KEY, 'p1');
    expect(moves).toEqual([{ sig: 'p1', at: T * 1000, kind: 'paid', base: 900_000, destination: WALLET }]);
  });

  it('a withdrawal straight to the wallet in one transaction is both', async () => {
    const { movesOfTx } = await import('../../src/main/services/past-withdrawals');
    const moves = movesOfTx(tx({ pre: [[1, VAULT, 400_000]], post: [[1, VAULT, 0], [3, WALLET, 400_000]], logs: PROGRAM_LOGS('WithdrawNodeRevenue') }), KEY, 'b1');
    expect(moves.map((m) => [m.kind, m.base, m.destination])).toEqual([['earned', 400_000, undefined], ['paid', 400_000, WALLET]]);
  });

  it('the bond, funding, other tokens and failed transactions are not earnings', async () => {
    const { movesOfTx } = await import('../../src/main/services/past-withdrawals');
    // Bond into the program.
    expect(movesOfTx(tx({ pre: [[1, KEY, 1_000_000]], post: [[1, KEY, 0], [2, VAULT, 1_000_000]], logs: PROGRAM_LOGS('RegisterNode') }), KEY, 'x')).toEqual([]);
    // The wallet funds the key.
    expect(movesOfTx(tx({ pre: [[1, WALLET, 2_000_000]], post: [[1, WALLET, 1_000_000], [2, KEY, 1_000_000]] }), KEY, 'x')).toEqual([]);
    // Another token.
    expect(movesOfTx(tx({ pre: [[1, KEY, 9]], post: [[1, KEY, 0], [2, WALLET, 9]], mint: 'Other111111111111111111111111111111111111111' }), KEY, 'x')).toEqual([]);
    // Failed.
    expect(movesOfTx(tx({ pre: [[1, KEY, 9]], post: [[1, KEY, 0], [2, WALLET, 9]], err: { InstructionError: [0, 'Custom'] } }), KEY, 'x')).toEqual([]);
  });
});

let tmp: string;
beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'sentinel-past-'));
  process.env['SENTINEL_TEST_USERDATA'] = tmp;
  store.nodes = [];
  store.events = [];
  vi.resetModules();
});
afterEach(async () => {
  const { closeMetrics } = await import('../../src/main/services/metrics');
  closeMetrics();
  await fs.rm(tmp, { recursive: true, force: true });
  delete process.env['SENTINEL_TEST_USERDATA'];
});

const node = { id: '33333333-3333-4333-8333-333333333333', moniker: 'back-1', name: 'back-1', country: 'de', target: 'remote' as const, host: '203.0.113.20' };
const DAY = 86_400_000;
const NOW = new Date(2026, 11, 15, 12, 0).getTime();

describeLedger('filing the earlier history', () => {
  const history = [
    { sig: 'w1', at: NOW - 20 * DAY, kind: 'earned' as const, base: 2_000_000 },
    { sig: 'p1', at: NOW - 20 * DAY + 60_000, kind: 'paid' as const, base: 2_000_000, destination: WALLET },
    { sig: 'w2', at: NOW - 5 * DAY, kind: 'earned' as const, base: 500_000 },
    // Beyond what was earned: funding that came back is not a payout of earnings.
    { sig: 'p2', at: NOW - 5 * DAY + 60_000, kind: 'paid' as const, base: 1_500_000, destination: WALLET },
    // After the first reading here: the app's own records cover it.
    { sig: 'w3', at: NOW + 60_000, kind: 'earned' as const, base: 9_000_000 },
  ];

  it('adds the earned and the payouts from before the first reading, once', async () => {
    const e = await import('../../src/main/services/earnings');
    e.recordReading(node, NOW, 300_000);
    expect(e.pastNotRead([node.id]).map((n) => n.id)).toEqual([node.id]);

    expect(e.recordPastMoves(node.id, history, true)).toBe(4);
    expect(e.lifetimeEarned(node.id)).toBe(2_800_000);
    const paid = e.payoutList('all', NOW, node.id);
    expect(paid.map((p) => [p.txHash, p.amount])).toEqual(expect.arrayContaining([['p1', 2], ['p2', 0.5]]));
    expect(paid).toHaveLength(2);
    expect(e.unpaidEarned(node.id)).toBeCloseTo(0.3);
    // The months the withdrawals were made in.
    const months = e.earningsMonths(node.id);
    expect(months.reduce((a, m) => a + m.earned, 0)).toBeCloseTo(2.8);
    expect(months.reduce((a, m) => a + m.paid, 0)).toBeCloseTo(2.5);

    // Filed again (a second look, or another start): nothing changes.
    expect(e.recordPastMoves(node.id, history, true)).toBe(0);
    expect(e.lifetimeEarned(node.id)).toBe(2_800_000);
    expect(e.payoutList('all', NOW, node.id)).toHaveLength(2);
    expect(e.pastNotRead([node.id])).toEqual([]);
  });

  it('keeps a payout the app already has once, and reads again after an incomplete history', async () => {
    const e = await import('../../src/main/services/earnings');
    e.recordReading(node, NOW, 0);
    e.recordPayout({ id: 'p1', node, at: NOW - 20 * DAY + 60_000, amountDVPN: 2, txHash: 'p1', kind: 'withdraw', destination: WALLET });
    e.recordPastMoves(node.id, history.slice(0, 2), false);
    expect(e.payoutList('all', NOW, node.id)).toHaveLength(1);
    expect(e.pastNotRead([node.id]).map((n) => n.id)).toEqual([node.id]);
  });

  it('does nothing for a node not read on this computer yet', async () => {
    const e = await import('../../src/main/services/earnings');
    expect(e.pastNotRead([node.id])).toEqual([]);
    expect(e.recordPastMoves(node.id, history, true)).toBe(0);
  });
});

/** Where a key's DVPN moves: its token account (Token-2022). */
const dvpnAccount = (owner: string): string =>
  getAssociatedTokenAddressSync(new PublicKey(MINT), new PublicKey(owner), true, TOKEN_2022_PROGRAM_ID).toBase58();

describeLedger('reading the history from the chain', () => {
  const T0 = Math.floor((NOW - 30 * DAY) / 1000);
  const OP = 'So11111111111111111111111111111111111111112'; // a real address: the history is read by it
  function history(n: number, missing: string[] = []): void {
    chainFake.sigs = [];
    chainFake.txs.clear();
    for (let i = 0; i < n; i++) {
      const sig = `t${i}`;
      chainFake.sigs.push({ signature: sig, blockTime: T0 + i * 60, err: null });
      if (missing.includes(sig)) continue;
      chainFake.txs.set(sig, i % 2 === 0
        ? tx({ pre: [[1, VAULT, 1_000], [2, OP, 0]], post: [[1, VAULT, 0], [2, OP, 1_000]], logs: PROGRAM_LOGS('WithdrawNodeRevenue'), time: T0 + i * 60 })
        : tx({ pre: [[2, OP, 1_000]], post: [[2, OP, 0], [3, WALLET, 1_000]], time: T0 + i * 60 }));
    }
    chainFake.txCalls = 0;
    chainFake.sigCalls = 0;
    chainFake.failing.clear();
  }

  it('a second look fetches only the transaction that was missing, and files the same totals', async () => {
    const e = await import('../../src/main/services/earnings');
    const pw = await import('../../src/main/services/past-withdrawals');
    e.recordReading(node, NOW, 0);
    history(20, ['t7']);
    await pw.readPastOf(node.id, OP, NOW);
    expect(chainFake.txCalls).toBe(20);
    expect(e.pastNotRead([node.id]).map((n) => n.id)).toEqual([node.id]);
    const earnedFirst = e.lifetimeEarned(node.id);

    chainFake.txs.set('t7', tx({ pre: [[2, OP, 1_000]], post: [[2, OP, 0], [3, WALLET, 1_000]], time: T0 + 7 * 60 }));
    chainFake.txCalls = 0;
    await pw.readPastOf(node.id, OP, NOW);
    expect(chainFake.txCalls).toBe(1); // was 20: the whole history again
    expect(e.pastNotRead([node.id])).toEqual([]);
    expect(e.lifetimeEarned(node.id)).toBe(earnedFirst);
    expect(e.lifetimeEarned(node.id)).toBe(10 * 1_000);
    expect(e.payoutList('all', NOW, node.id)).toHaveLength(10);
  });

  it('a transaction the server no longer has stops being asked for after 5 looks', async () => {
    const e = await import('../../src/main/services/earnings');
    const pw = await import('../../src/main/services/past-withdrawals');
    e.recordReading(node, NOW, 0);
    history(50, ['t3']);
    let calls = 0;
    for (let look = 1; look <= 8; look++) {
      chainFake.txCalls = 0;
      if (e.pastNotRead([node.id]).length) await pw.readPastOf(node.id, OP, NOW);
      calls += chainFake.txCalls;
    }
    expect(calls).toBe(50 + 4); // 50 once, then only the missing one, 4 more looks; was 8 x 50 = 400 and never ending
    expect(e.pastNotRead([node.id])).toEqual([]);
    expect(e.lifetimeEarned(node.id)).toBe(25 * 1_000);
  });

  it('a transaction that only failed to answer is never given up on, and its earnings are filed once it answers', async () => {
    const e = await import('../../src/main/services/earnings');
    const pw = await import('../../src/main/services/past-withdrawals');
    e.recordReading(node, NOW, 0);
    history(10);
    chainFake.failing.add('t4'); // an earned withdrawal, refused on every look
    for (let look = 1; look <= 8; look++) await pw.readPastOf(node.id, OP, NOW);
    expect(e.pastNotRead([node.id]).map((n) => n.id)).toEqual([node.id]);
    chainFake.failing.clear();
    chainFake.txCalls = 0;
    await pw.readPastOf(node.id, OP, NOW);
    expect(chainFake.txCalls).toBe(1);
    expect(e.pastNotRead([node.id])).toEqual([]);
    expect(e.lifetimeEarned(node.id)).toBe(5 * 1_000);
  });

  it('a transaction two node keys share is filed by each key for itself', async () => {
    const e = await import('../../src/main/services/earnings');
    const pw = await import('../../src/main/services/past-withdrawals');
    const OP2 = 'SysvarC1ock11111111111111111111111111111111';
    const other = { ...node, id: '44444444-4444-4444-8444-444444444444', moniker: 'back-2', name: 'back-2' };
    e.recordReading(node, NOW, 0);
    e.recordReading(other, NOW, 0);
    // Each key earned 1,000 first; then one transaction where the first key sends 500 to the second.
    const earned = (to: string, time: number) => tx({ pre: [[1, VAULT, 1_000], [2, to, 0]], post: [[1, VAULT, 0], [2, to, 1_000]], logs: PROGRAM_LOGS('WithdrawNodeRevenue'), time });
    const sig = (signature: string, at: number) => ({ signature, blockTime: at, err: null });
    chainFake.txs.clear();
    chainFake.txs.set('w-a', earned(OP, T0));
    chainFake.txs.set('w-b', earned(OP2, T0));
    chainFake.txs.set('shared', tx({ pre: [[2, OP, 1_000], [4, OP2, 1_000]], post: [[2, OP, 500], [4, OP2, 1_500]], time: T0 + 60 }));
    chainFake.sigsOf.set(dvpnAccount(OP), [sig('shared', T0 + 60), sig('w-a', T0)]);
    chainFake.sigsOf.set(dvpnAccount(OP2), [sig('shared', T0 + 60), sig('w-b', T0)]);
    // The sender signs the transfer; the receiving key itself is not in it (only its token account is).
    chainFake.sigsOf.set(OP, [sig('shared', T0 + 60), sig('w-a', T0)]);
    chainFake.sigsOf.set(OP2, [sig('w-b', T0)]);
    // The receiving key is read first: for it the transaction has no moves. The sender must still file its payout.
    try {
      await pw.readPastOf(other.id, OP2, NOW);
      await pw.readPastOf(node.id, OP, NOW);
    } finally {
      chainFake.sigsOf.clear();
    }
    expect(e.lifetimeEarned(node.id)).toBe(1_000);
    expect(e.lifetimeEarned(other.id)).toBe(1_000);
    expect(e.payoutList('all', NOW, other.id)).toHaveLength(0);
    expect(e.payoutList('all', NOW, node.id)).toHaveLength(1); // was 0: the receiver's "no moves", kept under the bare signature
  });

  it('reads the DVPN token account history of the key, not the session transactions the node key signs', async () => {
    const e = await import('../../src/main/services/earnings');
    const pw = await import('../../src/main/services/past-withdrawals');
    e.recordReading(node, NOW, 0);
    chainFake.txs.clear();
    const sessions = Array.from({ length: 40 }, (_, i) => ({ signature: `s${i}`, blockTime: T0 + 100 + i, err: null }));
    for (const s of sessions) chainFake.txs.set(s.signature, tx({ pre: [], post: [], logs: PROGRAM_LOGS('UpdateSession'), time: s.blockTime }));
    chainFake.txs.set('w', tx({ pre: [[1, VAULT, 1_000], [2, OP, 0]], post: [[1, VAULT, 0], [2, OP, 1_000]], logs: PROGRAM_LOGS('WithdrawNodeRevenue'), time: T0 }));
    chainFake.txs.set('p', tx({ pre: [[2, OP, 1_000]], post: [[2, OP, 0], [3, WALLET, 1_000]], time: T0 + 50 }));
    const moves = [{ signature: 'p', blockTime: T0 + 50, err: null }, { signature: 'w', blockTime: T0, err: null }];
    chainFake.sigsOf.set(OP, [...sessions.reverse(), ...moves]); // the node key signs every session
    chainFake.sigsOf.set(dvpnAccount(OP), moves); // its DVPN moves only
    chainFake.txCalls = 0;
    try {
      await pw.readPastOf(node.id, OP, NOW);
    } finally {
      chainFake.sigsOf.clear();
    }
    expect(chainFake.txCalls).toBe(2); // was 42: every session the key signed
    expect(e.lifetimeEarned(node.id)).toBe(1_000);
    expect(e.payoutList('all', NOW, node.id)).toHaveLength(1);
    expect(e.pastNotRead([node.id])).toEqual([]);
  });

  it('fetches only what is in both histories when the token account is the busy one', async () => {
    const e = await import('../../src/main/services/earnings');
    const pw = await import('../../src/main/services/past-withdrawals');
    e.recordReading(node, NOW, 0);
    chainFake.txs.clear();
    // devnet: keys with 10 own transactions whose token account has 271 (program transactions the key is not in).
    const credits = Array.from({ length: 40 }, (_, i) => ({ signature: `c${i}`, blockTime: T0 + 100 + i, err: null }));
    for (const c of credits) chainFake.txs.set(c.signature, tx({ pre: [[2, OP, 0]], post: [[2, OP, 1]], logs: PROGRAM_LOGS('UpdateSession'), time: c.blockTime }));
    chainFake.txs.set('w', tx({ pre: [[1, VAULT, 1_000], [2, OP, 0]], post: [[1, VAULT, 0], [2, OP, 1_000]], logs: PROGRAM_LOGS('WithdrawNodeRevenue'), time: T0 }));
    chainFake.txs.set('p', tx({ pre: [[2, OP, 1_000]], post: [[2, OP, 0], [3, WALLET, 1_000]], time: T0 + 50 }));
    const moves = [{ signature: 'p', blockTime: T0 + 50, err: null }, { signature: 'w', blockTime: T0, err: null }];
    chainFake.sigsOf.set(OP, moves);
    chainFake.sigsOf.set(dvpnAccount(OP), [...credits.reverse(), ...moves]);
    chainFake.txCalls = 0;
    try {
      await pw.readPastOf(node.id, OP, NOW);
    } finally {
      chainFake.sigsOf.clear();
    }
    expect(chainFake.txCalls).toBe(2); // was 42: every transaction of the token account
    expect(e.lifetimeEarned(node.id)).toBe(1_000);
    expect(e.payoutList('all', NOW, node.id)).toHaveLength(1);
  });

  it('a short complete key history is read as it is, without listing the token accounts', async () => {
    const e = await import('../../src/main/services/earnings');
    const pw = await import('../../src/main/services/past-withdrawals');
    e.recordReading(node, NOW, 0);
    chainFake.txs.clear();
    chainFake.txs.set('w', tx({ pre: [[1, VAULT, 1_000], [2, OP, 0]], post: [[1, VAULT, 0], [2, OP, 1_000]], logs: PROGRAM_LOGS('WithdrawNodeRevenue'), time: T0 }));
    chainFake.sigsOf.set(OP, [{ signature: 'w', blockTime: T0, err: null }]);
    // Its token account holds the withdrawal too, among 40 program credits the key is not in.
    const credits = Array.from({ length: 40 }, (_, i) => ({ signature: `c${i}`, blockTime: T0 + 140 - i, err: null }));
    chainFake.sigsOf.set(dvpnAccount(OP), [...credits, { signature: 'w', blockTime: T0, err: null }]);
    chainFake.sigCalls = 0;
    chainFake.txCalls = 0;
    try {
      await pw.readPastOf(node.id, OP, NOW);
    } finally {
      chainFake.sigsOf.clear();
    }
    expect(chainFake.sigCalls + chainFake.txCalls).toBe(2); // was 3: the token account's history read too
    expect(e.lifetimeEarned(node.id)).toBe(1_000);
  });

  it('keeps the token account transactions older than the key\'s 3,000 newest', async () => {
    const e = await import('../../src/main/services/earnings');
    const pw = await import('../../src/main/services/past-withdrawals');
    e.recordReading(node, NOW, 0);
    chainFake.txs.clear();
    const own = Array.from({ length: 3_000 }, (_, i) => ({ signature: `s${i}`, blockTime: T0 + 5_000 - i, err: null }));
    chainFake.txs.set('w-old', tx({ pre: [[1, VAULT, 1_000], [2, OP, 0]], post: [[1, VAULT, 0], [2, OP, 1_000]], logs: PROGRAM_LOGS('WithdrawNodeRevenue'), time: T0 }));
    chainFake.sigsOf.set(OP, own); // capped: the withdrawal is older than its 3,000 newest
    chainFake.sigsOf.set(dvpnAccount(OP), [{ signature: 'w-old', blockTime: T0, err: null }]);
    chainFake.txCalls = 0;
    try {
      await pw.readPastOf(node.id, OP, NOW);
    } finally {
      chainFake.sigsOf.clear();
    }
    expect(chainFake.txCalls).toBe(1);
    expect(e.lifetimeEarned(node.id)).toBe(1_000);
  });

  it('the same answers as reading everything in one look', async () => {
    const e = await import('../../src/main/services/earnings');
    const pw = await import('../../src/main/services/past-withdrawals');
    e.recordReading(node, NOW, 0);
    history(30);
    await pw.readPastOf(node.id, OP, NOW);
    expect(chainFake.txCalls).toBe(30);
    expect(e.lifetimeEarned(node.id)).toBe(15 * 1_000);
    expect(e.payoutList('all', NOW, node.id)).toHaveLength(15);
    expect(e.pastNotRead([node.id])).toEqual([]);
  });
});

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { nodeKeysFromMnemonic } from '../../src/main/services/keys';

// Node keys made from the wallet phrase (owner, 2026-12-14): taking a number for a new node, and getting
// every node back from the phrase alone. Runs the real node-keys.ts, node-backup.ts and keys.ts against a
// fake chain that can fail at any single read.

const WALLET = '9ynMXMfC2CQgNCbG6bvkuB5MwrA73yYvUDDH1PfHt3Qn';
const PHRASE = 'electric monitor gentle copper nerve ordinary solution echo twenty brick cement bench';
// Each key is made once: the searches below look at the same 500 keys dozens of times.
const make = nodeKeysFromMnemonic(PHRASE);
const made = new Map<number, ReturnType<typeof make>>();
const keyAt = (i: number): ReturnType<typeof make> => made.get(i) ?? (made.set(i, make(i)), made.get(i)!);
const addr = (i: number): string => keyAt(i).publicKey.toBase58();

interface FakeChain {
  history: Map<string, number>;
  lamports: Map<string, number>;
  token: Set<string>;
  nodes: Array<Record<string, unknown>>;
  bonds: Array<Record<string, unknown>>;
}
let chain: FakeChain;
let store: Record<string, any>;
let reads = 0;
let failAt = -1;
let folders: Record<string, string> = {};
const logged: string[] = [];
const note = (...a: unknown[]): void => void logged.push(JSON.stringify(a));

async function read<T>(value: () => T): Promise<T> {
  const n = reads++;
  await Promise.resolve();
  if (n === failAt) throw new Error('429 Too Many Requests');
  return value();
}

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/snm-node-keys', isPackaged: true },
  safeStorage: { isEncryptionAvailable: () => true, encryptString: (s: string) => Buffer.from(s).reverse(), decryptString: (b: Buffer) => Buffer.from(b).reverse().toString() },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('../../src/main/services/logger', () => ({ log: { info: note, warn: note, debug: note, error: note } }));
vi.mock('../../src/main/services/store', () => ({ readStore: async () => store, writeStore: async (s: Record<string, any>) => void (store = s) }));
vi.mock('../../src/main/services/wallet', () => ({
  nodeKeyring: async () => ({ wallet: WALLET, at: keyAt }),
  fetchBalances: (a: string) => read(() => ({ lamports: chain.lamports.get(a) ?? 0, hasTokenAccount: chain.token.has(a) })),
}));
vi.mock('../../src/main/services/solana-client', () => ({
  RPC_QUERY_TIMEOUT_MS: 1000,
  withRetry: (fn: () => unknown) => fn(),
  withRpcTimeout: (fn: () => unknown) => fn(),
  connection: async () => ({
    getSignaturesForAddress: (k: { toBase58: () => string }) => read(() => (chain.history.has(k.toBase58()) ? [{ blockTime: chain.history.get(k.toBase58()) }] : [])),
  }),
}));
vi.mock('../../src/main/services/chain-read', () => ({
  chainClockOffset: async () => 0,
  chainSecondsAsLocal: (sec: number, offsetMs: number) => new Date(sec * 1000 - offsetMs).toISOString(),
  readAllNodeAccounts: () => read(() => ({ nodes: chain.nodes, unreadable: 0 })),
  readAllNodeUnbondings: () => read(() => chain.bonds),
  readProgramParams: () => read(() => ({ unbondingSeconds: 3600 })),
}));
vi.mock('../../src/main/services/node-runtime', () => ({
  openRuntime: async (n: { id: string }) => ({
    listHomes: async () => Object.keys(folders),
    readFile: async () => {
      if (!folders[n.id]) throw new Error('no such file');
      return folders[n.id];
    },
  }),
}));

const { keyTakenByPayment, reserveNodeKey, claimNodeKey, scanUsedKeys, recoverNodesFromPhrase } = await import('../../src/main/services/node-keys');
const { keypairFromBackup, noPhraseMessage } = await import('../../src/main/services/node-backup');

const OLD = Math.floor(Date.now() / 1000) - 7 * 86_400;
const NODE_HEX = 'ab'.repeat(32);
function chainNode(i: number, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    address: addr(900 + i), owner: addr(i), nodeIdHex: NODE_HEX, status: 1, uri: `https://203.0.113.${i + 1}:20000`, country: 'DE', protocols: 1,
    prices: { perGb: 2000, perHour: 1000, leasePerHour: 1000 }, openedAt: OLD, listedAt: OLD, revenue: 0, ...over,
  };
}
function use(i: number): void {
  chain.history.set(addr(i), OLD);
}

beforeEach(() => {
  chain = { history: new Map(), lamports: new Map(), token: new Set(), nodes: [], bonds: [] };
  store = { wallet: { address: WALLET }, nodes: [], nodeBackups: {}, discoveredNodes: [], nodeKeyNext: {} };
  reads = 0;
  failAt = -1;
  folders = {};
  logged.length = 0;
});

// ─── The scan rule ───

describe('scanUsedKeys', () => {
  const scan = (usedIndexes: number[], atLeast?: number, asked: number[] = []) =>
    scanUsedKeys({
      addressAt: String,
      atLeast,
      used: async (batch) => {
        asked.push(...batch.map(Number));
        return batch.map((a) => usedIndexes.includes(Number(a)));
      },
    });

  it.each([
    ['nothing used', [], []],
    ['only the first', [0], [0]],
    ['a gap of 1', [0, 2], [0, 2]],
    ['a gap of 19', [0, 20], [0, 20]],
    ['the first 19 unused', [19], [19]],
    ['several gaps in a row', [5, 24, 43, 62], [5, 24, 43, 62]],
    ['a gap of 20 ends it (the standard)', [0, 21], [0]],
  ])('%s', async (_what, used, found) => {
    expect(await scan(used)).toEqual(found);
  });

  it('asks for each number once, and for exactly 20 past the last used one', async () => {
    const asked: number[] = [];
    await scan([0, 7, 26], undefined, asked);
    expect(asked).toEqual(Array.from({ length: 47 }, (_, i) => i));
  });

  it('looks past every number this computer already gave out', async () => {
    expect(await scan([45], 30)).toEqual([45]);
    expect(await scan([45])).toEqual([]);
  });

  it('fails instead of returning a short answer', async () => {
    await expect(scanUsedKeys({ addressAt: String, used: async (b) => b.slice(1).map(() => false) })).rejects.toThrow(/incomplete/);
  });
});

// ─── A number for a new node ───

describe('taking a key number', () => {
  it('gives two deploys at once different numbers, and a released one again', async () => {
    const [a, b, c] = await Promise.all([reserveNodeKey(), reserveNodeKey(), reserveNodeKey()]);
    expect([a.source.index, b.source.index, c.source.index]).toEqual([0, 1, 2]);
    expect(b.address).toBe(addr(1));
    b.release();
    const d = await reserveNodeKey();
    expect(d.source.index).toBe(1);
    for (const k of [a, c, d]) k.release();
  });

  it.each([
    ['history', () => use(0)],
    ['SOL', () => chain.lamports.set(addr(0), 1)],
    ['a token account', () => chain.token.add(addr(0))],
    ['a place in the list', () => void store.nodes.push({ id: 'x', operatorAddress: addr(0) })],
  ])('skips a number whose key has %s', async (_what, mark) => {
    mark();
    const k = await reserveNodeKey();
    expect(k.source.index).toBe(1);
    k.release();
  });

  it('never gives a paid number again, even when its key looks unused', async () => {
    const a = await reserveNodeKey();
    await claimNodeKey(a.source, a.address);
    a.release();
    const b = await reserveNodeKey();
    expect(b.source.index).toBe(1);
    b.release();
  });

  it('stops when the chain cannot be read, and the next try works', async () => {
    for (failAt of [0, 1]) {
      reads = 0;
      await expect(reserveNodeKey()).rejects.toThrow(/nothing was started or paid/);
    }
    failAt = -1;
    const k = await reserveNodeKey();
    expect(k.source.index).toBe(0);
    k.release();
  });

  it('refuses to pay a key another computer used meanwhile, or that cannot be checked, or after a wallet change', async () => {
    const k = await reserveNodeKey();
    chain.lamports.set(k.address, 50_000_000);
    await expect(claimNodeKey(k.source, k.address)).rejects.toThrow(/Another computer/);
    chain.lamports.clear();
    reads = 0;
    failAt = 0;
    await expect(claimNodeKey(k.source, k.address)).rejects.toThrow(/429/);
    failAt = -1;
    store.wallet = { address: addr(500) };
    await expect(claimNodeKey(k.source, k.address)).rejects.toThrow(/wallet was changed/);
    expect(store.nodeKeyNext).toEqual({});
    k.release();
  });
});

// The answers of devnet (2026-12-14): refused before sending, and refused on chain when both were sent at once.
describe('keyTakenByPayment', () => {
  it.each([
    ['Simulation failed. Message: Transaction simulation failed: Error processing Instruction 0: custom program error: 0x0.', true],
    ['Allocate: account Address { address: X, base: None } already in use', true],
    ['Transaction X failed on chain: {"InstructionError":[0,{"Custom":0}]}', true],
    ['Transaction X failed on chain: {"InstructionError":[0,{"Custom":1}]}', false],
    ['custom program error: 0x01', false],
    ['TransactionExpired: block height exceeded', false],
    ['429 Too Many Requests', false],
  ])('%s → %s', (message, taken) => {
    expect(keyTakenByPayment(new Error(message))).toBe(taken);
  });
});

// ─── Everything back from the phrase ───

describe('recoverNodesFromPhrase', () => {
  it('puts a node back with its key, number and chain details', async () => {
    chain.nodes = [chainNode(0, { protocols: 3 })];
    use(0);
    expect(await recoverNodesFromPhrase()).toEqual({ recovered: ['Recovered node 203.0.113.1'], finishing: [], busyKeys: 0 });
    const [n] = store.nodes;
    expect(n).toMatchObject({ operatorAddress: addr(0), host: '203.0.113.1', port: 20000, country: 'DE', chainNodeId: NODE_HEX, registeredOnChain: true, needsServer: true, keySource: { kind: 'wallet', wallet: WALLET, index: 0 } });
    expect(n.serviceTypes).toHaveLength(2);
    expect(keypairFromBackup(store.nodeBackups[n.id]).publicKey.toBase58()).toBe(addr(0));
    expect(store.nodeKeyNext).toEqual({ [WALLET]: 1 });
    expect(noPhraseMessage(n.id, n.keySource)).toContain(WALLET);
  });

  it('does not add anything twice', async () => {
    chain.nodes = [chainNode(0), chainNode(3)];
    await Promise.all([recoverNodesFromPhrase(), recoverNodesFromPhrase()]);
    await recoverNodesFromPhrase();
    expect(store.nodes.map((n: any) => n.operatorAddress)).toEqual([addr(0), addr(3)]);
  });

  it('gives a listed node its missing key and leaves one that has a key alone', async () => {
    store.nodes = [{ id: 'a', operatorAddress: addr(0) }, { id: 'b', operatorAddress: addr(1) }];
    store.nodeBackups = { b: 'kept' };
    chain.nodes = [chainNode(0), chainNode(1)];
    await recoverNodesFromPhrase();
    expect(store.nodes).toHaveLength(2);
    expect(store.nodeBackups.b).toBe('kept');
    expect(keypairFromBackup(store.nodeBackups.a).publicKey.toBase58()).toBe(addr(0));
  });

  it('finds a node past the gap through the wallet payments, with its name', async () => {
    chain.nodes = [chainNode(60)];
    store.fundingScan = { wallet: WALLET, newest: 's', txs: 1, fundings: [{ signature: 's', at: 1, operator: addr(60), moniker: 'berlin-1' }] };
    store.discoveredNodes = [{ operatorAddress: addr(60) }, { operatorAddress: 'someone else' }];
    expect((await recoverNodesFromPhrase()).recovered).toEqual(['berlin-1']);
    expect(store.discoveredNodes).toEqual([{ operatorAddress: 'someone else' }]);
    expect(store.nodeKeyNext[WALLET]).toBe(61);
  });

  it('finds a node and a bond far past the gap when servers dropped all old history', async () => {
    chain.nodes = [chainNode(60)];
    chain.bonds = [{ address: addr(800), nodeIdHex: NODE_HEX, owner: addr(499), amount: 1_000_000, closedAt: OLD }];
    const r = await recoverNodesFromPhrase();
    expect([r.recovered.length, r.finishing.length]).toEqual([1, 1]);
    expect(store.nodeKeyNext[WALLET]).toBe(500);
  });

  it('ignores payments found for another wallet', async () => {
    chain.lamports.set(addr(60), 40_000_000);
    chain.history.set(addr(60), OLD);
    store.fundingScan = { wallet: addr(500), newest: 's', txs: 1, fundings: [{ signature: 's', at: 1, operator: addr(60), moniker: 'x' }] };
    expect(await recoverNodesFromPhrase()).toEqual({ recovered: [], finishing: [], busyKeys: 0 });
  });

  it('brings back money on a key far past the gap that only the wallet payments name', async () => {
    chain.lamports.set(addr(60), 40_000_000);
    chain.history.set(addr(60), OLD);
    store.fundingScan = { wallet: WALLET, newest: 's', txs: 1, fundings: [{ signature: 's', at: 1, operator: addr(60), moniker: 'x' }] };
    expect((await recoverNodesFromPhrase()).finishing).toEqual(['x']);
  });

  it('picks up a bond that was still waiting, with the time it can be returned', async () => {
    use(2);
    chain.bonds = [{ address: addr(800), nodeIdHex: NODE_HEX, owner: addr(2), amount: 1_000_000, closedAt: OLD }];
    expect((await recoverNodesFromPhrase()).finishing).toHaveLength(1);
    expect(store.nodes[0]).toMatchObject({ removalStage: 'unbonding', unbondingPda: addr(800), chainNodeId: NODE_HEX, unbondsAt: new Date((OLD + 3600) * 1000).toISOString(), target: 'local' });
  });

  it('brings back money left on an idle key, and leaves one in use alone', async () => {
    use(0);
    chain.lamports.set(addr(0), 40_000_000);
    chain.history.set(addr(1), Math.floor(Date.now() / 1000) - 60);
    chain.lamports.set(addr(1), 50_000_000);
    const r = await recoverNodesFromPhrase();
    expect(r).toMatchObject({ finishing: [expect.any(String)], busyKeys: 1 });
    expect(store.nodes.map((n: any) => [n.operatorAddress, n.removalStage])).toEqual([[addr(0), 'sweep']]);
  });

  it('uses the folder of a node whose files are still on this computer', async () => {
    const home = '11111111-2222-4333-8444-555555555555';
    folders = { [home]: JSON.stringify(Array.from(keyAt(0).secretKey)) };
    chain.nodes = [chainNode(0)];
    await recoverNodesFromPhrase();
    expect(store.nodes[0]).toMatchObject({ id: home, target: 'local' });
    expect(store.nodes[0].needsServer).toBeUndefined();
    expect(store.nodeBackups[home]).toBeTruthy();
  });

  it('a failure at any single read is an error, never a shorter list, and a retry finds everything', async () => {
    const setup = (): void => {
      chain.nodes = [chainNode(0), chainNode(4)];
      chain.bonds = [{ address: addr(800), nodeIdHex: NODE_HEX, owner: addr(7), amount: 1_000_000, closedAt: OLD }];
      for (const i of [0, 4, 7, 9]) use(i);
      chain.lamports.set(addr(9), 5);
      store = { wallet: { address: WALLET }, nodes: [], nodeBackups: {}, discoveredNodes: [], nodeKeyNext: {} };
      reads = 0;
    };
    const owners = (): string[] => store.nodes.map((n: any) => n.operatorAddress).sort();
    setup();
    await recoverNodesFromPhrase();
    const total = reads;
    const all = owners();
    expect(all).toHaveLength(4);
    expect(total).toBeGreaterThan(30);
    for (let i = 0; i < total; i++) {
      setup();
      failAt = i;
      await expect(recoverNodesFromPhrase(), `read ${i}`).rejects.toThrow(/429/);
      for (const n of store.nodes) expect(store.nodeBackups[n.id], `read ${i}`).toBeTruthy();
      failAt = -1;
      await recoverNodesFromPhrase();
      expect(owners(), `retry after read ${i}`).toEqual(all);
    }
  }, 60_000);

  it('writes no phrase and no key to the log', async () => {
    chain.nodes = [chainNode(0)];
    use(0);
    chain.lamports.set(addr(1), 5);
    use(1);
    await recoverNodesFromPhrase();
    const k = await reserveNodeKey();
    k.release();
    const text = logged.join('\n');
    expect(text.length).toBeGreaterThan(20);
    expect(text).not.toMatch(/electric|monitor gentle/);
    for (const i of [0, 1, 2]) {
      expect(text).not.toContain(Array.from(keyAt(i).secretKey).slice(0, 8).join(','));
      expect(text).not.toContain(Buffer.from(keyAt(i).secretKey).toString('base64').slice(0, 20));
    }
  });
});

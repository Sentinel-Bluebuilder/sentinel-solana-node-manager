import { describe, expect, it, vi } from 'vitest';
import { PublicKey } from '@solana/web3.js';
import fixture from './fixtures-chain-accounts.json';
import { MINT, PROGRAM_ID } from '../../src/main/services/chain';

const getMultipleAccountsInfoAndContext = vi.fn();
const getTransaction = vi.fn();
const alternateTransaction = vi.fn();
const getProgramAccounts = vi.fn();
vi.mock('../../src/main/services/solana-client', () => ({
  connection: async () => ({ getMultipleAccountsInfoAndContext, getTransaction, getProgramAccounts }),
  otherConnections: async () => [{ getTransaction: alternateTransaction }],
  withRetry: (fn: () => unknown) => fn(),
  withRpcTimeout: (fn: () => unknown) => fn(),
  RPC_QUERY_TIMEOUT_MS: 1000,
}));
const { decodeConfigAccount, decodeNodeAccount, LayoutError, readNetworkNodeAccounts, readNodeAccount, readTransactionLogs } = await import('../../src/main/services/chain-read');

const nodeData = () => Buffer.from(fixture.node.data, 'base64');

describe('chain-read, on real devnet accounts', () => {
  it('reads a node account', () => {
    const n = decodeNodeAccount(fixture.node.address, nodeData());
    expect(n).toMatchObject({
      nodeIdHex: fixture.node.nodeIdHex, owner: fixture.node.owner, country: 'US', bond: 1_000_000, revenue: 61_810,
      prices: { perGb: 5_000_000, perHour: 2_000_000, leasePerHour: 2_000_000 }, protocols: 1,
    });
    expect(n.uri).toContain('136.113.75.40');
  });

  it('reads the program settings', () => {
    expect(decodeConfigAccount(Buffer.from(fixture.config.data, 'base64'))).toMatchObject({
      mint: MINT, feeBps: 200, minNodeBond: 1_000_000, unbondingSeconds: 3600, channelCloseGraceSeconds: 7200, nodeListingTtlSeconds: 86_400,
    });
  });

  it('reads another RPC when a server supplies transaction metadata without logs', async () => {
    getTransaction.mockResolvedValueOnce({ blockTime: 100, meta: { err: null, logMessages: [] } });
    alternateTransaction.mockResolvedValueOnce({ blockTime: 100, meta: { err: null, logMessages: ['Program completed'] } });
    await expect(readTransactionLogs('receipt')).resolves.toEqual({ at: 100_000, logs: ['Program completed'] });
    getTransaction.mockResolvedValueOnce({ blockTime: 100, meta: { err: null, logMessages: null } });
    alternateTransaction.mockResolvedValueOnce(null);
    await expect(readTransactionLogs('receipt')).resolves.toBeNull();
  });

  it('refuses another size, another account type and impossible values instead of guessing', () => {
    expect(() => decodeNodeAccount('x', nodeData().subarray(0, 336))).toThrow(LayoutError);
    expect(() => decodeNodeAccount('x', Buffer.from(fixture.config.data, 'base64'))).toThrow(LayoutError);
    const odd = nodeData();
    odd[72] = 9;
    expect(() => decodeNodeAccount('x', odd)).toThrow(LayoutError);
  });

  it('shares one RPC call between nodes and reports a closed one as null', async () => {
    getMultipleAccountsInfoAndContext.mockResolvedValueOnce({
      context: { slot: 7 }, value: [{ owner: new PublicKey(PROGRAM_ID), data: nodeData() }, null],
    });
    const [a, b] = await Promise.all([readNodeAccount(fixture.node.address), readNodeAccount(fixture.node.owner)]);
    expect(getMultipleAccountsInfoAndContext).toHaveBeenCalledTimes(1);
    expect(a.node?.revenue).toBe(61_810);
    expect(b).toMatchObject({ node: null, slot: 7 });
  });

  it('the network snapshot reads only the bytes it shows (data efficiency pass 3): same values, a quarter of the data', async () => {
    const full = decodeNodeAccount(fixture.node.address, nodeData());
    getProgramAccounts.mockImplementationOnce(async (_program: PublicKey, opts: { dataSlice?: { offset: number; length: number } }) => [{
      pubkey: new PublicKey(fixture.node.address),
      account: { data: opts.dataSlice ? nodeData().subarray(opts.dataSlice.offset, opts.dataSlice.offset + opts.dataSlice.length) : nodeData() },
    }]);
    const { nodes, unreadable } = await readNetworkNodeAccounts();
    expect(unreadable).toBe(0);
    expect(nodes).toEqual([{ address: fixture.node.address, owner: full.owner, status: full.status, listedAt: full.listedAt, protocols: full.protocols, country: full.country }]);
    const opts = getProgramAccounts.mock.calls[0]![1] as { dataSlice: { offset: number; length: number }; filters: unknown[] };
    // The account type and size are still checked, by the server, before it slices.
    expect(opts.filters).toContainEqual({ dataSize: 337 });
    expect(opts.filters).toContainEqual(expect.objectContaining({ memcmp: expect.objectContaining({ offset: 0 }) }));
    expect(opts.dataSlice.length).toBeLessThanOrEqual(337 / 4);
    // An impossible status is refused, as in the full read.
    getProgramAccounts.mockImplementationOnce(async (_p: PublicKey, o: { dataSlice: { offset: number; length: number } }) => {
      const odd = nodeData();
      odd[72] = 9;
      return [{ pubkey: new PublicKey(fixture.node.address), account: { data: odd.subarray(o.dataSlice.offset, o.dataSlice.offset + o.dataSlice.length) } }];
    });
    await expect(readNetworkNodeAccounts()).rejects.toThrow(LayoutError);
  });
});

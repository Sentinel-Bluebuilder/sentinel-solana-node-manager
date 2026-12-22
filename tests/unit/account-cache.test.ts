import { Keypair } from '@solana/web3.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/** The shared account memory: few calls, never an old answer where money is decided. */

const getMany = vi.fn();
vi.mock('../../src/main/services/solana-client', () => ({
  connection: async () => ({ getMultipleAccountsInfoAndContext: getMany }),
  withRetry: (op: () => unknown) => op(),
  withRpcTimeout: (op: () => unknown) => op(),
  RPC_QUERY_TIMEOUT_MS: 1000,
}));
vi.mock('../../src/main/services/logger', () => ({ log: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() } }));
const { clearAccounts, forgetAccounts, readAccount, readAccounts } = await import('../../src/main/services/account-cache');
const { noteLanded } = await import('../../src/main/services/rpc-gateway');

const keys = (n: number): string[] => Array.from({ length: n }, () => Keypair.generate().publicKey.toBase58());
let slot = 100;
let lamports = 1;
beforeEach(() => {
  clearAccounts();
  slot = 100;
  lamports = 1;
  getMany.mockReset().mockImplementation(async (k: unknown[]) => ({ context: { slot }, value: k.map(() => ({ lamports, data: Buffer.alloc(0) })) }));
});
const at = async (a: string, maxAgeMs?: number) => (await readAccount(a, { maxAgeMs })).info?.lamports;

describe('account cache', () => {
  it('1,000 nodes with three accounts each cost 30 calls, then none', async () => {
    const all = keys(3000);
    await readAccounts(all, { maxAgeMs: 60_000 });
    expect(getMany).toHaveBeenCalledTimes(30);
    await readAccounts(all, { maxAgeMs: 60_000 });
    expect(getMany).toHaveBeenCalledTimes(30);
  });

  it('asks for an account once when several callers want it together', async () => {
    const [a] = keys(1);
    await Promise.all([readAccount(a), readAccount(a), readAccount(a, { maxAgeMs: 1000 })]);
    expect(getMany.mock.calls.map((c) => (c[0] as unknown[]).length)).toEqual([1]);
  });

  it('a money read never gets a remembered answer, nor one that is already on its way', async () => {
    const [a] = keys(1);
    expect(await at(a, 60_000)).toBe(1);
    lamports = 2;
    expect(await at(a, 60_000)).toBe(1);
    expect(await at(a)).toBe(2);

    let release = (): void => undefined;
    getMany.mockImplementationOnce(() => new Promise((r) => (release = () => r({ context: { slot: 101 }, value: [{ lamports: 3 }] }))));
    const slow = at(a);
    await new Promise((r) => setTimeout(r, 60));
    lamports = 4;
    slot = 102;
    expect(await at(a)).toBe(4);
    release();
    expect(await slow).toBe(3);
    expect(await at(a, 60_000)).toBe(4); // and the late, older answer did not replace it
  });

  it('our own transaction drops what it changed, also an answer asked for before it', async () => {
    const [a, b] = keys(2);
    await readAccounts([a, b], { maxAgeMs: 60_000 });
    noteLanded([a], 150);
    lamports = 9;
    slot = 151;
    expect([await at(a, 60_000), await at(b, 60_000)]).toEqual([9, 1]);
    // A server that has not seen it yet may not answer.
    expect(getMany.mock.calls.at(-1)![1]).toEqual({ commitment: 'confirmed', minContextSlot: 150 });

    let release = (): void => undefined;
    getMany.mockImplementationOnce(() => new Promise((r) => (release = () => r({ context: { slot: 151 }, value: [{ lamports: 5 }] }))));
    const before = at(a);
    await new Promise((r) => setTimeout(r, 60));
    forgetAccounts([a]);
    lamports = 10;
    const after = at(a, 60_000);
    release();
    expect([await before, await after]).toEqual([5, 10]);
    expect(await at(a, 60_000)).toBe(10);
  });

  it('remembers that an account is not there, and a bad address fails only its own caller', async () => {
    const [a] = keys(1);
    getMany.mockResolvedValueOnce({ context: { slot: 100 }, value: [null] });
    expect((await readAccount(a, { maxAgeMs: 60_000 })).info).toBeNull();
    await readAccount(a, { maxAgeMs: 60_000 });
    expect(getMany).toHaveBeenCalledTimes(1);
    expect(() => readAccount('not an address')).toThrow();
  });

  it('a failed read is not remembered', async () => {
    const [a] = keys(1);
    getMany.mockRejectedValueOnce(new Error('down'));
    await expect(readAccount(a, { maxAgeMs: 60_000 })).rejects.toThrow('down');
    expect(await at(a, 60_000)).toBe(1);
  });
});

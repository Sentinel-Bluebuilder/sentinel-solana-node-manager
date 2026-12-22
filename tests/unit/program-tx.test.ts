import { describe, expect, it, vi } from 'vitest';
import { Keypair } from '@solana/web3.js';
import fixture from './fixtures-chain-accounts.json';
import { PROGRAM_ID } from '../../src/main/services/chain';

const { sendTx } = vi.hoisted(() => ({ sendTx: vi.fn(async () => ({ signature: 'sig', slot: 1 })) }));
vi.mock('../../src/main/services/solana-client', () => ({
  sendTx,
  connection: vi.fn(),
  withRetry: (fn: () => unknown) => fn(),
  withRpcTimeout: (fn: () => unknown) => fn(),
  RPC_QUERY_TIMEOUT_MS: 1000,
}));
const { decodeNodeAccount, CONFIG_ADDRESS } = await import('../../src/main/services/chain-read');
const { withdrawRevenueDirect, withdrawRevenueInstructions } = await import('../../src/main/services/program-tx');

const node = decodeNodeAccount(fixture.node.address, Buffer.from(fixture.node.data, 'base64'));
const VAULT = 'EQJyAyWLGZSye3BMfDQVdhrfp1QKEByNX9q2J9TzFmfy';

describe('withdrawing node earnings without Docker', () => {
  it('builds the instruction the deployed program accepts', () => {
    const ix = withdrawRevenueInstructions(node, VAULT, node.revenue)[1];
    expect(ix.programId.toBase58()).toBe(PROGRAM_ID);
    // Discriminator from the devnet IDL.
    expect([...ix.data.subarray(0, 8)]).toEqual([191, 183, 54, 47, 128, 211, 43, 115]);
    expect(ix.data.readBigUInt64LE(8)).toBe(BigInt(node.revenue));
    expect(ix.keys.map((k) => k.isWritable)).toEqual([false, false, true, false, false, true, true, false, false]);
    expect(ix.keys.filter((k) => k.isSigner).map((k) => k.pubkey.toBase58())).toEqual([node.owner]);
    expect(ix.keys[1].pubkey.toBase58()).toBe(CONFIG_ADDRESS);
    expect(ix.keys[2].pubkey.toBase58()).toBe(node.address);
    expect(ix.keys[6].pubkey.toBase58()).toBe(VAULT);
  });

  it('refuses a bad amount and a node account of another owner', () => {
    for (const bad of [0, -1, 1.5, Number.NaN]) expect(() => withdrawRevenueInstructions(node, VAULT, bad)).toThrow(/amount/);
    const other = { ...node, owner: Keypair.generate().publicKey.toBase58() };
    expect(() => withdrawRevenueInstructions(other, VAULT, 1)).toThrow(/does not belong/);
  });

  it('refuses a vault that is not the derived vault of the program (audit 20)', () => {
    expect(() => withdrawRevenueInstructions(node, Keypair.generate().publicKey.toBase58(), node.revenue)).toThrow(/unexpected vault/);
    expect(() => withdrawRevenueInstructions(node, CONFIG_ADDRESS, node.revenue)).toThrow(/unexpected vault/);
  });

  it('sends nothing when the saved key is not the owner', async () => {
    await expect(withdrawRevenueDirect(node, Keypair.generate())).rejects.toThrow(/not its owner/);
    expect(sendTx).not.toHaveBeenCalled();
  });
});

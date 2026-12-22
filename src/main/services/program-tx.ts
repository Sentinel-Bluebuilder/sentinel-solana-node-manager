import { createHash } from 'node:crypto';
import { PublicKey, TransactionInstruction, type Keypair } from '@solana/web3.js';
import {
  TOKEN_2022_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  getAssociatedTokenAddressSync,
} from '@solana/spl-token';
import { MINT, PROGRAM_ID } from './chain';
import { CONFIG_ADDRESS, readProgramParams } from './chain-read';
import { nodePda, type ChainNode } from './dvpnctl';
import { sendTx } from './solana-client';

/**
 * The one dvpn program transaction the app builds itself: moving a node's earnings to its own key
 * (owner, 2026-12-14: withdrawing must work with Docker off and without a server connection).
 * Every other program instruction stays on dvpnctl. The layout is the DEPLOYED one.
 */

const PROGRAM = new PublicKey(PROGRAM_ID);
const WITHDRAW_REVENUE = createHash('sha256').update('global:withdraw_node_revenue').digest().subarray(0, 8);

/**
 * The program's vault: the Token-2022 account of the config address for the mint (dvpn_core seeds.rs find_vault_ata,
 * checked by governance on every vault change). A vault read from an RPC server that lies or a damaged settings
 * account is refused before anything is signed.
 */
let vaultAddress: string | undefined;
/** Worked out on first use, not at load: modules that only import this file need no chain settings. */
export const programVault = (): string =>
  (vaultAddress ??= getAssociatedTokenAddressSync(new PublicKey(MINT), new PublicKey(CONFIG_ADDRESS), true, TOKEN_2022_PROGRAM_ID).toBase58());

export function withdrawRevenueInstructions(node: ChainNode, vault: string, amountBase: number): TransactionInstruction[] {
  if (!Number.isSafeInteger(amountBase) || amountBase <= 0) throw new Error('The amount to withdraw is not valid.');
  if (nodePda(node.owner, node.nodeIdHex) !== node.address) throw new Error('The node account does not belong to this owner.');
  if (vault !== programVault()) throw new Error('The program settings read from Solana name an unexpected vault, so nothing was sent. Try again later or use another RPC server.');
  const owner = new PublicKey(node.owner);
  const mint = new PublicKey(MINT);
  const ownerToken = getAssociatedTokenAddressSync(mint, owner, false, TOKEN_2022_PROGRAM_ID);
  const data = Buffer.alloc(16);
  WITHDRAW_REVENUE.copy(data);
  data.writeBigUInt64LE(BigInt(amountBase), 8);
  const key = (pubkey: PublicKey, isWritable = false, isSigner = false) => ({ pubkey, isWritable, isSigner });
  return [
    createAssociatedTokenAccountIdempotentInstruction(owner, ownerToken, owner, mint, TOKEN_2022_PROGRAM_ID),
    new TransactionInstruction({
      programId: PROGRAM,
      data,
      keys: [
        key(owner, false, true),
        key(new PublicKey(CONFIG_ADDRESS)),
        key(new PublicKey(node.address), true),
        key(owner),
        key(PROGRAM), // grant: none, the owner signs
        key(ownerToken, true),
        key(new PublicKey(vault), true),
        key(mint),
        key(TOKEN_2022_PROGRAM_ID),
      ],
    }),
  ];
}

/** Move all of a node's earnings to its key's token account. `node` is a fresh chain read. */
export async function withdrawRevenueDirect(node: ChainNode, owner: Keypair): Promise<string> {
  if (owner.publicKey.toBase58() !== node.owner) throw new Error('The key saved for this node is not its owner on chain, so it cannot withdraw.');
  const { vault } = await readProgramParams();
  return (await sendTx(withdrawRevenueInstructions(node, vault, node.revenue), owner, [], 'withdraw_node_revenue')).signature;
}

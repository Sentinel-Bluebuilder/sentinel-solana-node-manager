import crypto from 'node:crypto';
import { generateMnemonic, mnemonicToSeedSync, validateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english';
import { Keypair, PublicKey } from '@solana/web3.js';

/**
 * Pure key helpers (no Electron) so they are unit-testable.
 *
 *   • 24-word BIP-39 mnemonics (256-bit entropy).
 *   • SLIP-0010 ed25519 derivation, path m/44'/501'/0'/0' — the Phantom /
 *     Solflare default, so a phrase from this app restores in those wallets.
 *   • solana-keygen JSON (64-byte array) in and out — the format dvpnd and
 *     dvpnctl read, and the format of the funded devnet test key.
 */

export const SOLANA_HD_PATH = "m/44'/501'/0'/0'";

const HARDENED = 0x80000000;

export function newMnemonic(): string {
  return generateMnemonic(wordlist, 256);
}

export function normalizeMnemonic(phrase: string): string {
  return phrase.trim().toLowerCase().replace(/\s+/g, ' ');
}

export function isValidMnemonic(phrase: string): boolean {
  return validateMnemonic(normalizeMnemonic(phrase), wordlist);
}

/** SLIP-0010 master key + chain code for ed25519. */
export function slip10Master(seed: Uint8Array): { key: Buffer; chainCode: Buffer } {
  const I = crypto.createHmac('sha512', 'ed25519 seed').update(seed).digest();
  return { key: I.subarray(0, 32), chainCode: I.subarray(32) };
}

/** Derive along a fully-hardened path (ed25519 supports hardened only). */
export function slip10Derive(seed: Uint8Array, path: string): Buffer {
  const segments = path.split('/');
  if (segments[0] !== 'm') throw new Error(`Invalid derivation path "${path}".`);
  let { key, chainCode } = slip10Master(seed);
  for (const seg of segments.slice(1)) {
    if (!/^\d+'$/.test(seg)) throw new Error(`ed25519 derivation needs hardened segments, got "${seg}".`);
    const index = Number(seg.slice(0, -1)) + HARDENED;
    const data = Buffer.alloc(37);
    data[0] = 0;
    key.copy(data, 1);
    data.writeUInt32BE(index >>> 0, 33);
    const I = crypto.createHmac('sha512', chainCode).update(data).digest();
    key = I.subarray(0, 32);
    chainCode = I.subarray(32);
  }
  return key;
}

/** `solana-keygen` without a path: the first half of the phrase's seed is the key. */
export const KEYGEN_PATH = 'solana-keygen';

/**
 * The addresses wallets make from one phrase. This app's own wallets are always the first; the others are for a
 * phrase that comes from somewhere else, and for the 2nd to 5th account of Phantom and Solflare.
 */
export const WALLET_PATHS: { path: string; account?: number }[] = [
  { path: SOLANA_HD_PATH },
  { path: "m/44'/501'/0'" },
  { path: "m/44'/501'" },
  { path: KEYGEN_PATH },
  ...[2, 3, 4, 5].map((account) => ({ path: `m/44'/501'/${account - 1}'/0'`, account })),
];

const atPath = (seed: Uint8Array, path: string): Keypair =>
  Keypair.fromSeed(path === KEYGEN_PATH ? seed.slice(0, 32) : slip10Derive(seed, path));

export function keypairFromMnemonic(phrase: string, path = SOLANA_HD_PATH): Keypair {
  if (!WALLET_PATHS.some((p) => p.path === path)) throw new Error('Unknown kind of address for a recovery phrase.');
  return atPath(mnemonicToSeedSync(normalizeMnemonic(phrase), ''), path);
}

/** Every address of WALLET_PATHS for one phrase (the slow phrase step runs once). */
export function phraseAddresses(phrase: string): { path: string; account?: number; address: string }[] {
  const seed = mnemonicToSeedSync(normalizeMnemonic(phrase), '');
  return WALLET_PATHS.map((p) => ({ ...p, address: atPath(seed, p.path).publicKey.toBase58() }));
}

// ─── Node keys from the wallet phrase ───

/**
 * Node keys live on their own account number, never on the ones wallets hand out for a person's
 * accounts (m/44'/501'/N'/0' and m/44'/501'/N'). A node key is copied to the node's server, so it
 * must never be the same key as somebody's personal account. solana-keygen: `prompt://?key=7368/N`.
 */
export const NODE_KEY_ACCOUNT = 7368;

export function nodeKeyPath(index: number): string {
  if (!Number.isInteger(index) || index < 0 || index >= HARDENED) throw new Error(`Invalid node key number "${index}".`);
  return `m/44'/501'/${NODE_KEY_ACCOUNT}'/${index}'`;
}

/** The node keys of a wallet phrase, by number (the slow phrase step runs once). */
export function nodeKeysFromMnemonic(phrase: string): (index: number) => Keypair {
  if (!isValidMnemonic(phrase)) throw new Error('That is not a valid recovery phrase.');
  const seed = mnemonicToSeedSync(normalizeMnemonic(phrase), '');
  return (index) => Keypair.fromSeed(slip10Derive(seed, nodeKeyPath(index)));
}

export function nodeKeypairFromMnemonic(phrase: string, index: number): Keypair {
  return nodeKeysFromMnemonic(phrase)(index);
}

/** Parse a solana-keygen JSON file body (64-byte array). */
export function keypairFromJson(body: string): Keypair {
  let arr: unknown;
  try {
    arr = JSON.parse(body);
  } catch {
    // Fixed text, on purpose: the parser's own message quotes the file, and the file is a secret
    // (key numbers, or a recovery phrase saved in the wrong place). Nothing of it may reach the
    // screen or the log.
    throw new Error('That key file is not valid JSON (expected a JSON array of 64 numbers, as written by solana-keygen).');
  }
  if (!Array.isArray(arr) || arr.length !== 64 || !arr.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) {
    throw new Error('That key file is not a Solana key (expected a JSON array of 64 numbers, as written by solana-keygen).');
  }
  try {
    return Keypair.fromSecretKey(Uint8Array.from(arr as number[]));
  } catch {
    // 64 numbers whose second half is not the public key of the first. No cause attached: an
    // error about key material must not travel with the message.
    throw new Error('That key file is not a Solana key (expected a JSON array of 64 numbers, as written by solana-keygen).');
  }
}

/** solana-keygen JSON for a keypair — what dvpnd/dvpnctl read from keys/*.json. */
export function keypairToJson(kp: Keypair): string {
  return JSON.stringify(Array.from(kp.secretKey));
}

/** True for a base58 public key on the ed25519 curve (a wallet, not a PDA). */
const BASE58_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export function isWalletAddress(addr: string): boolean {
  if (typeof addr !== 'string') return false;
  const text = addr.trim();
  if (!BASE58_ADDRESS.test(text)) return false;
  let pk: PublicKey;
  try {
    pk = new PublicKey(text);
  } catch (err) {
    // Base58 text that does not decode to 32 bytes. Any other failure is a fault, not an answer.
    if (err instanceof Error && /invalid public key/i.test(err.message)) return false;
    throw err;
  }
  return PublicKey.isOnCurve(pk.toBytes());
}

/**
 * Longest memo a Send may carry, in UTF-8 bytes. The largest send (SOL + tDVPN + new tDVPN account +
 * priority fee) plus this memo stays inside Solana's 1,232-byte transaction; a longer memo failed at send
 * as "transaction too large" (tests/unit/wallet-lifecycle.test.ts).
 */
export const MEMO_MAX_BYTES = 512;

export function memoBytes(text: string): number {
  return new TextEncoder().encode(text).length;
}

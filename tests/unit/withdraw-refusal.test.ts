import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { isSolanaAddress, withdrawRefusal } from '../../src/main/services/validate';

// Found live on devnet, 2026-12-13: a withdrawal to a bad address first moved the node's revenue to
// the node key and only then refused the address.

const WALLET = 'GS7obxE99A7x2wYzQhs8abMGUhBPFYVjCYwEPQFzEJqq';

describe('a withdrawal is refused before anything is sent', () => {
  it('knows a Solana address from other text', () => {
    expect(isSolanaAddress(WALLET)).toBe(true);
    expect(isSolanaAddress('11111111111111111111111111111111')).toBe(true);
    expect(isSolanaAddress('notanaddress')).toBe(false);
    expect(isSolanaAddress('')).toBe(false);
    // Base58 has no 0, O, I or l.
    expect(isSolanaAddress(WALLET.replace('G', '0'))).toBe(false);
    // The right letters, the wrong length once decoded.
    expect(isSolanaAddress(WALLET.slice(0, 34))).toBe(false);
    expect(isSolanaAddress(`${WALLET} `)).toBe(false);
  });

  it('refuses a bad address and an amount that is not above zero', () => {
    expect(withdrawRefusal('notanaddress', undefined)).toMatch(/not a valid Solana address/);
    // Valid addresses that are no wallets: off the curve, so the send after the first transaction fails.
    for (const a of ['11111111111111111111111111111112z', '9ynMXMfC2CQgNCbG6bvkuB5MwrA73yYvUDDH1PfHt3Qn']) {
      expect(isSolanaAddress(a), a).toBe(true);
      expect(withdrawRefusal(a, undefined), a).toMatch(/not a wallet/);
    }
    expect(withdrawRefusal(WALLET, 0)).toMatch(/more than zero/);
    expect(withdrawRefusal(WALLET, -1)).toMatch(/more than zero/);
    expect(withdrawRefusal(WALLET, Number.NaN)).toMatch(/more than zero/);
    expect(withdrawRefusal(WALLET, undefined)).toBeUndefined();
    expect(withdrawRefusal(WALLET, 0.05)).toBeUndefined();
  });

  it('is asked in withdrawFromNode before the chain is read or a transaction is built', () => {
    const source = readFileSync(path.join(__dirname, '../../src/main/services/node-manager.ts'), 'utf8');
    const start = source.indexOf('export async function withdrawFromNode(');
    const body = source.slice(start, source.indexOf('\n}\n', start));
    const refusal = body.indexOf('withdrawRefusal(dest, asked)');
    expect(refusal).toBeGreaterThan(0);
    for (const later of ['readNodeAccount(', 'ensureNodeKeyGas(', 'withdrawRevenueDirect(', 'sendFrom(']) {
      expect(body.indexOf(later), later).toBeGreaterThan(refusal);
    }
    // Withdrawing must never need Docker or a server connection (owner, 2026-12-14).
    for (const docker of ['withChainCtl(', 'chainNode(', 'cachedParams(']) expect(body, docker).not.toContain(docker);
    // A send that failed leaves no payout row: the row is written only for a send that succeeded.
    // The address it went to is filed with it (earn_payouts.destination: export and screens).
    expect(body).toContain("if (res.ok) recordEarningsPayout(node, amount, 'withdraw', res.txHash, dest);");
  });
});

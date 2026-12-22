import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// ─── Every read that accepts an older answer, and why (data efficiency pass 3) ───
// account-cache.ts, wallet.fetchBalances and solana-client.healthAll read the chain now unless the caller passes
// maxAgeMs. A money decision (sizing a payment, a top-up, a withdrawal, a removal) never passes one. This lists each
// call that does, with its age and reason: a new one fails here until it is added, so nobody decides on a cached
// value by accident. The ages come from the pace of the page or job that shows the value (poll.ts), or are named.

const sources = (fs.readdirSync('src/main', { recursive: true }) as string[])
  .filter((f) => /\.ts$/.test(f) && !/\.test\./.test(f))
  .map((f) => path.join('src/main', f).replace(/\\/g, '/'));

/** `file: age` for each call that passes maxAgeMs (declarations and plain forwarding of a parameter left out). */
function agedReads(): string[] {
  const out: string[] = [];
  for (const f of sources) {
    for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
      if (/^\s*(\/\/|\*)/.test(line)) continue;
      for (const m of line.matchAll(/\{\s*maxAgeMs(?::\s*([^}]+?))?\s*\}/g)) {
        if (/function |opts: \{|age: \{|\?: number/.test(line)) continue; // a declaration
        out.push(`${path.basename(f)}: ${(m[1] ?? 'maxAgeMs').trim()}`);
      }
    }
  }
  return [...new Set(out)].sort();
}

/** The reads that may be older, each with the reason it is not a money decision. */
const ALLOWED: Record<string, string> = {
  'chain-read.ts: PARAMS_TTL_MS': 'program settings (fee rate) for display; changed by the program owner only',
  'chain-read.ts: PROVIDER_TTL_MS': 'a subscription provider for the Subscriptions page',
  'deploy.ts: 10 * 60_000': 'the chain clock offset (seconds of drift), not an amount',
  'test-channels.ts: 10 * 60_000': 'the chain clock offset, not an amount',
  'node-manager.ts: viewAgeMs(\'nodes\')': 'node account for the Nodes page, at the page pace',
  'node-manager.ts: CLOCK_AGE_MS': 'the chain clock offset for an unbonding date shown',
  'node-manager.ts: Math.max(maxAgeMs, CLOCK_AGE_MS)': 'the chain clock offset in the node check',
  'node-manager.ts: everyMs(\'settle\')': 'a lease end for the usage record, at the settle pace',
  'node-manager.ts: maxAgeMs': 'the node check (chainFacts, liveStatus, balances) at chainAgeMs(): status shown, decisions read again',
  'wallet.ts: opts.maxAgeMs': 'refreshWalletBalance for the wallet shown; sending reads fetchBalances fresh',
};

describe('cache freshness', () => {
  it('a read is fresh unless the caller asks otherwise', () => {
    const cache = fs.readFileSync('src/main/services/account-cache.ts', 'utf8');
    expect(cache).toMatch(/const maxAge = opts\.maxAgeMs \?\? 0;/);
    const wallet = fs.readFileSync('src/main/services/wallet.ts', 'utf8');
    expect(wallet).toMatch(/export async function fetchBalances\(address: string, age: \{ maxAgeMs\?: number \} = \{\}\)/);
  });

  it('every read that accepts an older answer is listed with its reason', () => {
    const found = agedReads();
    expect(found.length).toBeGreaterThan(5);
    expect(found.filter((r) => !ALLOWED[r])).toEqual([]);
    for (const k of Object.keys(ALLOWED)) expect(found, k).toContain(k);
  });

  it('the money paths read the chain fresh', () => {
    const text = (f: string): string => fs.readFileSync(f, 'utf8');
    const body = (src: string, start: RegExp): string => {
      const at = src.search(start);
      expect(at, String(start)).toBeGreaterThanOrEqual(0);
      let depth = 0;
      for (let i = src.indexOf('{', at); i < src.length; i++) {
        if (src[i] === '{') depth += 1;
        else if (src[i] === '}' && --depth === 0) return src.slice(at, i + 1);
      }
      return src.slice(at);
    };
    const nm = text('src/main/services/node-manager.ts');
    const money = [
      body(nm, /async function topUpNodeKey\(/),
      body(nm, /async function ensureNodeTokenAccount\(/),
      text('src/main/services/program-tx.ts'),
    ];
    for (const code of money) expect(code).not.toMatch(/maxAgeMs/);
  });
});

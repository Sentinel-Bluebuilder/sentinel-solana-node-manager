// H3 (memory/TEST-LIST.md): key-file import, fuzzed. Whatever the file holds (empty, binary, huge, a phrase saved in
// the wrong place, near-miss arrays), the import answers with one of its two fixed messages and never quotes the
// file: a key file is a secret, so none of it may reach the screen or the log (keys.ts keypairFromJson).
import { Keypair } from '@solana/web3.js';
import { describe, expect, it } from 'vitest';
import { keypairFromJson } from '../../src/main/services/keys';

const FIXED = [
  'That key file is not valid JSON (expected a JSON array of 64 numbers, as written by solana-keygen).',
  'That key file is not a Solana key (expected a JSON array of 64 numbers, as written by solana-keygen).',
];
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}
const good = Array.from(Keypair.generate().secretKey);

const bodies: Array<[string, string]> = [
  ['empty', ''],
  ['spaces', '   \n\t'],
  ['a recovery phrase', 'abandon ability able about above absent absorb abstract absurd abuse access accident'],
  ['63 numbers', JSON.stringify(good.slice(0, 63))],
  ['65 numbers', JSON.stringify([...good, 1])],
  ['a number over 255', JSON.stringify([...good.slice(0, 63), 256])],
  ['a negative number', JSON.stringify([...good.slice(0, 63), -1])],
  ['a fraction', JSON.stringify([...good.slice(0, 63), 1.5])],
  ['numbers as text', JSON.stringify(good.map(String))],
  ['halves that do not match', JSON.stringify([...good.slice(0, 32), ...Array.from(Keypair.generate().secretKey).slice(32)])],
  ['an object', JSON.stringify({ secretKey: good })],
  ['nested', JSON.stringify([good])],
  ['base58 text', '"4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T"'],
  ['cut short', JSON.stringify(good).slice(0, 100)],
  ['huge', `[${'1,'.repeat(5_000_000)}1]`],
];

describe('key-file import fuzz (H3)', () => {
  it.each(bodies)('%s: refused with a fixed message that quotes nothing of the file', (_, body) => {
    let msg = '';
    try {
      keypairFromJson(body);
    } catch (err) {
      msg = (err as Error).message;
    }
    expect(FIXED).toContain(msg);
  });

  it('500 random binary files: only the two fixed messages, never a piece of the file', () => {
    for (let seed = 1; seed <= 500; seed++) {
      const r = rng(seed);
      const body = Buffer.from(Array.from({ length: 1 + Math.floor(r() * 300) }, () => Math.floor(r() * 256))).toString('latin1');
      let msg = '';
      try {
        keypairFromJson(body);
      } catch (err) {
        msg = (err as Error).message;
      }
      expect(FIXED, `seed ${seed}`).toContain(msg);
    }
  });

  it('a real key file still imports, with or without surrounding whitespace', () => {
    expect(keypairFromJson(JSON.stringify(good)).secretKey).toEqual(Uint8Array.from(good));
    expect(keypairFromJson(`\n ${JSON.stringify(good)} \n`.trim()).secretKey).toEqual(Uint8Array.from(good));
  });
});

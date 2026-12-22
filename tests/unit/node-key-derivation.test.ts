import { describe, expect, it } from 'vitest';
import { randomBytes, randomInt } from 'node:crypto';
import { entropyToMnemonic, mnemonicToSeedSync } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english';
import { Keypair } from '@solana/web3.js';
import { HDKey } from 'micro-key-producer/slip10.js';
import fixture from './fixtures-solana-hd.json';
import { keypairFromMnemonic, newMnemonic, nodeKeyPath, nodeKeypairFromMnemonic, slip10Derive } from '../../src/main/services/keys';

const addressAt = (phrase: string, passphrase: string, path: string): string =>
  Keypair.fromSeed(slip10Derive(mnemonicToSeedSync(phrase, passphrase), path)).publicKey.toBase58();

describe('derivation matches what other Solana wallets publish', () => {
  it.each(fixture.cases.map((c) => [c.source, c.path, c] as const))('%s %s', (_source, _path, c) => {
    expect(addressAt(c.mnemonic, c.passphrase, c.path)).toBe(c.address);
  });

  it('covers account numbers above 0, where one node differs from the next', () => {
    expect(fixture.cases.filter((c) => !/501'\/0'/.test(c.path)).length).toBeGreaterThan(8);
  });
});

describe('node keys from the wallet phrase', () => {
  const PHRASE = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';

  it('agrees with an independent library on random phrases and numbers', () => {
    // NODE_KEY_PAIRS=5000 for the full run; seeds cost 2048 hash rounds each.
    const phrases = Number(process.env.NODE_KEY_PAIRS ?? 500) / 25;
    for (let p = 0; p < phrases; p++) {
      const phrase = entropyToMnemonic(randomBytes(p % 2 ? 16 : 32), wordlist);
      const root = HDKey.fromMasterSeed(mnemonicToSeedSync(phrase));
      const seed = mnemonicToSeedSync(phrase);
      for (let i = 0; i < 25; i++) {
        const path = nodeKeyPath(i < 5 ? i : randomInt(0, 0x7fffffff));
        expect(Buffer.from(slip10Derive(seed, path)).toString('hex')).toBe(Buffer.from(root.derive(path).privateKey).toString('hex'));
      }
    }
  }, 120_000);

  it('gives the addresses solana-keygen gives for prompt://?key=7368/N', () => {
    for (const [index, address] of Object.entries(fixture.solanaKeygen.addresses)) {
      expect(nodeKeypairFromMnemonic(fixture.solanaKeygen.mnemonic, Number(index)).publicKey.toBase58()).toBe(address);
    }
    expect(Object.keys(fixture.solanaKeygen.addresses).length).toBeGreaterThan(2);
  });

  it('is never one of the accounts wallets hand out for a person', () => {
    const phrase = newMnemonic();
    const seed = mnemonicToSeedSync(phrase);
    const at = (path: string) => Keypair.fromSeed(slip10Derive(seed, path)).publicKey.toBase58();
    const personal = new Set<string>([at("m/44'/501'")]);
    for (let n = 0; n < 256; n++) {
      personal.add(at(`m/44'/501'/${n}'`));
      personal.add(at(`m/44'/501'/${n}'/0'`));
    }
    personal.add(keypairFromMnemonic(phrase).publicKey.toBase58());
    expect(personal.size).toBe(513);
    const nodes = Array.from({ length: 256 }, (_, i) => nodeKeypairFromMnemonic(phrase, i).publicKey.toBase58());
    expect(new Set(nodes).size).toBe(256);
    expect(nodes.filter((a) => personal.has(a))).toEqual([]);
  }, 30_000);

  it('is the same for the same phrase however it is typed, and different for another', () => {
    const a = nodeKeypairFromMnemonic(PHRASE, 3).publicKey.toBase58();
    expect(nodeKeypairFromMnemonic(`  ${PHRASE.toUpperCase().replace(/ /g, '   ')}\n`, 3).publicKey.toBase58()).toBe(a);
    expect(nodeKeypairFromMnemonic(PHRASE, 4).publicKey.toBase58()).not.toBe(a);
    expect(nodeKeypairFromMnemonic(newMnemonic(), 3).publicKey.toBase58()).not.toBe(a);
  });

  it('refuses numbers and phrases that are not valid', () => {
    for (const bad of [-1, 1.5, Number.NaN, 0x80000000, Infinity]) expect(() => nodeKeyPath(bad), String(bad)).toThrow(/Invalid node key number/);
    expect(nodeKeyPath(0x7fffffff)).toBe("m/44'/501'/7368'/2147483647'");
    expect(() => nodeKeypairFromMnemonic('abandon abandon abandon', 0)).toThrow(/valid recovery phrase/);
  });
});

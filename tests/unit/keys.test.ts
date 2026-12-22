import { describe, expect, it } from 'vitest';
import {
  isValidMnemonic,
  isWalletAddress,
  keypairFromJson,
  keypairFromMnemonic,
  keypairToJson,
  newMnemonic,
  slip10Derive,
  phraseAddresses,
  slip10Master,
} from '../../src/main/services/keys';

describe('SLIP-0010 ed25519 (spec test vector 1)', () => {
  const seed = Buffer.from('000102030405060708090a0b0c0d0e0f', 'hex');

  it('master key and chain code', () => {
    const m = slip10Master(seed);
    expect(m.key.toString('hex')).toBe('2b4be7f19ee27bbf30c667b642d5f4aa69fd169872f8fc3059c08ebae2eb19e7');
    expect(m.chainCode.toString('hex')).toBe('90046a93de5380a72b5e45010748567d5ea02bbf6522f979e05c0d8d8ca9fffb');
  });

  it("m/0'", () => {
    expect(slip10Derive(seed, "m/0'").toString('hex')).toBe('68e0fe46dfb67e368c75379acec591dad19df3cde26e63b93a8e704f1dade7a3');
  });

  it('rejects non-hardened segments', () => {
    expect(() => slip10Derive(seed, 'm/0')).toThrow(/hardened/);
  });
});

describe('mnemonics and keypairs', () => {
  it('generates valid 24-word phrases', () => {
    const m = newMnemonic();
    expect(m.split(' ')).toHaveLength(24);
    expect(isValidMnemonic(m)).toBe(true);
  });

  it('derivation is deterministic and normalizes whitespace/case', () => {
    const m = newMnemonic();
    const a = keypairFromMnemonic(m).publicKey.toBase58();
    const b = keypairFromMnemonic(`  ${m.toUpperCase().replace(/ /g, '   ')} `).publicKey.toBase58();
    expect(a).toBe(b);
  });

  it('rejects an invalid phrase', () => {
    expect(isValidMnemonic('abandon abandon abandon')).toBe(false);
  });

  it('round-trips solana-keygen JSON', () => {
    const kp = keypairFromMnemonic(newMnemonic());
    const back = keypairFromJson(keypairToJson(kp));
    expect(back.publicKey.toBase58()).toBe(kp.publicKey.toBase58());
    expect(JSON.parse(keypairToJson(kp))).toHaveLength(64);
  });

  it('rejects malformed key files', () => {
    expect(() => keypairFromJson('not json')).toThrow(/not valid JSON/);
    expect(() => keypairFromJson('[1,2,3]')).toThrow(/64 numbers/);
  });
});

describe('the addresses of one phrase', () => {
  // Worked out by a separate program (Python, RFC 8032 and SLIP-0010 from scratch), not by this code.
  const phrase = `${'abandon '.repeat(11)}about`;
  const expected = [
    'HAgk14JpMQLgt6rVgv7cBQFJWFto5Dqxi472uT3DKpqk',
    'GjJyeC1r2RgkuoCWMyPYkCWSGSGLcz266EaAkLA27AhL',
    'D2PPQSYFe83nDzk96FqGumVU8JA7J8vj2Rhjc2oXzEi5',
    'EHqmfkN89RJ7Y33CXM6uCzhVeuywHoJXZZLszBHHZy7o',
    'Hh8QwFUA6MtVu1qAoq12ucvFHNwCcVTV7hpWjeY1Hztb',
    '7WktogJEd2wQ9eH2oWusmcoFTgeYi6rS632UviTBJ2jm',
    '3YqEpfo3c818GhvbQ1UmVY1nJxw16vtu4JB9peJXT94k',
    '6nod592sTfEWD3VSVPdQndLMVBCNmMc6ngt7MyGBK21j',
  ];

  it('match a separate implementation, the standard one first', () => {
    const list = phraseAddresses(phrase);
    expect(list.map((w) => w.address)).toEqual(expected);
    expect(list.map((w) => keypairFromMnemonic(phrase, w.path).publicKey.toBase58())).toEqual(expected);
    expect(keypairFromMnemonic(phrase).publicKey.toBase58()).toBe(expected[0]);
  });

  it('refuses any other path', () => {
    expect(() => keypairFromMnemonic(phrase, "m/44'/501'/9'/0'")).toThrow(/Unknown kind/);
  });
});

describe('address validation', () => {
  it('accepts a wallet, rejects bech32 and PDAs', () => {
    expect(isWalletAddress('9enW4xCJrmytnEC6VsJYPbcT2ng3QTUwUkAHSrKR9Xrj')).toBe(true);
    expect(isWalletAddress('sent1lwzpjwcvaqmcre5hx63ez80uyzre49ukacc84u')).toBe(false);
    // User PDA of the wallet above — off-curve, not a wallet.
    expect(isWalletAddress('9ynMXMfC2CQgNCbG6bvkuB5MwrA73yYvUDDH1PfHt3Qn')).toBe(false);
  });

  it('answers false for malformed input without depending on a swallowed exception', () => {
    expect(isWalletAddress('  9enW4xCJrmytnEC6VsJYPbcT2ng3QTUwUkAHSrKR9Xrj  ')).toBe(true);
    expect(isWalletAddress('')).toBe(false);
    expect(isWalletAddress('0OIl'.repeat(10))).toBe(false);
    expect(isWalletAddress('z'.repeat(44))).toBe(false); // base58, but decodes to more than 32 bytes
    expect(isWalletAddress('9enW4xCJ')).toBe(false);
    expect(isWalletAddress(undefined as unknown as string)).toBe(false);
    expect(isWalletAddress({ trim: () => '9enW4xCJrmytnEC6VsJYPbcT2ng3QTUwUkAHSrKR9Xrj' } as unknown as string)).toBe(false);
  });
});

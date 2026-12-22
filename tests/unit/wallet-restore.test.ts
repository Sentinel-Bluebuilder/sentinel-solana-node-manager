import { describe, expect, it } from 'vitest';
import { isValidMnemonic, keypairFromJson, keypairFromMnemonic } from '../../src/main/services/keys';

// Rows A3 and A4 of memory/TEST-MATRIX.md: restoring a wallet gives the address another tool gives.
// The phrases are public test data (made from fixed text) and were never funded. The addresses come from a
// separate Python program (hashlib + cryptography, path m/44'/501'/0'/0'), not from this app's code.

const VECTORS: Array<[number, string, string]> = [
  [12, 'electric monitor gentle copper nerve ordinary solution echo twenty brick cement bench', '42tTD4uQeZ1PAeq4bUCCfPUzsZFRWnW4knCbyp9F1gBh'],
  [15, 'soldier skill best ride tank artefact link food raccoon polar still inmate invest spot always', '3tiV1VRTdFZrqtFYvHJbRtGp8hhyH1Z8T7wvc3XRZi2R'],
  [18, 'visit stem bomb lonely make shallow tomato spatial salute prison swap cable layer find inherit pink audit giggle', '3ioNbKgp4nwmmvDRrWiu178JkaQraMfyv9zUaXpq44QE'],
  [21, 'roof pattern admit danger popular taste share muscle joke below civil swear never island state swing abstract region train cage noble', 'HwF1McvVBu1EBu5JLwJP7fDJckaMq6gkDU3LHPz2a1Ji'],
  [24, 'net tail era plug vicious upgrade warm sense build muscle december name canyon clever awesome giggle gauge rather salt system warrior deliver hotel fox', 'CURvXzBbycd2dhBUaS5rLorJRpULoMy6uXcBRY8Kco4f'],
];

describe('A3: a recovery phrase gives the same address as another tool', () => {
  const shapes: Array<[string, (p: string) => string]> = [
    ['as written', (p) => p],
    ['with extra spaces, tabs and lines', (p) => `  ${p.replace(/ /g, ' \t\n ')}\r\n`],
    ['in capitals', (p) => p.toUpperCase()],
    ['with hard spaces, as copied from a web page', (p) => p.replace(/ /g, ' ')],
  ];
  it.each(VECTORS.flatMap(([n, p, a]) => shapes.map(([how, f]) => [n, how, f(p), a] as const)))('%i words %s', (_n, _how, phrase, address) => {
    expect(isValidMnemonic(phrase)).toBe(true);
    expect(keypairFromMnemonic(phrase).publicKey.toBase58()).toBe(address);
  });

  it.each(VECTORS)('%i words: refuses a wrong word, two swapped words, one word less and one more', (_n, phrase) => {
    const w = phrase.split(' ');
    expect(isValidMnemonic(['sentinelx', ...w.slice(1)].join(' '))).toBe(false);
    expect(isValidMnemonic(w.slice(1).join(' '))).toBe(false);
    expect(isValidMnemonic([...w, 'bench'].join(' '))).toBe(false);
    // The checksum is short (4 bits for 12 words), so one swap can pass by chance: most must be refused.
    const swaps = w.slice(1).map((_x, i) => { const s = [...w]; [s[i], s[i + 1]] = [s[i + 1], s[i]]; return isValidMnemonic(s.join(' ')); });
    expect(swaps.filter(Boolean).length).toBeLessThan(swaps.length / 3);
  });
});

describe('A4: a key file', () => {
  const key = Array.from(keypairFromMnemonic(VECTORS[0][1]).secretKey);

  it('gives the right address', () => {
    expect(keypairFromJson(JSON.stringify(key)).publicKey.toBase58()).toBe(VECTORS[0][2]);
  });

  it.each([
    ['empty', ''], ['an object', '{}'], ['63 numbers', JSON.stringify(key.slice(1))], ['65 numbers', JSON.stringify([...key, 1])],
    ['a number above 255', JSON.stringify([256, ...key.slice(1)])], ['text in the list', JSON.stringify(['1', ...key.slice(1)])], ['another public key', JSON.stringify([...key.slice(0, 32), ...key.slice(0, 32)])],
  ])('refuses %s', (_what, body) => {
    expect(() => keypairFromJson(body)).toThrow(/key file/);
  });

  // The message goes to the screen and can go to the log, so it must not repeat what is in the file.
  it.each([
    ['a recovery phrase as plain text', VECTORS[0][1], /electric|monitor/],
    ['a broken key list', `[${key.join(',')}`, new RegExp(key.slice(0, 3).join(',') + '|' + key.slice(-3).join(','))],
    ['a key list with a letter in it', `[${key.slice(0, 20).join(',')},x,${key.slice(20).join(',')}]`, new RegExp(key.slice(18, 20).join(','))],
  ])('the refusal of %s does not repeat the file', (_what, body, secret) => {
    let said = '';
    try { keypairFromJson(body); } catch (err) { said = (err as Error).message; }
    expect(said).not.toBe('');
    expect(said).not.toMatch(secret);
  });
});

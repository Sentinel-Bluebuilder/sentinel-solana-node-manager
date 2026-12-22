import { describe, expect, it } from 'vitest';
import { assertPrices, priceProblem } from '../../src/shared/price';
import { sshConnectError } from '../../src/main/services/validate';
import { classifySshFailure, wrongLoginMessage } from '../../src/main/services/ssh-failure';

describe('W33, W34: a price the node cannot use is refused before anything changes', () => {
  it.each([
    ['99999999999999999999', 'high'], ['1000000000.1', 'high'], ['Infinity', 'high'],
    ['0.1234567', 'decimals'], ['0.0000001', 'low'], ['0', 'low'], ['', 'low'], ['-1', 'low'], ['abc', 'low'],
    ['0.000001', undefined], ['0.1', undefined], ['0.123456', undefined], ['1000000000', undefined], ['999999999.123456', undefined],
  ] as const)('%s: %s', (value, want) => {
    expect(priceProblem(value)).toBe(want);
  });

  it('the highest price is exact in base units and far inside the node\'s 64-bit range', () => {
    expect(Number.isSafeInteger(1_000_000_000 * 1e6)).toBe(true);
  });

  it('names the problem', () => {
    expect(() => assertPrices([1, 1, 99999999999999999999])).toThrow('cannot be more than 1,000,000,000');
    expect(() => assertPrices([1, 0, 1])).toThrow('greater than 0');
    expect(() => assertPrices([0.002, 0.001, 0.001])).not.toThrow();
  });
});

it('W31: a key file with a passphrase that was not typed asks for it', () => {
  expect(wrongLoginMessage('Cannot parse privateKey: Encrypted private OpenSSH key detected, but no passphrase given')).toMatch(/has a passphrase/);
  expect(wrongLoginMessage('Cannot parse privateKey: Unsupported key format')).toMatch(/could not be read/);
  // The same words on the deploy pages, and Reconnect still knows it for a wrong login.
  for (const raw of ['Cannot parse privateKey: Encrypted private OpenSSH key detected, but no passphrase given', 'Cannot parse privateKey: Unsupported key format', 'Cannot parse privateKey: OpenSSH key integrity check failed -- bad passphrase?']) {
    const said = sshConnectError('h', 22, new Error(raw), true).message;
    expect(said).toBe(wrongLoginMessage(raw));
    expect(said).not.toContain('Cannot parse');
    expect([classifySshFailure(said), wrongLoginMessage(said)]).toEqual(['wrong-login', said]);
  }
});

import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => '.', getAppPath: () => '.', on: () => undefined, isPackaged: false }, safeStorage: {}, BrowserWindow: { getAllWindows: () => [] } }));

import { amountFlag } from '../../src/main/services/cli-args';
import { plainStartError } from '../../src/main/services/docker';

const flag = (v: string) => ({ positional: [], flags: { amount: v } }) as never;

describe('W29: an amount with more decimals than the coin has', () => {
  it.each([['0.1234567', 6], ['0.0000001', 6], ['1e-7', 6], ['0.0000000001', 9]] as const)('%s at %i decimals is refused', (v, d) => {
    expect(() => amountFlag(flag(v), 'amount', d)).toThrow(`more than ${d} decimals`);
  });
  it.each([['0.123456', 6], ['0.1', 6], ['0.3', 6], ['1.500000000', 6], ['0', 6], ['123456789.123456', 6], ['0.000000001', 9], ['13.37', 9]] as const)('%s at %i decimals is taken as typed', (v, d) => {
    expect(amountFlag(flag(v), 'amount', d)).toBe(Number(v));
  });
});

describe('W30: a port that is taken when a node starts', () => {
  it.each([
    '(HTTP code 500) server error - driver failed programming external connectivity on endpoint sentinel-sol-1 (9d97ddc46c1a): Bind for 0.0.0.0:24910 failed: port is already allocated',
    'failed to bind host port for 0.0.0.0:24910: listen tcp4 0.0.0.0:24910: bind: address already in use',
    'driver failed programming external connectivity on endpoint sentinel-sol-1 (9d97): failed to bind host port 0.0.0.0:24910/tcp: address already in use',
    'Ports are not available: exposing port TCP 0.0.0.0:24910 -> 127.0.0.1:0: listen tcp 0.0.0.0:24910: bind: Only one usage',
  ])('%s', (raw) => {
    expect(plainStartError(new Error(raw)).message).toMatch(/^Port 24910 is already in use/);
  });
  it('another failure keeps its own text', () => {
    const err = new Error('no such image');
    expect(plainStartError(err)).toBe(err);
  });
});

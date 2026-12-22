import { describe, expect, it, vi } from 'vitest';

// The chain's clock against this computer's: listing times are shown and judged on this computer's clock.

const c = vi.hoisted(() => ({ chainSec: 0, readAt: 0, fail: false, size: 40, missing: false }));
vi.mock('electron', () => ({ app: { getPath: () => '/tmp/snm-chain-clock', isPackaged: true } }));
vi.mock('../../src/main/services/logger', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('../../src/main/services/account-cache', () => ({
  readAccount: async () => {
    if (c.fail) throw new Error('429 Too Many Requests');
    if (c.missing) return { info: null, slot: 1, readAt: c.readAt };
    const data = Buffer.alloc(c.size);
    if (c.size >= 40) data.writeBigInt64LE(BigInt(c.chainSec), 32);
    return { info: { data, owner: null, lamports: 1, executable: false }, slot: 1, readAt: c.readAt };
  },
}));

const { chainClockOffset, chainSecondsAsLocal, readChainTime } = await import('../../src/main/services/chain-read');

describe('the chain clock', () => {
  it('offset = chain time minus this computer\'s time at the read; the last one is kept when a read fails', async () => {
    Object.assign(c, { chainSec: 1_800_000_000, readAt: 1_800_000_000_000 + 3 * 3_600_000, fail: false }); // this computer 3 h fast
    expect(await chainClockOffset()).toBe(-3 * 3_600_000);
    c.fail = true;
    expect(await chainClockOffset()).toBe(-3 * 3_600_000);
    await expect(readChainTime()).rejects.toThrow(/429/);
  });

  it('a chain time is given on this computer\'s clock', () => {
    // Chain says 12:00; this computer is 3 h fast, so the same moment is 15:00 here.
    expect(chainSecondsAsLocal(Date.parse('2026-12-15T12:00:00Z') / 1000, -3 * 3_600_000)).toBe('2026-12-15T15:00:00.000Z');
    expect(chainSecondsAsLocal(Date.parse('2026-12-15T12:00:00Z') / 1000, 0)).toBe('2026-12-15T12:00:00.000Z');
  });
});

describe('a clock account that is not what it should be', () => {
  it('missing or of another size: refused, and the last offset is kept', async () => {
    Object.assign(c, { chainSec: 1_800_000_000, readAt: 1_800_000_000_000 - 60_000, fail: false, size: 40, missing: false });
    expect(await chainClockOffset()).toBe(60_000);
    Object.assign(c, { missing: true });
    await expect(readChainTime()).rejects.toThrow('The clock on chain could not be read.');
    expect(await chainClockOffset()).toBe(60_000);
    Object.assign(c, { missing: false, size: 48 });
    await expect(readChainTime()).rejects.toThrow('The clock on chain could not be read.');
    Object.assign(c, { size: 39 });
    await expect(readChainTime()).rejects.toThrow('The clock on chain could not be read.');
    expect(await chainClockOffset()).toBe(60_000);
    Object.assign(c, { size: 40 });
    expect(await readChainTime()).toBe(1_800_000_000_000);
  });
});

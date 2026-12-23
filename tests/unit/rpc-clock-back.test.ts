import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/snm-test', getVersion: () => '0.0.0', on: () => undefined, isPackaged: false },
  safeStorage: { isEncryptionAvailable: () => false },
  BrowserWindow: { getAllWindows: () => [] },
}));

// ─── RPC rests and deadlines across a clock set back ───
// Same class as A16-3: rpc-gateway timed its rests on Date.now, so a computer clock set back 1 h kept a server that
// rested 30 s ("no calls left on its plan", "did not answer") resting for the hour, and stretched every deadline by it.

afterEach(() => {
  vi.useRealTimers();
});

describe('rpc-gateway timing when the clock goes back', () => {
  it('a 30 s rest ends within about 30 s even when the clock was set back 1 h meanwhile', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    vi.setSystemTime(new Date('2026-12-24T12:00:00Z'));
    const { serverFor, forgetServers } = await import('../../src/main/services/rpc-gateway');
    forgetServers();
    const s = serverFor('https://rest-clock.test');
    s.rest('credits', 30_000, 'test');
    expect(s.resting()).toBe(true);
    vi.setSystemTime(new Date('2026-12-24T11:00:05Z')); // clock set back about 1 h, 5 s after the rest began
    expect(s.resting()).toBe(true);
    // The 5 s before the step back are not seen (nothing read the clock), so the rest ends at most that much later.
    vi.advanceTimersByTime(31_000);
    expect(s.resting()).toBe(false);
  });

  it('clockNow never goes back', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-24T12:00:00Z'));
    const { clockNow } = await import('../../src/main/services/rpc-gateway');
    const a = clockNow();
    vi.setSystemTime(new Date('2026-12-24T10:00:00Z'));
    const b = clockNow();
    expect(b).toBeGreaterThanOrEqual(a);
  });

  it('the gateway reads wall time only for HTTP Retry-After dates', () => {
    const src = readFileSync(path.join(__dirname, '../../src/main/services/rpc-gateway.ts'), 'utf8');
    const uses = src.split('\n').filter((l) => l.includes('Date.now()'));
    // Two inside clockNow itself, one for retryAfterMs's HTTP date.
    expect(uses.length).toBe(3);
    expect(uses.some((l) => l.includes('retryAfterMs'))).toBe(true);
  });
});

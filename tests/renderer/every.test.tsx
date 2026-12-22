import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// ─── A page's repeat read slows down while nobody looks (lib/every.ts) ───
// Counts reads: an Earnings card left open on a hidden window for an hour, then one movement.

let hidden = false;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  hidden = false;
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
  vi.resetModules();
});
afterEach(() => {
  vi.useRealTimers();
});

const minutes = (n: number): Promise<void> => vi.advanceTimersByTimeAsync(n * 60_000);
function hide(now: boolean): void {
  hidden = now;
  document.dispatchEvent(new Event('visibilitychange'));
}
const move = (): void => void window.dispatchEvent(new Event('pointermove'));

describe('every', () => {
  it('reads every minute while somebody looks', async () => {
    const { every } = await import('../../src/renderer/src/lib/every');
    let reads = 0;
    const loop = every(() => reads++, 60_000);
    for (let i = 0; i < 4; i++) {
      await minutes(1);
      move();
    }
    expect(reads).toBe(4);
    loop.stop();
  });

  it('a hidden window reads at the away pace: 12 in an hour instead of 60', async () => {
    const { every, AWAY_PAGE_MS } = await import('../../src/renderer/src/lib/every');
    let reads = 0;
    const loop = every(() => reads++, 60_000);
    hide(true);
    await minutes(60);
    expect(AWAY_PAGE_MS).toBe(300_000);
    expect(reads).toBe(12);
    loop.stop();
  });

  it('nobody at the computer for 5 minutes counts as away too', async () => {
    const { every } = await import('../../src/renderer/src/lib/every');
    let reads = 0;
    const loop = every(() => reads++, 60_000);
    await minutes(60); // no input at all
    expect(reads).toBeLessThanOrEqual(5 + 11); // the first 5 minutes at full pace, then every 5 minutes
    expect(reads).toBeGreaterThanOrEqual(14);
    loop.stop();
  });

  it('the first movement after being away reads at once', async () => {
    const { every } = await import('../../src/renderer/src/lib/every');
    let reads = 0;
    const loop = every(() => reads++, 60_000);
    hide(true);
    await minutes(3);
    expect(reads).toBe(0);
    hide(false);
    expect(reads).toBe(1);
    move();
    expect(reads).toBe(1); // not twice
    loop.stop();
  });

  it('stop ends every read', async () => {
    const { every } = await import('../../src/renderer/src/lib/every');
    let reads = 0;
    every(() => reads++, 60_000).stop();
    await minutes(10);
    hide(true);
    hide(false);
    expect(reads).toBe(0);
  });
});

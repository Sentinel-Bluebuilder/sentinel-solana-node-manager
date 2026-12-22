import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// ─── Screens read their records again after each node read (lib/node-read.ts) ───
// The background reads a running node about once a minute, also while nobody looks: the measure lane saw the Overview
// read its usage record 26 times in 25 minutes without input (live lane eff1, 12-21). Nobody sees those reads.

vi.mock('../../src/renderer/src/store/app', () => ({ useApp: { getState: () => ({ wallet: { address: 'W' } }) } }));

let send: ((u: { wallet: string; nodeId: string }) => void) | undefined;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
  (window as unknown as { api: unknown }).api = {
    nodes: { onLiveStatus: (fn: typeof send) => ((send = fn), () => (send = undefined)) },
  };
  vi.resetModules();
});
afterEach(() => {
  vi.useRealTimers();
});

const minutes = (n: number): Promise<void> => vi.advanceTimersByTimeAsync(n * 60_000);
const move = (): void => void window.dispatchEvent(new Event('pointermove'));
/** A node read every minute for `n` minutes, as the background does for a running node. */
async function nodeReads(n: number): Promise<void> {
  for (let i = 0; i < n; i++) {
    send?.({ wallet: 'W', nodeId: 'a' });
    await minutes(1);
  }
}

describe('onNodeRead', () => {
  it('reads again after each node read while somebody is there', async () => {
    const { onNodeRead } = await import('../../src/renderer/src/lib/node-read');
    let reads = 0;
    const stop = onNodeRead(() => reads++);
    for (let i = 0; i < 4; i++) {
      move();
      await nodeReads(1);
    }
    expect(reads).toBe(4);
    stop();
  });

  it('nobody there: the reads wait, and one read follows the first movement', async () => {
    const { onNodeRead } = await import('../../src/renderer/src/lib/node-read');
    let reads = 0;
    const stop = onNodeRead(() => reads++);
    await nodeReads(25);
    expect(reads).toBe(5); // the first 5 minutes still count as somebody there; was 25
    move();
    await minutes(0.05);
    expect(reads).toBe(6);
    move();
    await minutes(1);
    expect(reads).toBe(6); // nothing new to read: no second read on return
    stop();
  });

  it('stopped while away: no read on return', async () => {
    const { onNodeRead } = await import('../../src/renderer/src/lib/node-read');
    let reads = 0;
    const stop = onNodeRead(() => reads++);
    await nodeReads(10);
    stop();
    const before = reads;
    move();
    await minutes(1);
    expect(reads).toBe(before);
  });
});

import { describe, expect, it } from 'vitest';
import { keyedLimit, keyedShare, limitConcurrency } from '../../src/main/services/validate';

// ─── Status checks at 1,000 nodes: a cap overall, a cap per server, one check per node ───

const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('limitConcurrency', () => {
  it('never runs more than the limit, even with 1,000 queued, and runs them all', async () => {
    const slots = limitConcurrency(16);
    let live = 0;
    let peak = 0;
    const results = await Promise.all(
      Array.from({ length: 1000 }, (_, i) =>
        slots(async () => {
          live++;
          peak = Math.max(peak, live);
          await tick(i % 3);
          live--;
          return i;
        }),
      ),
    );
    expect(peak).toBe(16);
    expect(results).toHaveLength(1000);
    expect(results[999]).toBe(999);
  });

  it('a newcomer cannot squeeze in while a slot passes to a waiter', async () => {
    const slots = limitConcurrency(1);
    let live = 0;
    let peak = 0;
    const job = async () => {
      live++;
      peak = Math.max(peak, live);
      await tick(5);
      live--;
    };
    const a = slots(job);
    const b = slots(job); // waits
    await tick(6); // a finishes and hands its slot to b
    const c = slots(job); // arrives right then
    await Promise.all([a, b, c]);
    expect(peak).toBe(1);
  });

  it('a failed job frees its slot', async () => {
    const slots = limitConcurrency(1);
    await expect(slots(async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    await expect(slots(async () => 'next')).resolves.toBe('next');
  });
});

describe('keyedLimit', () => {
  it('caps each server separately', async () => {
    const perServer = keyedLimit(4);
    const live = new Map<string, number>();
    const peak = new Map<string, number>();
    await Promise.all(
      Array.from({ length: 40 }, (_, i) => {
        const host = i % 2 ? 'a' : 'b';
        return perServer(host, async () => {
          live.set(host, (live.get(host) ?? 0) + 1);
          peak.set(host, Math.max(peak.get(host) ?? 0, live.get(host)!));
          await tick(2);
          live.set(host, live.get(host)! - 1);
        });
      }),
    );
    expect(peak.get('a')).toBe(4);
    expect(peak.get('b')).toBe(4);
  });
});

describe('keyedShare', () => {
  it('callers for the same node share the check in flight; a later call starts a new one', async () => {
    const share = keyedShare();
    let runs = 0;
    const check = () => share('node-1', async () => {
      runs++;
      await tick(5);
      return runs;
    });
    const [x, y, z] = await Promise.all([check(), check(), check()]);
    expect([x, y, z]).toEqual([1, 1, 1]);
    expect(await check()).toBe(2);
  });

  it('a failed check is not reused', async () => {
    const share = keyedShare();
    await expect(share('n', async () => { throw new Error('down'); })).rejects.toThrow('down');
    await expect(share('n', async () => 'up')).resolves.toBe('up');
  });
});

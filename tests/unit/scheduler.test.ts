import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POLL_DEFAULTS, POLL_JOBS, POLL_JOB_NAMES, TIMER_JOBS, awayPaces, callsPerDay, validPoll } from '../../src/shared/poll';

vi.mock('../../src/main/services/logger', () => ({ log: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() } }));
const s = await import('../../src/main/services/scheduler');

let online = true;
beforeEach(() => {
  vi.useFakeTimers();
  s.resetSchedulerForTests();
  online = true;
});
afterEach(() => {
  s.resetSchedulerForTests();
  vi.useRealTimers();
});
const minutes = (n: number) => vi.advanceTimersByTimeAsync(n * 60_000);

describe('background timers', () => {
  it('run at their pace, and a new pace works without a restart', async () => {
    const wallet = vi.fn(async () => undefined);
    s.registerJob('wallet', wallet);
    s.startScheduler({ online: () => online });
    await minutes(10);
    expect(wallet.mock.calls.length).toBeGreaterThanOrEqual(9);
    expect(wallet.mock.calls.length).toBeLessThanOrEqual(12);
    wallet.mockClear();
    s.setPaces({ walletRefreshIntervalSec: 10 });
    await minutes(5);
    expect(wallet.mock.calls.length).toBeGreaterThanOrEqual(25);
  });

  it('run together, so they share their calls', async () => {
    const at: Record<string, number[]> = { wallet: [], nodes: [] };
    for (const n of ['wallet', 'nodes'] as const) s.registerJob(n, async () => void at[n].push(Date.now()));
    s.startScheduler();
    await minutes(60);
    const apart = at.wallet.filter((t) => !at.nodes.includes(t)).length;
    expect(apart / at.wallet.length).toBeLessThan(0.1);
  });

  it('slow down while the window is hidden, stop offline, and catch up at once', async () => {
    const wallet = vi.fn(async () => undefined);
    s.registerJob('wallet', wallet);
    s.startScheduler({ online: () => online });
    await minutes(1);
    s.setHidden(true);
    wallet.mockClear();
    await minutes(30);
    expect(wallet.mock.calls.length).toBeGreaterThanOrEqual(5);
    expect(wallet.mock.calls.length).toBeLessThanOrEqual(7);
    online = false;
    wallet.mockClear();
    await minutes(30);
    expect(wallet).not.toHaveBeenCalled();
    online = true;
    s.setHidden(false);
    await vi.advanceTimersByTimeAsync(1_100);
    expect(wallet).toHaveBeenCalledTimes(1);
  });

  it('slow down when nobody touches the computer, and the first movement refreshes at once', async () => {
    const wallet = vi.fn(async () => undefined);
    let idle = 0;
    s.registerJob('wallet', wallet);
    s.startScheduler({ idleSec: () => idle });
    await minutes(1);
    expect(s.isHidden()).toBe(false);
    idle = s.AWAY_SEC;
    const seen = wallet.mock.calls.length;
    while (wallet.mock.calls.length === seen) await vi.advanceTimersByTimeAsync(1_000);
    wallet.mockClear();
    await minutes(30);
    expect(s.isHidden()).toBe(true);
    expect(wallet.mock.calls.length).toBeLessThanOrEqual(7);
    const before = wallet.mock.calls.length;
    while (wallet.mock.calls.length === before) await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(100_000);
    idle = 0;
    wallet.mockClear();
    await vi.advanceTimersByTimeAsync(1_100);
    expect(wallet).toHaveBeenCalledTimes(1);
    s.pinHidden(true);
    expect(s.isHidden()).toBe(true);
  });

  it('never run twice at once, and a failure does not stop them', async () => {
    let running = 0;
    let most = 0;
    s.registerJob('nodes', async () => {
      most = Math.max(most, ++running);
      await new Promise((r) => setTimeout(r, 150_000));
      running--;
      throw new Error('rpc');
    });
    const runs: boolean[] = [];
    s.onJobRun((r) => runs.push(r.ok));
    s.startScheduler();
    await minutes(15);
    expect(most).toBe(1);
    expect(runs.length).toBeGreaterThan(3);
    expect(runs).not.toContain(true);
  });

  it('a job registered again while it runs does not get a second run beside the first', async () => {
    let running = 0;
    let most = 0;
    const slow = async (): Promise<void> => {
      most = Math.max(most, ++running);
      await new Promise((r) => setTimeout(r, 120_000));
      running--;
    };
    s.registerJob('nodes', slow);
    s.startScheduler();
    await vi.advanceTimersByTimeAsync(6_000);
    expect(running).toBe(1);
    s.registerJob('nodes', slow); // the background started again (startPoller after stopPoller)
    await vi.advanceTimersByTimeAsync(30_000);
    expect(most).toBe(1);
  });

  it('a hidden window lets chain values get older, while the node check keeps its pace', () => {
    expect([s.everyMs('nodes'), s.chainAgeMs()]).toEqual([60_000, 30_000]);
    s.setHidden(true);
    expect(s.everyMs('nodes')).toBe(60_000);
    expect(s.chainAgeMs()).toBe(295_000);
    expect(s.viewAgeMs('nodes')).toBeGreaterThan(300_000);
  });

  it('the pace check sees a job that is early or missing', () => {
    const due = [{ name: 'wallet' as const, everyMs: 60_000 }];
    const runs = (...at: number[]) => at.map((x) => ({ name: 'wallet' as const, at: x, ms: 1, ok: true }));
    expect(s.checkPaces(due, runs(0, 60_000, 121_000), 180_000)[0].ok).toBe(true);
    expect(s.checkPaces(due, runs(0, 20_000), 70_000)[0]).toMatchObject({ ok: false, why: 'ran too early' });
    expect(s.checkPaces(due, runs(0), 300_000)[0].ok).toBe(false);
  });
});

describe('the job table', () => {
  it('has a setting, sane limits and a command for every job', () => {
    for (const j of POLL_JOB_NAMES) {
      const { def, min, max } = POLL_JOBS[j];
      expect(def >= min && def <= max && min >= 10, j).toBe(true);
      expect([validPoll(j, min), validPoll(j, String(max)), validPoll(j, min - 1), validPoll(j, max + 1), validPoll(j, 60.5), validPoll(j, '')]).toEqual([min, max, null, null, null, null]);
    }
    expect(validPoll('constructor', 60)).toBeNull();
  });

  it('the timers are the ones that are registered', () => {
    const src = ['background', 'node-manager'].map((f) => fs.readFileSync(`src/main/services/${f}.ts`, 'utf8')).join('\n');
    expect([...src.matchAll(/registerJob\('(\w+)'/g)].map((m) => m[1]).sort()).toEqual([...TIMER_JOBS].sort());
  });

  it('every other pace is used where its data is read', () => {
    const src = (fs.readdirSync('src/main', { recursive: true }) as string[]).filter((f) => f.endsWith('.ts')).map((f) => fs.readFileSync(`src/main/${f}`, 'utf8')).join('\n');
    for (const j of POLL_JOB_NAMES.filter((x) => !TIMER_JOBS.includes(x))) expect(src, j).toContain(j === 'hidden' ? `paceMs('${j}')` : `everyMs('${j}')`);
  });

  it('estimates the calls of a day', () => {
    expect(callsPerDay(POLL_DEFAULTS, 0)).toBe(1440);
    expect(callsPerDay(POLL_DEFAULTS, 2)).toBe(1440);
    expect(callsPerDay(awayPaces(POLL_DEFAULTS), 2)).toBe(288);
    expect(callsPerDay(POLL_DEFAULTS, 100)).toBe(4320);
  });
});

describe('quit', () => {
  it('waits for a running job, refuses new runs, and gives up after its cap', async () => {
    let finish!: () => void;
    s.registerJob('nodes', () => new Promise<void>((r) => { finish = r; }));
    s.registerJob('wallet', async () => undefined);
    void s.runJob('nodes');
    let closed = false;
    void s.closeScheduler(60_000).then(() => { closed = true; });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(closed).toBe(false);
    await expect(s.runJob('wallet')).rejects.toThrow(/quitting/);
    finish();
    await vi.advanceTimersByTimeAsync(200);
    expect(closed).toBe(true);
  });

  it('does not wait past the cap for a job that never ends', async () => {
    s.registerJob('nodes', () => new Promise<void>(() => undefined));
    void s.runJob('nodes');
    let closed = false;
    void s.closeScheduler(10_000).then(() => { closed = true; });
    await vi.advanceTimersByTimeAsync(10_200);
    expect(closed).toBe(true);
  });
});

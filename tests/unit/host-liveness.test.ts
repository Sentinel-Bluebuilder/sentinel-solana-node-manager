import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import type { Client } from 'ssh2';

// ─── Q0598: a server that does not answer is remembered for a minute ───
// rc10 S4: a status check against a stopped server never finished in practice (~80 s each, run by
// the window, the poller and the CLI at once), so its nodes read 'online'. Now one failed connect
// marks the server down for HOST_DOWN_TTL_MS and status answers at once.

vi.mock('../../src/main/services/logger', () => ({ log: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() } }));
const live = await import('../../src/main/services/host-liveness');
const { runRemote } = await import('../../src/main/services/ssh');

afterEach(() => {
  vi.useRealTimers();
  live.noteHostUp('20.115.161.26');
});

describe('status evidence and transport deadlines', () => {
  const target = { host: 'example.test', port: 41000, tlsSha256: 'pin' };
  it('needs a successful node API response even if the TCP port answers', async () => {
    const metadata = vi.fn().mockResolvedValue(false);
    const connect = vi.fn().mockResolvedValue({ state: 'open', ms: 2 });
    await expect(live.probeStatusPort(target, connect, metadata)).resolves.toBe('unknown');
    expect(metadata).toHaveBeenCalledWith(target.host, target.port, undefined, target.tlsSha256);
    metadata.mockResolvedValue(true);
    await expect(live.probeStatusPort(target, connect, metadata)).resolves.toBe('node-up');
  });

  it.each([['silent', 'silent', 'unknown'], ['refused', 'silent', 'unknown'], ['refused', 'refused', 'node-down']])(
    'interprets %s then %s as %s for that endpoint only', async (first, second, outcome) => {
      const connect = vi.fn().mockResolvedValueOnce({ state: first, ms: 1 }).mockResolvedValueOnce({ state: second, ms: 1 });
      await expect(live.probeStatusPort(target, connect)).resolves.toBe(outcome);
    },
  );

  it('aborts the runtime when its status deadline expires', async () => {
    vi.useFakeTimers();
    const abort = vi.fn();
    const run = live.runHostProbe((signal) => new Promise<void>(() => signal.addEventListener('abort', abort)), target.host);
    const error = expect(run).rejects.toThrow(/does not answer/);
    await vi.advanceTimersByTimeAsync(live.HOST_PROBE_TIMEOUT_MS);
    await error;
    expect(abort).toHaveBeenCalledOnce();
  });

  it('times out while opening an SSH exec channel and closes a channel offered later', async () => {
    vi.useFakeTimers();
    let opened!: (error: Error | null, channel: unknown) => void;
    const client = { exec: (_command: string, callback: typeof opened) => { opened = callback; } } as unknown as Client;
    const pending = runRemote(client, 'status command', undefined, { timeoutMs: 50 });
    await vi.advanceTimersByTimeAsync(50);
    await expect(pending).resolves.toMatchObject({ code: 124 });
    const channel = Object.assign(new EventEmitter(), { close: vi.fn() });
    opened(null, channel);
    expect(channel.close).toHaveBeenCalledOnce();
  });

  it('treats an SSH channel disappearing without an exit status as a failure', async () => {
    const channel = Object.assign(new EventEmitter(), { close: vi.fn(), stderr: new EventEmitter() });
    const client = { exec: (_command: string, callback: (error: null, stream: typeof channel) => void) => callback(null, channel) } as unknown as Client;
    const pending = runRemote(client, 'status command');
    channel.emit('close');
    await expect(pending).resolves.toMatchObject({ code: 255 });
  });
});

describe('host liveness memory', () => {
  it('a server that did not answer reads down at once, and again for the whole minute', () => {
    vi.useFakeTimers();
    live.noteHostDown('20.115.161.26', '20.115.161.26:22 does not answer over SSH');
    expect(live.hostDownNow('20.115.161.26')?.message).toMatch(/does not answer/);
    vi.advanceTimersByTime(live.HOST_DOWN_TTL_MS - 1);
    expect(live.hostDownNow('20.115.161.26')).toBeDefined();
  });

  it('after the minute it is probed again (not down from memory)', () => {
    vi.useFakeTimers();
    live.noteHostDown('20.115.161.26', 'x does not answer over SSH');
    vi.advanceTimersByTime(live.HOST_DOWN_TTL_MS + 1);
    expect(live.hostDownNow('20.115.161.26')).toBeUndefined();
  });

  it('a server that answers again is not down; other servers never were (controls)', () => {
    live.noteHostDown('20.115.161.26', 'x does not answer over SSH');
    live.noteHostUp('20.115.161.26');
    expect(live.hostDownNow('20.115.161.26')).toBeUndefined();
    expect(live.hostDownNow('20.98.93.220')).toBeUndefined();
    expect(live.hostDownNow(undefined)).toBeUndefined();
  });

  it('a probe that never settles fails with a "does not answer" error after the limit', async () => {
    vi.useFakeTimers();
    const never = new Promise<never>(() => undefined);
    const p = live.withTimeout(never, 90_000, '20.115.161.26');
    const check = expect(p).rejects.toThrow(/20\.115\.161\.26 does not answer over SSH/);
    vi.advanceTimersByTime(90_001);
    await check;
  });
});

// ─── Q0602: one RPC 429 at app start marked three healthy nodes not live (rc12) ───
describe('provesNotLive', () => {
  it('a throttled or failed chain read is unknown, not "not live"', () => {
    expect(live.provesNotLive({ reachable: false })).toBe(false);
  });
  it('a server that does not answer is not live (Q0598)', () => {
    expect(live.provesNotLive({ reachable: false, serverDown: true })).toBe(true);
  });
  it('a node checked and not running is not live, even while it is still listed', () => {
    expect(live.provesNotLive({ reachable: false, answers: false, chainStatus: 'listed' })).toBe(true);
  });
  it('a chain read that says delisted / expired / gone is not live', () => {
    expect(live.provesNotLive({ reachable: false, chainStatus: 'delisted' })).toBe(true);
    expect(live.provesNotLive({ reachable: false, chainStatus: 'listed', listingExpiresAt: '2020-01-01T00:00:00Z' })).toBe(true); // listing expired
    expect(live.provesNotLive({ reachable: false, chainStatus: 'listed' })).toBe(false); // listed, node not checked
    expect(live.provesNotLive({ reachable: false, chainStatus: 'not-found' })).toBe(true);
  });
  it('a node whose public port refused twice is not live, even while listed (chaos engineOff: Docker stopped on the server read "online" for ever)', () => {
    expect(live.provesNotLive({ reachable: false, publicEndpointDown: true, chainStatus: 'listed' })).toBe(true);
  });
  it('control: a reachable node is never not live', () => {
    expect(live.provesNotLive({ reachable: true, serverDown: true, chainStatus: 'listed' })).toBe(false);
  });
});

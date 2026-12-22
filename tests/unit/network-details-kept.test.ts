import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The Network screen's details (adapter, UDP, firewall, Docker, IPv6) take up to 16 s of commands. The basic facts are
// read again after a minute; the details went with them, so each visit after a minute waited ~10 s (eff5b lane 3,
// `network:status` 9,973 ms) and ran the commands again. A visit answers from details read in the last 10 minutes and
// reads them again behind it; "check again" (fresh) waits for a new read (data efficiency pass 3, C1).

const s = vi.hoisted(() => ({ docker: vi.fn(), commands: 0 }));
vi.mock('node:child_process', () => ({
  execFile: (_cmd: string, _args: string[], _opts: unknown, done: (err: Error | null, out: string) => void) => {
    s.commands += 1;
    done(null, '');
  },
}));
vi.mock('../../src/main/services/logger', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('../../src/main/services/docker', () => ({ dockerHealth: s.docker }));
vi.mock('../../src/main/services/geoip', () => ({ resolveOwnNetwork: async () => ({ ip: '203.0.113.9' }) }));
vi.mock('../../src/main/services/nodes', () => ({ getNode: async () => undefined }));
vi.mock('../../src/main/services/router-ports', () => ({ readRouter: async () => ({ wanIp: '203.0.113.9' }) }));
vi.mock('../../src/main/services/host-liveness', () => ({ tcpProbe: async () => ({ state: 'open', ms: 5 }), withTimeout: (p: Promise<unknown>) => p }));
vi.mock('../../src/main/services/outside-check', () => ({ checkFromOutside: vi.fn() }));

const MIN = 60_000;
let net: typeof import('../../src/main/services/network-check');
/** With `hold`, Docker's answer waits for `release`: a details read that has not finished. */
let hold = false;
const pending: Array<(v: { reachable: boolean }) => void> = [];
const release = (): void => pending.splice(0).forEach((done) => done({ reachable: true }));
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.resetModules();
  s.commands = 0;
  hold = false;
  s.docker.mockReset().mockImplementation(() => (hold ? new Promise((done) => pending.push(done)) : Promise.resolve({ reachable: true })));
  net = await import('../../src/main/services/network-check');
});
afterEach(() => vi.useRealTimers());

/** Whether `p` settles within a few turns of the event loop, without `release`. */
async function answersAtOnce<T>(p: Promise<T>): Promise<T | 'waiting'> {
  return Promise.race([p, new Promise<'waiting'>((done) => setTimeout(() => done('waiting'), 30))]);
}

describe('the Network screen details', () => {
  it('a visit after a minute answers at once from the details read before, and reads them again behind it', async () => {
    const first = net.networkStatus(false, true);
    expect((await first).facts.details?.docker).toBe(true);
    expect(s.docker).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(2 * MIN);
    hold = true;
    const again = await answersAtOnce(net.networkStatus(false, true));
    expect(again).not.toBe('waiting');
    expect((again as Awaited<typeof first>).facts.details?.docker).toBe(true);
    // Read again behind the answer: the next visit has the new details.
    expect(s.docker).toHaveBeenCalledTimes(2);
    release();
  });

  it('"check again" waits for new details', async () => {
    await net.networkStatus(false, true);
    vi.advanceTimersByTime(2 * MIN);
    hold = true;
    await net.networkStatus(true);
    expect(await answersAtOnce(net.networkStatus(false, true))).toBe('waiting');
    release();
  });

  it('details older than 10 minutes are not shown: the visit waits for new ones', async () => {
    await net.networkStatus(false, true);
    vi.advanceTimersByTime(11 * MIN);
    hold = true;
    expect(await answersAtOnce(net.networkStatus(false, true))).toBe('waiting');
    release();
  });
});

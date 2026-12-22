import { beforeEach, describe, expect, it, vi } from 'vitest';

const s = vi.hoisted(() => ({ running: true, dump: '', fail: false, wgExit: 0, counts: true, way: { tcp: true, udp: true }, arrived: 0, relay: JSON.stringify({ publicIp: '203.0.113.7', host: '203.0.113.7', sshPort: 22, username: 'root', serverPub: 'K', ranges: [{ first: 20000, last: 20100 }] }) as string | null }));
const addEvent = vi.hoisted(() => vi.fn(async (_e: { title: string; relatedNodeId?: string }) => ({})));
vi.mock('electron', () => ({ app: { getPath: () => '/tmp/x' } }));
vi.mock('node:fs/promises', () => ({ default: { readFile: async () => { if (s.relay === null) throw Object.assign(new Error('no'), { code: 'ENOENT' }); return s.relay; } } }));
vi.mock('../../src/main/services/logger', () => ({ log: { info: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));
vi.mock('../../src/main/services/events', () => ({ addEvent }));
vi.mock('../../src/main/services/docker', () => ({
  getClient: async () => ({ getContainer: () => ({ inspect: async () => { if (s.fail) throw new Error('socket hang up'); return { State: { Running: s.running } }; } }) }),
  withDockerTimeout: (f: () => unknown) => f(),
  execInside: async (_c: string, cmd: string[]) => (/arrived/.test(cmd[2]) ? { exitCode: 0, output: s.counts ? `PROBES ${s.arrived}` : '' } : { exitCode: s.wgExit, output: s.dump }),
}));
vi.mock('../../src/main/services/host-liveness', () => ({ tcpProbe: async () => ({ state: s.way.tcp ? 'open' : 'silent' }) }));
vi.mock('../../src/main/services/outside-check', () => ({ sendUdp: async (_h: string, ports: number[]) => { if (s.way.udp) s.arrived += ports.length; } }));
const { forgetRelayState, relayDownFor } = await import('../../src/main/services/relay-state');
const node = (id: string, remoteUrl = '203.0.113.7') => ({ id, moniker: id, remoteUrl, port: 20000 });
const shaken = (ago: number, off = 0) => `${Math.round(Date.now() / 1000) + off}\npriv\tpub\t0\toff\npeer\t(none)\t1.2.3.4:51820\t0.0.0.0/0\t${Math.round(Date.now() / 1000) + off - ago}\t10\t20\t25`;
const look = (n = node('a')) => { forgetRelayState(); return relayDownFor(n); };

beforeEach(async () => {
  Object.assign(s, { running: true, dump: shaken(5), fail: false, wgExit: 0, counts: true, way: { tcp: true, udp: true }, arrived: 0, relay: JSON.stringify({ publicIp: '203.0.113.7', host: '203.0.113.7', sshPort: 22, username: 'root', serverPub: 'K', ranges: [{ first: 20000, last: 20100 }] }) });
  await look(); await look(node('b'));
  addEvent.mockClear();
});

describe('the relay of a node', () => {
  it('is down when no keys were exchanged for three minutes, or the helper is gone', async () => {
    expect(await look()).toBe(false);
    s.dump = shaken(400);
    expect(await look()).toBe(true);
    s.dump = shaken(5);
    expect(await look()).toBe(false);
    s.running = false;
    expect(await look()).toBe(true);
  });

  it('is down when the tunnel lives but the server passes nothing on, TCP or UDP', async () => {
    s.way.udp = false;
    expect(await look()).toBe(true);
    s.way = { tcp: false, udp: true };
    expect(await look()).toBe(true);
    s.way = { tcp: true, udp: true };
    expect(await look()).toBe(false);
  });

  it('is judged by TCP alone with a helper that does not count UDP yet', async () => {
    s.counts = false;
    s.way.udp = false;
    expect(await look()).toBe(false);
  });

  it('is measured with the clock of the tunnel, not with this computer’s', async () => {
    s.dump = shaken(5, -3_600);
    expect(await look()).toBe(false);
    s.dump = shaken(400, 3_600);
    expect(await look()).toBe(true);
  });

  it('writes one line per node and change, tied to the node so its wallet sees it', async () => {
    s.running = false;
    await look(); await look(); await look(node('b'));
    expect(addEvent.mock.calls.map((c) => [c[0].title, c[0].relatedNodeId])).toEqual([['Relay not connected: a', 'a'], ['Relay not connected: b', 'b']]);
    s.running = true;
    await look();
    expect(addEvent.mock.calls.at(-1)![0].title).toBe('Relay connected again: a');
  });

  it('does not concern a node with another address, or a computer without a relay', async () => {
    s.running = false;
    expect(await look(node('c', '198.51.100.1'))).toBe(false);
    s.relay = null;
    expect(await look()).toBe(false);
  });

  it('reports an unreadable tunnel as unknown without inventing an outage or recovery', async () => {
    s.fail = true;
    expect(await look()).toBeUndefined();
    s.fail = false;
    s.wgExit = 1;
    expect(await look()).toBeUndefined();
    s.wgExit = 0;
    s.dump = 'malformed';
    expect(await look()).toBeUndefined();
    s.fail = false; s.running = false;
    expect(await look()).toBe(true);
    s.fail = true;
    expect(await look()).toBeUndefined();
    expect(addEvent).toHaveBeenCalledTimes(1);
  });
});

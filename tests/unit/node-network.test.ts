import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  node: undefined as unknown, creds: undefined as unknown,
  run: vi.fn(), network: vi.fn(), own: vi.fn(),
}));
vi.mock('../../src/main/services/nodes', () => ({ getNode: () => Promise.resolve(h.node) }));
vi.mock('../../src/main/services/node-manager', () => ({ getSSH: () => h.creds }));
vi.mock('../../src/main/services/ssh', () => ({ withSSH: (_c: unknown, fn: (client: unknown) => unknown) => fn({}), runAsRoot: h.run }));
vi.mock('../../src/main/services/network-check', () => ({ networkStatus: h.network }));
vi.mock('../../src/main/services/geoip', () => ({ resolveNetworkOf: h.own }));
vi.mock('../../src/main/services/logger', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { nodeNetwork, parseServerFacts } from '../../src/main/services/node-network';

const SAID = `dev=ens4
ip=10.156.0.2
gateway=10.156.0.1
speed=-1
mtu=1460
dns=169.254.169.254 169.254.169.254 bad-value
firewall=UFW on
latency=2
udp=same
`;
let server = 0;

beforeEach(() => {
  vi.clearAllMocks();
  // Readings are kept per server, so each test has its own.
  server++;
  h.node = { id: 'n1', target: 'remote', host: `203.0.113.${server}`, port: 20000 };
  h.creds = { host: `203.0.113.${server}`, username: 'root', password: 'x' };
  h.run.mockResolvedValue(SAID);
  h.own.mockResolvedValue({ provider: 'Example Cloud', asn: 64500, country: 'DE', city: 'Frankfurt' });
});

describe('what a server says about its network', () => {
  it('is read into the fields of the Network page', () => {
    expect(parseServerFacts(SAID)).toEqual({
      latencyMs: 2, localIp: '10.156.0.2', gateway: '10.156.0.1', dns: ['169.254.169.254'],
      adapter: { name: 'ens4', kind: 'other', speedMbps: undefined, mtu: 1460 },
      details: { udp: 'same', firewall: { name: 'UFW', on: true }, docker: true, ipv6: undefined, ipv6Works: false },
    });
  });

  it('keeps "none", "not known" and "no connection" apart', () => {
    expect(parseServerFacts('firewall=none').details?.firewall).toEqual({ name: '', on: false });
    expect(parseServerFacts('').details).toEqual({ udp: undefined, firewall: undefined, docker: true, ipv6: undefined, ipv6Works: false });
    expect(parseServerFacts('ipv6=2001:db8::5').details?.ipv6Works).toBe(false);
    expect(parseServerFacts('ipv6=2001:db8::5\nlatency6=3').details?.ipv6Works).toBe(true);
    expect(parseServerFacts('udp=blocked').details?.udp).toBe('blocked');
  });

  it('is not shown when it is not what was asked for', () => {
    const facts = parseServerFacts('dev=<img src=x>\nip=not-an-ip\nlatency=fast\nfirewall=<b>x</b> on\nudp=maybe');
    expect(facts).toMatchObject({ adapter: undefined, localIp: undefined, latencyMs: undefined, dns: [] });
    expect(facts.details).toMatchObject({ udp: undefined, firewall: undefined });
  });
});

describe('the network of a node', () => {
  it('of a cloud node is the server’s, with who runs its public address', async () => {
    const network = await nodeNetwork('n1');
    expect(network).toMatchObject({ place: 'server', address: `203.0.113.${server}`, problem: undefined, code: 'unknown' });
    expect(network.facts).toMatchObject({ online: true, publicIp: `203.0.113.${server}`, provider: 'Example Cloud', country: 'DE', localIp: '10.156.0.2' });
    expect(h.network).not.toHaveBeenCalled();
  });

  it('is read once for all nodes of a server', async () => {
    await Promise.all([nodeNetwork('n1'), nodeNetwork('n1')]);
    await nodeNetwork('n1');
    expect(h.run).toHaveBeenCalledTimes(1);
  });

  it('without a login still has the public part, and says what is missing', async () => {
    h.creds = undefined;
    const network = await nodeNetwork('n1');
    expect(network.problem).toEqual({ code: 'login' });
    expect(network.facts).toMatchObject({ publicIp: `203.0.113.${server}`, provider: 'Example Cloud' });
    expect(network.facts.details).toBeUndefined();
    expect(h.run).not.toHaveBeenCalled();
  });

  it('says why a server could not be read, and asks again the next time', async () => {
    h.run.mockRejectedValueOnce(new Error('The server did not finish in time. Try again.'));
    expect((await nodeNetwork('n1')).problem).toMatchObject({ code: 'failed', message: expect.stringContaining('did not finish in time') });
    expect((await nodeNetwork('n1')).problem).toBeUndefined();
  });

  it('of a node here is this computer’s, at the address the node publishes', async () => {
    h.node = { id: 'n1', target: 'local', remoteUrl: '198.51.100.7', port: 20000 };
    h.network.mockResolvedValue({ facts: { publicIp: '203.0.113.200' }, verdict: { code: 'ports' } });
    expect(await nodeNetwork('n1', true)).toEqual({ place: 'here', address: '198.51.100.7', facts: { publicIp: '203.0.113.200' }, code: 'ports' });
    expect(h.network).toHaveBeenCalledWith(true, true);
    expect(h.run).not.toHaveBeenCalled();
  });
});

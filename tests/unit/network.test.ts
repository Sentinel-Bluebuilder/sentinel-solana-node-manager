import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/snm-network-test', getVersion: () => '0.0.0', on: () => undefined, isPackaged: false },
  safeStorage: { isEncryptionAvailable: () => false },
  BrowserWindow: { getAllWindows: () => [] },
}));

import { cleanRanges, isCarrierIp, isPrivateIp, judgeNetwork, networkBlocked, nodeWay, parseRanges, type NetworkFacts, type RouteHop } from '../../src/shared/network';
import { parseHop, stunPort } from '../../src/main/services/network-check';
import { readServerCheck, samplePorts } from '../../src/main/services/relay';
import { readTunnel } from '../../src/main/services/relay-state';
import { CONTAINER_SCRIPT, homeEnv, serverRemove, serverSetup } from '../../src/main/services/relay-scripts';

const PUB = '49.43.228.6';
const hops = (...ips: (string | undefined | { end: string })[]): RouteHop[] =>
  ips.map((ip, i) => (typeof ip === 'object' ? { ttl: i + 1, ip: ip.end, reached: true } : { ttl: i + 1, ip }));
const facts = (over: Partial<NetworkFacts> = {}): NetworkFacts => ({
  checkedAt: '', online: true, dns: [], route: [], ownRoute: [], missing: [], publicIp: PUB, localIp: '192.168.1.5', gateway: '192.168.1.1', ...over,
});
const code = (over: Partial<NetworkFacts>): string => {
  const v = judgeNetwork(facts(over));
  return `${v.code}${v.sure ? '' : '?'}`;
};

describe('network verdict', () => {
  it('reads a home behind two routers and carrier NAT, with a router that answers nothing', () => {
    const way = ['192.168.1.1', '192.168.29.1', '10.4.160.1', '172.16.5.10', '192.168.247.206', undefined] as const;
    expect(code({ ownRoute: hops(...way), route: hops(...way) })).toBe('carrier');
  });
  it('trusts the address the router reports', () => {
    expect(code({ router: { wanIp: PUB } })).toBe('ports');
    expect(code({ router: { wanIp: '100.72.3.4' } })).toBe('carrier');
    expect(code({ router: { wanIp: '192.168.29.5' } })).toBe('two-routers?');
    expect(code({ router: { wanIp: '10.20.0.4' }, route: hops('192.168.1.1', '100.64.0.1') })).toBe('carrier');
  });
  it('finds the device that holds the public address', () => {
    expect(code({ ownRoute: hops({ end: PUB }) })).toBe('ports');
    expect(code({ ownRoute: hops('192.168.1.1', { end: PUB }), route: hops('192.168.1.1', '192.168.0.1') })).toBe('two-routers');
    expect(code({ ownRoute: hops('192.168.1.1', { end: PUB }), route: hops('192.168.1.1', '100.64.0.1') })).toBe('carrier');
    expect(code({ ownRoute: hops('192.168.1.1', '10.0.0.1', { end: PUB }) })).toBe('carrier');
    expect(code({ ownRoute: hops('192.168.1.1', '10.0.0.1', undefined) })).toBe('carrier?');
  });
  it('does not call a provider with private addresses inside its network carrier NAT', () => {
    expect(code({ route: hops('192.168.1.1', '10.1.1.1', '10.2.2.2', '62.1.1.1') })).toBe('unknown?');
    expect(code({ ownRoute: hops({ end: PUB }), route: hops('192.168.1.1', '100.64.0.1') })).toBe('ports');
  });
  it('covers the rest', () => {
    expect(code({ online: false })).toBe('offline');
    expect(code({ localIp: PUB })).toBe('direct');
    expect(code({ adapter: { name: 'wg0', kind: 'tunnel' } })).toBe('vpn');
    expect(code({ route: hops('192.168.1.1', '100.70.0.1') })).toBe('carrier?');
    expect(code({})).toBe('unknown?');
  });
  it('an outside connection beats every reading, but only to this address', () => {
    const open = { host: PUB, port: 20000, state: 'open' as const, from: ['Paris, FR'], tried: ['Paris, FR'], at: '' };
    const carrier = facts({ router: { wanIp: '100.72.3.4' } });
    expect(judgeNetwork(carrier, open).code).toBe('reachable');
    expect(judgeNetwork(carrier, { ...open, host: '1.2.3.4' }).code).toBe('carrier');
    expect(judgeNetwork(carrier, { ...open, state: 'closed' }).code).toBe('carrier');
  });
  it('knows the address ranges', () => {
    expect(['100.64.0.1', '100.127.255.1'].every(isCarrierIp)).toBe(true);
    expect(['100.63.0.1', '100.128.0.1', '100.115.92.5', undefined, 'x'].some(isCarrierIp)).toBe(false);
    expect(['10.0.0.1', '172.31.0.1', '192.168.0.1'].every(isPrivateIp)).toBe(true);
    expect(['172.32.0.1', '8.8.8.8', '300.1.1.1'].some(isPrivateIp)).toBe(false);
  });
});

describe('reading one step of a route', () => {
  it('Windows, English and German', () => {
    const expired = '\r\nPinging 1.1.1.1 with 32 bytes of data:\r\nReply from 192.168.29.1: TTL expired in transit.\r\n\r\nPing statistics for 1.1.1.1:\r\n';
    expect(parseHop('win32', 2, '1.1.1.1', expired)).toEqual({ ttl: 2, ip: '192.168.29.1' });
    const german = '\r\nPing wird ausgeführt für 1.1.1.1 mit 32 Bytes Daten:\r\nAntwort von 10.4.160.1: Die Gültigkeitsdauer wurde bei der Übertragung überschritten.\r\n\r\nPing-Statistik für 1.1.1.1:\r\n';
    expect(parseHop('win32', 3, '1.1.1.1', german)).toEqual({ ttl: 3, ip: '10.4.160.1' });
    const echo = '\r\nPinging 1.1.1.1 with 32 bytes of data:\r\nReply from 1.1.1.1: bytes=32 time=8ms TTL=56\r\n';
    expect(parseHop('win32', 6, '1.1.1.1', echo)).toEqual({ ttl: 6, ip: '1.1.1.1', reached: true });
    expect(parseHop('win32', 4, '1.1.1.1', '\r\nPinging 1.1.1.1 with 32 bytes of data:\r\nRequest timed out.\r\n\r\nPing statistics for 1.1.1.1:\r\n')).toEqual({ ttl: 4 });
    // "Destination host unreachable" comes from this computer itself.
    expect(parseHop('win32', 4, '1.1.1.1', 'Pinging 1.1.1.1\r\nReply from 192.168.1.5: Destination host unreachable.\r\n', '192.168.1.5')).toEqual({ ttl: 4 });
  });
  it('Linux and macOS', () => {
    expect(parseHop('linux', 1, '1.1.1.1', 'PING 1.1.1.1 (1.1.1.1) 56(84) bytes of data.\nFrom 192.168.1.1 icmp_seq=1 Time to live exceeded\n\n--- 1.1.1.1 ping statistics ---\n')).toEqual({ ttl: 1, ip: '192.168.1.1' });
    expect(parseHop('linux', 5, '1.1.1.1', 'PING 1.1.1.1 (1.1.1.1) 56(84) bytes of data.\n64 bytes from 1.1.1.1: icmp_seq=1 ttl=58 time=1.2 ms\n')).toEqual({ ttl: 5, ip: '1.1.1.1', reached: true });
    expect(parseHop('darwin', 1, '1.1.1.1', 'PING 1.1.1.1 (1.1.1.1): 56 data bytes\n92 bytes from 192.168.1.1: Time to live exceeded\n')).toEqual({ ttl: 1, ip: '192.168.1.1' });
    expect(parseHop('linux', 1, '1.1.1.1', '')).toEqual({ ttl: 1 });
  });
  it('reads the port of a STUN answer, only to a question that was asked', () => {
    const id = 'aabbccddeeff001122334455';
    const m = Buffer.concat([Buffer.from('0101000c2112a442', 'hex'), Buffer.from(id, 'hex'), Buffer.from('00200008', 'hex'), Buffer.from([0, 1]), Buffer.from([(54133 >> 8) ^ 0x21, (54133 & 255) ^ 0x12]), Buffer.alloc(4)]);
    expect(stunPort(m, new Set([id]))).toBe(54133);
    expect(stunPort(m, new Set(['00']))).toBeUndefined();
    expect(stunPort(m.subarray(0, 12), new Set([id]))).toBeUndefined();
  });
});

describe('relay ports', () => {
  it('joins, sorts and refuses', () => {
    expect(parseRanges('20010, 20000-20004,20005-20008')).toEqual([{ first: 20000, last: 20008 }, { first: 20010, last: 20010 }]);
    for (const bad of ['', '80-90', '20004-20000', '20000-70000', '51810-51830', '20000; reboot', 'a']) expect(() => parseRanges(bad), bad).toThrow();
    expect(cleanRanges([])).toEqual([]);
  });
  it('tests every node port and the ends of a wide range', () => {
    expect(samplePorts([{ first: 20000, last: 20100 }], [{ first: 20010, last: 20012 }, { first: 30000, last: 30004 }])).toEqual([20000, 20010, 20011, 20012, 20100]);
    expect(samplePorts([{ first: 20000, last: 20002 }], [])).toEqual([20000, 20001, 20002]);
  });
});

describe('relay scripts', () => {
  const ranges = [{ first: 20000, last: 20004 }, { first: 20010, last: 20010 }];
  const setup = serverSetup('PUB=', ranges);
  it('forward only the node ports and let nothing start from the home side', () => {
    expect(setup).toContain('th dport { 20000-20004, 20010 } dnat to 10.213.77.2');
    expect(setup).toContain('iifname "nmrelay0" ct state new drop');
    expect(setup.match(/dnat to/g)).toHaveLength(1);
    expect(CONTAINER_SCRIPT).toContain('policy drop');
    // "fwd" is a reserved word in nft: a chain with that name fails to load.
    expect(setup + CONTAINER_SCRIPT).not.toMatch(/chain fwd\b/);
  });
  it('keeps packets small enough for any line, on both sides', () => {
    expect(setup).toContain('MTU = 1340');
    expect(CONTAINER_SCRIPT).toContain('mtu 1340');
    expect(setup + CONTAINER_SCRIPT).not.toMatch(/1420|1380/);
    expect((setup + CONTAINER_SCRIPT).match(/maxseg size set 1300/g)).toHaveLength(2);
  });
  it('looks for the node on all addresses at once', () => {
    // One after another took 90 s, and a node that came up meanwhile was missed (live, 2026-12-14).
    expect(CONTAINER_SCRIPT).toMatch(/answers "\$NET\.\$i" "\$1" && echo "\$NET\.\$i"; \} &\n {2}done \| head -1/);
  });
  it('bash reads its own variables, and every file made is removed again', () => {
    expect(CONTAINER_SCRIPT).toContain('${AT[$r]:-}');
    expect(CONTAINER_SCRIPT).not.toContain('$@{');
    expect([...setup.matchAll(/\/etc\/wireguard\/(\w[\w.-]*)/g)].every((m) => m[1].startsWith('nmrelay'))).toBe(true);
    expect(serverRemove(ranges, 'HOME=')).toContain('rm -f /etc/wireguard/nmrelay*');
    expect(homeEnv({ serverPub: 'P=', serverIp: '203.0.114.7', nodes: ranges })).toContain("NODES='20000-20004 20010-20010'");
  });
});

describe('relay server check', () => {
  const good = 'OS Debian 12\nKERNEL Linux\nPKG apt-get\nSYSTEMD yes\nWIREGUARD yes\nIP 34.1.1.1\nUSED 22\nUSED 53\n';
  const read = (out: string, ip: string | undefined = '34.1.1.1') => readServerCheck(out, ip, 'OURS=', [{ first: 20000, last: 20100 }]);
  const broken = (out: string, ip?: string) => read(out, ip).checks.filter((c) => !c.ok).map((c) => c.id);
  it('accepts a plain server and names what is missing', () => {
    expect(read(good)).toMatchObject({ ok: true, os: 'Debian 12', otherRelay: false });
    expect(broken(`${good}USED 20005\n`)).toEqual(['ports']);
    expect(broken(`${good}USED 51820\n`)).toEqual(['ports']);
    expect(broken(good.replace('WIREGUARD yes\n', ''))).toEqual(['wireguard']);
    expect(broken(good.replace('SYSTEMD yes\n', ''))).toEqual(['linux']);
    expect(readServerCheck(good, undefined, 'OURS=', []).ok).toBe(false);
  });
  it('tells our own relay from another computer’s', () => {
    expect(read(`${good}PEER OURS=\nUSED 51820\n`)).toMatchObject({ ok: true, otherRelay: false });
    expect(read(`${good}PEER THEIRS=\nUSED 51820\n`)).toMatchObject({ ok: true, otherRelay: true });
  });
  it('reads the age of the tunnel', () => {
    const now = 1_800_000_000_000;
    const line = (at: number) => `${now / 1000}\npriv\tpub\t51820\toff\npeer\t(none)\t1.2.3.4:51820\t10.213.77.1/32\t${at}\t500\t700\t25\n`;
    expect(readTunnel(line(now / 1000 - 40))).toEqual({ handshakeAgeSec: 40, receivedBytes: 500, sentBytes: 700 });
    expect(readTunnel(line(0))).toEqual({});
    expect(readTunnel('Unable to access interface')).toEqual({});
  });
});

describe('relay without one address for everybody', () => {
  it('keeps the user’s address on the server and spreads users on this computer', () => {
    const server = serverSetup('K'.repeat(43) + '=', [{ first: 20000, last: 20100 }]);
    expect(server).not.toContain('masquerade');
    expect(CONTAINER_SCRIPT).toContain('allowed-ips 0.0.0.0/0');
    expect(CONTAINER_SCRIPT).toMatch(/snat to .* persistent/);
    // Asking the node's page every few seconds would use up the requests it allows an address.
    expect(CONTAINER_SCRIPT).toContain('! still "$at" "$first"');
  });
});

describe('the sign in the sidebar', () => {
  const at = (code: string, outside?: string) => ({ verdict: { code }, outside: outside && { state: outside } }) as never;
  it('shows when the provider blocks users or nobody got through, not behind a working relay', () => {
    expect(networkBlocked(at('carrier'), null)).toBe(true);
    expect(networkBlocked(at('ports', 'closed'), null)).toBe(true);
    expect(networkBlocked(at('carrier'), { state: 'no-tunnel' } as never)).toBe(true);
    expect(networkBlocked(at('carrier'), { state: 'working' } as never)).toBe(false);
    for (const code of ['ports', 'unknown', 'reachable', 'two-routers']) expect(networkBlocked(at(code), null)).toBe(false);
    expect(networkBlocked(at('ports', 'unknown'), null)).toBe(false);
    expect(networkBlocked(null, null)).toBe(false);
  });
});

describe('a node nobody outside reached, on a network that says nothing else', () => {
  const f = { checkedAt: '', online: true, dns: [], route: [], ownRoute: [], publicIp: '203.0.113.9', missing: [] } as never;
  const closed = (host: string) => ({ host, port: 20000, state: 'closed', from: [], tried: [], at: '' }) as never;
  it('is "closed", only for this address', () => {
    expect(judgeNetwork(f, closed('203.0.113.9'))).toMatchObject({ code: 'closed', sure: true });
    expect(judgeNetwork(f, closed('203.0.113.8')).code).toBe('unknown');
    expect(judgeNetwork(f).code).toBe('unknown');
  });
});

describe('how users get to a node on this computer', () => {
  const at = (v: string) => ({ facts: { publicIp: PUB }, verdict: { code: v } }) as never;
  const relay = (state: string) => ({ relay: { publicIp: '198.51.100.7' }, state, nodeIds: [], otherNodes: 0 }) as never;
  it.each([
    ['carrier', null, '', 'blocked'], ['carrier', null, PUB, 'blocked'], ['carrier', null, 'node.example', 'other'],
    ['carrier', 'working', '', 'relay'], ['carrier', 'no-tunnel', '', 'relay-down'], ['carrier', 'working', PUB, 'blocked'],
    ['ports', 'working', '198.51.100.7', 'relay'], ['ports', 'working', '', 'relay'], ['ports', 'no-tunnel', '', 'ports'], ['two-routers', 'working', '', 'relay'], ['reachable', 'working', '', 'direct'],
    ['carrier', 'docker-off', '', 'unknown'], ['ports', null, '', 'ports'],
    ['two-routers', null, '', 'ports'], ['reachable', null, '', 'direct'], ['direct', null, PUB, 'direct'], ['unknown', null, '', 'unknown'],
  ])('%s, relay %s, address "%s": %s', (v, r, host, way) => {
    expect(nodeWay(at(v), r ? relay(r) : null, host)).toBe(way);
  });
  it('is not known before the network was read', () => expect(nodeWay(null, null)).toBe('unknown'));
});

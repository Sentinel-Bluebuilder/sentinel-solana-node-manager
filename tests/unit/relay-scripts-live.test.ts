import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PortRange } from '../../src/shared/network';
import { CONTAINER_SCRIPT, homeEnv, HOME_IP, SERVER_IP, SERVER_PROBES, PROBE, serverRemove, serverSetup } from '../../src/main/services/relay-scripts';

// ─── The relay scripts, really run ───
// network.test.ts reads them as text. Here they set up a tunnel between Linux network namespaces:
//
//   usr (the internet) ─┐
//   srv (relay server) ─┼─ net        gw (home router and Docker host) ── br0 ─┬─ hlp (relay container)
//                  gw ──┘                                                      └─ nod (node container)
//
// Needs root on Linux with WireGuard. Nothing outside the namespaces is changed: /etc/wireguard is a private
// mount, and systemctl, ufw and firewall-cmd are stand-ins.

const TOOLS = ['ip', 'nft', 'iptables', 'iptables-save', 'wg', 'wg-quick', 'openssl', 'curl', 'ping', 'unshare', 'ss'];

function whyNot(): string | undefined {
  if (process.platform !== 'linux') return 'not Linux';
  if (process.getuid?.() !== 0) return 'not root';
  const missing = TOOLS.filter((t) => spawnSync('sh', ['-c', `command -v ${t}`]).status !== 0);
  if (missing.length) return `missing: ${missing.join(', ')}`;
  if (spawnSync('sh', ['-c', 'ip link add nmtest0 type wireguard && ip link del nmtest0']).status !== 0) return 'no WireGuard in the kernel';
  return undefined;
}

const reason = whyNot();
if (reason) console.warn(`relay-scripts-live: skipped, ${reason}. Run as root on Linux to test the relay scripts for real.`);

const RELAY: PortRange[] = [{ first: 20000, last: 20100 }];
const NODE: PortRange = { first: 20000, last: 20004 };
const USER = '198.51.100.2';
const SERVER = '198.51.100.1';
const NODE_IP = '172.30.0.3';
const GATEWAY = '172.30.0.1';
/** A service that has nothing to do with the node. It runs in the node container, on the Docker host and on the internet. */
const PRIVATE_PORT = 8022;

/** Echoes over TCP and UDP and says who asked; the first node port answers like the node's own page. */
const SERVICE = `
const [, , certDir, ...ports] = process.argv;
const fs = require('fs'), net = require('net'), dgram = require('dgram'), https = require('https');
const tls = { key: fs.readFileSync(certDir + '/key.pem'), cert: fs.readFileSync(certDir + '/cert.pem') };
for (const p of ports.map(Number)) {
  if (p === 20000) https.createServer(tls, (q, r) => r.end(JSON.stringify({ from: q.socket.remoteAddress }))).listen(p, '0.0.0.0');
  else net.createServer((s) => { s.on('error', () => s.destroy()); s.write('from ' + s.remoteAddress + '\\n'); s.pipe(s); }).listen(p, '0.0.0.0');
  const u = dgram.createSocket('udp4');
  u.on('message', (m, r) => u.send(m, r.port, r.address));
  u.bind(p, '0.0.0.0');
}
`;

/** Prints one JSON object: { "tcp:20001": "open" | "refused" | "silent", ... }. */
const PROBER = `
const [, , host, local, bytes, ...what] = process.argv;
const net = require('net'), dgram = require('dgram');
const one = (w) => new Promise((done) => {
  const [proto, port] = w.split(':');
  const end = (v) => { clearTimeout(t); done([w, v]); };
  const t = setTimeout(() => end('silent'), 2500);
  const bind = local === '-' ? undefined : local;
  if (proto === 'tcp') {
    const s = net.connect({ host, port: Number(port), localAddress: bind }, () => { s.destroy(); end('open'); });
    s.on('error', (e) => end(e.code === 'ECONNREFUSED' ? 'refused' : 'silent'));
  } else {
    const u = dgram.createSocket('udp4');
    const m = bytes === 'test-packet' ? Buffer.from('${PROBE.toString()}') : Buffer.alloc(Number(bytes), 7);
    u.on('error', () => undefined);
    u.on('message', (r) => end(r.equals(m) ? 'open' : 'damaged'));
    u.bind(0, bind, () => u.send(m, Number(port), host));
  }
});
Promise.all(what.map(one)).then((r) => { console.log(JSON.stringify(Object.fromEntries(r))); process.exit(0); });
`;

describe.skipIf(!!reason)('relay scripts in network namespaces', () => {
  const id = `nmt${process.pid}`;
  const ns = (name: string): string => `${id}-${name}`;
  const NAMES = ['net', 'usr', 'srv', 'gw', 'hlp', 'nod'];
  let dir = '';
  let clean = '';
  let helperLog = '';
  const running: ChildProcess[] = [];

  const sh = (script: string): string => execFileSync('bash', ['--norc', '-euc', script], { encoding: 'utf8' });
  const inNs = (name: string, script: string): string => sh(`ip netns exec ${ns(name)} bash --norc -euc '${script.replace(/'/g, `'\\''`)}'`);

  /** The way the app does it: the script goes to `sh -s` as standard input. */
  const onServer = (script: string): { code: number | null; out: string; err: string } => {
    const r = spawnSync('ip', ['netns', 'exec', ns('srv'), 'unshare', '-m', 'bash', '-c',
      `mount --bind ${dir}/wireguard /etc/wireguard && PATH=${dir}/bin:$PATH exec sh -s`], { input: script, encoding: 'utf8', timeout: 60_000 });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };

  const background = (name: string, args: string[]): ChildProcess => {
    const child = spawn('ip', ['netns', 'exec', ns(name), ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    running.push(child);
    return child;
  };

  const probe = (from: string, host: string, what: string[], opts: { local?: string; bytes?: number | 'test-packet' } = {}): Record<string, string> =>
    JSON.parse(execFileSync('ip', ['netns', 'exec', ns(from), process.execPath, `${dir}/prober.cjs`, host, opts.local ?? '-', String(opts.bytes ?? 64), ...what], { encoding: 'utf8' }));

  const both = (ports: number[]): string[] => ports.flatMap((p) => [`tcp:${p}`, `udp:${p}`]);
  const all = (what: string[], state: string): Record<string, string> => Object.fromEntries(what.map((w) => [w, state]));

  /** Rules, links, routes, files and services of the server, without counters. */
  const snapshot = (): string => [
    inNs('srv', 'nft list ruleset').replace(/counter packets \d+ bytes \d+/g, 'counter').replace(/packets \d+ bytes \d+/g, ''),
    inNs('srv', 'iptables-save').replace(/^#.*$/gm, '').replace(/\[\d+:\d+\]/g, ''),
    inNs('srv', 'ip -br link | cut -d" " -f1; ip -4 rule; ip -4 route show table all'),
    fs.readdirSync(`${dir}/wireguard`).sort().join('\n'),
    fs.readdirSync(`${dir}/enabled`).sort().join('\n'),
  ].join('\n---\n').replace(/\n{2,}/g, '\n');

  const until = async (what: string, ready: () => boolean, ms: number): Promise<void> => {
    for (const end = Date.now() + ms; Date.now() < end;) {
      if (ready()) return;
      await new Promise((r) => setTimeout(r, 250));
    }
    throw new Error(`${what} did not happen in ${ms} ms. Relay container:\n${helperLog}`);
  };

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nm-relay-'));
    for (const d of ['wireguard', 'relay', 'bin', 'enabled']) fs.mkdirSync(`${dir}/${d}`);
    fs.writeFileSync(`${dir}/service.cjs`, SERVICE);
    fs.writeFileSync(`${dir}/prober.cjs`, PROBER);
    // Stand-in for systemd: "enabled" is a file, the service is wg-quick itself.
    fs.writeFileSync(`${dir}/bin/systemctl`, `#!/bin/bash
for a in "$@"; do case "$a" in wg-quick@*) unit="$a"; i="\${a#wg-quick@}";; enable|disable|restart) verb="$a";; --now) now=1;; esac; done
case "$verb" in
  enable) touch "${dir}/enabled/$unit" ;;
  disable) rm -f "${dir}/enabled/$unit"; [ -z "\${now:-}" ] || ! ip link show "$i" >/dev/null 2>&1 || wg-quick down "$i" ;;
  restart) ! ip link show "$i" >/dev/null 2>&1 || wg-quick down "$i"; wg-quick up "$i" ;;
  *) echo "systemctl stand-in: $*" >&2; exit 1 ;;
esac
`, { mode: 0o755 });
    for (const t of ['ufw', 'firewall-cmd']) fs.writeFileSync(`${dir}/bin/${t}`, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    sh(`openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 2 -subj /CN=node -keyout ${dir}/key.pem -out ${dir}/cert.pem 2>/dev/null`);

    for (const n of NAMES) sh(`ip netns add ${ns(n)}; ip -n ${ns(n)} link set lo up`);
    const wire = (a: string, aIf: string, b: string, bIf: string): string =>
      sh(`ip -n ${ns(a)} link add ${aIf} type veth peer name ${bIf} netns ${ns(b)}; ip -n ${ns(a)} link set ${aIf} up; ip -n ${ns(b)} link set ${bIf} up`);
    const bridge = (n: string): string => sh(`ip -n ${ns(n)} link add br0 type bridge; ip -n ${ns(n)} link set br0 up`);
    bridge('net');
    bridge('gw');
    // Like Docker starts the relay container (relay.ts, startContainer).
    inNs('hlp', 'sysctl -qw net.ipv4.ip_forward=1 net.ipv4.conf.all.rp_filter=0 net.ipv4.conf.default.rp_filter=0');
    for (const [n, i, address] of [['usr', 'p1', `${USER}/24`], ['srv', 'p2', `${SERVER}/24`], ['gw', 'p3', '198.51.100.3/24']]) {
      wire(n, 'wan0', 'net', i);
      sh(`ip -n ${ns('net')} link set ${i} master br0; ip -n ${ns(n)} addr add ${address} dev wan0`);
    }
    for (const [n, i, address] of [['hlp', 'c1', '172.30.0.5/24'], ['nod', 'c2', `${NODE_IP}/24`]]) {
      wire(n, 'eth0', 'gw', i);
      sh(`ip -n ${ns('gw')} link set ${i} master br0; ip -n ${ns(n)} addr add ${address} dev eth0`);
    }
    sh(`ip -n ${ns('gw')} addr add ${GATEWAY}/24 dev br0`);
    for (const n of ['hlp', 'nod']) sh(`ip -n ${ns(n)} route add default via ${GATEWAY}`);
    sh(`ip -n ${ns('srv')} route add default via ${USER}`);
    // Home: everything may go out, nothing is forwarded in.
    inNs('gw', 'sysctl -qw net.ipv4.ip_forward=1; iptables -t nat -A POSTROUTING -o wan0 -j MASQUERADE');
    // A server with Docker or ufw refuses forwarded packets.
    inNs('srv', 'iptables -P FORWARD DROP');

    background('nod', [process.execPath, `${dir}/service.cjs`, dir, '20000', '20001', '20002', '20003', '20004', String(PRIVATE_PORT)]);
    background('gw', [process.execPath, `${dir}/service.cjs`, dir, String(PRIVATE_PORT)]);
    background('usr', [process.execPath, `${dir}/service.cjs`, dir, String(PRIVATE_PORT)]);

    clean = snapshot();
    const homePub = sh(`wg genkey | tee ${dir}/relay/home.key | wg pubkey`).trim();
    const setup = onServer(serverSetup(homePub, RELAY));
    expect(setup.code, setup.err).toBe(0);
    const serverPub = /^PUB (.+)$/m.exec(setup.out)?.[1] ?? '';
    expect(serverPub).toMatch(/^[A-Za-z0-9+/]{43}=$/);

    fs.writeFileSync(`${dir}/relay/relay.env`, homeEnv({ serverPub, serverIp: SERVER, nodes: [NODE] }));
    fs.writeFileSync(`${dir}/relay/relay.sh`, CONTAINER_SCRIPT.replaceAll('/relay/', `${dir}/relay/`));
    const helper = background('hlp', ['bash', `${dir}/relay/relay.sh`]);
    for (const s of [helper.stdout, helper.stderr]) s?.on('data', (d: Buffer) => { helperLog += d.toString(); });
    await until('The relay container finding the node', () => helperLog.includes(`20000-20004=${NODE_IP}`), 40_000);
  }, 120_000);

  afterAll(() => {
    for (const n of NAMES) {
      // Only what was started inside our own namespaces.
      spawnSync('bash', ['-c', `p=$(ip netns pids ${ns(n)} 2>/dev/null); [ -z "$p" ] || kill -9 $p; ip netns del ${ns(n)}`]);
    }
    for (const c of running) c.kill('SIGKILL');
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  const homePub = (): string => sh(`wg pubkey < ${dir}/relay/home.key`).trim();
  const nodePorts = [20000, 20001, 20002, 20003, 20004];

  it('carries every node port, TCP and UDP, also in full-size packets', () => {
    expect(probe('usr', SERVER, both(nodePorts))).toEqual(all(both(nodePorts), 'open'));
    // 1312 bytes and 28 of headers: exactly the tunnel's packet size.
    expect(probe('usr', SERVER, ['udp:20001'], { bytes: 1312 })).toEqual({ 'udp:20001': 'open' });
    const sent = 'x'.repeat(300_000);
    const back = execFileSync('ip', ['netns', 'exec', ns('usr'), process.execPath, '-e',
      `let n=0;const s=require('net').connect(20001,'${SERVER}',()=>s.write('x'.repeat(300000)));s.on('data',d=>{n+=d.toString().split('x').length-1;if(n===300000){console.log(n);process.exit(0)}});setTimeout(()=>{console.log(n);process.exit(1)},8000)`], { encoding: 'utf8' });
    expect(Number(back)).toBe(sent.length);
  });

  it('spreads users over the spare addresses, so they do not share one', () => {
    const seen = new Set<string>();
    for (let i = 10; i < 18; i++) {
      sh(`ip -n ${ns('usr')} addr add 198.51.100.${i}/24 dev wan0`);
      const page = inNs('usr', `curl -sk -m 4 --interface 198.51.100.${i} https://${SERVER}:20000/v1/metadata`);
      const from = /172\.30\.0\.(\d+)/.exec(page);
      expect(Number(from?.[1])).toBeGreaterThanOrEqual(128);
      expect(Number(from?.[1])).toBeLessThanOrEqual(191);
      seen.add(from![0]);
    }
    expect(seen.size).toBeGreaterThan(2);
  });

  it('counts test packets and does not pass them on', () => {
    const count = (): number => Number(/PROBES (\d+)/.exec(onServer(SERVER_PROBES).out)?.[1]);
    const before = count();
    // The node echoes whatever reaches it: silence means the server kept the packet.
    expect(probe('usr', SERVER, ['udp:20002'], { bytes: 'test-packet' })).toEqual({ 'udp:20002': 'silent' });
    expect(probe('usr', SERVER, ['udp:20002'], { bytes: 8 })).toEqual({ 'udp:20002': 'open' });
    expect(count() - before).toBe(1);
  });

  it('lets the server reach nothing at home but the node ports', () => {
    const closed = both([PRIVATE_PORT, 22, 20005, 20100]);
    // The same services do answer from inside the home, so "not open" below means blocked and not absent.
    for (const host of [NODE_IP, GATEWAY]) expect(probe('hlp', host, [`tcp:${PRIVATE_PORT}`])).toEqual({ [`tcp:${PRIVATE_PORT}`]: 'open' });
    expect(probe('hlp', USER, [`tcp:${PRIVATE_PORT}`])).toEqual({ [`tcp:${PRIVATE_PORT}`]: 'open' });
    expect(probe('srv', HOME_IP, ['tcp:20001'])).toEqual({ 'tcp:20001': 'open' });

    expect(Object.values(probe('srv', HOME_IP, closed))).not.toContain('open');
    // Somebody who owns the server is not bound by its settings: every home address is sent into the tunnel.
    inNs('srv', `wg set nmrelay0 peer ${homePub()} allowed-ips 0.0.0.0/0; ip route add 172.30.0.0/24 dev nmrelay0; ip route add ${USER}/32 dev nmrelay0`);
    // The way back exists, so only the container's rules can stop it.
    for (const n of ['gw', 'nod']) sh(`ip -n ${ns(n)} route add 10.213.77.0/30 via 172.30.0.5`);
    try {
      // A node port goes to the node whatever address is asked for, so only the other ports say something here.
      for (const host of [NODE_IP, GATEWAY, USER]) {
        expect(Object.values(probe('srv', host, closed, { local: SERVER_IP })), host).not.toContain('open');
      }
    } finally {
      for (const n of ['gw', 'nod']) sh(`ip -n ${ns(n)} route del 10.213.77.0/30`);
      inNs('srv', `ip route del 172.30.0.0/24 dev nmrelay0; ip route del ${USER}/32 dev nmrelay0; wg set nmrelay0 peer ${homePub()} allowed-ips ${HOME_IP}/32`);
    }
    // The container itself listens on nothing but the tunnel.
    expect(inNs('hlp', 'ss -Hlnt').trim()).toBe('');
  });

  it('opens no connection from home through the server', () => {
    // The way back exists and the server forwards by default, so only the relay's own rule can stop it.
    inNs('srv', 'iptables -P FORWARD ACCEPT');
    sh(`ip -n ${ns('usr')} route add 10.213.77.0/30 via ${SERVER}`);
    try {
      expect(Object.values(probe('hlp', USER, both([PRIVATE_PORT]), { local: HOME_IP }))).toEqual(['silent', 'silent']);
    } finally {
      sh(`ip -n ${ns('usr')} route del 10.213.77.0/30`);
      inNs('srv', 'iptables -P FORWARD DROP');
    }
  });

  it('changes nothing when it runs again, and cuts nobody off', async () => {
    const before = snapshot();
    const user = background('usr', [process.execPath, '-e',
      `const s=require('net').connect(20001,'${SERVER}',()=>setInterval(()=>s.write('tick\\n'),100));s.on('data',d=>process.stdout.write(d));s.on('close',()=>process.exit(3));s.on('error',()=>process.exit(3));`]);
    let got = '';
    user.stdout?.on('data', (d: Buffer) => { got += d.toString(); });
    await until('A user connecting', () => got.includes('tick'), 5_000);
    const key = fs.readFileSync(`${dir}/wireguard/nmrelay.key`, 'utf8');
    const again = onServer(serverSetup(homePub(), RELAY));
    expect(again.code, again.err).toBe(0);
    expect(snapshot()).toBe(before);
    expect(fs.readFileSync(`${dir}/wireguard/nmrelay.key`, 'utf8')).toBe(key);
    got = '';
    await until('The same user still being served', () => got.split('tick').length > 5, 5_000);
    expect(user.exitCode).toBeNull();
    user.kill('SIGKILL');
  }, 30_000);

  it('starts the tunnel anew when asked, and it connects again by itself', async () => {
    const index = (): string => inNs('srv', 'cat /sys/class/net/nmrelay0/ifindex');
    const before = index();
    expect(onServer(serverSetup(homePub(), RELAY, true)).code).toBe(0);
    expect(index()).not.toBe(before);
    const start = Date.now();
    await until('The tunnel after the restart', () => probe('usr', SERVER, both([20000]))['tcp:20000'] === 'open', 200_000);
    // Without the helper's ping it took up to two minutes.
    expect(Date.now() - start).toBeLessThan(45_000);
  }, 220_000);

  it('finds the node at a high address, and leaves a stranger that took its old one', async () => {
    const nod = `ip -n ${ns('nod')}`;
    const from = (): string => inNs('usr', `curl -sk -m 4 https://${SERVER}:20000/v1/metadata || true`);
    expect(from()).toContain('172.30.0.');
    sh(`${nod} addr del ${NODE_IP}/24 dev eth0; ${nod} addr add 172.30.0.38/24 dev eth0; ${nod} route replace default via ${GATEWAY}`);
    // The old address answers a ping again at once, but no node is there.
    sh(`ip -n ${ns('gw')} addr add ${NODE_IP}/24 dev br0`);
    try {
      await until('Dropping the stranger and finding the node at .38', () => helperLog.includes('20000-20004=172.30.0.38'), 90_000);
      expect(from()).toContain('172.30.0.');
    } finally {
      const known = helperLog.length;
      sh(`ip -n ${ns('gw')} addr del ${NODE_IP}/24 dev br0; ${nod} addr del 172.30.0.38/24 dev eth0; ${nod} addr add ${NODE_IP}/24 dev eth0; ${nod} route replace default via ${GATEWAY}`);
      await until('Finding the node at its first address again', () => helperLog.slice(known).includes(`20000-20004=${NODE_IP}`), 90_000);
    }
  }, 200_000);

  it('replaces the ports when they change', () => {
    const changed = onServer(serverSetup(homePub(), [{ first: 20001, last: 20001 }]));
    expect(changed.code, changed.err).toBe(0);
    const now = probe('usr', SERVER, both([20001, 20002]));
    expect([now['tcp:20001'], now['udp:20001']]).toEqual(['open', 'open']);
    expect([now['tcp:20002'], now['udp:20002']]).not.toContain('open');
  });

  it('leaves the relay of another computer alone', () => {
    const before = snapshot();
    const r = onServer(serverRemove(RELAY, 'another='));
    expect([r.code, r.out.trim()]).toEqual([0, 'OTHER yes']);
    expect(snapshot()).toBe(before);
  });

  it('leaves nothing on the server after the removal, also when it runs twice', () => {
    for (let i = 0; i < 2; i++) {
      const gone = onServer(serverRemove(RELAY, homePub()));
      expect(gone.code, gone.err).toBe(0);
      expect(snapshot()).toBe(clean);
    }
    expect(Object.values(probe('usr', SERVER, both([20001])))).not.toContain('open');
  });
});

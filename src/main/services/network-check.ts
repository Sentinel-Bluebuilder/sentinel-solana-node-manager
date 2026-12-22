import { execFile } from 'node:child_process';
import dgram from 'node:dgram';
import dns from 'node:dns';
import fs from 'node:fs/promises';
import os from 'node:os';
import crypto from 'node:crypto';
import { judgeNetwork, type NetworkFacts, type NetworkStatus, type OutsideCheck, type RouteHop } from '../../shared/network';
import { dockerHealth } from './docker';
import { resolveOwnNetwork } from './geoip';
import { tcpProbe, withTimeout } from './host-liveness';
import { log } from './logger';
import { getNode } from './nodes';
import { checkFromOutside } from './outside-check';
import { readRouter } from './router-ports';
import { isHidden } from './scheduler';

// ─── What this computer's network looks like ───
// Two readings: what the verdict needs, then everything else for the Details card (cable or Wi-Fi, firewall, IPv6).
// Every source has its own deadline: a silent router or lookup leaves one line empty, never the page.

type Details = NonNullable<NetworkFacts['details']>;

const INTERNET_IP = '1.1.1.1';
const MAX_HOPS = 6;
/** A reading this young is given again: the page and Deploy locally ask one after the other. */
const FRESH_MS = 60_000;

function run(cmd: string, args: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve) => {
    // A ping that got "TTL expired" ends with an error code: the output is the answer, not the code.
    execFile(cmd, args, { timeout: timeoutMs, windowsHide: true, env: { ...process.env, LC_ALL: 'C' } }, (err, stdout) => {
      if (err && !stdout) log.debug('network command gave nothing', { cmd, err: err.message });
      resolve(stdout ?? '');
    });
  });
}

// ─── Route ───

export function pingArgs(platform: NodeJS.Platform, ttl: number, target: string): string[] {
  if (platform === 'win32') return ['-n', '1', '-w', '1500', '-i', String(ttl), target];
  if (platform === 'darwin') return ['-n', '-c', '1', '-W', '1500', '-m', String(ttl), target];
  return ['-n', '-c', '1', '-W', '2', '-t', String(ttl), target];
}

/**
 * One ping with a short life, as printed by Windows (in any language), macOS or Linux. The device where
 * the packet ended names itself; an echo is the only line that carries "ttl=<number>".
 */
export function parseHop(platform: NodeJS.Platform, ttl: number, target: string, out: string, localIp?: string): RouteHop {
  const lines = out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const ipOf = (l: string): string | undefined => /\b(\d{1,3}(?:\.\d{1,3}){3})\b/.exec(l)?.[1];
  const echo = lines.find((l) => /ttl=\d+/i.test(l));
  if (echo) return { ttl, ip: ipOf(echo) ?? target, reached: true };
  // Line 1 is the heading with the target in it. The statistics name the target too, never another device.
  const answer = lines.slice(1).map(ipOf).find((ip) => ip && ip !== target && ip !== localIp);
  return answer ? { ttl, ip: answer } : { ttl };
}

async function trace(target: string, localIp?: string): Promise<RouteHop[]> {
  const platform = process.platform;
  const one = async (ttl: number): Promise<RouteHop> =>
    parseHop(platform, ttl, target, await run('ping', pingArgs(platform, ttl, target), 5_000), localIp);
  const hops = await Promise.all(Array.from({ length: MAX_HOPS }, (_, i) => one(i + 1)));
  const end = hops.findIndex((h) => h.reached);
  if (end >= 0) return hops.slice(0, end + 1);
  // Routers answer few of these a second: ask silent ones once more, one at a time. The first four tell who holds the address.
  for (let i = 0; i < 4 && hops.filter((h) => h.ip).length < 3; i++) {
    if (!hops[i].ip) hops[i] = await one(i + 1);
    if (hops[i].reached) return hops.slice(0, i + 1);
    // Nothing at all answers on this way: more questions only cost time.
    if (i === 1 && !hops.some((h) => h.ip)) break;
  }
  return hops;
}

// ─── Outgoing connections ───

const connectMs = async (host: string, port: number): Promise<number | undefined> => {
  const { state, ms } = await tcpProbe(host, port, 4_000);
  return state === 'open' ? ms : undefined;
};

const STUN_SERVERS: [string, number][] = [['stun.l.google.com', 19302], ['stun.cloudflare.com', 3478]];
const STUN_COOKIE = 0x2112a442;

/** The outside port in a STUN answer (RFC 5389), or undefined when it is not one of `ids`. */
export function stunPort(message: Buffer, ids: ReadonlySet<string>): number | undefined {
  if (message.length < 20 || message.readUInt16BE(0) !== 0x0101 || !ids.has(message.subarray(8, 20).toString('hex'))) return undefined;
  for (let at = 20; at + 8 <= message.length;) {
    const type = message.readUInt16BE(at);
    const size = message.readUInt16BE(at + 2);
    if (type === 0x0020) return message.readUInt16BE(at + 6) ^ (STUN_COOKIE >>> 16);
    if (type === 0x0001) return message.readUInt16BE(at + 6);
    at += 4 + Math.ceil(size / 4) * 4;
  }
  return undefined;
}

/** Ask two servers from one port: the same outside port twice means one translation for every target. */
export async function outgoingUdp(): Promise<Details['udp']> {
  const socket = dgram.createSocket('udp4');
  const ids = new Set<string>();
  const ports = new Map<string, number>();
  try {
    socket.on('error', (err) => log.debug('udp check', { err: err.message }));
    socket.on('message', (m, from) => {
      const port = stunPort(m, ids);
      if (port) ports.set(from.address, port);
    });
    await new Promise<void>((resolve) => socket.bind(0, resolve));
    for (let round = 0; round < 2 && ports.size < 2; round++) {
      for (const [host, port] of STUN_SERVERS) {
        const ask = Buffer.alloc(20);
        ask.writeUInt16BE(0x0001, 0);
        ask.writeUInt32BE(STUN_COOKIE, 4);
        crypto.randomFillSync(ask, 8);
        ids.add(ask.subarray(8, 20).toString('hex'));
        socket.send(ask, port, host, (err) => err && log.debug('udp check not sent', { host, err: err.message }));
      }
      await new Promise((r) => setTimeout(r, 1_200));
    }
  } finally {
    socket.close();
  }
  if (!ports.size) return 'blocked';
  return ports.size < 2 ? undefined : new Set(ports.values()).size === 1 ? 'same' : 'changes';
}

// ─── This computer ───

const TUNNEL_NAME = /^(tun|tap|wg|utun|ppp|nordlynx|proton|mullvad|tailscale|wintun)|\b(wireguard|openvpn|tap-windows|wintun|tailscale|nordlynx|vpn|amneziawg)\b/i;

/** The address this computer sends from. Connecting a UDP socket picks the route without sending anything. */
function sendingIp(): Promise<string | undefined> {
  return new Promise((resolve) => {
    const socket = dgram.createSocket('udp4');
    const finish = (ip?: string): void => {
      socket.close();
      resolve(ip);
    };
    socket.once('error', () => finish());
    socket.connect(53, INTERNET_IP, () => finish(socket.address().address));
  });
}

/** Known at once from the system's own list; the details below replace it with the full picture. */
function quickAdapter(localIp: string | undefined): NetworkFacts['adapter'] {
  const name = Object.entries(os.networkInterfaces()).find(([, list]) => list?.some((a) => a.address === localIp))?.[0];
  return name && localIp ? { name, kind: TUNNEL_NAME.test(name) ? 'tunnel' : 'other' } : undefined;
}

/** Slow on Windows (it starts PowerShell), so it is loaded and asked only for the details. */
async function adapterOf(): Promise<Pick<NetworkFacts, 'adapter' | 'gateway'>> {
  const { default: si } = await import('systeminformation');
  const [found, gateway] = await Promise.all([si.networkInterfaces('default'), si.networkGatewayDefault()]);
  const a = Array.isArray(found) ? found[0] : found;
  if (!a) return { gateway: gateway || undefined };
  const kind = TUNNEL_NAME.test(`${a.iface}`) || TUNNEL_NAME.test(a.ifaceName ?? '') ? 'tunnel'
    : a.type === 'wireless' || a.type === 'wired' ? a.type : 'other';
  const wifi = kind === 'wireless' ? (await si.wifiConnections())[0] : undefined;
  return {
    adapter: {
      name: a.iface,
      kind,
      speedMbps: a.speed && a.speed > 0 ? Math.round(a.speed) : undefined,
      wifiName: wifi?.ssid || undefined,
      signalPercent: wifi?.quality || undefined,
    },
    gateway: gateway || undefined,
  };
}

async function firewallOf(): Promise<Details['firewall']> {
  if (process.platform === 'win32') {
    const out = await run('powershell.exe', ['-NoProfile', '-Command',
      '$c=(Get-NetConnectionProfile | Select-Object -First 1).NetworkCategory; if("$c" -like "Domain*"){$c="Domain"}; [int](Get-NetFirewallProfile -Name "$c").Enabled'], 15_000);
    return /^[01]\s*$/.test(out) ? { name: 'Windows Firewall', on: out.trim() === '1' } : undefined;
  }
  if (process.platform === 'darwin') {
    const out = await run('/usr/libexec/ApplicationFirewall/socketfilterfw', ['--getglobalstate'], 5_000);
    return /State = \d/.test(out) ? { name: 'macOS Firewall', on: !/State = 0/.test(out) } : undefined;
  }
  // Reading the live rules needs root; the setting does not.
  const conf = await fs.readFile('/etc/ufw/ufw.conf', 'utf8').catch(() => '');
  return conf ? { name: 'ufw', on: /^ENABLED=yes/m.test(conf) } : undefined;
}

/** A global IPv6 address of this computer (2000::/3). */
function globalIpv6(): string | undefined {
  return Object.values(os.networkInterfaces()).flat().find((a) => a?.family === 'IPv6' && !a.internal && /^[23]/.test(a.address))?.address;
}

// ─── All facts ───

interface Reading {
  at: number;
  facts: Promise<NetworkFacts>;
  /** Started on the first request for it; `facts` with the rest filled in. */
  full?: Promise<NetworkFacts>;
  /** `full`, once it is there. */
  known?: NetworkFacts;
  /** Asked for with "check again": its details are read anew, never taken from before. */
  fresh?: boolean;
}

let last: Reading | undefined;
/**
 * The details last read (adapter, UDP, firewall, Docker, IPv6): up to 16 s of commands, and they rarely change. A
 * visit within DETAILS_KEEP_MS answers from them and they are read again behind it; each Network visit after a minute
 * waited ~10 s for them (eff5b, data efficiency pass 3, C1).
 */
let lastDetails: { at: number; facts: NetworkFacts } | undefined;
const DETAILS_KEEP_MS = 10 * 60_000;
const DETAIL_PARTS = new Set(['adapter', 'UDP', 'firewall']);
/** The last outside answer per port: one closed port says nothing about the node on another. */
const outsideByPort = new Map<number, OutsideCheck>();
let lastStatus: NetworkStatus | undefined;
const OUTSIDE_AGAIN_MS = 10 * 60_000;
/** Nobody there (scheduler.ts `isHidden`): a closed port is asked again once an hour; ten minutes again on return. */
const OUTSIDE_AWAY_MS = 60 * 60_000;
const outsideAgainMs = (): number => (isHidden() ? OUTSIDE_AWAY_MS : OUTSIDE_AGAIN_MS);
/** After this the node checks have the network read again: the connection or the provider may have changed. */
const STATUS_OLD_MS = 30 * 60_000;

const ageMs = (iso: string): number => Date.now() - Date.parse(iso);

/** What stands for the whole connection: a port that let somebody in, else the newest answer. */
function outsideOf(publicIp: string | undefined): OutsideCheck | undefined {
  const here = [...outsideByPort.values()].filter((o) => o.host === publicIp).sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  return here.find((o) => o.state === 'open') ?? here[0];
}

/** One source with its deadline; its name goes on the list when it does not answer. */
async function ask<T>(missing: string[], what: string, ms: number, read: () => Promise<T>): Promise<T | undefined> {
  try {
    const value = await withTimeout(read(), ms, what);
    if (value === undefined) missing.push(what);
    return value;
  } catch (err) {
    log.debug('network fact not read', { what, err: (err as Error).message });
    missing.push(what);
    return undefined;
  }
}

/** What the verdict needs, and no more: a router that names its public address makes the route superfluous. */
async function gather(): Promise<NetworkFacts> {
  const missing: string[] = [];
  const localIp = await sendingIp();
  const [own, latencyMs, router] = await Promise.all([
    ask(missing, 'public address', 12_000, resolveOwnNetwork),
    connectMs(INTERNET_IP, 443),
    localIp ? ask(missing, 'router', 8_000, readRouter) : undefined,
  ]);
  const facts: NetworkFacts = {
    checkedAt: new Date().toISOString(),
    online: latencyMs !== undefined || own !== undefined,
    latencyMs,
    adapter: quickAdapter(localIp),
    localIp,
    dns: [...new Set(dns.getServers())],
    route: [],
    ownRoute: [],
    publicIp: own?.ip,
    provider: own?.provider,
    asn: own?.asn,
    country: own?.country,
    city: own?.city,
    router,
    missing,
  };
  // One after the other: two traces at once make home routers drop answers.
  if (own && !judgeNetwork(facts).sure) facts.ownRoute = (await ask(missing, 'route to the public address', 20_000, () => trace(own.ip, localIp))) ?? [];
  if (facts.online && !judgeNetwork(facts).sure) facts.route = (await ask(missing, 'route', 20_000, () => trace(INTERNET_IP, localIp))) ?? [];
  facts.gateway = [...facts.ownRoute, ...facts.route].find((h) => h.ttl === 1 && !h.reached)?.ip;
  return facts;
}

async function gatherDetails(facts: NetworkFacts): Promise<NetworkFacts> {
  const missing = [...facts.missing];
  const ipv6 = globalIpv6();
  const [here, udp, firewall, docker, v6] = await Promise.all([
    ask(missing, 'adapter', 15_000, adapterOf),
    ask(missing, 'UDP', 6_000, outgoingUdp),
    ask(missing, 'firewall', 16_000, firewallOf),
    dockerHealth().then((h) => h.reachable, () => false),
    ipv6 ? connectMs('2606:4700:4700::1111', 443) : undefined,
  ]);
  return {
    ...facts,
    adapter: here?.adapter ?? facts.adapter,
    gateway: here?.gateway ?? facts.gateway,
    details: { udp, firewall, docker, ipv6, ipv6Works: v6 !== undefined },
    missing,
  };
}

/** `full` waits for the details too. Without it they are included once another caller had them read. */
export async function networkFacts(fresh = false, full = false): Promise<NetworkFacts> {
  if (!last || (fresh && Date.now() - last.at > 2_000) || Date.now() - last.at >= FRESH_MS) {
    const reading: Reading = { at: Date.now(), facts: gather(), fresh };
    last = reading;
    // The reading is as old as its end, and a failed one is not kept.
    reading.facts.then(() => void (reading.at = Date.now()), () => void (last === reading && (last = undefined)));
  }
  const reading = last;
  if (full) {
    const kept = !reading.fresh && !reading.known && lastDetails && Date.now() - lastDetails.at < DETAILS_KEEP_MS ? lastDetails.facts : undefined;
    reading.full ??= reading.facts.then(gatherDetails).then((facts) => {
      lastDetails = { at: Date.now(), facts };
      return (reading.known = facts);
    });
    if (kept) {
      reading.full.catch((err: unknown) => log.debug('network details not read again', { err: (err as Error).message }));
      return reading.facts.then((facts) => ({
        ...facts,
        adapter: kept.adapter ?? facts.adapter,
        gateway: kept.gateway ?? facts.gateway,
        details: kept.details,
        missing: [...new Set([...facts.missing, ...kept.missing.filter((m) => DETAIL_PARTS.has(m))])],
      }));
    }
    return reading.full;
  }
  return reading.known ?? reading.facts;
}

/** Asks computers elsewhere to connect to `port` here. The node there answers, or the app does for the moment of the check. */
export async function checkOwnPort(port: number): Promise<OutsideCheck> {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('The port must be a whole number between 1024 and 65535.');
  const { publicIp } = await networkFacts();
  if (!publicIp) throw new Error('The public address of this connection is not known. Check the internet connection, then try again.');
  const found = await checkFromOutside(publicIp, port, true);
  outsideByPort.set(port, found);
  return found;
}

/** The same question for a node of the user, here or on a server. */
export async function checkNodeAddress(id: string): Promise<OutsideCheck> {
  const node = await getNode(id);
  if (!node) throw new Error('Node not found.');
  // Behind a relay the node is asked for at the relay's address, not at this connection's.
  if (node.target === 'local' && (!node.remoteUrl || node.remoteUrl === (await networkFacts()).publicIp)) return checkOwnPort(node.port);
  return checkFromOutside(node.remoteUrl || node.host || '', node.port, false);
}

export async function networkStatus(fresh = false, full = false): Promise<NetworkStatus> {
  const facts = await networkFacts(fresh, full);
  for (const [port, o] of outsideByPort) if (o.host !== facts.publicIp) outsideByPort.delete(port);
  const now = outsideOf(facts.publicIp);
  if (now) {
    const old = ageMs(now.at) >= outsideAgainMs();
    // "Closed" is asked again when it is old, or the app would go on saying so after the router was set right.
    // On request only what was asked a moment ago: the services outside allow a limited number an hour.
    if (now.state === 'closed' ? fresh || old : fresh && !old) await checkOwnPort(now.port);
    else if (fresh) outsideByPort.clear();
  }
  const outside = outsideOf(facts.publicIp);
  lastStatus = { facts, verdict: judgeNetwork(facts, outside), outside };
  return lastStatus;
}

let refreshing = false;
/** Behind the node checks, which do not wait for it: their next round has the answer. */
function refreshIfOld(port: number): void {
  const s = lastStatus;
  const o = outsideByPort.get(port);
  const closedOld = o?.state === 'closed' && ageMs(o.at) >= outsideAgainMs();
  const old = !s || ageMs(s.facts.checkedAt) >= (s.facts.online ? STATUS_OLD_MS : FRESH_MS);
  if (refreshing || !(old || closedOld)) return;
  refreshing = true;
  (closedOld ? checkOwnPort(port).then(() => networkStatus()) : networkStatus())
    .catch((err: unknown) => log.debug('network not read again', { err: (err as Error).message }))
    .finally(() => void (refreshing = false));
}

/** From what was read last, without waiting for a new look: the node checks ask every minute. */
export function usersBlockedAt(host: string | undefined, port: number): boolean {
  refreshIfOld(port);
  const s = lastStatus;
  if (!s || !host || host !== s.facts.publicIp) return false;
  const own = outsideByPort.get(port);
  if (own?.host === host && own.state !== 'unknown') return own.state === 'closed';
  return judgeNetwork(s.facts, outsideOf(host)).code === 'carrier';
}

// ─── Can this network host a node? Facts in, verdict out. No network access here. ───
// Method and sources: docs/NETWORK.md.

/** One step of a route. `ip` is missing when the device stayed silent; `reached` = the target itself answered. */
export interface RouteHop {
  ttl: number;
  ip?: string;
  reached?: boolean;
}

export interface NetworkFacts {
  checkedAt: string;
  online: boolean;
  /** Milliseconds to open a connection to the internet. */
  latencyMs?: number;
  adapter?: { name: string; kind: 'wired' | 'wireless' | 'tunnel' | 'other'; speedMbps?: number; wifiName?: string; signalPercent?: number; mtu?: number };
  localIp?: string;
  gateway?: string;
  dns: string[];
  /** Route to a well-known internet address. */
  route: RouteHop[];
  /** Route to this connection's own public address: shows which device holds that address. */
  ownRoute: RouteHop[];
  publicIp?: string;
  provider?: string;
  asn?: number;
  country?: string;
  city?: string;
  /** The router answered UPnP. */
  router?: { model?: string; wanIp?: string };
  /** Read after the verdict; no part of it decides anything. */
  details?: {
    /** How outgoing UDP is translated: the same outside port for every target, or a new one each time. */
    udp?: 'same' | 'changes' | 'blocked';
    /** An empty name: there is none. */
    firewall?: { name: string; on: boolean };
    docker: boolean;
    /** A global IPv6 address of this computer, and whether IPv6 reaches the internet. */
    ipv6?: string;
    ipv6Works: boolean;
  };
  /** Facts that were asked for and not answered. */
  missing: string[];
}

/** What an outside check of one port found. */
export interface OutsideCheck {
  host: string;
  port: number;
  /** `unknown` with places in `tried`: nobody got through, which proves nothing yet (`error` says why). */
  state: 'open' | 'closed' | 'unknown';
  /** Places that connected, and places that tried: "Frankfurt, DE". */
  from: string[];
  tried: string[];
  by?: string;
  error?: string;
  at: string;
}

export type NetworkVerdictCode =
  | 'reachable' | 'direct' | 'ports' | 'two-routers' | 'carrier' | 'closed' | 'vpn' | 'unknown' | 'offline';

export interface NetworkVerdict {
  code: NetworkVerdictCode;
  /** True when it was measured, false when it is the likely reading of what was measured. */
  sure: boolean;
  title: string;
  body: string;
  /** Device that holds the public address, counted from this computer (0 = this computer). */
  holder?: number;
}

const VERDICTS: Record<NetworkVerdictCode, { title: string; body: string }> = {
  reachable: {
    title: 'Public port reachable',
    body: 'The test reached the TCP port shown below. To verify VPN traffic, open the node and select “Test node”.',
  },
  direct: {
    title: 'This network can host a node',
    body: 'This computer has its own public address. Allow the node’s ports in its firewall.',
  },
  ports: {
    title: 'This network can host a node once its ports are open',
    body: 'Your router holds the public address. Forward the node’s ports, TCP and UDP, to this computer.',
  },
  'two-routers': {
    title: 'A second router stands in between',
    body: 'Your router sits behind another one. Forward the node’s ports on both, or set the outer one to bridge mode. A relay also works.',
  },
  carrier: {
    title: 'Your provider blocks incoming connections',
    body: 'Your provider shares one public address between several customers, so no router setting can open a port. Ask for a public IP address, set up a relay, or host the node on a server.',
  },
  closed: {
    title: 'Public port unreachable',
    body: 'Forward the node’s TCP and UDP ports on your router. If the port still cannot be reached, try a relay.',
  },
  vpn: {
    title: 'A VPN is on',
    body: 'The internet sees the address of the VPN, not yours. Turn the VPN off and check again.',
  },
  unknown: {
    title: 'Public reachability unconfirmed',
    body: 'Test a public port to see whether this network accepts incoming connections.',
  },
  offline: {
    title: 'No internet connection',
    body: 'This computer cannot reach the internet. Check the cable or Wi-Fi, then check again.',
  },
};

export interface NetworkStatus {
  facts: NetworkFacts;
  verdict: NetworkVerdict;
  outside?: OutsideCheck;
}

// ─── Addresses ───

const octets = (ip: string): number[] | undefined => {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  const o = m?.slice(1).map(Number);
  return o && o.every((x) => x <= 255) ? o : undefined;
};

/** The range providers use between their customers and their own address translation (RFC 6598). */
export function isCarrierIp(ip: string | undefined): boolean {
  const o = ip ? octets(ip) : undefined;
  // 100.115.92.0/23 is ChromeOS talking to its own Linux container, not a provider.
  return !!o && o[0] === 100 && o[1] >= 64 && o[1] <= 127 && !(o[1] === 115 && (o[2] === 92 || o[2] === 93));
}

export function isPrivateIp(ip: string | undefined): boolean {
  const o = ip ? octets(ip) : undefined;
  return !!o && (o[0] === 10 || (o[0] === 172 && o[1] >= 16 && o[1] <= 31) || (o[0] === 192 && o[1] === 168) || (o[0] === 169 && o[1] === 254));
}

const isPublicIp = (ip: string | undefined): boolean => {
  const o = ip ? octets(ip) : undefined;
  return !!o && !isPrivateIp(ip) && !isCarrierIp(ip) && o[0] !== 0 && o[0] !== 127 && o[0] < 224;
};

// ─── Verdict ───

/** Devices that passed a packet on towards this connection's own public address, so do not hold it. */
const passedOn = (route: RouteHop[]): RouteHop[] => route.filter((h) => h.ip && !h.reached);

export function judgeNetwork(f: NetworkFacts, outside?: OutsideCheck): NetworkVerdict {
  const say = (code: NetworkVerdictCode, sure: boolean, holder?: number): NetworkVerdict =>
    ({ code, sure, ...VERDICTS[code], ...(holder === undefined ? {} : { holder }) });

  if (!f.online) return say('offline', true);
  if (outside?.state === 'open' && outside.host === f.publicIp) return say('reachable', true);
  if (f.adapter?.kind === 'tunnel') return say('vpn', true);
  if (f.localIp && isPublicIp(f.localIp) && f.localIp === f.publicIp) return say('direct', true, 0);

  // 1. The router says which address it has on the internet side.
  const wan = f.router?.wanIp;
  if (wan && f.publicIp) {
    if (wan === f.publicIp) return say('ports', true, 1);
    if (isCarrierIp(wan)) return say('carrier', true);
  }

  // 2. A packet to our own public address stops at the device that holds it. Devices before it pass it on.
  const end = f.ownRoute.find((h) => h.reached);
  const before = passedOn(f.ownRoute);
  const second = (f.route.find((h) => h.ttl === 2) ?? f.ownRoute.find((h) => h.ttl === 2))?.ip;
  const secondIsHome = !!second?.startsWith('192.168.');
  const carrierHop = [...f.ownRoute, ...f.route].some((h) => h.ttl > 1 && isCarrierIp(h.ip));
  if (end?.ttl === 1) return say('ports', true, 1);
  if (end?.ttl === 2) return isCarrierIp(second) ? say('carrier', true, 2) : say('two-routers', secondIsHome, 2);
  if (end) return say('carrier', true, end.ttl);
  // Two devices passed it on, so a third one or a later one holds it: not a router of this home.
  if (before.length >= 2) return say('carrier', before.length >= 3 || carrierHop);

  // 3. Hints only: a router with a private address outside, or provider addresses further on.
  if (wan && isPrivateIp(wan)) return carrierHop ? say('carrier', true) : say('two-routers', false);
  if (carrierHop) return say('carrier', false);
  if (before.length === 1 && secondIsHome) return say('two-routers', false);
  return outside?.state === 'closed' && outside.host === f.publicIp ? say('closed', true) : say('unknown', false);
}

/** Users cannot get in as things are: the provider blocks them or nobody outside got through, and no relay carries them. */
export const networkBlocked = (s: NetworkStatus | null, relay: RelayStatus | null): boolean =>
  !!s && relay?.state !== 'working' && relay?.state !== 'docker-off' && (s.verdict.code === 'carrier' || s.outside?.state === 'closed');

/** Whether a node here would be unreachable with no router setting to fix it. */
export const needsRelay = (v: NetworkVerdict): boolean => v.code === 'carrier';

/** Users are known to get in without help. Anything less, and a relay that works is the better address. */
export const networkOpen = (s: NetworkStatus): boolean => s.verdict.code === 'reachable' || s.verdict.code === 'direct';

/** The network one node runs on. */
export interface NodeNetwork {
  place: 'here' | 'server';
  /** The address the node publishes. */
  address?: string;
  facts: NetworkFacts;
  /** The verdict on this computer's network; `unknown` for a server, where only an outside check can tell. */
  code: NetworkVerdictCode;
  /** Why the server's own facts are missing: no login for it, or reading failed. */
  problem?: { code: 'login' | 'failed'; message?: string };
}

/** How users get to a node on this computer. */
export type NodeWay = 'relay' | 'relay-down' | 'blocked' | 'direct' | 'ports' | 'other' | 'unknown';

/** `host`: the address the node publishes; empty = the one a deploy would choose (a working relay, unless users get in without it). */
export function nodeWay(s: NetworkStatus | null, relay: RelayStatus | null, host = ''): NodeWay {
  const blocked = networkBlocked(s, null);
  if (relay?.relay && (host === relay.relay.publicIp || (!host && (blocked || (relay.state === 'working' && !!s && !networkOpen(s)))))) {
    // With Docker off nothing is known about the tunnel, and repairing the relay would not help.
    return relay.state === 'working' ? 'relay' : relay.state === 'docker-off' ? 'unknown' : 'relay-down';
  }
  if (!s) return 'unknown';
  if (host && host !== s.facts.publicIp) return 'other';
  if (blocked) return 'blocked';
  if (networkOpen(s)) return 'direct';
  return s.verdict.code === 'ports' || s.verdict.code === 'two-routers' ? 'ports' : 'unknown';
}

// ─── A server's node ports ───

export interface ServerReach {
  /** False: users cannot get in, or a port is taken. Also true when it could not be proven (`unproven` says why). */
  ok: boolean;
  /** The address the node publishes. */
  address: string;
  ports: number[];
  tcpBlocked: number[];
  udpBlocked: number[];
  /** Already used by something on the server. */
  busy: number[];
  unproven?: string;
  /** What to do, when `ok` is false. */
  message?: string;
}

/** 20000,20001,20002,20010 → "20000-20002, 20010" */
export function portsText(ports: readonly number[]): string {
  const out: PortRange[] = [];
  for (const p of [...new Set(ports)].sort((a, b) => a - b)) {
    const prev = out.at(-1);
    if (prev && p === prev.last + 1) prev.last = p;
    else out.push({ first: p, last: p });
  }
  return rangeText(out);
}

export function reachMessage(r: ServerReach, sshHost?: string): string | undefined {
  if (r.ok) return undefined;
  if (r.busy.length) return `Port ${portsText(r.busy)} is already used on this server. Choose another first port.`;
  const all = r.tcpBlocked.length === r.ports.length && r.udpBlocked.length === r.ports.length;
  if (all && sshHost && sshHost !== r.address) return `The port test could not reach ${r.address}. Verify that it belongs to this server, then allow TCP and UDP ports ${portsText(r.ports)} in your server provider’s firewall.`;
  const tcp = portsText(r.tcpBlocked);
  const udp = portsText(r.udpBlocked);
  if (tcp === udp) return `Allow TCP and UDP ports ${tcp} in your server provider’s firewall, then test again.`;
  if (!udp) return `Allow TCP ports ${tcp} in your server provider’s firewall, then test again.`;
  if (!tcp) return `TCP responded. Allow UDP ports ${udp} in your server provider’s firewall, then test again.`;
  return `Allow TCP ports ${tcp} and UDP ports ${udp} in your server provider’s firewall, then test again.`;
}

// ─── Relay ───

export interface PortRange {
  first: number;
  last: number;
}

/** A server of the user that takes the nodes' ports on its public address and sends them to this computer. */
export interface RelayState {
  /** Address the nodes publish. */
  publicIp: string;
  host: string;
  sshPort: number;
  username: string;
  ranges: PortRange[];
  setupAt: string;
}

export interface RelayServerCheck {
  ok: boolean;
  os?: string;
  publicIp?: string;
  /** Each requirement in plain words; `ok: false` stops the setup. */
  checks: { id: string; title: string; ok: boolean; detail?: string }[];
  /** This server already relays for another computer. */
  otherRelay?: boolean;
  /** This computer's own relay runs on it. */
  ours?: boolean;
  error?: string;
}

/** What was proven about the relay, newest first attempt only. */
export interface RelayStatus {
  relay: RelayState | null;
  /** `ports-closed`: the tunnel is up, but what is sent to the server's public address does not come through. */
  state: 'none' | 'working' | 'no-tunnel' | 'ports-closed' | 'damaged' | 'stopped' | 'docker-off';
  /** Seconds since the two sides last agreed on keys; under 180 the tunnel is alive. */
  handshakeAgeSec?: number;
  receivedBytes?: number;
  sentBytes?: number;
  /** Nodes of this wallet that publish the relay's address. */
  nodeIds: string[];
  /** Nodes of other wallets on this computer that do. */
  otherNodes: number;
}

export interface RelayPortCheck {
  ok: boolean;
  tunnel: boolean;
  tcpBlocked: number[];
  udpBlocked: number[];
}

export interface RelaySetupResult {
  ok: boolean;
  relay?: RelayState;
  ports?: RelayPortCheck;
  error?: string;
}

/** A login typed in, or only the address of a saved one. */
export interface RelayLogin {
  host: string;
  port?: number;
  username?: string;
  password?: string;
  privateKey?: string;
  passphrase?: string;
}

export interface RouterPorts {
  ok: boolean;
  opened: string[];
  error?: string;
}

export interface RelayProgress {
  step: 'server' | 'tunnel' | 'container' | 'handshake' | 'ports' | 'nodes' | 'done' | 'undo';
  label: string;
}

/** The tunnel's own port on the server. */
export const RELAY_WG_PORT = 51820;

export const rangeText = (ranges: readonly PortRange[]): string =>
  ranges.map((r) => (r.first === r.last ? `${r.first}` : `${r.first}-${r.last}`)).join(', ');

/** Sorted, with ranges that touch or overlap joined. Throws on a range a node cannot use. */
export function cleanRanges(ranges: readonly PortRange[]): PortRange[] {
  const out: PortRange[] = [];
  for (const r of [...ranges].sort((a, b) => a.first - b.first)) {
    if (!Number.isInteger(r.first) || !Number.isInteger(r.last) || r.first < 1024 || r.last > 65535 || r.first > r.last) {
      throw new Error('A port range must lie between 1024 and 65535, for example 20000-20004.');
    }
    if (RELAY_WG_PORT >= r.first && RELAY_WG_PORT <= r.last) throw new Error('Port 51820 is used by the relay itself. Give the node other ports.');
    const prev = out.at(-1);
    if (prev && r.first <= prev.last + 1) prev.last = Math.max(prev.last, r.last);
    else out.push({ ...r });
  }
  return out;
}

/** "20000-20004, 20010" → ranges; throws on anything else. */
export function parseRanges(text: string): PortRange[] {
  const parts = text.split(',').map((p) => /^\s*(\d{1,5})(?:\s*-\s*(\d{1,5}))?\s*$/.exec(p));
  if (parts.some((m) => !m)) throw new Error('Write ports as 20000-20004, several ranges with a comma between them.');
  return cleanRanges(parts.map((m) => ({ first: Number(m![1]), last: Number(m![2] ?? m![1]) })));
}

import { createHash, randomInt } from 'node:crypto';
import { protocolInfo, protocolPortNeed, type ServiceType } from './chain';

/**
 * Pure, line-oriented patchers for the files `dvpnd init` renders under a
 * node home. We edit only the keys we own and leave every other line exactly
 * as dvpnd wrote it (re-serialising would re-type floats and durations).
 *
 *   <home>/config.toml               [rpc] url / ws_url
 *   <home>/node/config.toml          service, country, [api], [prices], [redeem]
 *   <home>/node/<service>/config.toml   public listen port(s); REALITY stripped
 *
 * Layout verified against the devnet image (`dvpnd init --role node`).
 */

type Value = string | number | boolean | string[];

function tomlValue(v: Value): string {
  if (Array.isArray(v)) return `[${v.map((x) => tomlValue(x)).join(', ')}]`;
  if (typeof v === 'string') {
    // TOML literal strings cannot carry ' or control characters; refuse rather than corrupt the file.
    if (/['\u0000-\u001f\u007f]/.test(v)) throw new Error(`TOML value contains a quote or control character: ${JSON.stringify(v)}`);
    return `'${v}'`;
  }
  return String(v);
}

/** Section header of a line, or null. `[[x]]` returns `[[x]]`. */
function headerOf(line: string): string | null {
  const t = line.trim();
  const m = /^(\[\[?)([^\]]+)(\]\]?)\s*(#.*)?$/.exec(t);
  if (!m) return null;
  return m[1] === '[[' ? `[[${m[2].trim()}]]` : m[2].trim();
}

/**
 * Set `key = value` inside `section` ('' = top level). Replaces the existing
 * line or appends it at the end of the section (creating the section).
 */
export function setKey(toml: string, section: string, key: string, value: Value): string {
  const lines = toml.split('\n');
  let current = '';
  let sectionEnd = section === '' ? -1 : -2;
  let firstHeader = -1;
  const keyRe = new RegExp(`^\\s*${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*=`);
  for (let i = 0; i < lines.length; i++) {
    const h = headerOf(lines[i]);
    if (h !== null) {
      if (firstHeader < 0) firstHeader = i;
      current = h;
      if (h === section) sectionEnd = i; // an empty section still ends somewhere: never re-create its header
      continue;
    }
    if (current === section) {
      if (keyRe.test(lines[i])) {
        lines[i] = `${key} = ${tomlValue(value)}`;
        return lines.join('\n');
      }
      if (lines[i].trim() !== '') sectionEnd = i;
    }
  }
  const newLine = `${key} = ${tomlValue(value)}`;
  if (section === '') {
    const at = firstHeader < 0 ? lines.length : firstHeader;
    lines.splice(at, 0, newLine);
    return lines.join('\n');
  }
  if (sectionEnd === -2) {
    // Section absent: append it.
    const tail = lines.length && lines[lines.length - 1] === '' ? '' : '\n';
    return `${lines.join('\n')}${tail}\n[${section}]\n${newLine}\n`;
  }
  // Section present but key absent: insert after its last non-empty line,
  // or right after the header when the section is empty.
  let insertAt = sectionEnd + 1;
  if (sectionEnd < 0) {
    insertAt = lines.findIndex((l) => headerOf(l) === section) + 1;
  }
  lines.splice(insertAt, 0, newLine);
  return lines.join('\n');
}

/** Remove `key = ...` from `section` ('' = top level). No-op when absent. */
export function removeKey(toml: string, section: string, key: string): string {
  const keyRe = new RegExp(`^\\s*${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*=`);
  let current = '';
  return toml
    .split('\n')
    .filter((line) => {
      const h = headerOf(line);
      if (h !== null) {
        current = h;
        return true;
      }
      return !(current === section && keyRe.test(line));
    })
    .join('\n');
}

/** Read a scalar `key` from `section` ('' = top level). Strings unquoted. */
export function getKey(toml: string, section: string, key: string): string | undefined {
  let current = '';
  for (const line of toml.split('\n')) {
    const h = headerOf(line);
    if (h !== null) {
      current = h;
      continue;
    }
    if (current !== section) continue;
    const m = new RegExp(`^\\s*${key}\\s*=\\s*(.+?)\\s*$`).exec(line);
    if (m) return m[1].replace(/^['"]|['"]$/g, '');
  }
  return undefined;
}

// ─── node/config.toml ───

export interface NodeConfigPatch {
  service?: ServiceType;
  /**
   * Every protocol the node serves, primary first. One protocol writes `service` only and drops a
   * `services` line left by an earlier multi-protocol config; several write `service` = primary
   * plus `services = [...]`, which a multi-protocol dvpnd reads (an older one reads `service`).
   */
  services?: ServiceType[];
  country?: string;
  apiAddrs?: string[];
  apiPort?: number;
  /** Base units. */
  prices?: { perGb: number; perHour: number; leasePerHour: number };
  redeemThreshold?: number;
  /** `[handshake_dns] enabled`: the daemon runs hnsd (HNS resolver) when true. */
  handshakeDns?: boolean;
}

/**
 * The name a key has in this file: the first of `names` already present in
 * `section`, else the first (older) name. Newer dvpnd (ddv18.32+) renamed
 * [api] addrs → hosts and [redeem] threshold → threshold_base_units; writing the
 * older name into a newer file adds a key the daemon does not read.
 */
function keyIn(toml: string, section: string, names: string[]): string {
  return names.find((n) => getKey(toml, section, n) !== undefined) ?? names[0];
}

export function patchNodeConfig(toml: string, p: NodeConfigPatch): string {
  let out = toml;
  if (p.service) out = setKey(out, '', 'service', p.service);
  if (p.services) {
    if (p.services.length === 0) throw new Error('A node needs at least one protocol.');
    out = setKey(out, '', 'service', p.services[0]);
    out = p.services.length > 1 ? setKey(out, '', 'services', p.services) : removeKey(out, '', 'services');
  }
  if (p.country) out = setKey(out, '', 'country', p.country.toUpperCase());
  if (p.apiAddrs) out = setKey(out, 'api', keyIn(out, 'api', ['addrs', 'hosts']), p.apiAddrs);
  if (p.apiPort !== undefined) out = setKey(out, 'api', 'port', p.apiPort);
  if (p.prices) {
    out = setKey(out, 'prices', 'channel_per_gb', Math.round(p.prices.perGb));
    out = setKey(out, 'prices', 'channel_per_hour', Math.round(p.prices.perHour));
    out = setKey(out, 'prices', 'lease_per_hour', Math.round(p.prices.leasePerHour));
  }
  if (p.redeemThreshold !== undefined) out = setKey(out, 'redeem', keyIn(out, 'redeem', ['threshold', 'threshold_base_units']), p.redeemThreshold);
  if (p.handshakeDns !== undefined) out = setKey(out, 'handshake_dns', 'enabled', p.handshakeDns);
  return out;
}

/** What a node config says clients get, to compare with the chain after a change was cut off. */
export function nodeConfigFacts(toml: string): { prices: { perGb: number; perHour: number; leasePerHour: number }; services: string[]; address: string; handshakeDns: boolean } {
  const list = (v: string | undefined): string[] => (v ?? '').replace(/[[\]'"\s]/g, '').split(',').filter(Boolean);
  const price = (key: string): number => Number(getKey(toml, 'prices', key));
  const several = list(getKey(toml, '', 'services'));
  return {
    prices: { perGb: price('channel_per_gb'), perHour: price('channel_per_hour'), leasePerHour: price('lease_per_hour') },
    services: several.length ? several : list(getKey(toml, '', 'service')),
    address: list(getKey(toml, 'api', keyIn(toml, 'api', ['addrs', 'hosts'])))[0] ?? '',
    handshakeDns: getKey(toml, 'handshake_dns', 'enabled')?.trim() === 'true',
  };
}

// ─── <home>/config.toml ───

/** Names an RPC address without showing it: it can hold a key. */
export const rpcId = (url: string): string => createHash('sha256').update(url).digest('hex').slice(0, 12);

export interface TxFee {
  mode: 'auto' | 'fixed';
  lamports: number;
  max: number;
}

/** The RPC server and the priority fee the node uses for its own transactions. */
export function patchTopConfig(toml: string, rpcUrl: string, fee?: TxFee): string {
  const ws = rpcUrl.replace(/^http/, 'ws');
  let out = setKey(setKey(toml, 'rpc', 'url', rpcUrl), 'rpc', 'ws_url', ws);
  // Only where the node's version has the field: it refuses to start on an unknown one.
  const set = (key: string, value: string | number): void => {
    if (getKey(out, 'tx', key) !== undefined) out = setKey(out, 'tx', key, value);
  };
  if (fee) {
    set('priority_fee_mode', fee.mode);
    for (const key of ['priority_fee_lamports', 'priority_fee']) set(key, fee.lamports);
    for (const key of ['max_priority_fee_lamports', 'max_priority_fee']) set(key, fee.max);
  }
  return out;
}

// ─── node/<service>/config.toml ───

interface Block {
  header: string | null;
  lines: string[];
}

function splitBlocks(toml: string): Block[] {
  const blocks: Block[] = [{ header: null, lines: [] }];
  for (const line of toml.split('\n')) {
    const h = headerOf(line);
    if (h !== null) blocks.push({ header: h, lines: [line] });
    else blocks[blocks.length - 1].lines.push(line);
  }
  return blocks;
}

/**
 * Pin a service's public listener(s) to `ports` (in order) and strip REALITY
 * inbounds (they carry no traffic in this build). Returns the patched file
 * and the ports actually used. Internal ports (api/management/auth/stats)
 * are left alone — they bind inside the container and are never published.
 */
export function pinServicePorts(
  type: ServiceType,
  toml: string,
  ports: number[],
): { toml: string; publicPorts: number[] } {
  const info = protocolInfo(type);
  if (info.portLayout === 'listen_port') {
    if (ports.length < 1) throw new Error(`No port available for ${type}.`);
    return { toml: setKey(toml, '', 'listen_port', ports[0]), publicPorts: [ports[0]] };
  }

  // inbounds: drop `[[inbounds]]` blocks with security = 'reality' together
  // with their `[inbounds.reality]` sub-table, then renumber the survivors.
  const blocks = splitBlocks(toml);
  const kept: Block[] = [];
  let dropping = false;
  for (const b of blocks) {
    if (b.header === '[[inbounds]]') {
      dropping = b.lines.some((l) => /^\s*security\s*=\s*['"]reality['"]/.test(l));
      if (!dropping) kept.push(b);
      continue;
    }
    if (b.header !== null && b.header.startsWith('inbounds.')) {
      if (!dropping) kept.push(b);
      continue;
    }
    dropping = false;
    kept.push(b);
  }
  const inbounds = kept.filter((b) => b.header === '[[inbounds]]');
  if (inbounds.length === 0) throw new Error(`${type} config has no non-REALITY inbound to serve.`);
  if (inbounds.length > ports.length) {
    throw new Error(`${type} needs ${inbounds.length} ports but only ${ports.length} are free in the node's block.`);
  }
  const used: number[] = [];
  inbounds.forEach((b, i) => {
    b.lines = b.lines.map((l) => (/^\s*port\s*=/.test(l) ? `port = ${ports[i]}` : l));
    used.push(ports[i]);
  });
  const text = kept.map((b) => b.lines.join('\n')).join('\n').replace(/\n{3,}/g, '\n\n');
  return { toml: text, publicPorts: used };
}

/** Public ports currently configured for a service (for publishing on restart). */
export function servicePublicPorts(type: ServiceType, toml: string): number[] {
  const info = protocolInfo(type);
  if (info.portLayout === 'listen_port') {
    const v = getKey(toml, '', 'listen_port');
    return v ? [Number(v)] : [];
  }
  const out: number[] = [];
  for (const b of splitBlocks(toml)) {
    if (b.header !== '[[inbounds]]') continue;
    const line = b.lines.find((l) => /^\s*port\s*=/.test(l));
    if (line) out.push(Number(line.split('=')[1].trim()));
  }
  return out;
}

/**
 * Public ports for each protocol of a node whose block starts at `base`. One protocol: every
 * protocol shares the four service ports (only one runs, so any can be switched to in place).
 * Several: each chosen protocol gets its own consecutive slice after the api port, sized by
 * `protocolPortNeed`, so they can all listen at once.
 */
export function allocateServicePorts(
  base: number,
  types: readonly ServiceType[],
  size: number,
): { api: number; byType: Map<ServiceType, number[]> } {
  const { api, service } = blockPorts(base, size);
  const byType = new Map<ServiceType, number[]>();
  if (types.length <= 1) {
    for (const t of types) byType.set(t, service);
    return { api, byType };
  }
  let next = 0;
  for (const t of types) {
    const need = protocolPortNeed(t);
    if (next + need > service.length) throw new Error(`The node's ${size}-port block has no room left for ${protocolInfo(t).label}.`);
    byType.set(t, service.slice(next, next + need));
    next += need;
  }
  return { api, byType };
}

/** Ports in a node's block: api first, then the service listeners. */
export function blockPorts(base: number, size: number): { api: number; service: number[] } {
  const all = Array.from({ length: size }, (_, i) => base + i);
  return { api: all[0], service: all.slice(1) };
}

// ─── Packet size behind a relay ───

/** The protocols whose packets are as large as their tunnel allows, whatever the way to the user carries. */
export const FITTED: readonly ServiceType[] = ['wireguard', 'amneziawg'];
const RELAYED_MTU = 1280;
const USUAL_MTU = 1420;

/**
 * The relay passes packets of 1340 bytes. The daemon sends in bursts, and a burst that does not fit is dropped:
 * AmneziaWG connected and then carried nothing, WireGuard only where the website tried smaller packets by itself
 * (live, 2026-12-14). 1280 is the least the daemon takes; with the 60 bytes around it that is 1340 exactly, so
 * AmneziaWG has no room for its padding of data packets (s4). Users get the size from the node. Away from the
 * relay both go back to what the daemon starts with.
 */
export function fitTunnel(type: ServiceType, toml: string, relayed: boolean): string {
  const fitted = Number(getKey(toml, '', 'mtu')) === RELAYED_MTU;
  const bare = type !== 'amneziawg' || Number(getKey(toml, 'obfuscation', 's4')) === 0;
  if (relayed ? fitted && bare : !fitted) return toml;
  const out = setKey(toml, '', 'mtu', relayed ? RELAYED_MTU : USUAL_MTU);
  return type === 'amneziawg' ? setKey(out, 'obfuscation', 's4', relayed ? 0 : randomInt(1, 33)) : out;
}

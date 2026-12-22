// ─── Server liveness (Q0598) ───
// See node-manager.ts liveStatus: a server that did not answer over SSH is remembered for a
// minute, so status answers 'not live' at once and chain commands skip it. Its own module so it
// can be tested without node-manager's Electron/Docker imports.
import https from 'node:https';
import net from 'node:net';
import type { TLSSocket } from 'node:tls';
import { log } from './logger';
import { listingState } from '../../shared/node-health';
import type { NodeLiveStatus } from '../../shared/types';

export const HOST_DOWN_TTL_MS = 60_000;
/** Hard limit for the node probe on its server. A timeout leaves its result unknown. */
export const HOST_PROBE_TIMEOUT_MS = 90_000;
interface HostDown {
  at: number;
  message: string;
  /** Its ports were asked too and neither answers. False = only SSH failed, so its nodes may be up. */
  proven: boolean;
}
const hostsDown = new Map<string, HostDown>();

export function noteHostDown(host: string, message: string, proven = false): void {
  if (!hostsDown.has(host)) log.info('server does not answer', { host, proven, err: message.slice(0, 200) });
  hostsDown.set(host, { at: Date.now(), message, proven });
}

export function noteHostUp(host: string): void {
  if (hostsDown.delete(host)) log.info('server answers again', { host });
}

/** The recent "does not answer" for this server, or undefined once it is older than HOST_DOWN_TTL_MS. */
export function hostDownNow(host: string | undefined): HostDown | undefined {
  if (!host) return undefined;
  const h = hostsDown.get(host);
  if (!h) return undefined;
  if (Math.abs(Date.now() - h.at) > HOST_DOWN_TTL_MS) return undefined; // stale: probe again (kept until noteHostUp)
  return h;
}

export function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    p,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} does not answer over SSH (no reply in ${Math.round(ms / 1000)} s)`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/** Cancel the status read when its deadline passes, including work that has not opened a channel yet. */
export async function runHostProbe<T>(probe: (signal: AbortSignal) => Promise<T>, what: string): Promise<T> {
  const controller = new AbortController();
  try {
    return await withTimeout(probe(controller.signal), HOST_PROBE_TIMEOUT_MS, what);
  } finally {
    controller.abort();
  }
}

/**
 * Whether one status answer proves a node is not live (Q0598/Q0602). Only a real answer counts:
 * the node or its server was checked and is not up, or the chain was read and the node is delisted,
 * expired or gone. A chain read that failed (an RPC 429 at app start, a
 * node with no SSH session) is unknown: the node keeps its state. rc12 marked three healthy nodes
 * not live on one 429.
 */
export function provesNotLive(status: Pick<NodeLiveStatus, 'reachable' | 'answers' | 'serverDown' | 'publicEndpointDown' | 'chainStatus' | 'listingExpiresAt'>): boolean {
  if (status.reachable) return false;
  // publicEndpointDown: the node's port refused two connections (nothing listens there), read when the server answered
  // SSH but its Docker did not (engine stopped). That node read "online" for as long as it stayed listed.
  if (status.serverDown || status.answers === false || status.publicEndpointDown) return true;
  return listingState(status) === 'not-listed';
}

// ─── Direct port check ───
// A server node with no SSH login saved (after a restart, before Reconnect) could not be checked at
// all: every answer was "unknown", so a node whose server was deleted read "online" for as long as
// its chain listing lasted (24 h). Its public port answers or it does not, with no login needed.

export const PORT_PROBE_TIMEOUT_MS = 5_000;

export interface TcpAnswer {
  /** `refused` proves the way is open: the packet arrived and was answered. Only `silent` can be a block. */
  state: 'open' | 'refused' | 'silent';
  ms: number;
  why?: string;
}

/** One TCP connection attempt from this computer: the only one in the app. */
export function tcpProbe(host: string, port: number, ms = PORT_PROBE_TIMEOUT_MS): Promise<TcpAnswer> {
  return new Promise((resolve) => {
    const started = performance.now();
    const socket = net.connect({ host, port });
    let settled = false;
    const finish = (state: TcpAnswer['state'], why?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve({ state, ms: Math.round(performance.now() - started), why });
    };
    const timer = setTimeout(() => finish('silent', `no answer in ${Math.round(ms / 1000)} s`), ms);
    socket.once('connect', () => finish('open'));
    // Stays after the first one: a destroyed socket may report once more.
    socket.on('error', (err: NodeJS.ErrnoException) => finish(err.code === 'ECONNREFUSED' ? 'refused' : 'silent', err.message));
  });
}

/** A successful response from the node API, bounded across lookup, TLS and the response. */
export function nodePageLoads(host: string, port: number, ms = 6_000, tlsSha256?: string): Promise<boolean> {
  return new Promise((resolve) => {
    const req = https.get({ host, port, path: '/v1/metadata', rejectUnauthorized: false, agent: false, signal: AbortSignal.timeout(ms) }, (res) => {
      res.on('error', (err) => log.debug('node page', { host, port, err: err.message }));
      const code = res.statusCode ?? 0;
      const expected = tlsSha256?.replace(/:/g, '').toLowerCase();
      const presented = (res.socket as TLSSocket).getPeerCertificate()?.fingerprint256?.replace(/:/g, '').toLowerCase();
      // Only response headers are needed. Do not leave the download running in the background.
      resolve(code >= 200 && code < 300 && (!expected || presented === expected));
      res.destroy();
    });
    req.on('error', (err) => {
      log.debug('node page does not load', { host, port, err: err.message });
      resolve(false);
    });
  });
}

/** A status display needs positive evidence. Silence can also mean a firewall or a broken route. */
export async function probeStatusPort(
  { host, port, tlsSha256 }: { host: string; port: number; tlsSha256?: string },
  connect = tcpProbe, readMetadata = nodePageLoads,
): Promise<'node-up' | 'node-down' | 'unknown'> {
  const first = await connect(host, port);
  if (first.state === 'open') return await readMetadata(host, port, undefined, tlsSha256) ? 'node-up' : 'unknown';
  const second = await connect(host, port);
  if (second.state === 'open') return await readMetadata(host, port, undefined, tlsSha256) ? 'node-up' : 'unknown';
  return first.state === 'refused' && second.state === 'refused' ? 'node-down' : 'unknown';
}

/** Whether host:port accepts a TCP connection within `ms`. Refused, unreachable or silent = false. */
export async function portAnswers(host: string, port: number, ms = PORT_PROBE_TIMEOUT_MS): Promise<boolean> {
  const { state, why } = await tcpProbe(host, port, ms);
  if (state !== 'open') log.debug('node port does not answer', { host, port, why });
  return state === 'open';
}

/**
 * Whether an SSH server greets at host:port. An accepted connection alone proves nothing: proxies,
 * VPNs and some providers accept for an address with no server behind it.
 */
export function sshGreets(host: string, port: number, ms = 10_000): Promise<boolean> {
  return new Promise((resolve) => {
    let heard = '';
    const socket = net.connect({ host, port });
    const finish = (greets: boolean, why?: string): void => {
      clearTimeout(timer);
      socket.destroy();
      if (!greets) log.debug('no SSH greeting', { host, port, why });
      resolve(greets);
    };
    const timer = setTimeout(() => finish(false, `no greeting in ${Math.round(ms / 1000)} s`), ms);
    socket.on('data', (chunk: Buffer) => {
      heard += chunk.toString('latin1');
      // A server may send other lines before its version line (RFC 4253, 4.2).
      if (/(^|\n)SSH-/.test(heard)) finish(true);
      else if (heard.length > 8_192) finish(false, 'not SSH');
    });
    socket.once('error', (err) => finish(false, err.message));
    socket.on('error', () => undefined); // a destroyed socket may report once more
    socket.once('end', () => finish(false, 'connection closed'));
  });
}

/**
 * Is the server of a node that is being removed gone? Yes when the node's own page does not load and
 * nothing greets on the SSH port, each asked twice. The caller makes sure this computer is online.
 * Regression (2026-12-14): a terminated VPS whose address still accepted connections would hold the removal at "stop".
 */
export async function serverLooksGone(
  o: { host: string; nodePort?: number; sshPort?: number; tlsSha256?: string },
  pageLoads: (host: string, port: number, ms?: number, tlsSha256?: string) => Promise<boolean> = nodePageLoads,
  greets: (host: string, port: number) => Promise<boolean> = sshGreets,
): Promise<boolean> {
  for (let i = 0; i < 2; i += 1) {
    if (o.nodePort && (await pageLoads(o.host, o.nodePort, undefined, o.tlsSha256))) return false;
    if (await greets(o.host, o.sshPort || 22)) return false;
  }
  return true;
}

// ─── This computer's own connection ───
// With this computer offline every server "does not answer". That is about this computer, not the
// servers: nothing may be marked down until something on the internet was seen answering.
const INTERNET_SEEN_TTL_MS = 60_000;
let internetSeenAt = 0;

export function noteInternetSeen(): void {
  internetSeenAt = Date.now();
}

export function internetSeenRecently(): boolean {
  return Math.abs(Date.now() - internetSeenAt) < INTERNET_SEEN_TTL_MS;
}

/** An RPC that refused or throttled the request still proves this computer is online. */
export function errorProvesInternet(message: string): boolean {
  return /\b(4\d\d|5\d\d)\b.*(Too Many|Forbidden|Unauthorized|Server Error|Unavailable|Gateway)|Too many requests|rate limit/i.test(message);
}

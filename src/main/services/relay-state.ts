import { app } from 'electron';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { RelayState, RelayStatus } from '../../shared/network';
import type { DeployedNode } from '../../shared/types';
import { execInside, getClient, withDockerTimeout } from './docker';
import { addEvent } from './events';
import { log } from './logger';
import { inTurn, writeWholeFile } from './atomic-file';
import { tcpProbe } from './host-liveness';
import { sendUdp } from './outside-check';
import { HOME_PROBE, HOME_PROBES, TUNNEL_DUMP } from './relay-scripts';

// ─── What the relay is and whether its tunnel lives ───
// Apart from relay.ts so the node timer can ask without importing the setup, which imports the node manager.

export const CONTAINER = 'sentinel-relay';

export interface SavedRelay extends RelayState {
  serverPub: string;
  /** Addresses the server had before, while a node still publishes one of them. */
  formerIps?: string[];
}

/** Whether a node publishes this relay's address, or one the relay server had before. */
export const onRelay = (relay: SavedRelay, address: string | undefined): boolean =>
  !!address && (address === relay.publicIp || !!relay.formerIps?.includes(address));

export const relayDir = (): string => path.join(app.getPath('userData'), 'relay');
export const relayFile = (): string => path.join(relayDir(), 'relay.json');

const isRelay = (r: Partial<SavedRelay> | null): r is SavedRelay =>
  [r?.publicIp, r?.host, r?.username, r?.serverPub].every((v) => typeof v === 'string' && v !== '') && Number.isInteger(r?.sshPort)
  && Array.isArray(r?.ranges) && r.ranges.length > 0 && r.ranges.every((x) => Number.isInteger(x?.first) && Number.isInteger(x?.last));

/** The saved relay. `damaged`: there is a file, but nothing can be done with it; setting the relay up again writes a new one. */
export async function readRelayFile(): Promise<{ relay: SavedRelay | null; damaged: boolean }> {
  try {
    const relay = JSON.parse(await fs.readFile(relayFile(), 'utf8')) as Partial<SavedRelay> | null;
    if (isRelay(relay)) return { relay, damaged: false };
    log.warn('relay settings incomplete');
    return { relay: null, damaged: true };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { relay: null, damaged: false };
    log.warn('relay settings not read', { err: (err as Error).message });
    return { relay: null, damaged: true };
  }
}

export const readRelay = async (): Promise<SavedRelay | null> => (await readRelayFile()).relay;

/** Whole or not at all: an app that is killed while it writes must not leave half a file. */
/** One write at a time per file, each whole: two saves at once shared one `.new` name and one of them was lost. */
export const writeWhole = (file: string, text: string): Promise<void> => inTurn(file, () => writeWholeFile(file, text, { mode: 0o600 }));

/** `date +%s`, then `wg show dump`: the peer line holds handshake time and the two byte counts. */
export function readTunnel(out: string): Pick<RelayStatus, 'handshakeAgeSec' | 'receivedBytes' | 'sentBytes'> {
  const now = Number(/^\d+/.exec(out)?.[0]);
  const peer = out.split(/\r?\n/).map((l) => l.split('\t')).find((p) => p.length >= 8);
  const at = Number(peer?.[4]);
  if (!peer || !now || !(at > 0)) return {};
  return { handshakeAgeSec: Math.max(0, now - at), receivedBytes: Number(peer[5]), sentBytes: Number(peer[6]) };
}

export async function tunnel(): Promise<{ running: boolean } & ReturnType<typeof readTunnel>> {
  const c = await getClient();
  const info = await withDockerTimeout(() => c.getContainer(CONTAINER).inspect(), 10_000, 'inspect relay').catch((err: unknown) => {
    if (/no such container|404/i.test((err as Error).message)) return undefined;
    throw err;
  });
  if (!info?.State?.Running) return { running: false };
  const r = await withDockerTimeout(() => execInside(CONTAINER, TUNNEL_DUMP), 10_000, 'relay state');
  const iface = r.output.trim().split(/\r?\n/, 2)[1]?.split('\t');
  if (r.exitCode !== 0 || iface?.length !== 4) throw new Error('The relay handshake could not be read.');
  return { running: true, ...readTunnel(r.output) };
}

/** The two sides renew their keys every two minutes while the tunnel is alive. */
export const tunnelAlive = (t: { handshakeAgeSec?: number }): boolean => t.handshakeAgeSec !== undefined && t.handshakeAgeSec < 180;

// ─── Do users get through? ───
// Keys renewed every two minutes say the tunnel lives, not that the server still passes users on: its rules can be
// wiped and its provider can close the ports. So this computer goes the way a user goes, to the server's public address.

const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
let counting: Promise<unknown> = Promise.resolve();

/** Ports whose UDP does not come through; undefined when the helper does not count yet (made by an older version). */
function udpShut(ip: string, ports: readonly number[]): Promise<number[] | undefined> {
  const work = async (): Promise<number[] | undefined> => {
    const count = async (): Promise<number> => {
      const r = await withDockerTimeout(() => execInside(CONTAINER, HOME_PROBES), 10_000, 'relay packets');
      return Number(/PROBES (\d+)/.exec(r.output)?.[1] ?? NaN);
    };
    if (Number.isNaN(await count())) return undefined;
    const arrived = async (some: readonly number[]): Promise<number> => {
      const before = await count();
      await sendUdp(ip, some, HOME_PROBE);
      let came = 0;
      for (let i = 0; i < 4 && came < some.length; i++) {
        await pause(300);
        came = Math.max(0, (await count()) - before);
      }
      return came;
    };
    const came = await arrived(ports);
    if (came >= ports.length) return [];
    // A lost packet is not a closed port, and new rules of the helper start the count again: ask twice.
    if (!came && !(await arrived(ports))) return [...ports];
    const shut: number[] = [];
    for (const p of ports) if (!(await arrived([p])) && !(await arrived([p]))) shut.push(p);
    return shut;
  };
  // One count at a time, or the packets of one check would pass for those of another.
  const mine = counting.then(work, work);
  counting = mine.catch(() => undefined);
  return mine;
}

export async function relayPortsShut(ip: string, ports: readonly number[]): Promise<{ tcp: number[]; udp: number[] }> {
  const silent = async (some: readonly number[]): Promise<number[]> =>
    (await Promise.all(some.map(async (p) => ((await tcpProbe(ip, p, 5_000)).state === 'silent' ? p : 0)))).filter(Boolean);
  const tcp = await silent(await silent(ports));
  return { tcp, udp: (await udpShut(ip, ports)) ?? [] };
}

const paths = new Map<number, { at: number; shut: Promise<boolean> }>();
/** One port, looked at once a minute at most. */
export function relayPathShut(ip: string, port: number): Promise<boolean> {
  const known = paths.get(port);
  if (known && Date.now() - known.at < 60_000) return known.shut;
  const shut = relayPortsShut(ip, [port]).then((s) => s.tcp.length + s.udp.length > 0);
  paths.set(port, { at: Date.now(), shut });
  shut.catch(() => paths.delete(port));
  return shut;
}

let seen: { at: number; down: Promise<boolean> } | undefined;
const downNodes = new Set<string>();

async function readDown(): Promise<boolean> {
  const t = await tunnel();
  return !t.running || !tunnelAlive(t);
}

/**
 * Whether the node publishes the relay's address and users do not get through it: no tunnel, or the server passes
 * nothing on. One look at the tunnel serves all nodes of a check.
 * A change is written to Activity per node: an entry without one belongs to no wallet and would never be shown.
 */
export async function relayDownFor(node: Pick<DeployedNode, 'id' | 'moniker' | 'remoteUrl' | 'port'>): Promise<boolean | undefined> {
  const relay = await readRelay();
  if (!relay || !onRelay(relay, node.remoteUrl)) return false;
  if (!seen || Date.now() - seen.at > 20_000) seen = { at: Date.now(), down: readDown() };
  let down: boolean;
  try {
    // At a former address of the server nobody answers.
    down = node.remoteUrl !== relay.publicIp || (await seen.down) || (await relayPathShut(relay.publicIp, node.port));
  } catch (err) {
    log.debug('relay state not read', { err: (err as Error).message });
    return undefined;
  }
  if (down !== downNodes.has(node.id)) {
    if (down) downNodes.add(node.id);
    else downNodes.delete(node.id);
    await addEvent(down
      ? { kind: 'node-unreachable', title: `Relay not connected: ${node.moniker}`, subtitle: 'Users cannot reach this node. Open Network to repair the relay.', relatedNodeId: node.id }
      : { kind: 'node-online', title: `Relay connected again: ${node.moniker}`, subtitle: 'Users reach this node again.', relatedNodeId: node.id })
      .catch((err: unknown) => log.warn('relay status event could not be saved', { id: node.id, err: (err as Error).message }));
  }
  return down;
}

/** After a change: the next check looks again instead of repeating the old answer. */
export const forgetRelayState = (): void => {
  seen = undefined;
  paths.clear();
};

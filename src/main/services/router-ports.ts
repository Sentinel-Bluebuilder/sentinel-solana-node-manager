import { createUpnpClient, type UpnpClient } from '@xmcl/nat-api';
import { app } from 'electron';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { NetworkFacts, PortRange, RouterPorts } from '../../shared/network';
import { inTurn, writeWholeFile } from './atomic-file';
import { log } from './logger';

// ─── The home router: its internet address, and the node's ports on it (UPnP) ───

/** Marks the entries this app made, so it never removes anybody else's. */
const TAG = 'Sentinel node';

// ─── What this computer opened ───
// The forwards are permanent: they outlive the app and the node. The ranges opened here are written down, so a
// node's removal closes its own (and asks the router nothing when there were none).
const openedFile = (): string => path.join(app.getPath('userData'), 'router-ports.json');

async function readOpened(): Promise<PortRange[]> {
  try {
    const parsed = JSON.parse(await fs.readFile(openedFile(), 'utf8')) as unknown;
    return Array.isArray(parsed) ? parsed.filter((r): r is PortRange => Number.isInteger(r?.first) && Number.isInteger(r?.last)) : [];
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') log.warn('router port record unreadable', { err: (err as Error).message });
    return [];
  }
}

const overlaps = (a: PortRange, b: PortRange): boolean => a.first <= b.last && b.first <= a.last;

function noteOpened(change: (ranges: PortRange[]) => PortRange[]): Promise<void> {
  return inTurn(openedFile(), async () => writeWholeFile(openedFile(), JSON.stringify(change(await readOpened()))));
}

/** Closes the ports of `range` only when this computer opened some of them (a node's removal). */
export async function closeRouterPortsIfOpened(range: PortRange): Promise<{ ok: boolean; closed: number; error?: string } | undefined> {
  if (!(await readOpened()).some((r) => overlaps(r, range))) return undefined;
  return closeRouterPorts(range);
}

/** A failed search keeps its answer inside the client, so every call starts with a new one. */
async function withRouter<T>(fn: (client: UpnpClient) => Promise<T>): Promise<T> {
  const client = await createUpnpClient();
  try {
    return await fn(client);
  } finally {
    client.destroy();
  }
}

export async function readRouter(): Promise<NonNullable<NetworkFacts['router']>> {
  return withRouter(async (client) => {
    const { device } = await client.findGateway();
    const [info, wanIp] = await Promise.all([
      device.connectDevice().catch((err: unknown) => {
        log.debug('router description not read', { err: (err as Error).message });
        return undefined;
      }),
      client.externalIp().catch((err: unknown) => {
        log.debug('router address not read', { err: (err as Error).message });
        return undefined;
      }),
    ]);
    const name = (v: unknown): string | undefined => (typeof v === 'string' || typeof v === 'number') && `${v}`.trim() ? `${v}`.trim().slice(0, 60) : undefined;
    return { model: name(info?.friendlyName) ?? name(info?.modelName), wanIp: wanIp || undefined };
  });
}

const portsOf = (r: PortRange): number[] => Array.from({ length: r.last - r.first + 1 }, (_, i) => r.first + i);
const PROTOCOLS = ['tcp', 'udp'] as const;

/** Forward every port of the range, TCP and UDP, to this computer. Undone when one of them fails. */
export async function openRouterPorts(range: PortRange): Promise<RouterPorts> {
  if (range.last - range.first + 1 > MAX_ROUTER_PORTS) return { ok: false, opened: [], error: `Open ${MAX_ROUTER_PORTS} ports at most at once.` };
  return withRouter(async (client) => {
    const opened: string[] = [];
    const made: { protocol: 'tcp' | 'udp'; public: number }[] = [];
    try {
      const existing = await client.getMappings();
      const { address } = await client.findGateway();
      const taken = existing.find((m) => m.public.port >= range.first && m.public.port <= range.last && m.private.host !== address.address);
      if (taken) throw new Error(`Port ${taken.public.port} on the router already leads to ${taken.private.host}. Remove that entry on the router, or give the node other ports.`);
      for (const port of portsOf(range)) {
        for (const protocol of PROTOCOLS) {
          const entry = { protocol, public: port, private: port, description: TAG };
          // Permanent first; some routers only accept a limited time (a week is their maximum).
          await client.map({ ...entry, ttl: 0 }).catch(() => client.map({ ...entry, ttl: 604_800 }));
          made.push({ protocol, public: port });
          opened.push(`${port}/${protocol}`);
        }
      }
      log.info('router ports opened', { first: range.first, last: range.last });
      await noteOpened((ranges) => [...ranges.filter((r) => !overlaps(r, range)), range]).catch((err: unknown) =>
        log.warn('router ports opened but not written down', { err: (err as Error).message }));
      return { ok: true, opened };
    } catch (err) {
      for (const m of made) await client.unmap(m).catch((e: unknown) => log.warn('router entry not taken back', { ...m, err: (e as Error).message }));
      return { ok: false, opened: [], error: plain(err) };
    }
  }).catch((err: unknown) => ({ ok: false, opened: [], error: plain(err) }));
}

/** The most ports one request opens: a node uses a few; 64,000 permanent forwards would expose the whole computer. */
export const MAX_ROUTER_PORTS = 31;

/** Remove the entries this app made for these ports, on this computer only (another computer's node keeps its own). */
export async function closeRouterPorts(range: PortRange): Promise<{ ok: boolean; closed: number; error?: string }> {
  let closed = 0;
  try {
    return await withRouter(async (client) => {
      const { address } = await client.findGateway();
      const ours = (await client.getMappings({ description: TAG })).filter(
        (m) => m.public.port >= range.first && m.public.port <= range.last && m.private.host === address.address,
      );
      const failed: string[] = [];
      for (const m of ours) {
        await client.unmap({ protocol: m.protocol, public: m.public.port }).then(
          () => void (closed += 1),
          (err: unknown) => failed.push(`${m.public.port}/${m.protocol}: ${(err as Error).message}`),
        );
      }
      if (failed.length) {
        log.warn('router entries not removed', { failed });
        return { ok: false, closed, error: 'The router kept some of the ports open. Remove them by hand in its settings.' };
      }
      await noteOpened((ranges) => ranges.filter((r) => !overlaps(r, range))).catch((err: unknown) =>
        log.warn('router port record not updated', { err: (err as Error).message }));
      return { ok: true, closed };
    });
  } catch (err) {
    return { ok: false, closed, error: plain(err) };
  }
}

function plain(err: unknown): string {
  const e = err as { message?: string; error?: string };
  if (e.error === 'GatewayNotFound') return 'The router does not answer. Turn on UPnP in its settings, or forward the ports there by hand.';
  if (/^Port \d/.test(e.message ?? '')) return e.message!;
  log.warn('router port change refused', { err: e.message });
  return 'The router refused to open the ports. Forward them by hand in its settings.';
}

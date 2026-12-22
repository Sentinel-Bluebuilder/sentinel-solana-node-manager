import dgram from 'node:dgram';
import net from 'node:net';
import type { OutsideCheck } from '../../shared/network';
import { tcpProbe } from './host-liveness';
import { log } from './logger';

// ─── Can somebody outside open a TCP connection to host:port? ───
// Asked of Globalping (open source, run by jsDelivr): three of its probes, in three parts of the world,
// connect to the port. When it gives no answer, ifconfig.co tries the same from one place. Both learn the
// address and the port, which the node publishes on chain anyway. UDP cannot be checked this way.

const API = 'https://api.globalping.io/v1/measurements';
const PLACES = ['EU', 'NA', 'AS'];

interface Probe {
  probe: { city?: string; country?: string };
  result: { status: string; stats?: { rcv?: number } };
}

async function viaGlobalping(host: string, port: number): Promise<Omit<OutsideCheck, 'at'>> {
  const asked = await fetch(API, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      type: 'ping',
      target: host,
      locations: PLACES.map((continent) => ({ continent, limit: 1 })),
      measurementOptions: { protocol: 'TCP', port, packets: 2 },
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!asked.ok) throw new Error(`Globalping answered ${asked.status}`);
  const { id } = (await asked.json()) as { id: string };
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 1_000));
    const got = await fetch(`${API}/${encodeURIComponent(id)}`, { signal: AbortSignal.timeout(10_000) });
    if (!got.ok) throw new Error(`Globalping answered ${got.status}`);
    const m = (await got.json()) as { status: string; results: Probe[] };
    if (m.status === 'in-progress') continue;
    const name = (p: Probe): string => [p.probe.city, p.probe.country].filter(Boolean).join(', ');
    // A probe that failed by itself says nothing about the port.
    const tried = m.results.filter((r) => r.result.status === 'finished');
    if (!tried.length) throw new Error('no Globalping probe finished');
    const from = tried.filter((r) => (r.result.stats?.rcv ?? 0) > 0);
    return { host, port, state: from.length ? 'open' : 'closed', from: from.map(name), tried: tried.map(name), by: 'Globalping' };
  }
  throw new Error('Globalping did not finish in 20 s');
}

/** Only for this computer's own public address: the service checks whoever asks. */
async function viaIfconfig(host: string, port: number): Promise<Omit<OutsideCheck, 'at'>> {
  const res = await fetch(`https://ifconfig.co/port/${port}`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`ifconfig.co answered ${res.status}`);
  const b = (await res.json()) as { ip?: string; reachable?: boolean };
  if (b.ip !== host || typeof b.reachable !== 'boolean') throw new Error('ifconfig.co saw another address');
  return { host, port, state: b.reachable ? 'open' : 'closed', from: b.reachable ? ['ifconfig.co'] : [], tried: ['ifconfig.co'], by: 'ifconfig.co' };
}

/** Answers connections on `port` while `fn` runs, unless a node already does; `fn` learns which. */
async function withListener<T>(port: number, fn: (byApp: boolean) => Promise<T>): Promise<T> {
  // Asked first: on Windows this app can listen next to Docker's own listener and would hide the node.
  if ((await tcpProbe('127.0.0.1', port, 2_000)).state === 'open') return fn(false);
  const server = net.createServer((s) => {
    s.on('error', (err) => log.debug('outside check connection', { err: err.message }));
    s.end();
  });
  const listening = await new Promise<boolean>((resolve) => {
    server.once('error', () => resolve(false));
    server.listen({ port, host: '0.0.0.0', exclusive: true }, () => resolve(true));
  });
  try {
    return await fn(listening);
  } finally {
    if (listening) server.close();
  }
}

/** `listen`: the address is this computer's own, so something must answer on the port during the check. */
export async function checkFromOutside(host: string, port: number, listen: boolean): Promise<OutsideCheck> {
  const ask = async (byApp = false): Promise<Omit<OutsideCheck, 'at'>> => {
    const ways = listen ? [viaGlobalping, viaIfconfig] : [viaGlobalping];
    for (const way of ways) {
      try {
        const r = await way(host, port);
        // A firewall here can stop the app and still let Docker's nodes through, so this "closed" proves nothing.
        return r.state === 'closed' && byApp
          ? { ...r, state: 'unknown', error: 'The test could not connect to the app’s temporary listener. Start the node and test the port again.' }
          : r;
      } catch (err) {
        log.warn('outside check gave no answer', { way: way.name, err: (err as Error).message });
      }
    }
    return { host, port, state: 'unknown', from: [], tried: [], error: 'The port testing service did not respond. Try again in a minute.' };
  };
  const result = listen ? await withListener(port, ask) : await ask();
  return { ...result, at: new Date().toISOString() };
}

// ─── From this computer to a server's public address ───

export async function sendUdp(host: string, ports: readonly number[], payload: Buffer): Promise<void> {
  const socket = dgram.createSocket('udp4');
  try {
    for (const port of ports) {
      await new Promise<void>((resolve, reject) => socket.send(payload, port, host, (err) => (err ? reject(err) : resolve())));
    }
  } finally {
    socket.close();
  }
}

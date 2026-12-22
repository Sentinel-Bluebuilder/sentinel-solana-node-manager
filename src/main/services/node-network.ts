import dns from 'node:dns/promises';
import net from 'node:net';
import type { SSHCredentials } from '../../shared/types';
import type { NetworkFacts, NodeNetwork } from '../../shared/network';
import { resolveNetworkOf } from './geoip';
import { withTimeout } from './host-liveness';
import { log } from './logger';
import { networkStatus } from './network-check';
import { getSSH } from './node-manager';
import { getNode } from './nodes';
import { runAsRoot, withSSH } from './ssh';
import { plainError } from './ssh-failure';

// ─── The network one node runs on ───
// A node here uses this computer's network; a node on a server is read on that server. Reading changes nothing there.

const FRESH_MS = 10 * 60_000;

/** Prints `name=value` lines. A fact the server cannot give is left out, so it is shown as not known and never guessed. */
export const READ_SERVER = String.raw`
export LC_ALL=C
say() { [ -n "$2" ] && printf '%s=%s\n' "$1" "$2"; }
has() { command -v "$1" >/dev/null 2>&1; }
route=$(ip -4 route get 1.1.1.1 2>/dev/null | head -n 1)
dev=$(printf '%s' "$route" | sed -n 's/.* dev \([^ ]*\).*/\1/p')
say dev "$dev"
say ip "$(printf '%s' "$route" | sed -n 's/.* src \([^ ]*\).*/\1/p')"
say gateway "$(printf '%s' "$route" | sed -n 's/.* via \([^ ]*\).*/\1/p')"
if [ -n "$dev" ]; then
  say speed "$(cat "/sys/class/net/$dev/speed" 2>/dev/null)"
  say mtu "$(cat "/sys/class/net/$dev/mtu" 2>/dev/null)"
  say ipv6 "$(ip -6 -o addr show dev "$dev" scope global 2>/dev/null | awk '$4 !~ /^f[cd]/ { split($4, a, "/"); print a[1]; exit }')"
fi
conf=/run/systemd/resolve/resolv.conf
[ -r "$conf" ] || conf=/etc/resolv.conf
say dns "$(awk '/^nameserver/ { print $2 }' "$conf" 2>/dev/null | tr '\n' ' ')"
if has ufw && ufw status 2>/dev/null | grep -q '^Status: active'; then say firewall 'UFW on'
elif has firewall-cmd && [ "$(firewall-cmd --state 2>/dev/null)" = running ]; then say firewall 'firewalld on'
elif has iptables && iptables -S INPUT 2>/dev/null | grep -Eq -e '^-P INPUT DROP|-j (REJECT|DROP)'; then say firewall 'iptables on'
elif has nft && nft list ruleset 2>/dev/null | grep -Eq 'hook input.*policy drop'; then say firewall 'nftables on'
elif has ufw; then say firewall 'UFW off'
elif has iptables || has nft; then say firewall none
fi
if has bash && has timeout; then
  connect='s=$(date +%s%N); exec 3<>"/dev/tcp/$0/443" || exit 1; e=$(date +%s%N); echo $(( (e - s) / 1000000 ))'
  say latency "$(timeout 4 bash -c "$connect" 1.1.1.1 2>/dev/null)"
  say latency6 "$(timeout 4 bash -c "$connect" 2606:4700:4700::1111 2>/dev/null)"
  stun='exec 3<>"/dev/udp/$0/$1" || exit 1; printf "\x00\x01\x00\x00\x21\x12\xa4\x42nodemanager1" >&3; dd bs=64 count=1 <&3 2>/dev/null | wc -c'
  udp=blocked
  for at in 'stun.l.google.com 19302' 'stun.cloudflare.com 3478'; do
    n=$(timeout 3 bash -c "$stun" $at 2>/dev/null | tr -d ' ')
    [ "$n" -gt 0 ] 2>/dev/null && { udp=same; break; }
  done
  say udp "$udp"
fi
exit 0
`;

type ServerFacts = Pick<NetworkFacts, 'latencyMs' | 'adapter' | 'localIp' | 'gateway' | 'dns' | 'details'>;

/** What READ_SERVER printed. It comes from a server, so each value is checked before it is shown. */
export function parseServerFacts(out: string): ServerFacts {
  const said = new Map(out.split(/\r?\n/).flatMap((line): [string, string][] => {
    const at = line.indexOf('=');
    return at > 0 ? [[line.slice(0, at), line.slice(at + 1).trim()]] : [];
  }));
  const number = (key: string): number | undefined => {
    const value = said.get(key);
    return value && /^\d{1,9}$/.test(value) ? Number(value) : undefined;
  };
  const ip = (value = ''): string | undefined => (net.isIP(value) ? value : undefined);
  const dev = said.get('dev');
  const firewall = /^(UFW|firewalld|iptables|nftables) (on|off)$/.exec(said.get('firewall') ?? '');
  const ipv6 = ip(said.get('ipv6'));
  const udp = said.get('udp');
  return {
    latencyMs: number('latency'),
    // Virtual network cards report -1 or nothing: then the speed is not known.
    adapter: dev && /^[\w.:@-]{1,32}$/.test(dev) ? { name: dev, kind: 'other', speedMbps: number('speed') || undefined, mtu: number('mtu') } : undefined,
    localIp: ip(said.get('ip')),
    gateway: ip(said.get('gateway')),
    // Debian on Google Cloud lists the same server twice.
    dns: [...new Set((said.get('dns') ?? '').split(/\s+/).filter((value) => net.isIP(value)))],
    details: {
      udp: udp === 'same' || udp === 'blocked' ? udp : undefined,
      firewall: firewall ? { name: firewall[1], on: firewall[2] === 'on' } : said.get('firewall') === 'none' ? { name: '', on: false } : undefined,
      docker: true,
      ipv6,
      ipv6Works: !!ipv6 && number('latency6') !== undefined,
    },
  };
}

/** One reading per server: its nodes share it. A failed one is not kept. */
const readings = new Map<string, { at: number; facts: Promise<ServerFacts> }>();

function serverFacts(creds: SSHCredentials, fresh: boolean): Promise<ServerFacts> {
  const key = `${creds.username}@${creds.host}:${creds.port || 22}`;
  const known = readings.get(key);
  if (known && Date.now() - known.at < (fresh ? 2_000 : FRESH_MS)) return known.facts;
  const facts = withTimeout(withSSH(creds, (client) => runAsRoot(client, READ_SERVER, 30_000)), 60_000, 'Reading the server’s network').then(parseServerFacts);
  const reading = { at: Date.now(), facts };
  readings.set(key, reading);
  facts.catch(() => void (readings.get(key) === reading && readings.delete(key)));
  return facts;
}

async function publicIpOf(address: string): Promise<string | undefined> {
  if (net.isIP(address)) return address;
  try {
    return (await dns.lookup(address, 4)).address;
  } catch (err) {
    log.debug('node address not resolved', { err: (err as Error).message });
    return undefined;
  }
}

/** The network a node runs on, in the form of the Network page. When the server could not be read, `problem` says why. */
export async function nodeNetwork(id: string, fresh = false): Promise<NodeNetwork> {
  const node = await getNode(id);
  if (!node) throw new Error('Node not found.');
  if (node.target === 'local') {
    const { facts, verdict } = await networkStatus(fresh, true);
    return { place: 'here', address: node.remoteUrl || facts.publicIp, facts, code: verdict.code };
  }
  const address = node.remoteUrl || node.host || '';
  const creds = getSSH(id);
  let problem: NodeNetwork['problem'] = creds ? undefined : { code: 'login' };
  const [own, read] = await Promise.all([
    publicIpOf(address).then(async (ip) => ({ ip, ...(ip ? await resolveNetworkOf(ip) : undefined) })),
    creds
      ? serverFacts(creds, fresh).catch((err: unknown) => {
        log.warn('server network not read', { id, err: (err as Error).message });
        problem = { code: 'failed', message: plainError(err) };
        return undefined;
      })
      : undefined,
  ]);
  return {
    place: 'server',
    address,
    problem,
    code: 'unknown',
    facts: {
      checkedAt: new Date().toISOString(), online: !!read, dns: [], route: [], ownRoute: [], missing: read ? [] : ['server'],
      publicIp: own.ip, provider: own.provider, asn: own.asn, country: own.country, city: own.city, ...read,
    },
  };
}

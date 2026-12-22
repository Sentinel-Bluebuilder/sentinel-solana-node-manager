import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';
import type { Client } from 'ssh2';
import { reachMessage, type ServerReach } from '../../shared/network';
import type { ReachRequest, SSHCredentials } from '../../shared/types';
import { isPublicIPv4, publicHostProblem } from './validate';
import { tcpProbe } from './host-liveness';
import { log } from './logger';
import { outgoingUdp } from './network-check';
import { checkFromOutside, sendUdp } from './outside-check';
import { runAsRoot, withSSH } from './ssh';
import { plainError } from './ssh-failure';

// ─── Do a server's node ports let users in? Asked before anything is paid. ───
// Nothing is installed and nothing has to listen: a rule on the server lets the ports through for a minute and
// counts what arrives, TCP and UDP, port by port. Whatever is sent from here and not counted there was stopped
// on the way, so by the provider's firewall. Docker opens a running node's ports itself.

const PROBE = Buffer.from('nmcheck!');
const RULES_LIVE_S = 90;

/** Opens the ports for a moment, says which are in use. The rules go away by themselves, also when the line drops. */
export const openScript = (tag: string, ports: readonly number[]): string => {
  const first = Math.min(...ports);
  const last = Math.max(...ports);
  return `
for p in $(ss -Hlntu 2>/dev/null | awk '{print $5}' | sed 's/.*://' | sort -un); do [ "$p" -ge ${first} ] 2>/dev/null && [ "$p" -le ${last} ] && echo "USED $p"; done
if command -v firewall-cmd >/dev/null && firewall-cmd --state >/dev/null 2>&1; then
  for proto in tcp udp; do firewall-cmd -q --add-port=${first}-${last}/$proto --timeout=${RULES_LIVE_S} || true; done
fi
if command -v iptables >/dev/null; then
  CLOSE="iptables -w 5 -S INPUT | grep -F ${tag} | sed 's/^-A/-D/' | while read -r rule; do iptables -w 5 \\$rule; done"
  # A timer of systemd outlives the SSH session; a background shell dies with it where logind ends a login's processes.
  if ! { command -v systemd-run >/dev/null && [ -d /run/systemd/system ] && systemd-run --quiet --collect --on-active=${RULES_LIVE_S} --unit=${tag}-close sh -c "$CLOSE" >/dev/null 2>&1; }; then
    ( sleep ${RULES_LIVE_S}; sh -c "$CLOSE" ) >/dev/null 2>&1 </dev/null &
  fi
  for p in ${ports.join(' ')}; do for proto in tcp udp; do
    iptables -w 5 -I INPUT -p $proto --dport $p -m comment --comment ${tag} -j ACCEPT || exit 0
  done; done
  echo "COUNTS yes"
fi
exit 0
`;
};

/** Without iptables: the kernel's own count of UDP packets for ports nobody listens on. */
const countScript = (tag: string, rules: boolean): string =>
  rules ? `iptables -w 5 -nvxL INPUT | grep -F ${tag}` : `awk '/^Udp:/ {for (i = 1; i <= NF; i++) if ($i == "NoPorts") at = i; else if (at && $1 == "Udp:" && $at ~ /^[0-9]+$/) {print "NOPORTS " $at; exit}}' /proc/net/snmp`;

// "12  720 ACCEPT tcp -- * * 0.0.0.0/0 0.0.0.0/0 tcp dpt:20000" gives tcp:20000 = 12.
export function readCounts(out: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const m of out.matchAll(/^\s*(\d+)\s.*\b(tcp|udp) dpt:(\d+)/gm)) counts.set(`${m[2]}:${m[3]}`, Number(m[1]));
  return counts;
}

const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function measure(client: Client, address: string, ports: readonly number[], askOutside: boolean): Promise<ServerReach> {
  const tag = `nmcheck-${crypto.randomBytes(4).toString('hex')}`;
  const opened = await runAsRoot(client, openScript(tag, ports), 40_000);
  const base = { address, ports: [...ports], tcpBlocked: [], udpBlocked: [], busy: [] };
  const busy = [...opened.matchAll(/^USED (\d+)$/gm)].map((m) => Number(m[1])).filter((p) => ports.includes(p));
  if (busy.length) return { ...base, ok: false, busy };

  const rules = /^COUNTS yes$/m.test(opened);
  const count = async (): Promise<string> => runAsRoot(client, countScript(tag, rules), 20_000);
  const noPorts = async (): Promise<number> => {
    const n = /NOPORTS (\d+)/.exec(await count())?.[1];
    // Not "nothing arrived": a server that cannot count proves nothing.
    if (!n) throw new Error('the server does not count UDP packets');
    return Number(n);
  };

  const tcp = Promise.all(ports.map(async (p) => ((await tcpProbe(address, p, 5_000)).state === 'silent' ? p : 0)));
  let udpMissing = [...ports];
  if (rules) {
    // A lost packet is not a closed port: three tries.
    for (let i = 0; i < 3 && udpMissing.length; i++) {
      await sendUdp(address, udpMissing, PROBE);
      await pause(700);
      const counts = readCounts(await count());
      udpMissing = udpMissing.filter((p) => !counts.get(`udp:${p}`));
    }
  } else {
    const missing: number[] = [];
    for (const p of ports) {
      const before = await noPorts();
      await sendUdp(address, [p, p], PROBE);
      await pause(400);
      if (!((await noPorts()) > before)) missing.push(p);
    }
    udpMissing = missing;
  }
  const silent = (await tcp).filter(Boolean);
  const arrived = rules && silent.length ? readCounts(await count()) : new Map<string, number>();
  const tcpBlocked = silent.filter((p) => !arrived.get(`tcp:${p}`));

  // Stopped on the way out of the user's own network? Then the server is not to blame and nothing is proven.
  if (tcpBlocked.length && askOutside) {
    const other = await checkFromOutside(address, tcpBlocked[0], false);
    const passed = other.state === 'open' || (rules && (readCounts(await count()).get(`tcp:${tcpBlocked[0]}`) ?? 0) > 0);
    if (passed) return { ...base, ok: true, unproven: 'TCP traffic reached the server. This computer could not verify every port.' };
  }
  if (!tcpBlocked.length && udpMissing.length === ports.length && (await outgoingUdp()) === 'blocked') {
    return { ...base, ok: true, unproven: 'This network blocks outgoing UDP. Only TCP could be tested.' };
  }
  return { ...base, ok: !tcpBlocked.length && !udpMissing.length, tcpBlocked, udpBlocked: udpMissing };
}

/**
 * `address` is what the node will publish. `askOutside`: when TCP looks closed, have a computer elsewhere try
 * too (a limited number an hour, so not for a batch). A check that could not be done blocks nothing.
 */
export async function serverReach(client: Client, address: string, ports: readonly number[], opts: { askOutside?: boolean; sshHost?: string } = {}): Promise<ServerReach> {
  const unproven = (why: string): ServerReach => ({ ok: true, address, ports: [...ports], tcpBlocked: [], udpBlocked: [], busy: [], unproven: why });
  if (net.isIPv6(address)) return unproven('The ports of an IPv6 address are not checked.');
  try {
    const r = await measure(client, address, ports, opts.askOutside !== false);
    const message = reachMessage(r, opts.sshHost);
    log.info('server ports checked', { address, ok: r.ok, tcpBlocked: r.tcpBlocked, udpBlocked: r.udpBlocked, busy: r.busy, unproven: r.unproven });
    return message ? { ...r, message } : r;
  } catch (err) {
    log.warn('server ports not checked', { address, err: (err as Error).message });
    return unproven('The ports could not be checked just now.');
  }
}

export const checkServer = (creds: SSHCredentials, address: string, ports: readonly number[], askOutside = true): Promise<ServerReach> =>
  withSSH(creds, (client) => serverReach(client, address, ports, { askOutside, sshHost: creds.host })).catch((err: unknown) => {
    throw new Error(plainError(err));
  });

/** The login test of the deploy forms: the ports a node there would use, at the address it would publish. */
export async function reachForNewNode(creds: SSHCredentials, want: ReachRequest): Promise<ServerReach> {
  const address = `${want.address ?? ''}`.trim() || creds.host;
  const { first, count } = want;
  if (!Number.isInteger(first) || !Number.isInteger(count) || first < 1024 || count < 1 || count > 40 || first + count > 65536) throw new Error('A port range must lie between 1024 and 65535, for example 20000-20004.');
  const ports = Array.from({ length: count }, (_, i) => first + i);
  const refuse = (message: string): ServerReach => ({ ok: false, address, ports, tcpBlocked: [], udpBlocked: [], busy: [], message });
  const problem = publicHostProblem(address);
  if (problem) return refuse(problem);
  const target = await probeTarget(address);
  if ('message' in target) return refuse(target.message);
  const r = await checkServer(creds, target.ip, ports, want.batch !== true);
  return { ...r, address };
}

/**
 * The one address the ports are probed at. A name is looked up once, here: `localhost.` or `10.0.0.1.nip.io` passed
 * the name check and pointed the probes at this computer or its network, and a second lookup could answer otherwise.
 */
export async function probeTarget(address: string): Promise<{ ip: string } | { message: string }> {
  if (net.isIP(address)) return { ip: address };
  const found = await dns.lookup(address, { all: true }).catch((err: unknown) => {
    log.debug('reach address not found', { address, err: (err as Error).message });
    return [] as Array<{ address: string; family: number }>;
  });
  if (!found.length) return { message: `${address} was not found. Check the name, or enter the server's IP address.` };
  const v4 = found.filter((a) => a.family === 4).map((a) => a.address);
  const bad = v4.find((ip) => !isPublicIPv4(ip));
  if (bad) return { message: `${address} leads to ${bad}, which is not a public address, so clients would refuse the node.` };
  // Only IPv6: its ports are not checked (serverReach), so nothing is sent.
  return { ip: v4[0] ?? found[0].address };
}

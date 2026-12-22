import { RELAY_WG_PORT, type PortRange } from '../../shared/network';

// ─── What runs on the relay server and in the relay container ───
//
//   client ──▶ server (public address) ══ WireGuard ══▶ container on this computer ──▶ node container
//
// This computer dials out, so nothing has to be opened at home. Only the nodes' ports are forwarded, and
// the server cannot start a connection to anything else here. Everything made on the server is named nmrelay.

export const SERVER_IP = '10.213.77.1';
export const HOME_IP = '10.213.77.2';
const IF = 'nmrelay0';
const DIR = '/etc/wireguard';
/**
 * Packet size inside the tunnel. WireGuard adds 60 bytes, and what does not fit the line after that is lost
 * without a word: at 1420 small requests passed and every real connection hung (Google Cloud carries 1460,
 * DSL 1492, mobile about 1400; live, 2026-12-14). Not below 1308 either: Hysteria2 opens with a packet of
 * that size that may not be split, and at 1280 it never connected.
 */
export const TUNNEL_MTU = 1340;

/** First eight bytes of a test packet ("nmrelay!"): the server counts these and passes none on. */
export const PROBE = Buffer.from('nmrelay!');
/** The same for the whole way: the server passes these on like a user's packet, and the helper here counts them. */
export const HOME_PROBE = Buffer.from('nmhome!!');

/** 20000-20004, 20010 → `{ 20000-20004, 20010 }` for nft. */
const nftSet = (ranges: readonly PortRange[]): string =>
  `{ ${ranges.map((r) => (r.first === r.last ? `${r.first}` : `${r.first}-${r.last}`)).join(', ')} }`;

/** ufw writes a range with a colon, firewalld with a dash. */
const spans = (ranges: readonly PortRange[], sep: string): string[] =>
  ranges.map((r) => (r.first === r.last ? `${r.first}` : `${r.first}${sep}${r.last}`));

// ─── Server: look only ───

/** Prints `KEY value` lines. Changes nothing. */
export const SERVER_CHECK = `
echo "OS $(. /etc/os-release 2>/dev/null; echo "\${PRETTY_NAME:-unknown}")"
echo "KERNEL $(uname -s)"
for p in apt-get dnf yum apk; do command -v $p >/dev/null && { echo "PKG $p"; break; }; done
command -v systemctl >/dev/null && [ -d /run/systemd/system ] && echo "SYSTEMD yes"
{ [ -d /sys/module/wireguard ] || modprobe -n -q wireguard; } 2>/dev/null && echo "WIREGUARD yes"
[ -f ${DIR}/${IF}.conf ] && echo "PEER $(awk '/^PublicKey/ {print $3; exit}' ${DIR}/${IF}.conf)"
echo "IP $( (curl -4 -s -m 8 https://checkip.amazonaws.com || wget -q -T 8 -O - https://checkip.amazonaws.com) 2>/dev/null)"
for port in $(ss -Hlntu 2>/dev/null | awk '{print $5}' | sed 's/.*://' | sort -un); do echo "USED $port"; done
[ -d /sys/class/net/${IF} ] && echo "UP yes"
command -v nft >/dev/null && nft list table ip nmrelay >/dev/null 2>&1 && echo "RULES yes"
exit 0
`;

/** A `message` field, where tools/i18n-extract.mjs finds it. */
export const STILL_UPDATING = { message: 'The server is still installing updates. Try again in a few minutes.' };

// ─── Server: set up, change the ports, take down ───

const firewallScript = (verb: 'open' | 'close', ranges: readonly PortRange[]): string => {
  const udp = `${RELAY_WG_PORT}`;
  const wanted = [`${udp}/udp`, ...spans(ranges, '-').flatMap((s) => [`${s}/tcp`, `${s}/udp`])].join(' ');
  const list = `${DIR}/nmrelay.ports`;
  // A rule the user had already is neither changed nor taken away later: ours carry a comment, or stand on a list.
  return verb === 'open' ? `
if command -v ufw >/dev/null && ufw status 2>/dev/null | grep -q '^Status: active'; then
  ufw show added 2>/dev/null | grep -qE '^ufw allow ${udp}/udp( |$)' || ufw allow ${udp}/udp comment 'nmrelay' >/dev/null
fi
if command -v firewall-cmd >/dev/null && firewall-cmd --state >/dev/null 2>&1; then
  # The zone of the network card users come in on, which need not be the default one.
  Z=$(firewall-cmd --get-zone-of-interface="$WAN" 2>/dev/null || firewall-cmd --get-default-zone)
  touch ${list}
  for p in ${wanted}; do firewall-cmd -q --permanent --zone=$Z --query-port=$p || { firewall-cmd -q --permanent --zone=$Z --add-port=$p && echo "$Z $p" >> ${list}; } || true; done
  firewall-cmd -q --permanent --zone=trusted --add-interface=${IF} || true
  firewall-cmd -q --reload || true
fi
` : `
if command -v ufw >/dev/null && ufw show added 2>/dev/null | grep -q "^ufw allow ${udp}/udp comment 'nmrelay'"; then
  ufw --force delete allow ${udp}/udp >/dev/null 2>&1 || true
fi
if command -v firewall-cmd >/dev/null && firewall-cmd --state >/dev/null 2>&1; then
  if [ -f ${list} ]; then
    while read -r z p; do firewall-cmd -q --permanent --zone=$z --remove-port=$p </dev/null || true; done < ${list}
  else
    for p in ${wanted}; do firewall-cmd -q --permanent --remove-port=$p || true; done
  fi
  firewall-cmd -q --permanent --zone=trusted --remove-interface=${IF} || true
  firewall-cmd -q --reload || true
fi
`;
};

/**
 * Safe to run again: it keeps the server's key, replaces the ports, and restarts the tunnel only when its
 * own settings changed. Docker and ufw both refuse forwarded packets by default, so the two accept rules go
 * in front of theirs.
 * `anew`: restart the tunnel in any case. After the clock of the other side was set back, WireGuard takes its calls for
 * old ones until the time has caught up, and forgets that only with the peer.
 */
export function serverSetup(homePub: string, ranges: readonly PortRange[], anew = false): string {
  return `
set -eu
if ! { command -v wg && command -v nft && command -v ip; } >/dev/null; then
  if command -v apt-get >/dev/null; then
    export DEBIAN_FRONTEND=noninteractive
    # A new server is often still updating itself. DPkg::Lock::Timeout waits for the packages, not for the lists.
    n=0
    until why=$(apt-get -qq update 2>&1 >/dev/null); do
      case "$why" in *[Ll]ock*) ;; *) echo "$why" >&2; exit 1 ;; esac
      n=$((n + 1)); [ $n -lt 40 ] || { echo '${STILL_UPDATING.message}' >&2; exit 1; }
      sleep 3
    done
    why=$(apt-get -qq -o DPkg::Lock::Timeout=120 install -y wireguard-tools nftables iproute2 2>&1 >/dev/null) || {
      case "$why" in *[Ll]ock*) echo '${STILL_UPDATING.message}' >&2 ;; *) echo "$why" >&2 ;; esac
      exit 1
    }
  elif command -v dnf >/dev/null; then dnf -q -y install wireguard-tools nftables iproute >/dev/null
  elif command -v yum >/dev/null; then yum -q -y install wireguard-tools nftables iproute >/dev/null
  else apk -q add wireguard-tools nftables iproute2; fi
fi
umask 077
mkdir -p ${DIR}
[ -s ${DIR}/nmrelay.key ] || wg genkey > ${DIR}/nmrelay.key
WAN=$(ip -4 route show default | awk '{for (i=1;i<NF;i++) if ($i=="dev") {print $(i+1); exit}}')
[ -n "$WAN" ] || { echo "no default route" >&2; exit 1; }
cat > ${DIR}/nmrelay.nft <<NFT
table ip nmrelay
delete table ip nmrelay
table ip nmrelay {
  counter probes { }
  chain probe { type filter hook prerouting priority -300; iifname "$WAN" udp dport ${nftSet(ranges)} @th,64,64 0x${PROBE.toString('hex')} counter name probes drop; }
  chain pre { type nat hook prerouting priority -100; iifname "$WAN" meta l4proto { tcp, udp } th dport ${nftSet(ranges)} dnat to ${HOME_IP}; }
  chain relayed { type filter hook forward priority -10; iifname "${IF}" ct state new drop; }
  chain clampsyn { type filter hook forward priority -150; tcp flags syn tcp option maxseg size set ${TUNNEL_MTU - 40}; }
}
NFT
cat > ${DIR}/nmrelay-up.sh <<'UP'
sysctl -qw net.ipv4.ip_forward=1
nft -f ${DIR}/nmrelay.nft
if command -v iptables >/dev/null; then
  iptables -C FORWARD -o ${IF} -j ACCEPT 2>/dev/null || iptables -I FORWARD -o ${IF} -j ACCEPT
  iptables -C FORWARD -i ${IF} -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT 2>/dev/null || iptables -I FORWARD -i ${IF} -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
fi
UP
cat > ${DIR}/nmrelay-down.sh <<'DOWN'
nft delete table ip nmrelay 2>/dev/null
if command -v iptables >/dev/null; then
  iptables -D FORWARD -o ${IF} -j ACCEPT 2>/dev/null
  iptables -D FORWARD -i ${IF} -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT 2>/dev/null
fi
true
DOWN
cat > ${DIR}/${IF}.new <<CONF
[Interface]
Address = ${SERVER_IP}/30
ListenPort = ${RELAY_WG_PORT}
PrivateKey = $(cat ${DIR}/nmrelay.key)
MTU = ${TUNNEL_MTU}
PostUp = sh ${DIR}/nmrelay-up.sh
PostDown = sh ${DIR}/nmrelay-down.sh
[Peer]
PublicKey = ${homePub}
AllowedIPs = ${HOME_IP}/32
CONF
if ${anew ? 'false && ' : ''}cmp -s ${DIR}/${IF}.new ${DIR}/${IF}.conf && [ -d /sys/class/net/${IF} ]; then
  rm -f ${DIR}/${IF}.new
  sh ${DIR}/nmrelay-up.sh
else
  mv -f ${DIR}/${IF}.new ${DIR}/${IF}.conf
  systemctl enable -q wg-quick@${IF} 2>/dev/null || systemctl enable wg-quick@${IF}
  systemctl restart wg-quick@${IF}
fi
${firewallScript('open', ranges)}
echo "PUB $(wg pubkey < ${DIR}/nmrelay.key)"
`;
}

/**
 * Takes everything named nmrelay off the server. The installed packages stay. Another computer may have taken the
 * server over meanwhile: its relay is left alone.
 */
export function serverRemove(ranges: readonly PortRange[], homePub: string): string {
  return `
if [ -s ${DIR}/${IF}.conf ] && [ "$(awk '/^PublicKey/ {print $3; exit}' ${DIR}/${IF}.conf)" != '${homePub}' ]; then echo "OTHER yes"; exit 0; fi
systemctl disable -q --now wg-quick@${IF} 2>/dev/null || true
[ -f ${DIR}/nmrelay-down.sh ] && sh ${DIR}/nmrelay-down.sh
ip link del ${IF} 2>/dev/null || true
${firewallScript('close', ranges)}
rm -f ${DIR}/nmrelay* 
ls ${DIR}/nmrelay* 2>/dev/null && exit 1
exit 0
`;
}

/** Test packets that arrived so far. */
export const SERVER_PROBES = `nft list counter ip nmrelay probes | awk '/packets/ {print "PROBES " $2; exit}'`;

// ─── Container on this computer ───

/** The clock of the machine the tunnel runs on, then the tunnel: Docker Desktop's clock can be off after sleep. */
export const TUNNEL_DUMP = ['sh', '-c', `date +%s; wg show ${IF} dump`];
/** Test packets that came the whole way so far. Fails on a helper from before they were counted. */
export const HOME_PROBES = ['sh', '-c', `nft list counter ip nmrelay arrived | awk '/packets/ {print "PROBES " $2; exit}'`];

export interface HomeSettings {
  serverPub: string;
  serverIp: string;
  nodes: readonly PortRange[];
}

/** Read again every ten seconds by the container, so a new node needs no restart of the tunnel. */
export const homeEnv = (h: HomeSettings): string =>
  `VM_PUB='${h.serverPub}'\nVM_HOST='${h.serverIp}'\nNODES='${h.nodes.map((r) => `${r.first}-${r.last}`).join(' ')}'\n`;

/**
 * Dials the server and sends each node's ports to its container, found again when that is made anew.
 * `$@{` stands for bash's own `${`, which a template would read as its own.
 */
export const CONTAINER_SCRIPT = String.raw`set -u
. /relay/relay.env
# Always the same hardware address: after a restart the nodes would send to the old one for eight seconds.
ip link set eth0 address 02:6e:6d:72:65:6c || true
ip link del nmrelay0 2>/dev/null || true
ip link add nmrelay0 type wireguard 2>/dev/null || { WG_I_PREFER_BUGGY_USERSPACE_TO_POLISHED_KMOD=1 wireguard-go nmrelay0 || exit 1; }
wg set nmrelay0 private-key /relay/home.key peer "$VM_PUB" endpoint "$VM_HOST:${RELAY_WG_PORT}" allowed-ips 0.0.0.0/0 persistent-keepalive 25 || exit 1
ip addr replace "${HOME_IP}/30" dev nmrelay0
ip link set nmrelay0 mtu ${TUNNEL_MTU} up
# Users keep their own address up to here. Their answers must leave by the tunnel again, whatever the address.
ip rule add fwmark 1 lookup 51
ip rule add from ${HOME_IP} lookup 51
ip route replace default dev nmrelay0 table 51
CIDR=$(ip -4 -o addr show eth0 | awk '{print $4}')
SELF=$@{CIDR%/*}
BITS=$@{CIDR#*/}
NET=$(echo "$SELF" | cut -d. -f1-3)
# The node allows each address one request a second. Behind one address all users would share that, so they are
# spread over 64 spare ones near the end of Docker's network, each user always on the same one.
SOURCE=masquerade
if [ "$BITS" -le 24 ]; then
  IFS=. read -r a b c d <<<"$SELF"
  last=$(( ((a << 24) + (b << 16) + (c << 8) + d) | ((1 << (32 - BITS)) - 1) ))
  quad() { echo "$(( $1 >> 24 )).$(( ($1 >> 16) & 255 )).$(( ($1 >> 8) & 255 )).$(( $1 & 255 ))"; }
  for i in $(seq 64 127); do ip addr add "$(quad $(( last - i )))/32" dev eth0; done
  SOURCE="snat to $(quad $(( last - 127 )))-$(quad $(( last - 64 ))) persistent"
fi
declare -A AT
answers() { curl -sk -m 3 -o /dev/null "https://$1:$2/v1/metadata"; }
# Once found, a ping tells it is still there; every third time the node itself is asked, in case another took its address.
ROUND=0
still() { ping -c 1 -W 2 "$1" >/dev/null 2>&1 && { [ $(( ROUND % 3 )) -ne 0 ] || answers "$1" "$2"; }; }
# All at once: one after another, every address without a container costs the full wait, 90 s in all.
look() {
  for i in $(seq "$2" "$3"); do
    [ "$NET.$i" = "$SELF" ] || { answers "$NET.$i" "$1" && echo "$NET.$i"; } &
  done | head -1
}
# Most computers run few containers. The rest is searched less often: a stopped node would slow down the others.
find_node() {
  local at; at=$(look "$1" 2 30)
  if [ -z "$at" ] && [ $(( ROUND % 4 )) -eq 1 ]; then
    for from in 31 106 181; do at=$(look "$1" $from $(( from + 74 ))); [ -n "$at" ] && break; done
  fi
  echo "$at"
}
apply() {
  {
    echo 'table ip nmrelay'
    echo 'delete table ip nmrelay'
    echo 'table ip nmrelay {'
    echo 'counter arrived { }'
    echo 'chain probe { type filter hook prerouting priority -300; iifname "nmrelay0" meta l4proto udp @th,64,64 0x${HOME_PROBE.toString('hex')} counter name arrived drop; }'
    echo 'chain pre { type nat hook prerouting priority -100;'
    for r in "$@"; do [ -n "$@{AT[$r]:-}" ] && echo "iifname \"nmrelay0\" meta l4proto { tcp, udp } th dport $r dnat to $@{AT[$r]};"; done
    echo '}'
    echo 'chain post { type nat hook postrouting priority 100; oifname "eth0" ct status dnat '"$SOURCE"'; }'
    echo 'chain back { type filter hook prerouting priority -150; iifname "nmrelay0" ct state new ct mark set 1; iifname "eth0" ct mark 1 meta mark set 1; }'
    echo 'chain relayed { type filter hook forward priority 0; policy drop; ct state established,related accept; iifname "nmrelay0" ct status dnat accept; }'
    echo 'chain clampsyn { type filter hook forward priority -150; tcp flags syn tcp option maxseg size set ${TUNNEL_MTU - 40}; }'
    echo '}'
  } | nft -f -
}
BEFORE=none
while :; do
  . /relay/relay.env
  ROUND=$(( ROUND + 1 ))
  # WireGuard dials again 15 s after something stays unanswered. Keepalives expect no answer: without this ping a
  # restart of the server went unnoticed for up to two minutes.
  ping -c 1 -W 2 ${SERVER_IP} >/dev/null 2>&1 &
  NOW="$NODES|"
  for r in $NODES; do
    first=$(echo "$r" | cut -d- -f1)
    at="$@{AT[$r]:-}"
    if [ -z "$at" ] || ! still "$at" "$first"; then
      at=$(find_node "$first")
      AT[$r]="$at"
      [ -z "$at" ] && echo "no node answers on port $first yet"
    fi
    NOW="$NOW $r=$at"
  done
  if [ "$NOW" != "$BEFORE" ] && apply $NODES; then BEFORE="$NOW"; echo "relaying $NOW"; fi
  sleep 5
done
`.replace(/\$@\{/g, '${');

#!/usr/bin/env bash
# A stand-in home router for journey 17: the real miniupnpd (nftables build) on this Linux runner, answering UPnP on
# eth0 like a router on the home network. Its internet side is a dummy interface; it reports this runner's real public
# address as its WAN address, so the app's Network page reads "open ports on the router" and offers the button.
#   router-standin.sh setup   install, then start; exports JOURNEY_ROUTER_CTL (this script) to the next steps
#   router-standin.sh start | stop | list
# Port forwards only land in miniupnpd's own nftables table: nothing reaches the internet (Azure's NAT is in front).
set -euo pipefail
CONF="${RUNNER_TEMP:-/tmp}/miniupnpd.conf"
PID="${RUNNER_TEMP:-/tmp}/miniupnpd.pid"
LAN="$(ip -4 route show default | awk '{print $5; exit}')"

start() {
  # Already running: nothing to do.
  [ -f "$PID" ] && sudo kill -0 "$(cat "$PID")" 2>/dev/null && return 0
  ip link show wan0 >/dev/null 2>&1 || { sudo ip link add wan0 type dummy; sudo ip addr add 198.51.100.7/32 dev wan0; }
  sudo ip link set wan0 up
  sudo /etc/miniupnpd/nft_init.sh >/dev/null 2>&1 || sudo /etc/miniupnpd/nft_init.sh
  sudo /usr/sbin/miniupnpd -f "$CONF" -P "$PID"
  for _ in $(seq 1 20); do upnpc -s 2>/dev/null | grep -q '^ExternalIPAddress' && return 0; sleep 1; done
  echo "::error::the stand-in router does not answer UPnP"; upnpc -s || true; return 1
}

stop() {
  [ -f "$PID" ] && sudo kill "$(cat "$PID")" 2>/dev/null || true
  for _ in $(seq 1 20); do pgrep -x miniupnpd >/dev/null || { sudo rm -f "$PID"; return 0; }; sleep 0.5; done
  sudo pkill -x miniupnpd || true
  sudo rm -f "$PID"
}

case "${1:-}" in
  setup)
    command -v miniupnpd >/dev/null 2>&1 || [ -x /usr/sbin/miniupnpd ] || {
      echo "miniupnpd-nftables miniupnpd/start_daemon boolean false" | sudo debconf-set-selections
      echo "miniupnpd-nftables miniupnpd/ip6script boolean false" | sudo debconf-set-selections
      sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -q miniupnpd-nftables miniupnpc
    }
    sudo systemctl stop miniupnpd 2>/dev/null || true
    WAN_IP="$(curl -fsS --max-time 15 https://checkip.amazonaws.com | tr -d '[:space:]')"
    LAN_IP="$(ip -4 -o addr show dev "$LAN" | awk '{print $4; exit}')"
    cat > "$CONF" <<CONF
ext_ifname=wan0
ext_ip=$WAN_IP
listening_ip=$LAN
http_port=0
enable_natpmp=no
enable_pcp_pmp=no
enable_upnp=yes
secure_mode=yes
system_uptime=yes
friendly_name=Journey stand-in router
model_name=miniupnpd stand-in
uuid=3a1e4d6c-5b0f-4c11-9a6e-17a5e0d1c0de
allow 1024-65535 $LAN_IP 1024-65535
deny 0-65535 0.0.0.0/0 0-65535
CONF
    start
    upnpc -s | grep -E 'ExternalIPAddress|desc:' || true
    [ -n "${GITHUB_ENV:-}" ] && echo "JOURNEY_ROUTER_CTL=$(readlink -f "$0")" >> "$GITHUB_ENV"
    echo "stand-in router on $LAN ($LAN_IP), WAN $WAN_IP"
    ;;
  start) start ;;
  stop) stop ;;
  list) upnpc -l ;;
  *) echo "usage: $0 setup|start|stop|list" >&2; exit 2 ;;
esac

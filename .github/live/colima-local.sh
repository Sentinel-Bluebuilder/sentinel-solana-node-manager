#!/usr/bin/env bash
# colima as a Mac user's LOCAL Docker (TEST-LIST A11 Mac: engine restart mid-deploy and mid-removal of a local node).
# The Mac twin of docker-desktop-wsl.sh's outage steps, called by chaos-lane.mjs --local-docker. The VM must already
# run (ssh-self-mac.sh starts it with COLIMA_HOME=~/.colima); the app finds ~/.colima/default/docker.sock itself (C4).
#
#   quit         `colima stop`: the whole VM down, the socket gone (a user quitting colima)
#   start        `colima start` again (same profile); waits until the socket answers
#   engine-stop  dockerd stopped inside the VM, colima's socket forward still there
#   engine-start dockerd back
# Proven on macos-15-intel 12-22: engine-stop 12 s, engine-start 6 s, quit 17 s, start 122 s; a --restart container
# comes back each time. quit/start drop ssh-self-mac.sh's 127.0.0.1:22 forward (the VM's ssh port changes): use only
# with --local-docker, where nothing logs in over SSH after setup.
set -euo pipefail
export COLIMA_HOME="$HOME/.colima"
SOCK="$COLIMA_HOME/default/docker.sock"
c() { env -u XDG_CONFIG_HOME colima "$@"; }
answers() { docker -H "unix://$SOCK" version --format '{{.Server.Version}}' >/dev/null 2>&1; }
wait_up() {
  for i in $(seq 1 90); do answers && { echo "colima engine answers on $SOCK"; return 0; }; sleep 2; done
  echo "::error::colima's Docker does not answer on $SOCK"; exit 1
}
wait_down() {
  for i in $(seq 1 30); do answers || return 0; sleep 1; done
  echo "::error::colima's Docker still answers after $1"; exit 1
}
in_vm() { c ssh -- sudo sh -c "$1"; }

case "${1:-}" in
  quit) c stop >/dev/null 2>&1 || { echo "::error::colima stop failed"; exit 1; }; wait_down quit; echo "colima stopped" ;;
  start) c start >/dev/null 2>&1 || { echo "::error::colima start failed"; exit 1; }; wait_up ;;
  engine-stop)
    # A chaos lane stops the engine many times: no systemd start limit.
    in_vm 'mkdir -p /etc/systemd/system/docker.service.d && printf "[Unit]\nStartLimitIntervalSec=0\n" > /etc/systemd/system/docker.service.d/nolimit.conf && systemctl daemon-reload && systemctl stop docker.socket docker'
    wait_down engine-stop; echo "engine stopped, colima up" ;;
  engine-start) in_vm 'systemctl start docker.socket docker'; wait_up ;;
  *) echo "usage: $0 quit|start|engine-stop|engine-start"; exit 2 ;;
esac

#!/usr/bin/env bash
# Docker Desktop stand-in on a hosted Windows runner (TEST-LIST C3, and A11 for a LOCAL node on Windows).
# Hosted runners have no Docker Desktop and their own engine runs Windows containers only. They do boot WSL2: a Linux
# dockerd in Ubuntu listens on tcp 127.0.0.1:2375 (WSL localhost forwarding) and tools/wsl-docker-pipe.mjs puts it
# behind \\.\pipe\dockerDesktopLinuxEngine, the pipe Docker Desktop opens, translating Windows bind paths to /mnt/<d>.
# The app then finds "Docker Desktop" by itself, no setting.
#
#   up           install + start (prints the proxy pid file)
#   quit         Docker Desktop quit: pipe gone and engine stopped
#   start        Docker Desktop started again: engine up, pipe back
#   engine-stop  engine stopped, pipe still there (Docker Desktop "Engine stopped")
#   engine-start engine back
# Do not use with ssh-self-windows.sh in the same job: both would share one dockerd.
# Run from Git Bash (shell: bash on the runner).
set -euo pipefail
DISTRO=Ubuntu-24.04
export MSYS2_ARG_CONV_EXCL='*'
HERE=$(cd "$(dirname "$0")/../.." && pwd)
PIDF="${RUNNER_TEMP:-/tmp}/snm-docker-pipe.pid"
LOG="${RUNNER_TEMP:-/tmp}/snm-docker-pipe.log"
w() { wsl.exe -d "$DISTRO" -u root -- "$@"; }
answers() { curl -sf -m 5 http://127.0.0.1:2375/_ping >/dev/null; }

engine_start() {
  w bash -c 'systemctl reset-failed docker docker.socket 2>/dev/null; systemctl start docker.socket docker || service docker start' >/dev/null
  for i in $(seq 1 60); do answers && return 0; sleep 1; done
  echo "::error::dockerd in WSL does not answer on 127.0.0.1:2375"; exit 1
}
engine_stop() {
  w bash -c 'systemctl stop docker.socket docker 2>/dev/null || service docker stop' >/dev/null
  for i in $(seq 1 30); do answers || return 0; sleep 1; done
  echo "::error::dockerd still answers"; exit 1
}
pipe_start() {
  [ -f "$LOG" ] && cat "$LOG" >> "$LOG.old"
  nohup node "$(cygpath -w "$HERE/tools/wsl-docker-pipe.mjs")" >"$LOG" 2>&1 & # fresh log: the wait below must see THIS start
  echo $! > "$PIDF"
  for i in $(seq 1 20); do grep -q 'Docker Desktop stand-in' "$LOG" 2>/dev/null && break
    [ "$i" = 20 ] && { cat "$LOG"; echo "::error::pipe proxy did not start"; exit 1; }; sleep 0.5; done
  docker -H npipe:////./pipe/dockerDesktopLinuxEngine version --format 'stand-in engine {{.Server.Os}} {{.Server.Version}}'
}
pipe_stop() {
  [ -f "$PIDF" ] && { kill "$(cat "$PIDF")" 2>/dev/null || echo "proxy $(cat "$PIDF") already gone"; rm -f "$PIDF"; }
  for i in $(seq 1 20); do docker -H npipe:////./pipe/dockerDesktopLinuxEngine version >/dev/null 2>&1 || return 0; sleep 0.5; done
  echo "::error::pipe still answers after quit"; exit 1
}

case "${1:-up}" in
  up)
    if ! wsl.exe -l -q 2>/dev/null | tr -d '\0\r' | grep -qx "$DISTRO"; then
      for i in 1 2 3; do wsl.exe --install -d "$DISTRO" --no-launch --web-download && break
        [ "$i" = 3 ] && { echo "::error::wsl --install $DISTRO failed"; exit 1; }; sleep 15; done
    fi
    # Docker Desktop's file share keeps Unix modes; drvfs needs "metadata" for chmod to stick (node keys are 0600).
    w bash -c 'grep -q metadata /etc/wsl.conf 2>/dev/null || printf "[automount]\noptions = \"metadata\"\n[boot]\nsystemd = true\n" >> /etc/wsl.conf'
    wsl.exe --terminate "$DISTRO" >/dev/null 2>&1 || true
    nohup wsl.exe -d "$DISTRO" -u root -- sleep infinity >/dev/null 2>&1 & # hold the VM for the job
    sleep 3
    w bash -s <<'EOF'
set -e
export DEBIAN_FRONTEND=noninteractive
command -v dockerd >/dev/null || for i in 1 2 3; do apt-get update -qq && apt-get install -y -qq docker.io >/dev/null && break
  [ "$i" = 3 ] && exit 1; sleep 10; done
mkdir -p /etc/systemd/system/docker.service.d
# A chaos lane stops and starts the engine many times: no start limit.
printf '[Unit]\nStartLimitIntervalSec=0\n[Service]\nExecStart=\nExecStart=/usr/bin/dockerd -H fd:// -H tcp://127.0.0.1:2375 --containerd=/run/containerd/containerd.sock\n' \
  > /etc/systemd/system/docker.service.d/tcp.conf
systemctl daemon-reload
systemctl enable docker >/dev/null 2>&1
systemctl restart docker
mount | grep -E ' /mnt/[a-z] ' | grep -q metadata || { echo "drive mounts lack metadata"; exit 1; }
EOF
    for i in $(seq 1 60); do answers && break; [ "$i" = 60 ] && { echo "::error::dockerd not on 127.0.0.1:2375"; exit 1; }; sleep 1; done
    pipe_start
    # The bind translation, checked once: a Windows folder written from a container, mode kept.
    d="${RUNNER_TEMP:-$TEMP}\\snm-bind-probe"; mkdir -p "$d"
    docker -H npipe:////./pipe/dockerDesktopLinuxEngine run --rm -v "$(cygpath -w "$d"):/data" alpine:3 \
      sh -c 'echo ok > /data/probe && chmod 600 /data/probe && stat -c %a /data/probe' | grep -qx 600 \
      || { echo "::error::bind mount through the stand-in failed"; exit 1; }
    grep -qx ok "$d/probe" || { echo "::error::container write not seen on Windows"; exit 1; }
    echo "Docker Desktop stand-in up: bind mount + chmod through \\\\.\\pipe\\dockerDesktopLinuxEngine OK"
    ;;
  quit) pipe_stop; engine_stop; echo "Docker Desktop stand-in quit" ;;
  start) engine_start; pipe_start ;;
  engine-stop) engine_stop; echo "engine stopped, pipe up" ;;
  engine-start) engine_start; echo "engine back" ;;
  *) echo "usage: $0 up|quit|start|engine-stop|engine-start"; exit 2 ;;
esac

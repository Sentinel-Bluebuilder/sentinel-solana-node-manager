#!/usr/bin/env bash
# macOS twin of ssh-self.sh: lets a macos-15-intel runner log in to itself over SSH with a key made for this job, with
# Docker reachable over that login (`sudo -n docker`, as the app runs it on a server). The login lands in a colima
# (vz) Ubuntu VM, the Linux server the app deploys to; 127.0.0.1:22 is forwarded there.
# Apple silicon runners cannot run a VM: Intel only. Exports SNM_LIVE_SSH_USER / SNM_LIVE_SSH_KEY.
# Proven on 2026-12-21 (mac agent): bind mount, root-owned writes, /dev/net/tun and a wireguard link over SSH.
set -euo pipefail
[ "$(uname -s)/$(uname -m)" = Darwin/x86_64 ] || { echo "::error::ssh-self-mac.sh needs an Intel Mac runner"; exit 1; }
KEY="$RUNNER_TEMP/id_live"
BIN=/usr/local/bin

# Pinned downloads (Homebrew builds docker from source on macOS 15 Intel: 12 min). Hashes taken 2026-12-21.
fetch() { # url sha256 out
  curl -fsSL --retry 3 -o "$3" "$1"
  echo "$2  $3" | shasum -a 256 -c - >/dev/null || { echo "::error::checksum mismatch for $1"; exit 1; }
}
DL=$(mktemp -d)
if ! command -v docker >/dev/null; then
  fetch https://download.docker.com/mac/static/stable/x86_64/docker-29.1.3.tgz \
    f2edddb7724b8b3ec4a07a0b93d6c3c1961dad4084368e901512c5904bec503e "$DL/docker.tgz"
  tar -xzf "$DL/docker.tgz" -C "$DL"
  sudo install -m 755 "$DL/docker/docker" "$BIN/docker"
fi
if ! command -v limactl >/dev/null; then
  fetch https://github.com/lima-vm/lima/releases/download/v2.3.1/lima-2.3.1-Darwin-x86_64.tar.gz \
    56a2c9f6a78267d333ebd48da3e254898dc5dce81eb16757e8908404de909baf "$DL/lima.tgz"
  sudo tar -xzf "$DL/lima.tgz" -C /usr/local
fi
if ! command -v colima >/dev/null; then
  fetch https://github.com/abiosoft/colima/releases/download/v0.10.3/colima-Darwin-x86_64 \
    3082737fe8a98afda11cba7d9a20b6e56fe80c6153464beda04bec630758770b "$DL/colima"
  sudo install -m 755 "$DL/colima" "$BIN/colima"
fi
rm -rf "$DL"

# colima puts its VM under $XDG_CONFIG_HOME/colima when that is set; lanes.yml sets it to a deep workspace path and
# lima's ssh socket path then passes macOS's 104-char UNIX_PATH_MAX (run 50772625702). Pin it to a short home.
export COLIMA_HOME="$HOME/.colima"
# colima only honours COLIMA_HOME when the directory already exists (else it falls back to XDG_CONFIG_HOME):
# run 50784143359 still put the VM under the workspace. Create it, and hide XDG_CONFIG_HOME from colima too.
mkdir -p "$COLIMA_HOME"
SOCK_PROBE="$COLIMA_HOME/_lima/colima/ssh.sock.1234567890123456"
[ "${#SOCK_PROBE}" -lt 104 ] || { echo "::error::colima socket path too long: $SOCK_PROBE"; exit 1; }
if ! docker info >/dev/null 2>&1; then
  env -u XDG_CONFIG_HOME colima start --vm-type vz --mount-type virtiofs --cpu "${COLIMA_CPU:-3}" \
    --memory "${COLIMA_MEM_GB:-8}" --disk 60
fi
[ -S "$COLIMA_HOME/default/docker.sock" ] || { echo "::error::colima socket not under $COLIMA_HOME"; ls -la "$COLIMA_HOME"; exit 1; }
# TEST-LIST C4 (Mac): a colima user has no /var/run/docker.sock; the app must find colima's own socket itself
# (docker.ts candidateSockets). No link here (until 12-22 there was one, and the app connected through it).
[ ! -e /var/run/docker.sock ] || { echo "::error::/var/run/docker.sock exists: the app would not use colima's own socket"; ls -la /var/run/docker.sock; exit 1; }

# The SSH target is the colima VM (Ubuntu), not macOS: the app deploys only to Linux servers (de2c7c5: uname -s
# probe; macOS has no /proc, and run 50786722926 failed the upload check there). macOS's own sshd gives up port 22
# and a root ssh forward puts the VM's sshd on 127.0.0.1:22, where lanes.yml and the drivers look.
ssh-keygen -q -t ed25519 -N '' -C snm-live -f "$KEY"
env -u XDG_CONFIG_HOME colima ssh -- sh -c 'mkdir -p ~/.ssh && chmod 700 ~/.ssh && cat >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys' < "$KEY.pub"
CFG=$(env -u XDG_CONFIG_HOME colima ssh-config)
VM_PORT=$(printf '%s\n' "$CFG" | awk '$1 == "Port" { print $2; exit }')
VM_ID=$(printf '%s\n' "$CFG" | awk '$1 == "IdentityFile" { gsub(/"/, "", $2); print $2; exit }')
VM_USER=$(printf '%s\n' "$CFG" | awk '$1 == "User" { print $2; exit }')
[ -n "$VM_PORT" ] && [ -f "$VM_ID" ] && [ -n "$VM_USER" ] || { echo "::error::colima ssh-config gave no port/key/user"; echo "$CFG"; exit 1; }
U=$VM_USER # lima names it after the Mac login; the VM's is the one that counts
sudo launchctl bootout system /System/Library/LaunchDaemons/ssh.plist 2>/dev/null || true # not loaded: fine
for i in 1 2 3 4 5 6 7 8 9 10; do nc -z -w1 127.0.0.1 22 || break; [ "$i" = 10 ] && { echo "::error::macOS sshd still holds port 22"; exit 1; }; sleep 1; done
sudo ssh -f -N -o ExitOnForwardFailure=yes -o BatchMode=yes -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null \
  -o ServerAliveInterval=30 -o ServerAliveCountMax=6 -i "$VM_ID" -p "$VM_PORT" \
  -L 127.0.0.1:22:127.0.0.1:22 "$VM_USER@127.0.0.1"

for i in 1 2 3 4 5; do
  ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o ConnectTimeout=10 -i "$KEY" "$U@127.0.0.1" 'sudo -n true' && break
  [ "$i" = 5 ] && { echo "::error::SSH to the colima VM through 127.0.0.1:22 failed"; exit 1; }
  sleep 3
done
# Make the VM look like a real Ubuntu server (run 50791846988, 2 fails): macOS ssh sends LC_ALL=en_US.UTF-8
# (SendEnv LC_*), which the VM lacked, so every probe's output carried a bash setlocale warning; and the colima
# image has no ufw, which the P4 firewall cell needs active (as lanes.yml does on Linux; SSH allowed first).
ssh -o BatchMode=yes -i "$KEY" "$U@127.0.0.1" 'set -e
  export DEBIAN_FRONTEND=noninteractive
  for i in 1 2 3; do sudo -n -E apt-get update -qq && sudo -n -E apt-get install -y -qq ufw locales >/dev/null && break
    [ "$i" = 3 ] && exit 1; sleep 10; done
  sudo -n locale-gen en_US.UTF-8 >/dev/null
  sudo -n ufw allow 22/tcp >/dev/null
  # Run 50801505029: with ufw on, containers timed out on DNS ("lookup devnet.helius-rpc.com on 192.168.5.1:53:
  # i/o timeout"): the colima VM resolves through an address of its own, so container DNS is INPUT, which ufw
  # denies. A real VPS resolves upstream; let the Docker bridges (default pools) ask the VM resolver.
  for net in 172.16.0.0/12 192.168.0.0/16; do sudo -n ufw allow from "$net" to any port 53 >/dev/null; done
  sudo -n ufw --force enable >/dev/null && sudo -n ufw status | head -1
  echo "VM resolver: $(awk "/^nameserver/ { print \$2 }" /etc/resolv.conf | tr "\n" " ")"' \
  || { echo "::error::could not install ufw + en_US.UTF-8 in the colima VM"; exit 1; }
out=$(ssh -o BatchMode=yes -i "$KEY" "$U@127.0.0.1" 'true' 2>&1)
[ -z "$out" ] || { echo "::error::a bare SSH command still prints: $out"; exit 1; }
# What a node needs from its host, asked over the same login the app uses (now inside the VM).
ssh -o BatchMode=yes -i "$KEY" "$U@127.0.0.1" 'set -e
  [ "$(uname -s)" = Linux ] && test -r /proc/self/status && command -v sha256sum >/dev/null
  d="$HOME/.snm-ssh-self-probe"; mkdir -p "$d"; echo in > "$d/in"
  sudo -n docker run --rm --cap-add NET_ADMIN --device /dev/net/tun -v "$d:/data" alpine:3 \
    sh -c "test \"\$(cat /data/in)\" = in && echo out > /data/out && test -c /dev/net/tun && ip link add wg0 type wireguard && nslookup api.devnet.solana.com >/dev/null"
  test "$(cat "$d/out")" = out
  sudo -n rm -rf "$d"
  echo "$(uname -sr), docker $(sudo -n docker version --format "{{.Server.Version}}") over SSH: bind mount, tun, wireguard, DNS behind ufw OK"'
echo "SSH to $U@127.0.0.1 (colima Linux VM) with passwordless sudo and Docker works"
{
  echo "SNM_LIVE_SSH_USER=$U"
  echo "SNM_LIVE_SSH_KEY=$KEY"
} >> "$GITHUB_ENV"

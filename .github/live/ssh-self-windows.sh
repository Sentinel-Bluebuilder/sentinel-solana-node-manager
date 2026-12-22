#!/usr/bin/env bash
# Windows twin of ssh-self-mac.sh: lets a windows-latest runner log in over SSH to a Linux server on itself, with a
# key made for this job and Docker reachable over that login (`sudo -n docker`, as the app runs it on a server).
# The server is a WSL2 Ubuntu VM (hosted Windows runners boot WSL2: proven 2026-12-21, windows agent: docker 29,
# /dev/net/tun, a wireguard link). Windows' own sshd gives up port 22 and WSL's localhost forwarding puts the VM's
# sshd on 127.0.0.1:22, where lanes.yml and the drivers look. Exports SNM_LIVE_SSH_USER / SNM_LIVE_SSH_KEY.
# Run from Git Bash (shell: bash on the runner).
set -euo pipefail
DISTRO=Ubuntu-24.04
U=snm
KEY="$RUNNER_TEMP/id_live"
export MSYS2_ARG_CONV_EXCL='*' # Git Bash must not rewrite the Linux paths handed to wsl.exe
w() { wsl.exe -d "$DISTRO" -u root -- "$@"; }

if ! wsl.exe -l -q 2>/dev/null | tr -d '\0\r' | grep -qx "$DISTRO"; then
  for i in 1 2 3; do wsl.exe --install -d "$DISTRO" --no-launch --web-download && break
    [ "$i" = 3 ] && { echo "::error::wsl --install $DISTRO failed"; exit 1; }; sleep 15; done
fi
# WSL stops an idle VM (and its dockerd, sshd and nodes) once no Windows process holds it: hold it for the job.
nohup wsl.exe -d "$DISTRO" -u root -- sleep infinity >/dev/null 2>&1 &
sleep 3
w uname -sr

# Port 22 for the VM: stop Windows' sshd first (the runner image runs it), or localhost forwarding cannot bind.
sc.exe stop sshd >/dev/null 2>&1 || true # not running / not installed: fine
for i in $(seq 1 20); do sc.exe query sshd 2>/dev/null | grep -q RUNNING || break
  [ "$i" = 20 ] && { echo "::error::Windows sshd still runs (port 22)"; exit 1; }; sleep 1; done

ssh-keygen -q -t ed25519 -N '' -C snm-live -f "$KEY"
# A sudo user as on a real server, Docker, sshd on 22, ufw (P4 needs an active host firewall, SSH allowed first),
# en_US.UTF-8 (ssh sends LC_* and a missing locale makes every probe print a warning: Mac run 50791846988).
w bash -s "$U" "$(cat "$KEY.pub")" <<'EOF'
set -e
U=$1; PUB=$2
export DEBIAN_FRONTEND=noninteractive
for i in 1 2 3; do apt-get update -qq && apt-get install -y -qq docker.io openssh-server ufw locales sudo >/dev/null && break
  [ "$i" = 3 ] && exit 1; sleep 10; done
locale-gen en_US.UTF-8 >/dev/null
id "$U" >/dev/null 2>&1 || useradd -m -s /bin/bash -G docker "$U"
echo "$U ALL=(ALL) NOPASSWD:ALL" > /etc/sudoers.d/90-snm && chmod 440 /etc/sudoers.d/90-snm
install -d -m 700 -o "$U" -g "$U" "/home/$U/.ssh"
printf '%s\n' "$PUB" > "/home/$U/.ssh/authorized_keys"
chown "$U:$U" "/home/$U/.ssh/authorized_keys"; chmod 600 "/home/$U/.ssh/authorized_keys"
if [ "$(cat /proc/1/comm)" = systemd ]; then
  # Ubuntu 24.04 on WSL boots systemd; its ssh.socket listens on 22.
  systemctl enable --now docker ssh.socket >/dev/null 2>&1 || systemctl start docker ssh
else
  (service docker start || (nohup dockerd >/var/log/dockerd.log 2>&1 &)) >/dev/null 2>&1
  mkdir -p /run/sshd; pkill -x sshd 2>/dev/null || true; /usr/sbin/sshd -o Port=22
fi
for i in $(seq 1 30); do docker info >/dev/null 2>&1 && break; [ "$i" = 30 ] && { echo "dockerd did not start"; exit 1; }; sleep 1; done
ss -ltn | grep -q ':22 ' || { echo "nothing listens on 22 in the VM"; exit 1; }
ufw allow 22/tcp >/dev/null
# Containers resolve through the VM's own resolver (WSL's DNS address), which is INPUT for ufw, as on the Mac VM.
for net in 172.16.0.0/12 192.168.0.0/16; do ufw allow from "$net" to any port 53 >/dev/null; done
ufw --force enable >/dev/null && ufw status | head -1
echo "VM resolver: $(awk '/^nameserver/ { print $2 }' /etc/resolv.conf | tr '\n' ' ')"
EOF

for i in $(seq 1 10); do
  ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o ConnectTimeout=10 -i "$KEY" "$U@127.0.0.1" 'sudo -n true' && break
  [ "$i" = 10 ] && { echo "::error::SSH to the WSL VM through 127.0.0.1:22 failed"; exit 1; }
  sleep 3
done
out=$(ssh -o BatchMode=yes -i "$KEY" "$U@127.0.0.1" 'true' 2>&1)
[ -z "$out" ] || { echo "::error::a bare SSH command still prints: $out"; exit 1; }
# What a node needs from its host, asked over the same login the app uses.
ssh -o BatchMode=yes -i "$KEY" "$U@127.0.0.1" 'set -e
  [ "$(uname -s)" = Linux ] && test -r /proc/self/status && command -v sha256sum >/dev/null
  d="$HOME/.snm-ssh-self-probe"; mkdir -p "$d"; echo in > "$d/in"
  sudo -n docker run --rm --cap-add NET_ADMIN --device /dev/net/tun -v "$d:/data" alpine:3 \
    sh -c "test \"\$(cat /data/in)\" = in && echo out > /data/out && test -c /dev/net/tun && ip link add wg0 type wireguard && nslookup api.devnet.solana.com >/dev/null"
  test "$(cat "$d/out")" = out
  sudo -n rm -rf "$d"
  echo "$(uname -sr), docker $(sudo -n docker version --format "{{.Server.Version}}") over SSH: bind mount, tun, wireguard, DNS behind ufw OK"'
echo "SSH to $U@127.0.0.1 (WSL2 Linux VM) with passwordless sudo and Docker works"
{
  echo "SNM_LIVE_SSH_USER=$U"
  echo "SNM_LIVE_SSH_KEY=$KEY"
} >> "$GITHUB_ENV"

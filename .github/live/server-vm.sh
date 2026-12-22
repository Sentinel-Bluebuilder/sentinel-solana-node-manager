#!/usr/bin/env bash
# B1 (memory/TEST-LIST.md): a fresh server of a given Linux distribution, as a KVM virtual machine on this runner, booted
# from the distribution's own cloud image with cloud-init. The app reaches it as any server: SSH to 127.0.0.1:2222 with a
# key made for this job, a user with passwordless sudo, nothing else installed (the app installs Docker itself).
# Node ports 22000-22009 (TCP and UDP; below the temporary outgoing ports 32768-60999) are forwarded from the runner to the VM.
#   server-vm.sh <distro> [snm|sudopw|root]   the login the app gets (B6); default snm, sudo without a password
#                           distro: ubuntu-20.04 ubuntu-22.04 ubuntu-24.04 debian-11 debian-12 fedora alma-9 rocky-9
#                                   opensuse-leap arch alpine
# Exports SNM_VM_SSH_USER, SNM_VM_SSH_KEY, SNM_VM_SSH_PORT, SNM_VM_DISTRO to $GITHUB_ENV.
set -euo pipefail
DISTRO="${1:?distro}"
LOGIN="${2:-snm}"
case "$LOGIN" in snm|sudopw|root) ;; *) echo "::error::unknown login $LOGIN (snm, sudopw, root)"; exit 1 ;; esac
DIR="$RUNNER_TEMP/vm"
mkdir -p "$DIR"
# Run again on a runner that has a VM: that VM is destroyed and a fresh one boots at the same address, with new SSH host
# keys (B7: a server rebuilt at the same address). The downloaded image is kept.
if [ -f "$DIR/qemu.pid" ]; then
  sudo kill "$(cat "$DIR/qemu.pid")" 2>/dev/null || kill "$(cat "$DIR/qemu.pid")" 2>/dev/null || true
  for _ in $(seq 1 20); do [ -e "/proc/$(cat "$DIR/qemu.pid")" ] || break; sleep 1; done
  rm -f "$DIR/qemu.pid" "$DIR/disk.qcow2" "$DIR/seed.iso" "$DIR/console.log"
  echo "previous VM destroyed; booting a fresh one at the same address"
fi

# ─── Image ───
# The newest file in a directory listing that matches a pattern (versions move; a fixed name would go stale).
newest() {
  local url="$1" pat="$2" name
  # grep finding nothing would end the script here (pipefail + set -e), before the message below.
  name=$(curl -fsSL --retry 3 "$url" | { grep -oE "$pat" || true; } | sort -V | uniq | tail -1)
  # stderr: this runs inside $(...), where a message on stdout is swallowed (lane 10 alpine, run 50905035629, died silently).
  [ -n "$name" ] || { echo "::error::no image matching $pat at $url" >&2; exit 1; }
  echo "$url$name"
}
case "$DISTRO" in
  ubuntu-20.04) IMG=https://cloud-images.ubuntu.com/focal/current/focal-server-cloudimg-amd64.img ;;
  ubuntu-22.04) IMG=https://cloud-images.ubuntu.com/jammy/current/jammy-server-cloudimg-amd64.img ;;
  ubuntu-24.04) IMG=https://cloud-images.ubuntu.com/noble/current/noble-server-cloudimg-amd64.img ;;
  debian-11) IMG=https://cloud.debian.org/images/cloud/bullseye/latest/debian-11-genericcloud-amd64.qcow2 ;;
  debian-12) IMG=https://cloud.debian.org/images/cloud/bookworm/latest/debian-12-genericcloud-amd64.qcow2 ;;
  fedora)
    REL=$(curl -fsSL --retry 3 https://download.fedoraproject.org/pub/fedora/linux/releases/ | grep -oE 'href="[0-9]+/"' | grep -oE '[0-9]+' | sort -n | tail -1)
    IMG=$(newest "https://download.fedoraproject.org/pub/fedora/linux/releases/$REL/Cloud/x86_64/images/" 'Fedora-Cloud-Base-Generic-[0-9.-]+\.x86_64\.qcow2') ;;
  alma-9) IMG=https://repo.almalinux.org/almalinux/9/cloud/x86_64/images/AlmaLinux-9-GenericCloud-latest.x86_64.qcow2 ;;
  rocky-9) IMG=https://dl.rockylinux.org/pub/rocky/9/images/x86_64/Rocky-9-GenericCloud-Base.latest.x86_64.qcow2 ;;
  opensuse-leap)
    IMG=$(newest https://download.opensuse.org/repositories/Cloud:/Images:/Leap_15.6/images/ 'openSUSE-Leap-15\.6\.x86_64-NoCloud\.qcow2') ;;
  arch) IMG=https://geo.mirror.pkgbuild.com/images/latest/Arch-Linux-x86_64-cloudimg.qcow2 ;;
  alpine)
    REL=$(curl -fsSL --retry 3 https://dl-cdn.alpinelinux.org/alpine/ | grep -oE 'v3\.[0-9]+' | sort -V | tail -1)
    IMG=$(newest "https://dl-cdn.alpinelinux.org/alpine/$REL/releases/cloud/" '(nocloud_)?alpine-[0-9.]+-x86_64-(bios-)?cloudinit-r[0-9]+\.qcow2') ;;
  *) echo "::error::unknown distro $DISTRO"; exit 1 ;;
esac
echo "image: $IMG"

sudo apt-get update -q
sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -q qemu-system-x86 qemu-utils cloud-image-utils
# The runner's /dev/kvm belongs to the kvm group, which the runner user is not in.
echo 'KERNEL=="kvm", GROUP="kvm", MODE="0666", OPTIONS+="static_node=kvm"' | sudo tee /etc/udev/rules.d/99-kvm.rules >/dev/null
sudo udevadm control --reload-rules && sudo udevadm trigger --name-match=kvm
# trigger is asynchronous: lanes 0 and 3 of run 50905035629 tested before the rule applied. Wait, then set it directly.
sudo udevadm settle --timeout=30 || echo "udevadm settle timed out; setting /dev/kvm mode directly"
[ -c /dev/kvm ] || { echo "::error::no /dev/kvm on this runner"; exit 1; }
test -w /dev/kvm || sudo chmod 0666 /dev/kvm
test -w /dev/kvm || { echo "::error::no usable /dev/kvm on this runner ($(ls -l /dev/kvm))"; exit 1; }

[ -s "$DIR/base.img" ] || curl -fsSL --retry 3 -o "$DIR/base.img" "$IMG"
qemu-img create -q -f qcow2 -F "$(qemu-img info --output=json "$DIR/base.img" | python3 -c 'import json,sys; print(json.load(sys.stdin)["format"])')" \
  -b "$DIR/base.img" "$DIR/disk.qcow2" 24G

# ─── cloud-init ───
KEY="$RUNNER_TEMP/id_vm"
rm -f "$KEY" "$KEY.pub"
ssh-keygen -q -t ed25519 -N '' -C snm-vm -f "$KEY"
# snm: sudo without a password. sudopw (B6): sudo asks for a password nobody here knows, so the app must refuse.
# root (B6): the app logs in as root and runs its commands directly; snm stays for this script's own checks.
# Alpine ships without sudo (doas); a real Alpine server that the app is pointed at has it installed by its owner.
python3 - "$DIR/user-data" "$KEY.pub" "$DISTRO" "$LOGIN" "$(openssl rand -hex 16)" <<'PY'
import json, sys
out, pub, distro, login, pw = sys.argv[1:6]
key = open(pub).read().strip()
snm = {'name': 'snm', 'lock_passwd': True, 'ssh_authorized_keys': [key],
       'sudo': 'ALL=(ALL) ALL' if login == 'sudopw' else 'ALL=(ALL) NOPASSWD:ALL'}
cfg = {'hostname': f'snm-{distro}', 'users': [snm], 'ssh_pwauth': False}
if distro == 'alpine':
    cfg['packages'] = ['sudo']
    # Alpine's OpenSSH runs without PAM and refuses a key login to a locked account ('!' in shadow, which
    # lock_passwd writes): smoke run 50914198609 booted and never let snm in. '*' = no password, not locked.
    snm['lock_passwd'] = False
    snm['passwd'] = '*'
if login == 'sudopw':
    cfg['chpasswd'] = {'expire': False, 'users': [{'name': 'snm', 'password': pw, 'type': 'text'}]}
if login == 'root':
    cfg['disable_root'] = False
    cfg['write_files'] = [{'path': '/root/.ssh/authorized_keys', 'permissions': '0600', 'content': key + '\n'}]
    cfg['runcmd'] = ["sed -i 's/^#*PermitRootLogin.*/PermitRootLogin prohibit-password/' /etc/ssh/sshd_config",
                     'systemctl restart ssh || systemctl restart sshd || rc-service sshd restart']
# JSON is YAML: no quoting traps.
open(out, 'w').write('#cloud-config\n' + json.dumps(cfg, indent=1) + '\n')
PY
# A new instance id each boot: cloud-init then makes new SSH host keys.
echo "instance-id: snm-$DISTRO-$$-$(date +%s)" > "$DIR/meta-data"
cloud-localds "$DIR/seed.iso" "$DIR/user-data" "$DIR/meta-data"

# ─── Boot ───
FWD="hostfwd=tcp:127.0.0.1:2222-:22"
for p in $(seq 22000 22009); do FWD="$FWD,hostfwd=tcp::$p-:$p,hostfwd=udp::$p-:$p"; done
# B8: VM_MEM / VM_CPUS / VM_DISK_BPS make a small, slow server (default 4 GB, 2 CPUs, no disk limit).
DISK="file=$DIR/disk.qcow2,if=virtio,format=qcow2"
[ -n "${VM_DISK_BPS:-}" ] && DISK="$DISK,throttling.bps-total=$VM_DISK_BPS"
qemu-system-x86_64 -enable-kvm -cpu host -smp "${VM_CPUS:-2}" -m "${VM_MEM:-4096}" -display none \
  -drive "$DISK" -drive "file=$DIR/seed.iso,if=virtio,format=raw,readonly=on" \
  -netdev "user,id=n0,$FWD" -device virtio-net-pci,netdev=n0 \
  -serial "file:$DIR/console.log" -monitor none -daemonize -pidfile "$DIR/qemu.pid"

SSH=(ssh -o BatchMode=yes -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o ConnectTimeout=5 -p 2222 -i "$KEY" snm@127.0.0.1)
# sudopw cannot sudo without the password, by design: a plain login proves it is up.
READY='sudo -n true'; [ "$LOGIN" = sudopw ] && READY='true'
for i in $(seq 1 90); do
  "${SSH[@]}" "$READY" 2>/dev/null && break
  [ "$i" = 90 ] && { echo "::error::$DISTRO VM gave no SSH login ($READY) in 7.5 min"; tail -40 "$DIR/console.log"; exit 1; }
  sleep 5
done
# Let cloud-init finish (package installs, first-boot units) so the app does not race it.
"${SSH[@]}" 'command -v cloud-init >/dev/null && cloud-init status --wait >/dev/null 2>&1; true'
# B9: VM_SETUP runs once as the VM's user before the app sees it (a held update lock, Docker installed but stopped).
if [ -n "${VM_SETUP:-}" ]; then
  echo "server setup: $VM_SETUP"
  "${SSH[@]}" "$VM_SETUP" || { echo "::error::server setup failed: $VM_SETUP"; exit 1; }
fi
echo "$DISTRO VM up: $("${SSH[@]}" '. /etc/os-release; echo "$PRETTY_NAME, kernel $(uname -r)"')"
{
  echo "SNM_VM_SSH_USER=snm"
  echo "SNM_VM_SSH_KEY=$KEY"
  echo "SNM_VM_SSH_PORT=2222"
  echo "SNM_VM_DISTRO=$DISTRO"
} >> "$GITHUB_ENV"

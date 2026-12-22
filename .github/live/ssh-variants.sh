#!/usr/bin/env bash
# Journey 3 (SSH logins): a second sshd on this runner, port 2222, that takes passwords, plus the logins a user brings:
#   snmsudo  password, passwordless sudo (a non-root sudo user)
#   snmplain password, no sudo (must be refused for a new node)
#   the runner user with a key that has a passphrase
# Runs after ssh-self.sh (which made the plain key and started sshd on 22). Passwords and the passphrase are made for this
# job only and die with the runner. Exports JOURNEY_SSH_ALT_PORT, JOURNEY_SSH_PW, JOURNEY_SSH_PP_KEY, JOURNEY_SSH_PP.
set -euo pipefail
PORT=2222
PW="j3-$(openssl rand -hex 12)"
PP="pp-$(openssl rand -hex 12)"
PP_KEY="$RUNNER_TEMP/id_journey_pp"

for u in snmsudo snmplain; do
  id "$u" >/dev/null 2>&1 || sudo useradd -m -s /bin/bash "$u"
  echo "$u:$PW" | sudo chpasswd
done
echo 'snmsudo ALL=(ALL) NOPASSWD:ALL' | sudo tee /etc/sudoers.d/snmsudo >/dev/null
sudo chmod 440 /etc/sudoers.d/snmsudo
sudo rm -f /etc/sudoers.d/snmplain

ssh-keygen -q -t ed25519 -N "$PP" -C snm-journey-pp -f "$PP_KEY"
cat "$PP_KEY.pub" >> ~/.ssh/authorized_keys

CFG="$RUNNER_TEMP/sshd_journey_config"
cat > "$CFG" <<EOF
Port $PORT
ListenAddress 127.0.0.1
HostKey /etc/ssh/ssh_host_ed25519_key
HostKey /etc/ssh/ssh_host_rsa_key
HostKey /etc/ssh/ssh_host_ecdsa_key
PidFile $RUNNER_TEMP/sshd_journey.pid
UsePAM yes
PasswordAuthentication yes
KbdInteractiveAuthentication no
PubkeyAuthentication yes
PermitRootLogin no
EOF
sudo mkdir -p /run/sshd
sudo /usr/sbin/sshd -t -f "$CFG"
sudo /usr/sbin/sshd -f "$CFG"

for i in 1 2 3 4 5; do
  ssh -p "$PORT" -o BatchMode=yes -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR -o ConnectTimeout=10 \
    -i "$SNM_LIVE_SSH_KEY" "$(whoami)@127.0.0.1" true && break
  [ "$i" = 5 ] && { echo "::error::sshd on port $PORT does not take the runner key"; exit 1; }
  sleep 2
done
# Proves the password logins too, so a failure in the journey is the app's, not this set-up's.
command -v sshpass >/dev/null || { sudo apt-get update -q && sudo apt-get install -y -q sshpass; }
SSHPASS="$PW" sshpass -e ssh -p "$PORT" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR \
  -o PubkeyAuthentication=no snmsudo@127.0.0.1 'sudo -n true'
if SSHPASS="$PW" sshpass -e ssh -p "$PORT" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR \
  -o PubkeyAuthentication=no snmplain@127.0.0.1 'sudo -n true' 2>/dev/null; then
  echo "::error::snmplain must not have passwordless sudo"; exit 1
fi
echo "sshd on 127.0.0.1:$PORT: passwords for snmsudo (sudo) and snmplain (no sudo), passphrase key for $(whoami)"
{
  echo "JOURNEY_SSH_ALT_PORT=$PORT"
  echo "JOURNEY_SSH_PW=$PW"
  echo "JOURNEY_SSH_PP_KEY=$PP_KEY"
  echo "JOURNEY_SSH_PP=$PP"
} >> "$GITHUB_ENV"

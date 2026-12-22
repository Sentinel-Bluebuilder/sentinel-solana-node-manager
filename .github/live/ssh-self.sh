#!/usr/bin/env bash
# Lets this GitHub runner log in to itself over SSH with a key made for this job, as the app logs in to a server.
# The runner user already has passwordless sudo and Docker. Exports SNM_LIVE_SSH_USER / SNM_LIVE_SSH_KEY.
set -euo pipefail
KEY="$RUNNER_TEMP/id_live"
command -v sshd >/dev/null || { sudo apt-get update -q && sudo apt-get install -y -q openssh-server; }
ssh-keygen -q -t ed25519 -N '' -C snm-live -f "$KEY"
mkdir -p ~/.ssh
chmod 700 ~/.ssh
cat "$KEY.pub" >> ~/.ssh/authorized_keys
chmod 600 ~/.ssh/authorized_keys
# sshd refuses keys under a home folder others can write to.
chmod go-w ~
sudo systemctl start ssh 2>/dev/null || sudo systemctl start sshd
for i in 1 2 3 4 5; do
  ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o ConnectTimeout=10 -i "$KEY" "$(whoami)@127.0.0.1" 'sudo -n true' && break
  [ "$i" = 5 ] && { echo "::error::SSH to this runner failed"; exit 1; }
  sleep 3
done
echo "SSH to $(whoami)@127.0.0.1 with passwordless sudo works"
{
  echo "SNM_LIVE_SSH_USER=$(whoami)"
  echo "SNM_LIVE_SSH_KEY=$KEY"
} >> "$GITHUB_ENV"

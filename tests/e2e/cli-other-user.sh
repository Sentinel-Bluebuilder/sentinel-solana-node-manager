#!/usr/bin/env bash
# ─── L4 (memory/TEST-LIST.md): the CLI refuses a second OS user (Linux and macOS) ───
# Run while the app is up. Creates a throwaway local user and, as that user:
#   1. reads cli-endpoint.json (must fail: 0600),
#   2. lists the socket's folder (must fail: 0700),
#   3. connects to the socket and sends a read command (must fail: 0600 socket),
# then, as a positive control, the same connection from this user must answer.
# Exit 1 on any failure. Windows named pipes are not covered here.
set -u
fail=0
other=snmother$$
case "$(uname -s)" in
  Linux) root="${XDG_CONFIG_HOME:-$HOME/.config}"
    sudo useradd -m "$other" ;;
  Darwin) root="$HOME/Library/Application Support"
    sudo sysadminctl -addUser "$other" -password "$(openssl rand -hex 16)" >/dev/null 2>&1 ;;
  *) echo "L4: $(uname -s) not covered by this script"; exit 0 ;;
esac
id "$other" >/dev/null 2>&1 || { echo "FAIL could not create the second user"; exit 1; }
ep=$(ls "$root"/*/cli-endpoint.json 2>/dev/null | head -1)
[ -n "$ep" ] || { echo "FAIL no cli-endpoint.json under $root (is the app running?)"; exit 1; }
sock=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["endpoint"])' "$ep")
echo "endpoint file: $(stat -c '%a' "$ep" 2>/dev/null || stat -f '%Lp' "$ep"), socket: $(stat -c '%a' "$sock" 2>/dev/null || stat -f '%Lp' "$sock"), socket folder: $(stat -c '%a' "$(dirname "$sock")" 2>/dev/null || stat -f '%Lp' "$(dirname "$sock")")"

probe='import socket,sys
s=socket.socket(socket.AF_UNIX); s.settimeout(10); s.connect(sys.argv[1])
s.sendall(b"{\"type\":\"run\",\"id\":1,\"line\":\"help\"}\n"); print(s.recv(4096)[:200])'

if sudo -u "$other" cat "$ep" >/dev/null 2>&1; then echo "FAIL a second user read cli-endpoint.json"; fail=1; else echo "PASS a second user cannot read cli-endpoint.json"; fi
if sudo -u "$other" ls "$(dirname "$sock")" >/dev/null 2>&1; then echo "FAIL a second user listed the socket's folder"; fail=1; else echo "PASS a second user cannot list the socket's folder"; fi
if out=$(sudo -u "$other" python3 -c "$probe" "$sock" 2>&1); then echo "FAIL a second user connected to the CLI socket: $out"; fail=1; else echo "PASS a second user cannot connect: $(printf '%s' "$out" | tail -1 | cut -c1-120)"; fi
# Positive control: this user connects (any answer, even a refusal of the probe line, proves the socket is reachable).
if python3 -c "$probe" "$sock" >/dev/null 2>&1; then echo "PASS control: this user connects"; else echo "FAIL control: this user cannot connect either (probe broken?)"; fail=1; fi

case "$(uname -s)" in
  Linux) sudo userdel -r "$other" >/dev/null 2>&1 || echo "note: user $other left behind" ;;
  Darwin) sudo sysadminctl -deleteUser "$other" >/dev/null 2>&1 || echo "note: user $other left behind" ;;
esac
[ "$fail" = 0 ] && echo "L4: the CLI refuses a second OS user" || echo "L4: FAILED"
exit $fail

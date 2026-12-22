#!/bin/bash
# Detach a mounted dmg. Right after a copy, macOS (Spotlight, fseventsd) can still hold the volume and
# `hdiutil detach` exits 16 "Resource busy" (install-update run 50948891508, v0.3.3 mac leg). Retry, then force.
# Usage: detach-dmg.sh <mountpoint>
set -u
M="$1"
for i in 1 2 3 4 5 6; do
  hdiutil detach -quiet "$M" && exit 0
  echo "detach $M busy (try $i), retrying"
  sleep 5
done
hdiutil detach -force "$M"

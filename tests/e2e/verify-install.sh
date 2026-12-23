#!/usr/bin/env bash
# Installs the package in new/ the way a person would, then runs verify-install.mjs on it.
#   bash tests/e2e/verify-install.sh <standards expected> [older version in old/]
set -euo pipefail
N=$1; FROM=${2:-}; NAME="Sentinel Node Manager Solana"; F=$(ls new/*); J=tests/e2e/verify-install.mjs
kept=(); [ -n "$FROM" ] && kept=(--kept)
case "$F" in
  *setup.exe)
    P="$LOCALAPPDATA/Programs/sentinel-node-manager-solana"
    install() { "$1" /S; sleep 10; taskkill /F /T /IM "$NAME.exe" || echo "it was not running"; test -e "$P/$NAME.exe"; }
    if [ -n "$FROM" ]; then install old/*.exe; node $J --app "$P/$NAME.exe" --out out/old --seed; fi
    install "$F"
    node $J --app "$P/$NAME.exe" --root "$P" --out out --standards "$N" ${kept[@]+"${kept[@]}"} ;;
  *portable.exe) node $J --app "$(cygpath -m "$PWD/$F")" --out out --standards "$N" ;;
  *.dmg | *.zip)
    APP="/Applications/$NAME.app"
    install() {
      rm -rf "$APP"
      if [ "${1##*.}" = zip ]; then ditto -xk "$1" /Applications; return; fi
      hdiutil attach -quiet -nobrowse -mountpoint "$RUNNER_TEMP/dmg" "$1"
      ditto "$RUNNER_TEMP/dmg/$NAME.app" "$APP"
      hdiutil detach -quiet "$RUNNER_TEMP/dmg" || { sleep 5; hdiutil detach -force "$RUNNER_TEMP/dmg"; }
    }
    if [ -n "$FROM" ]; then install old/*; node $J --app "$APP/Contents/MacOS/$NAME" --out out/old --seed; fi
    install "$F"
    node $J --app "$APP/Contents/MacOS/$NAME" --root "$APP/Contents" --out out --standards "$N" ${kept[@]+"${kept[@]}"} ;;
  *)
    cat > run-linux.sh <<'SH'
    set -euo pipefail
    eval "$(printf 'ci' | gnome-keyring-daemon --daemonize --unlock --components=secrets)" || echo "no keyring"
    args=(); [ "$(id -u)" = 0 ] && args=(--app-arg --no-sandbox)
    installed() { ls -d /opt/*/sentinel-node-manager-solana | head -1; }
    case "$F" in
      *.AppImage) chmod +x "$F"; xvfb-run -a node $J --app "$PWD/$F" --app-arg --no-sandbox --out out --standards "$N"; exit ;;
      *.deb)
        if [ -n "$FROM" ]; then sudo apt-get install -y -q ./old/*.deb; xvfb-run -a node $J --app "$(installed)" --out out/old --seed; fi
        sudo apt-get install -y -q "./$F" ;;
      *.rpm) dnf install -y -q "./$F" ;;
    esac
    EXE=$(installed)
    xvfb-run -a node $J --app "$EXE" --root "$(dirname "$EXE")" --out out --standards "$N" ${args[@]+"${args[@]}"} ${FROM:+--kept}
SH
    export N F J FROM
    dbus-run-session -- bash run-linux.sh ;;
esac

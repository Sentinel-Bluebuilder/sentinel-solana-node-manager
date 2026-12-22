#!/bin/bash
# Freeze the project source and build it into rig/app. The project folder is only read.
set -e
P="${SNM_PROJECT:?set SNM_PROJECT}"
R="$(cd "$(dirname "$0")" && (pwd -W 2>/dev/null || pwd))"
cd "$P"
H=$(cat $(find src bin docker -type f | sort) | (sha256sum 2>/dev/null || shasum -a 256) | cut -c1-12)
./node_modules/.bin/electron-vite build --outDir "$R/out-new" > "$R/build.log" 2>&1 || { tail -20 "$R/build.log"; exit 1; }
mkdir -p "$R/app"
rm -rf "$R/app/out"; mv "$R/out-new" "$R/app/out"
for d in bin docker build; do rm -rf "$R/app/$d"; cp -r "$d" "$R/app/$d"; done
cp package.json "$R/app/"
if [ ! -e "$R/app/node_modules" ]; then
  if command -v cygpath > /dev/null; then cmd //c mklink //J "$(cygpath -w "$R/app/node_modules")" "$(cygpath -w "$PWD/node_modules")" > /dev/null; else ln -s "$PWD/node_modules" "$R/app/node_modules"; fi
fi
echo "$H" > "$R/source.txt"; echo "built source $H"

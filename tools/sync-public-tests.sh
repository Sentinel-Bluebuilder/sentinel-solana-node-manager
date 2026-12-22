#!/usr/bin/env bash
# Copy the private repo's HEAD into the PUBLIC test copy Sentinel-Bluebuilder/snm-solana-live-checks (free Actions
# minutes), without memory/, evidence/, CLAUDE.md or the builder notification. The test copy is overwritten on every
# sync: never develop there. Needs the bot's gh login (gh auth login as Sentinel-Bluebuilder, shown as
# Sentinel-Autonomybuilder) or GH_TOKEN with write access to the test copy.
#   bash tools/sync-public-tests.sh [<work dir>]
set -euo pipefail
SRC=$(git -C "$(dirname "$0")/.." rev-parse --show-toplevel)
PUB=${1:-${RUNNER_TEMP:-${TMPDIR:-/tmp}}/snm-live-checks}
# Owner 12-22: GitHub disabled Actions on Sentinel-Bluebuilder; the runs moved to safelife4200-ship-it. SNM_TEST_REPO overrides.
REPO=${SNM_TEST_REPO:-safelife4200-ship-it/snm-solana-live-checks}
T=${GH_TOKEN:-$(gh auth token --user "${REPO%%/*}" 2>/dev/null || gh auth token --user Sentinel-Autonomybuilder)}
URL="https://x-access-token:$T@github.com/$REPO.git"
if [ ! -d "$PUB/.git" ]; then
  git clone -q "$URL" "$PUB" 2>&1 | sed "s/$T/***/g"
fi
SHA=$(git -C "$SRC" rev-parse --short HEAD)
cd "$PUB"
git pull -q --ff-only "$URL" main 2>&1 | sed "s/$T/***/g"
git ls-files -z | grep -zv '^LIVE-CHECKS.md$' | xargs -0 rm -f
# --force-local (C:\ paths on Windows Git Bash) is GNU tar only; macOS bsdtar refuses it.
FL=; tar --version 2>/dev/null | grep -q GNU && FL=--force-local
git -C "$SRC" archive --format=tar HEAD | tar $FL -x -C "$PUB" --exclude='memory' --exclude='evidence'
rm -f CLAUDE.md .github/workflows/notify-builder-sync.yml
git add -A
git -c user.name=Sentinel-Bluebuilder -c user.email=Sentinel-Bluebuilder@users.noreply.github.com \
  commit -q -m "Test copy of sentinel-node-manager-solana $SHA" || echo "nothing new"
git push -q "$URL" HEAD:main 2>&1 | sed "s/$T/***/g"
git log --oneline -1

#!/usr/bin/env bash
# Scans every finished job log of this run for a wallet key file (64 numbers in brackets) and for the RPC URL's
# key part. Exit 1 on any hit. Used by lanes.yml and proved by leak-scan-control.yml (a planted fake key must fail).
# A skipped job never ran and has no log: it is not counted as unread. A cancelled one may have run: it is scanned.
# Env: GH_TOKEN, GITHUB_REPOSITORY, GITHUB_RUN_ID, DEVNET_RPC_URL (optional), LEAK_SKIP_JOB (optional job name).
set -euo pipefail
dir=$(mktemp -d)
n=0
missing=0
for id in $(gh api "repos/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID/jobs?per_page=100" \
  --jq ".jobs[] | select(.status==\"completed\" and .conclusion!=\"skipped\" and .name!=\"${LEAK_SKIP_JOB:-}\") | .id"); do
  # curl, not gh api: gh refuses a response with terminal colour codes, which every job log has (control run 12-20).
  if curl -fsSL -H "Authorization: Bearer $GH_TOKEN" -H "Accept: application/vnd.github+json" \
    "https://api.github.com/repos/$GITHUB_REPOSITORY/actions/jobs/$id/logs" -o "$dir/$id.txt" && [ -s "$dir/$id.txt" ]; then
    n=$((n + 1))
  else
    echo "::error::the log of job $id could not be read"; rm -f "$dir/$id.txt"; missing=1
  fi
done
# A log not read is a log not scanned: fail, never report clean on what was not seen.
if [ "$n" -eq 0 ] || [ "$missing" -ne 0 ]; then echo "::error::job logs read: $n, unread: $missing: the scan proves nothing"; exit 2; fi
bad=0
if grep -lE '\[ *([0-9]{1,3} *, *){63}[0-9]{1,3} *\]' "$dir"/*.txt; then echo "::error::a key file appears in a log"; bad=1; fi
key=$(node -e "try { const u = new URL(process.env.DEVNET_RPC_URL || ''); console.log((u.search.split('=')[1] || u.pathname.replace(/\//g, '')).slice(0, 24)) } catch (e) { console.log('') }")
if [ -n "$key" ] && grep -lF "$key" "$dir"/*.txt; then echo "::error::the RPC key appears in a log"; bad=1; fi
echo "scanned $n job logs, problems: $bad"
exit $bad

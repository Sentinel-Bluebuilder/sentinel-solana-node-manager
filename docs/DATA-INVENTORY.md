# Data inventory: every object the app keeps, who writes it, who reads it, how long it stays

Plan step 2b, data efficiency pass 3. It lists every database table and every module-level Map/Set/array in
`src/main`. For each: what writes it and how often, what reads it and how far back, and the trim rule (or why there
is none). `tests/unit/data-inventory.test.ts` fails when code adds a table or a module-level Map/Set/array that is
not named here.

Growth is quoted for one busy node. Live rates come from the measure lanes (`userDataBytes`, 30 s series); sizes
after 6 months come from `tests/unit/db-growth.test.ts`.

## Database tables (`metrics.sqlite`, one file)

| Table | Writer, rate | Reader, how far back | Kept | Why |
|-------|--------------|----------------------|------|-----|
| `node_samples` | node check, 1 row/node/min (5 min away) | charts, at most 30 days; `lastRevenue` fallback | **32 days** + each node's last revenue row (36c35d7), trimmed node by node through the primary key | before: never trimmed, ~50-60 MB/node/year nobody read; a second index on the same columns was dropped (83 of 327 MB at 6 months × 20 nodes) |
| `earn_slots` | each reading's increase, per node per quarter hour, only when something changed | Earnings, any range (all time) | for ever | the earnings ledger: the chain keeps only the present amount |
| `earn_days`, `earn_dayhours` | rebuilt from `earn_slots` (first run, time-zone change), then kept in step | long ranges | for ever | totals of the ledger, so long ranges do not read every quarter hour |
| `earn_state` | per node, each reading (one row per node, replaced) | the next reading | while the node exists in the ledger | one row per node |
| `earn_nodes` | per node, name/country/server | Earnings | for ever (kept after removal) | totals must not drop when a node is removed |
| `earn_payouts` | each withdrawal | Earnings, all time | for ever | money ledger |
| `earn_payments` | each payment collected (`payments.ts`) | Earnings, all time | for ever | money ledger |
| `earn_positions`, `earn_scan` | the payment scan's cursor per node | the next scan | one row per node | resume point, so history is read once |
| `earn_receipt_gaps` | a receipt not read yet | the retry | deleted when read | a work queue |
| `earn_stream_receipts`, `earn_direct_parts` | per paid session receipt | the P2P / subscription split | for ever | part of the money ledger |
| `earn_sorted`, `earn_sorted_days` | derived from slots and payments | Earnings by kind | for ever | derived totals |
| `earn_traffic_slots`, `earn_traffic_days` | per quarter hour with bytes served (`traffic-revenue.ts`); empty days deleted | revenue by traffic | for ever | derived from the ledger |
| `earn_meta` | flags (`samples_imported`, `days_zone`, ...) | start-up | a few rows | |
| `use_sessions` | one row per user session served | Usage, session list | for ever | the usage record; grows with sessions served (a node with 1,000 sessions a day: ~35 MB/year). Measured in db-growth |
| `use_users` | totals of each user per node, payment and protocol, kept by triggers on `use_sessions` | Usage, Users list over all of history | for ever | one row per user, node, payment and protocol (far fewer than sessions); WITHOUT ROWID. Users 'all' at a year of 100 nodes 4.5 s -> 1-2 ms; writes +1 MB/h at 20 nodes (db-growth, usage-user-totals) |
| `use_slots` | per node, quarter hour, payment type, protocol; all-zero rows deleted | Usage, any range | for ever | the usage record |
| `use_days`, `use_hours` | totals of `use_slots` | long ranges | for ever | totals, so long ranges do not read every quarter hour |
| `use_pending` | a session whose payment type is not known yet | its labelling | deleted when labelled, or **90 days after the session closed** | a work queue; before, a session never labelled kept its rows for ever |
| `use_leases` | each lease on a node | Usage, Earnings | for ever | the record of who paid |
| `use_state`, `use_meta` | one row per node / a few flags | the next reading | small | |
| `sub_leases` | each lease seen on a node | Subscriptions | for ever (kept after it ends) | the record |
| `sub_plans`, `sub_plan_nodes`, `sub_providers` | per provider, when asked | Subscriptions | replaced per provider | small |

**Measured at 6 months × 20 busy nodes** (`tests/unit/db-growth.test.ts`, 50 sessions/node/day):
- **File:** 244 MB (327 MB before the duplicate index was dropped). The largest parts are `node_samples` + its key
  (114 MB, 32 days), then `use_slots` (47 MB with index) and `use_sessions` (70 MB with its 5 indexes).
- **Open:** 27 ms to the first earnings read. `daysInStep` (whole-ledger sums) costs ~10 ms of it.
- **Each minute's statements** on growing tables find their rows by index (`EXPLAIN QUERY PLAN`, no `SCAN`).

## Writing to disk (`metrics.sqlite`)
WAL mode, `journal_size_limit` 4 MB (the WAL file was left at the size of the biggest write: 18 MB after the trims,
132 MB after a 6-month import). A status round's writes go in one batch, committed within 2 s and at the round's end
(`write-batch.ts`); outside a round each write commits alone. One hour of rounds for 20 nodes: 92 MB into the WAL,
unbatched; 17 MB in one batch a round (`db-growth.test.ts`). Free pages after the trims: 31 of 234 MB, reused by new
rows (no `auto_vacuum`, kept).

## In-memory Maps, Sets and arrays (`src/main`, module level)

**Bounded: keyed by node, job, command, server, port or wallet; or cleared when the work ends.**
- `account-cache.ts`: `kept`, `coming`, `changedAt` (cleared on wallet change and by age)
- `scheduler.ts`: `jobs`, `listeners`
- `rpc-gateway.ts`: `servers`, `landedListeners`
- `solana-client.ts`: `checks` (deleted when the check ends)
- `node-runtime.ts`: `keptConnections` (one SSH connection per server for status reads; closed after 150 s unused, when it drops, when a check is cut off, or when the login changes)
- `deploy.ts`: `jobs`, `starting`, `unfundedDeploys`, `lastProgress`
- `docker.ts`: `ctlBuilds`, `ctlFailures`, `diskScans` (WeakMap)
- `earnings.ts`: `lastSlots`, `firstSeen`, `removedNow`, `states`, `knownMeta`
- `usage.ts`: `noPaging`, `unread`, `statements` (WeakMap)
- `payments.ts`: `tries`, `retriedGaps`, `queued`
- `node-manager.ts`:
  - `sshKeyring`, `startedAt`, `noCredsLogged`, `waitReconnectLogged`, `chainHosts`;
  - `waitingOnChain`, `deploying`, `verifiedDeployments`, `gasTurns`, `onlyChange`;
  - `removalsInFlight`, `redeemFailingSince`, `pollFailures`, `silentRounds` (deleted when the server answers), `hostCleanupLogged`;
  - `trafficReadings` (WeakMap), `previousTraffic`, `verdictBusy`, `removingOn`.
- `node-network.ts`: `readings`
- `node-records.ts`: `kept`, `unreadable`
- `node-keys.ts`: `reserved`, `recovering` (WeakMap)
- `host-liveness.ts`: `hostsDown`
- `relay-state.ts`: `paths`, `downNodes`
- `network-check.ts`: `outsideByPort`, `DETAIL_PARTS` (a fixed set of 3 names)
- `geoip.ts`: `cache` (this machine and deploy hosts), `networks` (the operator's own servers)
- `github-verify.ts`: `tagged`
- `cli-server.ts`: `watcherSockets`
- `cli-registry.ts`: `paceTokens`
- `cli-probe.ts`: `layoutCache`
- `ipc.ts`: `RATE_BUCKETS` (a fixed set of keys)
- `atomic-file.ts`: `turns`
- `live-stats.ts`: `subscribers`
- `app-password.ts`: `signOutListeners`
- `open-simulation.ts`: `loadedAt` (WeakMap)
- `adopt.ts`: `discovering`, `node-manager.ts`: `helperRuntimes`, `subscriptions.ts`: `made` (WeakSets: freed with what they hold)

**Constant (built once, never grows):**
- `chain-read.ts`: `PAID_EVENTS`, `OPEN_EVENTS`
- `deploy.ts`: `TERMINAL_PHASES`
- `image-source.ts`: `SKIP_DIRS`
- `open-simulation.ts`: `sampleEvents`
- `profile-check.ts`: `DENIED`
- `redact-phrase.ts`: `WORDS`
- `settings.ts`: `ALLOWED_SETTINGS_KEYS`
- `simulation-queue.ts`: `SAMPLE_READS_FIRST`, `SAMPLE_READS_SHARED`
- `window-guard.ts`: `WHILE_LOCKED`

**Checked 2026-12-22:** none is keyed by something unbounded (accounts of the whole program, signatures, outside
IPs) without being cleared. `payments.ts` `retriedGaps` holds, per node, the signatures of receipts retried. It
grows only with gaps, which are rare, and resets on restart.

## `store.json` (one file, rewritten whole on each save, fsync, plus `store.json.bak` when its signature changes)

| Field | Writer | Kept | Size |
|-------|--------|------|------|
| `nodes` | deploy, start/stop, changes, the node check (status, balances, revenue) | while the node exists | ~1 KB/node |
| `events` | every action and status change (`events.ts`) | newest **5,000** (`MAX_EVENTS`) | ~300 B each: ~1.5 MB when full |
| `nodeBackups` | deploy, key recovery | while the node exists | encrypted key, ~0.5 KB/node |
| `nodeWallets`, `verifiedNodeWallets`, `retiredNodeOwners` | deploy, removal | kept after removal on purpose (ownership; host cleanup proof) | one address per node ever |
| `testChannels`, `testChannelRefunds`, `testChannelRefund*` | "Test node" | until swept | small |
| `watchedNodes`, `discoveredNodes`, `fundingScan` | Watch / Find my nodes | until removed / per wallet | `fundingScan.fundings`: one row per funding tx of the wallet |
| `staleLocalContainers` | removal while Docker is down | until deleted | small |
| `sshVault` | remembered logins | until forgotten | small |
| `nodeKeyNext` | node keys | per wallet, one number | tiny |
| `logs` | nothing writes it any more (moved on adopt, deleted on removal) | legacy | empty |

- **Fixed (62b1518):** a node check where nothing changed saved the whole store twice per node every 10 minutes
  (read-at times of an unchanged balance and revenue), and each save made the window reload the node list. Now
  those times stay in memory until the next real save; a removal still saves at once.
- **Kept, and why:** the file is indented (19% of a full file, 1.78 against 1.45 MB): it is read by people when
  helping with support. Events in the file: whether to move them to the database depends on the save rate left
  after the fix (eff5 `storeWritesByCaller`).

## Caches (how old a value may be when used, and what renews it)

| Cache | Holds | Age when used | Renewed by | Bound |
|-------|-------|---------------|------------|-------|
| `account-cache.ts` `kept` | chain accounts, with slot and time read | 0 (read now) unless the caller passes `maxAgeMs`; each such caller is listed in `cache-freshness.test.ts` | any read; a transaction marks its accounts changed (`changedAt`) and the next read goes to the chain | 20,000 accounts (`KEEP_MAX`) |
| Node check (`chainAgeMs`) | node account, balances, unbonding | half the node pace (30 s at 60 s) while shown; the hidden pace minus 5 s when away | the node job | per node |
| Screens and CLI (`viewAgeMs`) | the same values for anyone who looks | 1.25 x the job pace + 5 s | the same reads | per node |
| `chain-read.ts` program settings | fee rate, listing time | 1 h | expiry | one |
| `node-manager.ts` `paramsCache` | program settings read with `dvpnctl` | 10 min | expiry | one |
| `chain-read.ts` providers | a subscription provider | 10 min | expiry | per provider |
| Chain clock offset | seconds between this computer and the chain | 10 min | expiry | one |
| `solana-client.ts` `healthAll` | how each RPC server answers | 0 unless asked (Settings page at its pace) | the `rpc` job | one per server list |
| `geoip.ts` `cache` | country of this computer and of each server | while the app runs | restart | this computer + the operator's servers |
| `cli-probe.ts` `layoutCache` | the CLI layout of a node image | while the app runs | a new image | per image |
| `host-liveness.ts` `hostsDown` | a server found not answering | 60 s | expiry, or an answer | per server |
| `github-verify.ts` `tagged` | a verified image source tag | while the app runs | restart | per tag |

Money decisions (payment size, top-up, token account, withdrawal, removal) read fresh: `cache-freshness.test.ts`.

## IPC payloads (measured: Mac lanes 8/9, run 50885717713, 2 local nodes, `app-count.cjs`)
Limit: 50 KB a call, 1 MB a minute a channel. Calls the window makes (after the cold start, per call):

| Channel | KB a call | Calls | Why this size, and verdict |
|---|---|---|---|
| `cli:commands` | 46.5 | 1 a start | The whole command list with help, read once by the warm-up. Kept. |
| `verify:status` | 28.4 | 1 a start | The last GitHub check with its file list, read once by the warm-up. Kept. |
| `nodes:status` | 26.1 | when a node page opens | One status with 60 log lines for the page that shows them. Kept. |
| `network:nodes` | 19.9 (2 nodes) | when the home page opens | **Fixed:** every account in full (~150 KB at 1,100 nodes) → the listed nodes with their country, owner and address on the wallet's own only, plus the account count (< 50 KB at 1,100; `network-view.test.tsx`). The CLI answers the full list. |
| `events:list` | 12.7 | 1 a start + the Activity page | Up to 5,000 events. Kept. |
| `nodes:list` | 2.8 | 13 a run | Kept. |
| everything else | < 6 | | Kept. |

Pushes from the main process (whole run of lane 8, 2 h):

| Channel | Pushes | KB each | Verdict |
|---|---|---|---|
| `nodes:live-status` | 257 | 24.3 | **Fixed (ab77e30):** each carried 60 log lines of its node, in every round, hidden or not; now only for the node page that is open (6.2 MB a run before; after: eff6). |
| `system:live-stats` | 7,116 | 0.18 | **Fixed (c362bb2):** one a second also while nobody was there (1,497 in 25 min away). The System page with Live on is its only reader. |
| `cli:stream` | 171 | 1.35 | CLI output while a command runs. Kept. |
| `deploy:progress`, `wallet:changed`, `nodes:changed`, `events:changed` | < 100 each | < 0.4 | Kept. |

CLI commands answer the same services as these channels; their sizes are those of the matching call.

## Copies of a node's database (`node-records.ts`)
Images before 0.3.10 list sessions without their payment basis, user and protocol. For those, the app copies the
node's `data.db` and `data.db-wal` (gzip + base64 over Docker exec or SSH, refused over 128 MB) into a temp folder,
reads the sessions and deletes it. Paced by both a 1/50 time share and **64 MB an hour per node** (pass 3: a quick
copy repeated for every new session, 520 MB an hour for an 8 MB database). Kept in memory: `kept` (per node, the
sessions read), `unreadable` (per node, a day). Images from 0.3.10 report everything: no copy.

## Still to fill
- **Caches, live:** the oldest age each screen shows, from the `fresh` phase of eff5.

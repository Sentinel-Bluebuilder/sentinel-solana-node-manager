# Efficiency coverage: everything the app does, every state, what is measured

The complete list for the data-efficiency check (plan 2026-12-22). It is built from the code: every timer, job and
kind of outside access in `src/`, not from memory. Rebuild it when code adds a timer, a job or a new outside service:

```bash
grep -rn "setInterval(" src/main --include=*.ts            # main timers
grep -rn "registerJob(" src/main --include=*.ts            # scheduler jobs (paces in src/shared/poll.ts)
grep -rln "every(\|setInterval" src/renderer/src           # renderer timers
grep -rhoE "https://[a-zA-Z0-9.-]+" src/main | sort -u     # outside hosts
grep -rln "child_process\|execFile\|spawn(" src/main       # programs started
grep -rln "from 'ssh2'" src/main                           # SSH
```

Status: **M** = measured live (run id in `docs/RPC-REPORT.md`), **A** = being added to the instruments or lanes,
**S** = simulated or approximated only (stated in the report), **X** = checked in code, nothing runs here.

## 1. Everything that runs by itself

| # | What | Where | Pace | Runs when | Status |
|---|------|-------|------|-----------|--------|
| 1 | Scheduler tick (drives 2-9) | `scheduler.ts` | 1 s, no outside call | always | M (timers) |
| 2 | Wallet balances | job `wallet` | 60 s, 300 s away/hidden | wallet set | M |
| 3 | Node status (chain + Docker/SSH) | job `nodes` | 60 s, 300 s away/hidden | nodes exist | M local, A SSH |
| 4 | Leases | job `leases` (page) | 60 s | its page shown | M |
| 5 | Payment scan | job `scan` (page) | 600 s | its page shown | M |
| 6 | Program-wide node list | job `network` (page) | 300 s | Overview globe / Network page | M |
| 7 | Lease ends | job `settle` (page) | 600 s | its page shown | M |
| 8 | RPC health | job `rpc` (page) | 60 s | its page shown | M |
| 9 | Away pace for 2-3 | job `hidden` | 300 s | hidden or idle | M |
| 10 | Usage save (node session lists) | `background.ts` | 60 s | nodes exist | M (Docker, SQL) |
| 11 | Test escrow auto sweep | `index.ts` | 5 min, reads store; chain only when due | wallet set | M |
| 12 | Settings backup | `store.ts` | 5 min, only when changed | always | M (store writes) |
| 13 | Past withdrawals | `past-withdrawals.ts` | 10 min | wallet set | M |
| 14 | Outside reachability re-check | `network-check.ts` | 10 min | after a check | A (HTTP by host) |
| 15 | Transaction confirm | `solana-client.ts` | status 2 s, height 10 s, resend 5 s | only while sending | M |
| 16 | specs:v1 publish retry | `index.ts` | on start, then on failure | a publish failed | M |
| 17 | Live system stats | `live-stats.ts` | 1 s | System page shown, live on, window visible | M (fixed a747f53) |
| 18 | Docker page refresh | `ManageDocker.tsx` | 5 s | that page shown | A (page phase) |
| 19 | Report data | `report-data.ts` | 60 s | a report screen shown | A (page phase) |
| 20 | Renderer `every()` users | 21 files (grep above) | per file | their screen shown | M for Overview/Nodes/Network, A rest |
| 21 | Update check | `updater.ts` | no timer | only when asked | X |
| 22 | Crash reporting, telemetry | none | none | never | X |

## 2. Every outside thing it talks to

| What | Where | Status |
|------|-------|--------|
| Solana RPC (calls, credits, bytes, caller) | `rpc-gateway.ts` | M |
| Docker API (calls by path, caller) | `docker.ts`, `node-runtime.ts` | M |
| SSH (sessions, commands, bytes, caller) | `ssh.ts`, `node-runtime.ts`, `node-specs.ts`, `relay.ts`, `server-reach.ts` | A |
| Programs started (docker CLI, network tools, image build, privileged setup) | `ipc.ts`, `docker.ts`, `image-source.ts`, `local-privileged.ts`, `network-check.ts`, `node-runtime.ts`, `open-simulation.ts` | A |
| Public IP and country (ipwho.is, checkip) | `geoip.ts`, cached per process | M (HTTP by host) |
| Speed test (speed.cloudflare.com) | `node-test.ts`, only in a node test | M |
| Globalping | `outside-check.ts`, only in an outside check | M |
| GitHub API, sigstore | update check and Verify page, only when opened | A (page phase) |
| Window's own network requests | renderer | A (CDP per phase) |
| CLI server answering other programs | `cli-server` | A (polling phase) |

## 3. Every resource

| Resource | Status |
|----------|--------|
| RPC calls, credits, response bytes, by method and caller | M |
| Docker calls by path and caller | M |
| SSH sessions and commands by caller | M (eff5 lanes 4/5: a new connection + 2 login probes each round; fixed 1127d4a, one kept connection per server) |
| Other HTTP by host | M |
| Window network requests | A |
| Programs started, by caller | A |
| Timer firings by caller | M |
| Database commits by writer; settings-file writes by writer | M (eff5 lane 5 away: 3.4/min = recordUsage, the payments upsert that changes nothing unless an address moves, recordSample; kept: grouping saves at most 2 small WAL flushes a minute) |
| Screen calls (IPC) and their bytes; pushed updates and their bytes | M (per channel in `DATA-INVENTORY.md`; fixed ab77e30 log tail, c362bb2 live stats while away) |
| CPU: background process, window, GPU; idle wake-ups | M |
| Memory of each app process | M |
| Node container CPU and memory | A |
| Disk growth: database + WAL | M; logs and backups A |

## 4. Every state

| # | State | Status | Lane / phase |
|---|-------|--------|--------------|
| 1 | First start, empty profile | M | measure `setup` |
| 2 | Cold start on an existing profile | M | `cold-start` |
| 3 | Wallet import | M | `setup` |
| 4 | Deploy local | M | `deploy` |
| 5 | Deploy over SSH | M | history lanes |
| 6 | Batch deploy over SSH | S | unit + CLI tests only |
| 7 | Each screen open 10 min: Overview, Network | M | `network-page` |
| 8 | Each screen open: Nodes, Node details, Earnings, Usage, Activity, System, Docker, Settings, Help, Verify | A | `screens` phase, 3 min each |
| 9 | Paid sessions (client paying, node serving) | M | `paid` |
| 10 | Withdraw | M | history, upgrade |
| 11 | Remove a node | M | `removal` |
| 12 | Away, window open | M | `away` |
| 13 | Window in the tray / minimised | M | `tray` |
| 14 | Sleep and wake | A | `suspend` (powerMonitor events) |
| 15 | Computer offline, then back | A | `offline` |
| 16 | RPC 429, 503, hang, recovery | M | fault phases |
| 17 | Second RPC server takes over | A | `failover` |
| 18 | Docker stopped, then back | A | `docker-down` |
| 19 | SSH host unreachable, then back | A | `ssh-down` |
| 20 | Remote (SSH) nodes in normal running | A | lane variant `ssh` |
| 21 | Upgrade and downgrade | M | upgrade lane |
| 22 | New computer reads the past | M | history lanes |
| 23 | Long run (4 h) | M | soak lanes |
| 24 | Long run | at the absolute end | one soak pair: 0 known bugs, then the owner's ok |
| 25 | 4 nodes live | A | variant `many` |
| 26 | 100 nodes | S | `data-load.yml` |
| 27 | A profile with months of data | A | `many` lane, seeded profile |
| 28 | Programs polling the CLI | A | `many` lane, `cli-poll` phase |
| 29 | Real provider rate-limit headers (Helius) | S | unit tests; devnet sends none |
| 30 | Linux | M | lanes 0-7 |
| 31 | Mac | A | lanes 8-9 (re-run 50885717713) |
| 32 | Windows | A | lane with proxy on 127.0.0.1 |
| 33 | Real users across the internet | S | test clients on the same runner |

## 5. Scale and performance (this session; correctness hunts belong to the bug-hunt session)

| # | Check | How | Status |
|---|-------|-----|--------|
| 1 | 1,100 nodes on the program (Network page, globe, node list) | `tools/report-simulation/seed.ts` + `network-e2e.mjs`: calls, bytes, screen time, memory | S. Fixed: the snapshot reads 71 of 337 bytes per account (53ca970, ~600 -> ~220 KB a read at 1,100). Open: the window gets every row (~165 KB per call at 1,100, over the 50 KB limit); it uses only counts per country and which are mine - step 4, with eff5's `ipcBytes` Fixed: the home page gets the listed nodes and a count, not every account (8c00401, ~150 KB -> under 50 KB a call at 1,100). |
| 2 | 50 of the operator's servers down at once | simulated SSH hosts refusing: retry pace, SSH sessions/min, no storm | S: `live-status.test.ts` - one try per server per round, no storm; fixed: while hidden, a server silent 3 rounds is tried at the hidden pace (be7b179) |
| 3 | Screen timings (each screen: first paint, data shown) | CDP per screen in the `screens` phase, 1024x640 and 1280x720 | M (eff5 lane 3: 12 of 13 screens under 0.3 s; Network hit the 10 s settle limit, the driver now records why (bb4b569), read in eff5b) |
| 4 | Memory and CPU over time per process | 30 s samples through every phase of the normal lanes (about 1 h each); growth per hour = leak check | M (per phase; eff5 lanes 0-5 and Windows: main process RSS after deploy stays in a 20 MB band (Linux 237-256 MB, Mac 229-240 MB, Windows 44-83 MB), no steady climb; screens leak check: listeners 365 -> 365 after 30 visits) |
| 5 | Idle RPC budget | a fixed number of calls per hour per node while away, failing the lane when exceeded | A |
| 6 | Starting node reads the chain each round (A2 fix 344bc56) | counted as its own caller in eff5 | M (inside the per-node read; RPC 0.6/min away in every eff5 lane, rc1 and main alike) |
| 7 | Long history: 6 months x 20 busy nodes, 182,000 sessions (lists, open, sizes) | `db-growth.test.ts`: every Usage list and sort timed; fixed the Users list (2a1d054) | S |
| 8 | Earnings with 1,000 nodes x 90 days | `earnings-scale.test.ts` | S |

## 6. How connections are used (A)

| Check | Why |
|-------|-----|
| Connections opened per host, and how often one is reused (keep-alive) | a new connection per RPC call costs a TLS handshake each time |
| DNS lookups per host | a lookup per call adds a round trip |
| TLS handshakes per host | same |
| Bytes up and down per host, all hosts | the total network cost, not only RPC |
| Open sockets, file handles and threads over time | growth = a leak |
| GPU memory | the window's cost on a laptop |

## 7. Data kept on disk (A)

| Check | How |
|-------|-----|
| Rows added per hour per node, per table (`metrics.sqlite`, wallet database) | live, sizes per phase |
| Each growing table has a prune rule (`earnings.ts`, `metrics.ts`, `payments.ts`, `subscriptions.ts`, `traffic-revenue.ts`, `node-manager.ts`) | **X**: `docs/DATA-INVENTORY.md` + `data-inventory.test.ts`; fixed: `node_samples` 32 days (36c35d7), `use_pending` 90 days after close (10909bf) |
| Size after a seeded 6 months | **S**: `db-growth.test.ts`, 20 busy nodes = 244 MB (327 before the duplicate `node_samples` index was dropped, 10909bf); open 27 ms |
| Every query on a timer uses an index (`EXPLAIN QUERY PLAN`, no full scan of a growing table) | **S**: `db-growth.test.ts`; fixed: the daily sample trim (10909bf) |
| WAL stays small; checkpoints off the main process | **S** + **M**: `checkpoint-thread.test.ts` (log 22.9 MB -> 4 MB over 16 rounds a minute apart), `db-growth.test.ts`; db-scale 51045711483 3 OS; the thread starts in the built app (Windows lane 51034802757) and in the packaged app (live-checks packaged-ssh2 51055092762). A checkpoint held the main process 450-860 ms on a Windows runner |
| `store.json` size and writes per hour; number of backups kept | live; fixed: quiet checks saved it twice per node per 10 min (62b1518); fields and caps in `docs/DATA-INVENTORY.md` |
| `userData` by file: database, WAL, store, backups, logs (capped at 5 files), crash dumps (local only) | live |
| Node container: log size (capped 20 MB x 3), disk, image download on an update | live |
| Node database copy (images before 0.3.10 leave session details out; `node-records.ts` copies the node's whole database, up to 128 MB) | **S**: `node-records.test.ts`; fixed: a quick copy repeated for every new session (8 MB database: 520 MB an hour) -> at most 64 MB an hour |
| WAL and free pages after the daily trims | **S**: `db-growth.test.ts`; fixed: the WAL file kept the size of the biggest write (18 MB, 132 MB after an import) -> 4 MB (`journal_size_limit`); free pages 13%, reused, kept |
| Bytes written to disk per hour, per state | **S**: `db-growth.test.ts`; fixed: each writer committed alone, 92 MB an hour for 20 nodes -> 17 MB with one batch a round (`write-batch.ts`). **M**: eff7 50975320786 (4 nodes, rc1 -> main): database commits a minute away 14.1 -> 1.0, collecting 14.0 -> 1.0. Live WAL bytes: the disk counters (03bd362) report in eff8 |
| Upgrade from rc1's schema on a 6-month database: migration time | **S**: `db-growth.test.ts`; the one change (drop of the second sample index) opens in 66 ms; its pages stay free in the file and are reused (no VACUUM: it would rewrite 234 MB) |
| Wallet databases (`wallet-db.ts`): handles, memory, reads and switches | **S**: `wallet-db-refill.test.ts`; one read-only view connection, swapped only with the main handle; fixed: its wallet node list was refilled on every read (1,000 inserts a read at 1,000 nodes) -> only when the nodes change |
| Planner statistics (`PRAGMA optimize`, sqlite.org advice for long-lived connections) | **S**: `db-growth.test.ts`; fixed: never run -> at open (`0x10002`), after the daily trim and at close; first run ~1.9 s once, then ~0 ms |
| The daily sample trim after days away | **S**: `db-growth.test.ts` + `metrics.test.ts`; fixed: one pause of 3.4 s for 9 days -> a day a pass, a minute apart, 200 ms budget, checkpoint in the thread. A year of data, longest pass: Windows x 20 1.3 s -> 33 ms, Mac x 100 710 -> 483 ms, Linux x 100 5.5 s -> 107 ms (db-scale 51045711483) |
| Statements prepared again each round | **S**: `db-growth.test.ts`; fixed: 16 a round of 3 nodes (sample insert, last revenue, slot and day totals, usage state) -> 0 (`sql-cache.ts`) |
| Readers that hold the WAL (checkpoint starvation, sqlite.org `wal.html`) | **X** + **S**: every `.iterate()` (exports, history, payments) is read to its end in one synchronous task, so no snapshot outlives it; `write-batch.test.ts` checks a truncating checkpoint completes after a view read, and a half-read iterator (control) blocks it |
| Superseded node images on a server (disk outside the database) | **S**: `action-faults.test.ts`; fixed: a node moved to the current image left the old one for good (one full image an update; only dangling images were pruned) -> removed after the move, never forced, so another node's image stays |
| Every screen, CLI read and export at 6 months (and 1 year x 20 / x 100 on Actions, `DB_DAYS`/`DB_NODES`) | **S**: `db-growth.test.ts` "every screen": 141 statements, 96 on growing tables explained; full reads only where listed with a reason (`SCAN_ALLOWED`); each read timed |
| Removing a node with its history | **S**: `metrics.test.ts` + `db-growth.test.ts`; fixed: one delete of 32 days of samples held the app 1,235 ms -> a day a pass, newest first (7 ms) |
| Memory of the database (`mmap_size`, `cache_size`) | **S**: `db-growth.test.ts`; fixed: the 256 MB memory map added ~140 MB to the app (757 vs 615 MB after every read at 6 months) and made no read faster -> off on both connections; the 32 MB page cache stays (2 MB made the users export 4x slower) |
| A full disk under the per-minute writers (cost side of faults) | **S**: `db-faults.test.ts`; rounds no slower (14 -> 20 ms), no retry loop, saving resumes when space is back; fixed: 298 warnings an hour (each a write to a log on the same full disk) -> one per 10 min with the count it stands for |
| Disk flushes (`synchronous`, FULL by default) | **S**: `db-faults.test.ts` (report, every CI OS); laptop (Windows): a round of 20 nodes 15-17 ms under FULL and NORMAL alike; Windows runner (CI 51009951644): FULL 34 ms (p90 126), NORMAL 16 ms (p90 32). With one commit a round, FULL costs one flush a minute. Recommended: keep FULL (money records); owner decides |
| The daily sample trim at 100 nodes | **S**: `db-scale.yml` (year x 100, 50984886217) + `db-growth.test.ts`; fixed: a day of every node a pass held the app 5.5 s at 100 nodes -> a pass stops after 200 ms and the next starts at the following node (20 nodes: 2,140 -> 262 ms) |
| Export memory | **S**: `db-growth.test.ts`; fixed: the Sessions export held all of history three times over (main 385 -> 2,694 MB at a year of 100 nodes) -> rows written to the file in 1 MB chunks as read (heap +53 MB for a 38 MB file, same bytes), next to the file and moved over it when whole |
| Users list over all history at a year of 100 nodes | **S**: `db-growth.test.ts` + `usage-user-totals.test.ts`; fixed: 4.5 s (grouped 1.8 M sessions per view) -> 1-2 ms from per-user totals kept by triggers (exact through 2,000 random changes; same list as from the sessions for every sort and filter); writes 16.7 -> 17.7 MB/h at 20 nodes |
| Screens that wait on a read (C1, stale-while-revalidate) | **M** + **S**: eff5b lane 3 screens: every screen ready in 62-305 ms but Network (9,973 ms on `network:status`: details commands re-run each visit after a minute); fixed: a visit answers from details read in the last 10 min and reads them again behind it, "check again" still waits (`network-details-kept.test.ts`). Money is never served from a kept value |
| Research: other apps' SQLite and cache practice | `docs/RESEARCH-DB-CACHE.md` (13 MB db + 16 MB cache sources) |
| The window's heaviest reads while a round writes, at 6 months | **X**: one process, one JS thread: a read waits at most for the one statement running; the wallet view reads on its own WAL connection (never blocked by a writer) and commits the round's batch first, so it sees every write |

## 8. Cache correctness and freshness (A; efficiency must never cost correctness)

| Check | How |
|-------|-----|
| Oldest age each screen shows for each cached value (account cache, node snapshot, balances, leases, history cursor), against its pace | live `fresh` phase |
| After a send, deploy, withdraw or removal the screen shows the new value within N s, through one refresh, not a storm | live `fresh` phase: the driver changes the chain, times the screen, counts the calls |
| Money decisions read with `maxAgeMs: 0` | **X**: `cache-freshness.test.ts`, the 10 aged reads listed with reasons, money paths fresh |
| History check: 0 moves missed | M (0 of 746, run 50865094959) |

## 9. The screen (A)

| Check | How |
|-------|-----|
| Each screen: first paint and time until its data shows, at 1024x640 and 1280x720 | CDP, `screens` phase |
| React commits per data update; DOM node count | CDP profiler |
| Navigation leak: every screen 30 times, then the window's memory and IPC listener count | `screens` phase |
| Large lists (Network, Nodes, Activity) with 1,100 nodes and 10,000 sessions: scroll, memory, only visible rows rendered | sim mode |
| A pushed update that changes nothing causes no render | pushes vs renders |

## 10. Startup and install (A)

| Check | How |
|-------|-----|
| Time to window, usable, first data; cold and warm | `cold-start` phase |
| Main-process module load time; renderer bundle size | build + CDP |
| Startup call burst | M (`cold-start`) |
| Installer and app size per OS; update download size | release builds |
| A second launch costs nothing (single-instance lock) | `cold-start` phase |

## 11. More app states (A)

Locked by the app password · no wallet · switching wallets (old reads stop, new start once) · poll intervals at min
and max (obeyed and clamped) · custom RPC · paid RPC with credit headers (S: devnet sends none) · quit with nodes
running · start at login, hidden · node restart · node image update · price change · HNS on (hnsd 210 MB first sync,
then 1 MB/h, measured in the container) · CLI only with the window closed · window reload (listeners registered
once) · language switch · clock jump.

## 12. Network conditions (A; `tc` on the Linux runner, outside the proxy)

500 ms latency (no early timeouts, no retry storm) · 5% packet loss · DNS failure for the RPC host · a server
answering in 20 s (under the deadline) · IPv6 only (S if the runner cannot). Proxy fault modes (429, drops after
send) belong to the bug-hunt session.

## 13. Node software and client (upstream)

Per paid session: the client's and the node's calls, bytes and credits (`docs/UPSTREAM-DVPND-RPC.md`, M; again in
eff5). Add: an idle node container over time. Upstream code: report, and change only by a PR to the bot's fork.

## 14. Platforms, noise and standards

Linux, Mac and Windows, each a full pair, rc1 against main · eff5 repeats eff4 full once for noise · each finding
checked against the public guidance from pass 1 (Solana RPC practice, Electron performance), cited in the report.
Scale extra: one operator with 20 local nodes in sim mode (live stays at 4).

## 15. Guards so it stays fixed (A; CI on every push, simulated)

Idle call budget per job · the list in section 1 (a new timer or job not in it fails) · startup burst · IPC payload
limits · no `new Connection` outside `solana-client.ts` · no `setInterval` outside the allowed files.

In CI now: `scheduler.test.ts` (call budgets, away paces), `renderer-timers.test.ts` (setInterval),
`efficiency-budget.test.ts` (Connection and RPC fetch only in the gateway, the 5 outside hosts, no self-re-arming
setTimeout), `cache-freshness.test.ts`, `db-growth.test.ts`, `data-inventory.test.ts`, `app-count-hook.test.ts`
(measuring never changes the app). Still to add: startup burst and IPC payload limits, from eff5's numbers.

## Who owns what (agreed 2026-12-22)

- **This session:** calls, timers, samplers, measuring, scale and performance.
- **Bug-hunt session:** correctness (kill/restart mid-action, failure messages, Docker-off reads, ports, money and
  chain limits, two actors at once, damaged data) and fault modes added to `proxy.mjs` without changing its counting.
- **UI session:** every visible change, including wording and translations. An efficiency fix that needs text or
  layout goes to it as a finding.

## Soaks (owner 2026-12-22: only at the absolute end)

No soak lanes while work is in progress: no time spent on them. One soak pair (base vs final candidate) runs once,
only when every fix is in, every other row above is measured, CI is green on 3 OS, the known-bug list is empty (this
session's and the bug-hunt session's), and the owner says ok. Until then growth per hour comes from the 30 s samples
in the normal lanes. The soaks dispatched before this rule (eff3 50851131819, eff4 50877733722) were cancelled.

## Done when

Every **A** above is **M**, every **S** is stated in `docs/RPC-REPORT.md` with why, and in each state every
caller of every resource has a pace from `src/shared/poll.ts` or a written reason.

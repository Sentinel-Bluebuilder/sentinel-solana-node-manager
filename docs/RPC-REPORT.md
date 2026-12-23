# Blockchain calls: before and after (2026-12-14)

How it works is in `SOLANA-MAPPING.md`, "RPC use". This page is the evidence.

## Calls, measured

Old and new code ran at the same time on two separate machines with their own internet address, against the public
devnet server (`tools/rpc-load`).

| Case | Old: calls, refused | New: calls, refused |
|---|---|---|
| 100 nodes, 15 min | 3,724, 74% | 591, 0 |
| 100 nodes with pages open, 10 min | 2,863, 97% | 426, 0 |
| 2 nodes with pages open, 12 min | 979, 43% | 476, 0 |
| 2 nodes, 45 min | 3,494, 45% | 1,670, 0 |

Most of the new calls are a one-time read of old payments (`getTransaction`). Without it:

| Nodes | Old, per minute | New, per minute | New, per month |
|---|---|---|---|
| 2 | 14.1 | 1.1 | about 50,000 |
| 100 | 307 (calculated: the server refused most) | 3.5 | about 150,000 |

Helius gives 1,000,000 credits a month free. The old code used about 600,000 with 2 nodes and 13 million with 100.

## Every setting

Changed by clicking and by `settings.set`, then checked again after a restart, on Linux with its own wallet and node.

| Setting | Proof |
|---|---|
| RPC endpoints | first one dead: calls, a node restart and a price change went through the second; key never shown, still works after a restart |
| Most calls per second | set to 3: 37 calls under load, never more than 3 in a second |
| Priority fee | 6,000 set: a node transaction cost 5,000 + 900 lamports on chain; 5,000 set: the wallet transaction carried 5,000 |
| Image source, source folder | a node deployed from the download; a wrong folder is refused. A build from source was not run |
| Docker socket | empty and right path connect, wrong path refused with the reason on the page |
| Keep running in the tray | window closed: app stays (on), app ends (off) |
| Stop nodes when the app quits | window closed and system quit, on and off: node stopped or running as chosen. The tray menu uses the same code and was not clicked |
| Background refresh, 8 paces | `poll.watch` on pace at the defaults, at 20 s and 30 s, and as a hidden window |
| Reset to defaults | changes the paces only |
| Values out of range | refused with the allowed range |
| Log out | the RPC key stays hidden on the page and in `settings.get` |

## One node's life on devnet

Deploy (14 calls, 0 refused), price change, paid test of 1 MB (10 calls, 0 refused), withdrawal, restart, removal,
and the 1 tDVPN bond back an hour later, with an unusable localhost address first in the list.
Balances and prices were read from the chain separately and matched.

## Bugs found by these tests, fixed

- A refused save showed a pop-up over "Save changes", so later saves did nothing. The reason is now on the page.
- The priority fee never reached the node's own transactions.
- `poll.set wallet=60 nodes=120`, as documented, was refused.
- `poll.watch --hidden` failed although the timers were right.
- An RPC address on this computer (`127.0.0.1`) was handed to nodes, which run in Docker and cannot reach it.
- With a chosen speed, a method the server had used up was asked again and again.

## Node software

The node's own calls, measured on devnet on 2026-12-14. Old and new software ran side by side on one machine, each behind
its own counter, with real outside users connecting to both. Released 2026-12-14 as node image 0.3.11; a node takes it at its next restart from the app.

| Case | Old | New |
|---|---|---|
| Setting up a node, app and node together | 48 calls, 3 refused | 31 calls, 0 refused |
| 25.6 min, one user paying by the hour, plus outside users | 130 | 25 |
| 21.6 min, no paying user, 3 logins by outside users | 72 | 15 |
| One 100 MB session paid by the GB | 4 | 1 |

How: one read of up to 100 accounts every 5 min while somebody pays and every 15 min otherwise replaces the separate timers.
A payment voucher is judged from the stored copy; before the node says no, it reads the chain once and judges again.
A transaction takes 5 calls instead of one status question after another.

What was tried on the running new node:

| Test | Result |
|---|---|
| RPC refuses everything for 2.5 min during paid sessions | sessions went on |
| User starts closing the payment channel in a session | the node was restarted a minute later, ended the session at once and collected the money. Without a restart it notices at its next read, at most 5 min later; the user must wait 2 h to take money out |
| Node restart | open payment channels, tickets and records kept |
| Old to new to old software on the same data | same database layout, nothing lost |
| Collect and withdraw | 0.248865 + 0.296711 tDVPN left the nodes, exactly that arrived in the wallet |
| User adds money during a session | old and new alike: the session still ends at the first amount, the added money stays in the channel |

Also in our fork: reading open channels in batches (`cf01424`) and the clock check that waits for a new block.

## App while nobody is there

After 5 minutes without any input the app uses its hidden-window pace, also on open pages. The first movement refreshes at once.
Measured: 2 calls in 10 min on Overview, 4 on Settings, 1 call within 4 s of the first movement.

How to do the same in another project: `RPC-EFFICIENCY-GUIDE.md`.

## Facts, checked at the source on 2026-12-14

| Fact | Source | Result |
|---|---|---|
| Public devnet limits per method | [Solana docs](https://solana.com/docs/references/clusters); the server's own headers | Docs say 40 per 10 s. The server says 10 for `getTransaction` and `getSignatureStatuses`, 50 for `getMultipleAccounts`, 150 for `getBalance`. We follow the server |
| Same limit seen by others | [x402-doctor #398](https://github.com/Fizzl13/x402-doctor/pull/398) | Confirmed |
| Helius: 1M free, 10M for $49, $5 per extra million, scan = 10 credits | [plans](https://www.helius.dev/docs/billing/plans), [credits](https://www.helius.dev/docs/billing/credits) | Confirmed |
| Error codes -32004, -32005, -32014, -32016, -32020 | [Agave source](https://github.com/anza-xyz/agave/blob/master/rpc-client-types/src/custom_error.rs) | Confirmed |
| 100 accounts per call | [Agave source](https://github.com/anza-xyz/agave/blob/master/rpc-client-types/src/request.rs) | Confirmed |
| Sign again only after the old one expired | [Solana, retrying transactions](https://solana.com/docs/core/transactions/retry) | Confirmed. The docs still say 79 s to expiry |
| Blocks every 200 ms now | [Solana, reduced slot times](https://solana.com/upgrades/reduced-slot-times) | Confirmed. Devnet makes 250 a minute, so 150 blocks take about 36 s |
| Priority fee: price per unit, or one total in the new format | [Solana fees](https://solana.com/docs/core/fees/fee-structure), [SIMD-0385](https://github.com/solana-foundation/solana-improvement-documents/blob/main/proposals/0385-transaction-v1.md) | Confirmed, and seen on chain |
| `@solana/web3.js` 1.99.0 | [npm](https://www.npmjs.com/package/@solana/web3.js), [advisory](https://github.com/advisories/GHSA-jcxm-7wvp-g6p5) | Not affected. The newest line is 3.x; moving is a separate job |
| Electron ends without `before-quit` when Windows shuts down | [Electron docs](https://www.electronjs.org/docs/latest/api/app#event-before-quit) | Confirmed. Nodes are then stopped by Docker, not by the app, and start again with Docker |
| Docker does not restart a container that was stopped by hand | [Docker docs](https://docs.docker.com/engine/containers/start-containers-automatically/) | Confirmed |
| Cloud prices | [machines](https://cloud.google.com/compute/all-pricing), [disks](https://cloud.google.com/compute/disks-image-pricing), [addresses](https://cloud.google.com/vpc/network-pricing) | e2-standard-8 $0.268 an hour, address in use $0.005 an hour, disk $0.04 to $0.10 per GB a month |

# Pass 2: caching and all data, with a real node (2026-12-21)

Pass 1 cut the app's own calls by about 92%. Pass 2 looked at every read, cache and timer again, including the
database and the services outside the chain, and measured the result with a real node and real paying users.

## How it was measured

- **Live lane** (`lanes.yml` with `driver: measure`, script `tests/e2e/campaign/measure-lane.mjs`). This is the real
  Electron app under Xvfb with one real WireGuard node in Docker and 6 real paid sessions on devnet.
  - Every RPC call of the app, the node and the test client goes through a counting proxy on the Docker bridge
    (`tools/rpc-load/proxy.mjs`). WebSocket messages are counted too.
  - The app's database statements, IPC and outside HTTP are counted from inside by `tools/rpc-load/app-count.cjs`,
    loaded with `electron -r`, so the old version is measured by the same code.
  - Old (v0.4.0-rc1) and new ran at the same time on separate runners. Funding, sweep back and the on-chain money
    check are those of the campaign lanes.
- **Simulated profile** (`data-load.yml`). Real devnet chain reads, but no node and no paying user. It covers 100 nodes
  and reading every page every minute.

## Live: one node, someone looking, paying users, then nobody there

Two pairs (runs 50789208274 and 50801093293). Both money checks found 0 problems. The node runs the same image on both
sides, and its numbers agree call for call, so the pairs are fair. Counts per phase, old -> new, second pair:

| Phase (minutes) | App RPC | Node RPC | Client RPC | App database statements | Screen IPC | Outside port checks |
|---|---|---|---|---|---|---|
| Deploy (0.8) | 17 -> 16 | 23 -> 22 | 1 -> 1 | - | - | 14 -> 14 |
| Looking, a page a minute (15) | 23 -> 25 | 1 -> 1 | 0 | 951 -> 939 | 100 -> 100 | 28 -> 28 |
| 6 paid sessions (3.4) | 47 -> 49 | 92 -> 92 | 159 -> 160 | 1,346 -> 1,413 | 151 -> 156 | 0 |
| Node serving, someone there (15) | 19 -> 18 | 3 -> 3 | 0 | 387 -> 363 | 24 -> 23 | 28 -> 28 |
| Nobody there (25) | 15 -> 15 | 5 -> 5 | 0 | **584 -> 444** | **37 -> 15** | **28 -> 0** |

- The app's RPC was already low with a fresh node: about 1 call a minute, 0.6 with nobody there.
- The paid sessions' own transactions (node and client) are the largest RPC cost, and they are needed.
- With nobody there, the new version makes 24% fewer database statements, 37% fewer commits (54 -> 34) and 59% fewer
  screen reads, and it stops asking the outside port-check service.

## Earlier withdrawals: every real devnet node key (history check)

`history-check.yml` (`tools/rpc-load/history-check.ts`) reads each node key's history with each reader version and
compares what each would file. It reads only: no wallet, no money. The first run (50847587120) covered all 86 node
keys of the 113 node accounts on devnet:

| | v0.4.0-rc1: the key's history | v0.4.0-rc3: its token account's history |
|---|---|---|
| Calls (signature pages + transactions) | 14,645 | 4,510 (69% fewer; 84% without the test wallet key) |
| A busy node key (3,000+ own transactions) | about 3,004 calls | 124 to 150 calls (96% fewer) |
| Withdrawals and payouts found | 516 | 744: the same 516, plus 228 older ones rc1 cut off at 3,000 |
| Moves missed against rc1 | - | **0** |

The check also found a flaw in rc3. On 10 small keys the token account is the long history: 271 transactions against
10, program credits the key takes no part in. There rc3 cost 1,096 calls more than rc1.
- **Fix on main (after rc3):** fetch only the transactions in both histories. A move is a withdrawal the key signs or
  tDVPN it sends, so it is always in both. Token account transactions older than the key's newest 3,000 are kept too.
- **Proof:** a test fails on rc3 (42 fetches against 2). The re-run compares all three readers on every key.
- **Second fix on main:** a key whose whole history is 10 transactions or fewer is read as it is (2 calls, not 3).

The last run (50865094959) compared all three readers on all 113 node keys on devnet. The check tool had counted
one call too many per key for both new readers (corrected in `history-check.ts`); the figures here are corrected:

| | rc1 | rc3 | main |
|---|---|---|---|
| Calls | 14,866 | 4,534 (-69.5%) | **3,580 (-75.9%)** |
| Keys that cost more than rc1 | - | 12 | **0** (55 small keys cost the same) |
| Withdrawals and payouts found | 518 | 746 | 746 |
| Missed against both others | - | 0 | **0** |

## Live: a node with a past, read on a new computer

Lane 3 of run 50851131819 (rc3):
- A node deployed over SSH earned through 15 paid sessions and was withdrawn three times.
- Then a new computer: an empty profile with the same wallet, the server reconnected (`nodes.adopt`).
- After 15 minutes its earnings ledger equalled the first computer's: earned 0.00294, paid 0.00294 tDVPN.
- That first read cost 2 signature pages, 1 token account list and 58 transaction reads. Most of the 58 are session
  credits on the token account; the fix above reads only the few the key signed.

## Live: two nodes, server faults, window in the tray

Lanes 0 (rc1) and 1 (rc3) of run 50851131819: two local nodes, 12 paid sessions, then the counting proxy answered the
app alone with errors. App RPC calls per phase, rc1 -> rc3:

| Phase (minutes) | App calls | What it shows |
|---|---|---|
| Server answers 429 (3) | 35 -> 32 | about 11 a minute while refused; both back off the same way |
| Server answers 503 (3) | 3 -> 3 | one a minute |
| Server hangs, answered 504 after 2 min (2) | 1 -> 1 | one call waits; nothing piles up |
| Server back (5) | first good answer after 5 s -> 19 s | both recover by themselves |
| Window closed to the tray (20) | 11 -> 11 | 0.55 a minute, two nodes |
| Nobody at the computer, window open (25) | 16 -> 15 | 0.6 a minute, two nodes |

The pair agrees within one or two calls: rc1 already paced the app's own RPC. The lanes failed only after measuring,
on two test-harness bugs (an rc1 checkout without the node-key saver; root-owned node files the profile archive could
not read), both fixed in `lanes.yml`.

## Simulated: 15 minutes, real devnet chain

| Case | RPC per minute, old -> new | Database statements per minute, old -> new |
|---|---|---|
| 2 nodes | 37.5 -> 37.6 | 132.7 -> 124.3 |
| 100 nodes | 37.6 -> 37.6 | 534.4 -> 523.9 |
| 2 nodes, every page read each minute | 39.2 -> 39.0 | 284.7 -> 260.9 |
| 2 nodes, nobody there | 36.9 -> 36.9 | 93.4 -> 67.7 |

93% of these calls were one job in both versions: reading a node key's whole history for withdrawals made before the
app knew the node (538 `getTransaction` in 15 minutes, held to the background rate). This run found it. It is fixed
below and comes after these numbers.

## Fixed (each with a test that fails on the old code)

| What | Effect |
|---|---|
| Earlier withdrawals are read from the key's DVPN token account, not from the key | On a real devnet address: 3,000+ transactions (the cap) -> 121, about 96% fewer `getTransaction`. A key over the cap no longer has its oldest withdrawals left out |
| Each history transaction is kept, keyed per node key | A later look fetches only what is missing (20 -> 1 call). A transaction one key paid another with no longer hides the sender's payout |
| A transaction the server no longer has is given up after 5 looks; one that was refused or timed out is always asked again | It used to re-read the whole history every 10 minutes forever (8 looks: 400 -> 54 calls, then none) |
| Page timers slow down when nobody is there (`lib/every.ts`) and read once on return | Hidden hour: 60 -> 12 reads per open report. A test fails on any new data timer |
| Screens wait while nobody is there instead of re-reading after every node read (`lib/node-read.ts`) | Overview usage reads with nobody there: 26 -> 6 in 25 minutes |
| A closed port is checked from outside once an hour while nobody is there, not every 10 minutes | Port-check service requests with nobody there: 28 -> 0 in 25 minutes |
| GitHub Verify sends `If-None-Match` | A 304 answer is not counted against GitHub's 60 calls an hour |

Checked and left as they are:
- `store.json` is kept in memory.
- Payment scans of removed nodes run once per start, only when amounts are unexplained.
- SQLite `synchronous` stays FULL. NORMAL measured no gain on Windows and can lose the last commits on power loss.
- Docker status reads (about 9 a minute for one node, a local socket) watch the running node and stay as they are.

# Pass 3: every resource, in every state (2026-12-22)

Pass 3 counted everything the app uses, by caller: RPC, Docker, SSH, programs started, timers, database commits,
settings-file writes, screen calls and pushes with their bytes, CPU and memory per process. It also checked every
table, in-memory map, cache and screen channel once (`docs/DATA-INVENTORY.md`, kept true by a test). The list of what
was covered and how is `docs/EFFICIENCY-COVERAGE.md`.

## Fixed (each with a test that fails on the old code)

| What | Found by | Effect |
|---|---|---|
| A background round read 60 container log lines of every node and pushed them with each status, also while hidden. Now only for the node page that is open (ab77e30) | Mac lanes 8/9 (50885717713) | Window pushes on Windows, old -> new (50924497865): 35.9 -> 1.0 KB a minute nobody there (-97%), 34.2 -> 1.3 with someone there (-96%) |
| The System page's 1 s readings went on while nobody was there (c362bb2) | Mac lane 8, away: 1,497 in 25 min | None while away; back within 2 s |
| A local status check inspected each container twice (f7a2e74) | Mac lane 8, away: 100 of 450 Docker calls | One inspect a node a round |
| A status check on a server opened a new SSH connection and ran 2 login probes every round (1127d4a) | eff5 lane 5: 25 connections in 25 min, 1 node | One kept connection per server, closed after 150 s unused |
| A node check that changed nothing saved the whole `store.json` (62b1518) | offline count | No write unless a value changed |
| The home page got every node account in full (8c00401) | scale check, 1,100 nodes | ~150 KB -> under 50 KB a call, same figures |
| The network snapshot read whole node accounts (53ca970) | scale check | 71 of 337 bytes an account (~600 -> ~220 KB a read at 1,100 nodes) |
| A server that did not answer was tried every round while the window was hidden (be7b179) | 50 servers down, simulated | After 3 silent rounds, at the hidden pace |
| A duplicate index on `node_samples`; the daily trim read the whole table; `use_pending` kept rows of never-labelled sessions for ever (10909bf) | data inventory | 327 -> 244 MB at 6 months x 20 busy nodes |
| The 24 h and 30 d Users lists read every session on record (2a1d054) | 6-month seed | 290 -> 3 ms and 300 -> 50 ms at 182,000 sessions |

Checked and left as they are:
- 3 database commits a minute per round (usage, the payments upsert that changes nothing unless an address moves, the
  per-minute sample). Grouping them would save at most 2 small WAL flushes a minute.
- 3 Docker or SSH commands a node a minute read the node's sessions: the screens and the usage ledger need them.
- `store.json` stays pretty-printed (19% of its size) for readability.

## Live, old -> new

The same lanes as Pass 2's, with a real node and 6 real paid sessions on devnet: eff5 (50899773657: rc1 against main
a28a1c3, before these fixes) and eff6 (50944020554: rc1 against main 73a61d7, with every fix). Both money checks: 0
problems, apart from two eff5 lanes whose node keys my test driver failed to save (bonds, explained). Per minute,
25 minutes with nobody there:

**Two nodes on this computer (variant full)**

| Resource | rc1 (eff6 lane 0) | main before (eff5 lane 1) | main with the fixes (eff6 lane 1) |
|---|---|---|---|
| App RPC calls | 0.8 | 0.6 | 0.7 |
| Docker calls | 17.3 | 18.0 | **13.4** |
| Pushes to the window | 60.9 KB | 52.5 KB | **1.9 KB** |
| Screen reads (IPC) | 2.7 KB | 2.0 KB | **0.3 KB** |
| Settings-file writes | 0.52 | 0.48 | **0.32** |
| Database commits | 7.0 | 6.4 | 6.2 |
| Main process CPU | 0.12 s | 0.10 s | **0.08 s** |

**One node on a server over SSH (variant ssh)**

| Resource | rc1 (eff6 lane 4) | main before (eff5 lane 5) | main with the fixes (eff6 lane 5) |
|---|---|---|---|
| App RPC calls | 0.6 | 0.6 | 0.6 |
| New SSH connections | 1 | 1 | **0** (one kept) |
| Login probes (`id`, `$HOME`) | 2 | 2 | **0** |
| Commands as root | 6 | 6 | **4** |
| Pushes to the window | 36.8 KB | 26.3 KB | **1.1 KB** |
| Screen reads (IPC) | 1.7 KB | 1.2 KB | **0.3 KB** |
| Settings-file writes | 0.52 | 0.52 | **0.36** |
| Database commits | 4.2 | 3.4 | 3.4 |
| Main process CPU | 0.12 s | 0.10 s | 0.10 s |

Someone at the window (15 min): pushes 59.9 -> 2.2 KB a minute (full) and 34.9 -> 1.3 (ssh). Windows (50924497865,
SSH, main with the log fix only): 35.9 -> 1.0 KB a minute away. The app's RPC was already at its pace and stays there:
the calls left are each job's pace from `poll.ts`. Memory stays in the same band (main process 236-256 MB on Linux).

**Four nodes, three on this computer and one over SSH (variant many, eff6m 50963246641: rc1 lane 6 against main
84cdc2e lane 7; money check 0 problems).** Away per minute: pushes 109.9 -> 3.8 KB, screen reads 8.2 -> 0.6 KB, Docker
calls 25.9 -> 21.0, settings-file writes 0.92 -> 0.36, CPU 0.20 -> 0.11 s, RPC 0.7 both. Someone at the window:
pushes 116.8 -> 3.8 KB a minute. Database commits 13.7 -> 12.6: this build is before the write batch below.

**States (eff5b 50942602110, rc1 lane 2 against main lane 3).** On main every phase passed: locked 5 min, failover
(the first server hung 5 min: 7 calls to it, 7 to the second), reload, CLI polling, suspend, slow network, HNS, Docker
stopped and started, wallet switch, cold start, removal. The intervals phase failed in the test driver (it asked for
1 s, which main refuses; fixed 2495193). rc1's CLI stopped answering after its locked phase and one node's bond was lost
there; the driver now saves each node key right after deploy (2495193).

## Pass 3, database

**A year of data, 3 OS (db-scale.yml, the CI copy).** On rc1-era code (50984886217) a year of 100 nodes
failed 3 of 10: Users 'all' 4.5 s, a trim pass 5.5 s (Linux) to 27 s (Mac), exports holding 2.7 GB. On main
(51045711483, b8123160) every job that finished passes 10/10. Longest catch-up trim pass, the main process held:

| | before the checkpoint thread | main |
|---|---|---|
| Windows, 20 nodes | 1.1-1.3 s | 33 ms |
| Mac, 20 nodes | 200-435 ms | 80 ms |
| Linux, 20 nodes | 58-71 ms | 15 ms |
| Mac, 100 nodes | 710 ms | 483 ms |
| Linux, 100 nodes | 136 ms | 107 ms |

The trim itself was cheap everywhere (15-56 ms); the checkpoint after it was the pause: 450-860 ms on a Windows runner,
130 ms Mac, 32-100 ms Linux (diagnostic 51026399828). Checkpoints now run in a worker thread with its own connection
(`checkpoint-thread.ts`); the main connection keeps a 64 MB backstop. Users 'all' 3-6 ms; a 379 MB sessions export
+0-34 MB of heap; 17.7 MB a node-year.

**Live on Mac and Windows (51033691758, 51034802757; 1 node; rc1 against public fe84522, before b8123160; money OK).**
Per minute, nobody at the computer: database commits 4.2-4.3 -> 1.0, window pushes 37 -> 1.1 KB, CPU 0.29 -> 0.24 s (Mac)
and 0.17 -> 0.13 s (Windows), Windows file write operations 175 -> 34 (-81%). Every phase passed on both; the checkpoint
thread started in the built app on Windows (no fallback warning).

**Final soak: 4 hours with nobody there (51076518245, Linux; rc1 277279b against public 5a6b927, every fix; money OK,
3 wallets, both lanes swept to 0; no secret in any log).** One node, 6 paid sessions, then 240 minutes without input,
then a restart on the same profile. Per minute over the 240 minutes, rc1 -> final:

| Resource | rc1 | final |
|---|---|---|
| App RPC calls (0 refused on both) | 0.5 (114 in 4 h) | 0.5 (123 in 4 h) |
| Docker calls | 9.2 | 7.1 (-23%) |
| Window pushes | 36.1 KB | 0.9 KB (-98%) |
| Screen reads (IPC) | 0.9 KB | 0.1 KB |
| Settings-file writes | 0.43 | 0.26 (-40%) |
| Database statements | 4.1 | 1.0 (-76%) |
| Main process CPU | 0.14 s | 0.11 s (-21%) |
| Main process memory, min 10 -> 240 | 247 -> 248 MB | 252 -> 256 MB |
| Write log on disk, largest | 4,023 KB | 4,003 KB (both at the 4 MB cap) |

Nothing grew over the 4 hours on either side: memory flat (all processes 866-917 MB), the write log at its cap, RPC
steady. After the restart: window pushes 50.7 -> 9.5 KB a minute, database statements 15.5 -> 5.2.

**Live, with real disk bytes (eff8 51008565820, Linux, rc1 against public 5696136; run in the CI copy;
money OK, every lane swept to 0).** Per minute, rc1 -> main:

| Pair, phase | DB commits | Window push KB | Disk KB written (`/proc/self/io`) | CPU s |
|---|---|---|---|---|
| full (2 nodes + faults), collect | 7.3 -> 1.0 | 59.5 -> 2.0 | 537 -> 382 (-29%) | 0.19 -> 0.13 |
| full, away | 7.2 -> 1.0 | 62.2 -> 1.8 | 832 -> 701 (-16%) | 0.19 -> 0.11 |
| full, window hidden | 7.3 -> 1.1 | 60.3 -> 7.7 | 702 -> 556 (-21%) | 0.17 -> 0.10 |
| ssh (1 node over SSH), away | 4.2 -> 1.0 | 36.8 -> 0.9 | 499 -> 422 (-15%) | 0.16 -> 0.09 |
| many (4 nodes), away | 13.6 -> 1.0 | 109.8 -> 3.7 | 802 -> 479 (-40%) | 0.21 -> 0.10 |

RPC per minute is the same on both sides (0.5-0.8 away). The write-ahead log peaks at 4 MB on both (its cap holds in
rc1 at this size; the year-scale tests are where it grew). Disk bytes include the app's own log file.

**Live: one write batch a status round (eff7 50975320786, many: 4 nodes, rc1 lane 6 against main lane 7, public
c922a3e).** Database commits a minute: collecting 14.0 -> 1.0, away 14.1 -> 1.0, looking 19.6 -> 2.9 (-93%). The same run
repeats eff6: window pushes away 114.1 -> 3.8 KB/min, CPU 0.20 -> 0.12 s/min, Docker 27.0 -> 21.0 calls/min, store
writes 0.84 -> 0.36/min; RPC 0.6/min on both. Lanes 0/1 (full) passed every phase and started every removal, then were
cancelled by GitHub ("owner invocation blocked") before their reports were uploaded. The lanes' "0 keys saved" was the
driver's own save running twice (fixed 37744d42); every key was on disk and every removal started.

Measured on the 6-month, 20-node database of `db-growth.test.ts`; each fix fails its test on the old code.

| Found | Before | After |
|---|---|---|
| Each writer of a round committed alone and rewrote the pages they share (804ae84) | 92 MB into the WAL an hour, 20 nodes | 17 MB (one batch a round, committed within 2 s) |
| The WAL file kept the size of its biggest write (804ae84) | 18 MB after the trims, 132 MB after an import | 4 MB (`journal_size_limit`) |
| A node database copy (images before 0.3.10) repeated for every new session when the copy was quick (eb4292f) | 520 MB an hour, 8 MB database | at most 64 MB an hour a node |
| The wallet view refilled its node list on every read (27ebac2) | 1,000 inserts a read at 1,000 nodes | only when the wallet's nodes change |

Kept: free pages after the trims (13%, reused by new rows; a VACUUM would rewrite the whole file); rc1's database opens
in main in 66 ms at 6 months.

Why 17 MB an hour when a round saves ~200 bytes a node: SQLite writes whole 4 KB pages. One round of 20 nodes writes 98
pages (WAL frames mapped to tables through `dbstat`): ~32 in the sample index (sorted by node, so each node's new row
is on its own page), ~44 for each node's 15-minute slot and day totals, the rest 1-4 each in the session tables. About
14 KB a node a minute, 0.9 MB an hour, all on the local disk. Writing the slot and day totals once a slot instead of
every minute would cut it ~3 times; **kept every minute (owner, 2026-12-22)**: the money figures on screen stay what is
saved, and a crash loses at most 2 s.

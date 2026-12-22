# How to use far fewer Solana RPC calls

What we changed in the Sentinel Node Manager (a desktop app) and in the node software it runs, why it works, and how to
do the same in another project. Written 2026-12-14. All measurements are from Solana devnet.

Status: the app and node changes are built and tested, but not released yet.

## Results

| Calls per minute | Before | After | Fewer |
|---|---|---|---|
| App, watching 2 nodes | 14.1 | 1.1 | 92% |
| One node, almost idle | 3.3 | 0.7 | 79% |
| One node, with a customer paying by the hour | 5.1 | 1.0 | 81% |
| App and 2 almost idle nodes together (added up) | 20.8 | 2.5 | 88% |

| Other cases | Before | After |
|---|---|---|
| App with 2 nodes on the public RPC: share of calls refused | 43 to 45% | 0 |
| App with 100 nodes, 15 min | 3,724 calls, 74% refused | 591 calls, 0 refused |
| App open, nobody at the computer, 10 min | not measured | 2 to 4 calls |
| Setting up a node | 48 calls, 3 refused | 31 calls, 0 refused |
| A 100 MB session paid by the GB | 4 calls | 1 call |

The app and the nodes were measured separately. The node tests were short (22 to 26 minutes) with a few outside users
connecting.

## The short version

1. **Count first.** You cannot fix what you cannot see.
2. **One door.** Every call goes through one module that limits, orders, retries and counts.
3. **Batch.** `getMultipleAccounts` reads up to 100 accounts in one call.
4. **Remember, with an age.** Each reader says how old an answer may be. Money decisions say 0.
5. **One timer table.** No timers of their own in screens or services.
6. **Slow down when nobody looks.** Catch up at the first mouse movement.
7. **Servers: say yes from memory, ask the chain before saying no.**
8. **Confirm transactions calmly.** Most libraries ask far too often.
9. **Prove it.** Run old and new side by side, then break things on purpose.

Biggest savings first: 3, 5 and 7. Step 2 is what stops the refused calls.

## Step 1: count the calls

Do this before changing anything. Otherwise you fix what looks bad instead of what costs the most.

- Put a small counting proxy between your program and the RPC server. It needs about 100 lines: pass on HTTP **and**
  WebSocket, and count calls per method, refused calls and the busiest second.
- Count credits as well as calls. At Helius, `getProgramAccounts` costs 10 credits and most other calls cost 1.
- Look for refusals inside successful answers. Some servers send "rate limited" as an error in an HTTP 200 reply.
- Then list every place in the code that calls the chain and tick them off one by one. Search for the method names,
  your SDK's `fetch…` helpers, command-line tools you start, and **every timer**.

What we found, and what you will probably find too:

| Waste | Example |
|---|---|
| One call per account | 3 calls in a row for each address, for every node, every minute |
| Several timers reading the same thing | wallet timer, node timer, page timer and a health check |
| Reading what never changes | the genesis hash every 30 seconds |
| Polling with nobody there | open pages kept refreshing all night |
| Retrying the server that just refused | refused calls count against the limit too |
| Asking about a transaction twice a second | 10 to 14 calls for one transaction |
| Reading history again from the start | old transactions never change |

## Step 2: one door for all calls

Create one module that owns the connections. Nothing else may open one. We put the limits inside the `fetch` function
given to `Connection`, so calls that web3.js makes by itself are limited and counted too.

**Limits.** A token bucket per server and one per method, set below what the server allows.

| Server | What we use |
|---|---|
| Public devnet | 6 calls a second, burst 12, plus a limit per method |
| Provider, free plan | 7 a second, burst 3; `getProgramAccounts` 2 a second; sending 1 a second |
| Any server | at most 8 calls at once; background work at most 5 |

The public server names its real limits in the answer headers (`x-ratelimit-method-limit`), and they differ from the
documentation. On 2026-12-14, per 10 seconds: 10 for `getTransaction`, `getProgramAccounts`, `getSignaturesForAddress` and
`getSignatureStatuses`; 20 for `sendTransaction`; 50 for `getMultipleAccounts` and `getAccountInfo`. Read the headers and
adjust while running. The limit is per internet address, so programs on the same connection share it.

**Three lanes.** Transactions first, then what a person clicked, then background work. A refresh must never delay a
payment. Background work that has waited 45 seconds is dropped, because the next round asks again anyway.

**When a server has a problem,** leave it alone for a while and use the next one for reads:

| Problem | Rest |
|---|---|
| Refused (429, -32029, -32429) | `Retry-After` if given, else about 2 s, at most 60 s; also halve the speed and recover slowly |
| The plan's credits are used up | 10 minutes |
| Down or timing out | 30 s, doubling to 5 minutes |
| Behind the network (-32004, -32005, -32014, -32016) | 3 s; it is not broken |

**Also:**
- Add ±15% randomness to every wait, so callers do not all come back at the same moment.
- Cancel a request that timed out. Only giving up on the answer leaves it running.
- Give each read one deadline that includes its retries.
- Let successful calls count as the health check instead of sending extra ones.
- Show only the host name in errors and logs. The full URL often contains the API key.

## Step 3: batch and remember

One function reads accounts for the whole program:

```ts
readAccounts(addresses, { maxAgeMs })
```

- If the stored copy is young enough, it answers from memory.
- If the same account is already being read, the caller joins that read.
- Otherwise it waits 40 ms, collects what others ask for, and sends one `getMultipleAccounts` per 100 accounts.
- It stores the **slot** with each answer. An older slot never replaces a newer one, so a slow server cannot turn back time.
- It remembers "this account does not exist" as well.
- After one of your own transactions, forget the accounts it changed.

The caller decides how old is acceptable:

| Use | Oldest answer allowed |
|---|---|
| Before moving money | 0: always read now |
| Refresh button | 2 s |
| Visible page | the refresh setting, 60 s here |
| Program settings | 1 hour |
| Finished transactions | forever, keep them on disk |

For history, save the last signature you saw and ask only for newer ones.

**Scans** (`getProgramAccounts`) are expensive. Scan rarely, here every 10 minutes, to find new accounts. Refresh the
ones you already know through the batch.

## Step 4: one table of timers

All background jobs live in one table with a default, a minimum and a maximum. The settings page, the command line and
the scheduler all read this table.

| Job | Default |
|---|---|
| Wallet balance | 60 s |
| Nodes | 60 s |
| Known leases | 60 s, only while the page is open |
| Whole network | 5 min, only while the page is open |
| Search for new leases | 10 min, only while the page is open |
| Everything, while away | 5 min at the fastest |

- One tick a second checks what is due. The tick itself makes no calls.
- Jobs due within 15 seconds of each other run together, so their reads fit in one batch.
- A job never overlaps itself, and ±10% randomness spreads the load.
- Going offline pauses everything. Coming back runs one catch-up round, not all the missed ones.
- Add a test that fails when somebody adds a timer or a connection somewhere else. Otherwise the waste grows back.

## Step 5: slow down when nobody is there

Hiding the window is not enough: people leave it open and walk away.

- Away means the window is hidden, or there was no mouse or keyboard input for 5 minutes.
- In Electron, use `powerMonitor.getSystemIdleTime()` **and** count input in your own window, because the first is not
  reliable on every Linux system.
- At the first movement, refresh at once. The user never sees old numbers.
- **Check the open pages too.** Our first version slowed the background jobs, while the open Settings page and a
  "waiting for money" list kept asking. That was 48 calls in 15 minutes. After the fix it was 2 in 10 minutes.
- **Check what reacts to events, not only timers.** A screen that reloads "after every node read" works like a timer
  set by the background job. While nobody is there, mark it out of date and read once on return.
- **Outside services count too.** A check that asks a public service again every 10 minutes kept running all night.
  While nobody is there, ask once an hour.

## Step 6: servers and daemons

This is for a program that checks every request against the chain, such as a node accepting payment vouchers.

**The rule: say yes from the stored copy. Before saying no, read the chain once and judge again.**

It is safe only if the value cannot secretly get worse. In our case the money in a payment channel only grows until the
channel closes, and closing takes 2 hours. So if a copy of a few minutes ago covers the payment, the chain covers it too.
Write this reasoning down for your own program. If the value can drop at any moment, do not use the rule.

- **One combined read:** program settings, own account, clock and all open positions together. Every 5 minutes with open
  positions, every 15 minutes without.
- **Tie the pace to the risk.** We never wait longer than one eighth of the closing time, and not less than a minute.
- **Limit the second look.** A refused request may cause one new read every 2 seconds at most. Otherwise somebody can
  make you flood your RPC by sending bad requests.
- **Share reads** between requests that arrive together.
- **Keep permission checks fresh** where access can be withdrawn at any time.
- **If a read fails,** keep serving from the copy and try again soon, but set a maximum age after which the copy is no longer trusted.

Answering a payment went from about 100 ms to about 2 ms in our test, because most answers no longer wait for the chain.

## Step 7: transactions

| | Common | Ours |
|---|---|---|
| Ask for the status | every 0.5 s | app every 2 s; node every 1 s, or 2 s with a WebSocket |
| Ask for the block height | every 0.5 to 1 s | app every 10 s; node after 2 s, then every 2 to 10 s |
| Send the same bytes again | rarely | app every 5 s, node every 2 s |
| Read the transaction log afterwards | always | only if something uses it |

A node transaction now takes about 5 calls instead of 10 to 14.

**Never pay twice:**
- Send the **same signed bytes** again. They have the same signature, so the chain accepts them only once.
- Sign a new transaction only after the old one has expired **and** one more status check did not find it.
- Stay on one server from blockhash to final status. Another server may not know the transaction yet.
- A transaction is valid for 150 blocks. On devnet that was about 36 seconds in December 2026. Use the block height, not a fixed time.

## Step 8: prove that nothing broke

Run the old and new versions **at the same time**, each behind its own counter, with the same use. Then break things:

| Test | What must happen |
|---|---|
| The RPC refuses everything for a few minutes | running sessions go on |
| The program restarts | stored records are still there |
| Old version, new version, old version on the same data | nothing is lost, the format still fits |
| A customer starts closing their channel | the money is collected before the deadline |
| Collect and withdraw | amounts match to the last digit, compared with a direct chain read |
| First server dead | calls move to the second |
| Away, then one mouse movement | slow pace, then a refresh at once |

Also write unit tests that **count**: "100 vouchers cause 1 read". They catch waste that ordinary tests let through.

## Read the smallest history that holds the answer

To find a key's token moves, list the signatures of its **token account**, not of the key. Our node keys sign every
session transaction, so the key's history was 3,000+ transactions against 121 for its token account. Keep each
finished transaction once, keyed by the address you read it for: the same transaction can mean different things for
two addresses.

## Measure with a real node

A simulated profile with no node and no paying user cannot show what a real one costs. Run the real app with a real
node and real paid sessions behind the counting proxy, in phases (looking, paying, serving, nobody there). Count each
source apart (app, node, client) and run the same tools on the old and the new version. The node is the control: when
its numbers agree on both sides, the pair is fair.

## The database on disk

Calls are one cost; what the app writes to its own SQLite file every minute is another. What we learned (data
efficiency pass 3, `docs/RPC-REPORT.md` "Pass 3, database", tests in `tests/unit/db-growth.test.ts`):

- **One transaction per status round, not one per writer.** Each writer committing alone wrote 92 MB an hour into the
  WAL for 20 nodes; one batch a round (`write-batch.ts`) writes 17 MB. Live with 4 nodes: commits 14 -> 1 a minute.
  SQLite writes whole 4 KB pages, so a few bytes changed in a page cost a page; group the changes.
- **Cap the WAL file** (`journal_size_limit`): without it the file keeps the size of the biggest write ever.
- **Seed the database at the size it reaches** (a year of 100 busy nodes: 1.8 M sessions, 1.77 GB) and time every
  screen, export and housekeeping job on it. At that size we found a 5.5 s daily trim, a 4.5 s Users list and an
  export holding 2.7 GB; none showed at 6 months.
- **Bound each pause of the main process by time, not by amount** (the trim stops after 200 ms and goes on later).
- **Keep totals that grow with history** (per-user totals by trigger) instead of grouping all rows per view. Make such
  tables WITHOUT ROWID: one b-tree a write, not two.
- **Stream exports** to the file as rows are read, in one synchronous pass so no read snapshot outlives it.
- **Keep statistics** (`PRAGMA optimize` at open, after big deletes, at close) and **keep prepared statements**.
- **Measure memory settings**: a 256 MB `mmap_size` added ~140 MB of memory and made nothing faster; the 32 MB page
  cache did pay.
- **Rate-limit failure logs**: a full disk failed every save each minute and wrote 298 warnings an hour to a log on the
  same disk.

## How we compare with known practice

| Practice | Source | Here |
|---|---|---|
| Join identical requests made at the same moment | Kit request coalescer; SWR `dedupingInterval` | Account reads joined within 40 ms, batches of 100 |
| Show the last answer, read again underneath | SWR / TanStack stale-while-revalidate | `kept-answers.ts`; every reader states how old an answer may be |
| No refresh while hidden; refresh on return | SWR `refreshWhenHidden: false`, `revalidateOnFocus` | Background jobs, page timers and event-driven screens; one read on return |
| Cache by finality | eRPC cache policy | Finished transactions kept for good; accounts by age and slot |
| Backoff with jitter, honour `Retry-After` | eRPC, Helius SDK | `rpc-gateway.ts` |
| Evict unused entries | TanStack `gcTime` | Account cache keeps 20,000, oldest out |
| Conditional requests | GitHub REST (`ETag`, 304 not counted) | GitHub Verify |
| WAL; durability before speed | better-sqlite3 docs; sqlite.org wal.html | WAL capped at 4 MB, one commit a round, no mmap (measured); `synchronous` FULL on purpose (costs one flush a minute) |
| Planner statistics on long-lived connections | sqlite.org pragma.html (`optimize`) | at open, after the daily trim, at close |

## Mistakes we made

- Our counting proxy did not pass on WebSockets at first, so programs failed for a reason that had nothing to do with them.
- A measurement ran on an old build because the new one had failed to compile. Check the build before you trust a number.
- We trusted the documented rate limits. The server's own headers were stricter.
- Our database tests ran at 6 months only; the year-scale run found three pauses of seconds. Test at the size it grows to.
- Waiting 20 seconds before the first block-height check made expired transactions slow to notice. We went back to 2 seconds.

## What you give up

- Numbers on screen can be up to a minute old, or 5 minutes while nobody is there. Anything that moves money still reads fresh.
- Our node may notice a closing channel up to 5 minutes later. That is fine only because closing takes 2 hours.
- Many nodes still add up. With 100 nodes, the nodes' own calls are almost all of the total: about 3 million a month by
  our estimate, down from about 28 million.

## Checklist for your project

- [ ] Calls counted per method, before any change
- [ ] Every call site and every timer listed and ticked off
- [ ] One module opens connections, and a test enforces it
- [ ] Limits per server and per method, with lanes for transactions, people and background
- [ ] Errors inside HTTP 200 answers recognised, `Retry-After` followed
- [ ] Accounts read in batches of up to 100
- [ ] Every read states how old the answer may be, and money reads say 0
- [ ] Older slots never replace newer ones
- [ ] All timers in one table, joined and never overlapping
- [ ] Slower when hidden **and** when nobody is at the computer, open pages included
- [ ] Servers say yes from the copy and check the chain before no, with the safety reason written down
- [ ] Same signed bytes sent again, never a new signature before expiry
- [ ] No API keys in errors or logs
- [ ] Old and new measured side by side, then tested with faults
- [ ] Measured once with a real node and real paying users, each source counted apart
- [ ] Event-driven reloads and outside services slow down when nobody is there too
- [ ] Histories read from the narrowest address (token account, not wallet)

## Sources

- Solana: [public RPC limits](https://solana.com/docs/references/clusters),
  [retrying transactions](https://solana.com/docs/core/transactions/retry),
  [shorter slot times](https://solana.com/upgrades/reduced-slot-times)
- Agave source: [error codes](https://github.com/anza-xyz/agave/blob/master/rpc-client-types/src/custom_error.rs),
  [100 accounts per call](https://github.com/anza-xyz/agave/blob/master/rpc-client-types/src/request.rs)
- Helius: [plans](https://www.helius.dev/docs/billing/plans), [credits per call](https://www.helius.dev/docs/billing/credits)
- Projects we learned from: [eRPC](https://github.com/erpc/erpc), [RPC Plane](https://github.com/rpcplane/rpc-plane),
  [solana-rpc-pool](https://github.com/blixvip/solana-rpc-pool),
  [solana-resilience-kit](https://github.com/eternaki/solana-resilience-kit), [Solana Kit](https://github.com/anza-xyz/kit)

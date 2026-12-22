# The node software's own RPC calls (dvpnd), for its maintainer

Measured, not estimated: devnet, live campaign run 50801093293 (eff2, lane 3). One node, one test client in Docker,
6 paid sessions of 1 MB in 3.3 min. The counting proxy (`tools/rpc-load/proxy.mjs`) saw each container apart.
Credits use Helius' published prices (`getProgramAccounts` = 10, the rest 1). Nothing below touches the app's own
calls, which are in `docs/RPC-REPORT.md`.

## Per paid session

| Who | Calls | Credits | What |
|---|---|---|---|
| test client (pays) | 27 | 45 | 2 transactions (6 calls each, below), 9 `getAccountInfo`, 2 `getProgramAccounts`, 2 `getTransaction`, 1 `getHealth`, 1 `getMultipleAccounts` |
| node | 15 | 15 | 2 transactions (6 calls each), 2 `getMultipleAccounts`, 1 `getAccountInfo` |
| the app (for comparison) | 8 | 8 | payment attribution: 1 history page + about 3 transactions, plus account reads |

Each transaction costs 6 calls: `getLatestBlockhash`, `getRecentPrioritizationFees`, `simulateTransaction`,
`sendTransaction`, then a WebSocket `signatureSubscribe` / `signatureUnsubscribe`.

## What could go, in order of credits saved

1. **The client's 2 `getProgramAccounts` per session (20 of its 45 credits).** A program-wide scan to start a
   session with a node it already knows. Reading the node's account (and the plan's, if any) by address costs 1.
   If it looks for its own open sessions, a `memcmp` on the owner plus `dataSlice` keeps the scan but shrinks the
   answer; a cache of the result for the run removes the repeat.
2. **Fees and blockhash per transaction (2 of 6 calls).** `getRecentPrioritizationFees` and `getLatestBlockhash` can
   be kept for a few seconds and shared by the transactions of one session (a blockhash is good for about 60 s).
3. **`simulateTransaction` before each send (1 of 6).** Its only use is the compute-unit limit; a fixed limit per
   instruction (with margin) skips it. Keep it only when a transaction failed for compute.
4. **The client's 9 `getAccountInfo` per session.** One `getMultipleAccounts` reads up to 100 accounts.

Done together, a paid session would cost about 12 calls instead of 42, and about 12 credits instead of 60.

## One field that would save a database copy

The node's session list (dvpnd's own answer, read by the app each status round) leaves out each session's `basis`
(how it is paid). To file a session's payment the app then copies the node's whole database out of its container
(`src/main/services/node-records.ts`): up to 128 MB a copy. It was 520 MB an hour on a busy node; data efficiency
pass 3 capped it at 64 MB an hour (eb4292f, `node-records.test.ts`). With `basis` in the session list the copy is not
needed at all. Ask: include `basis` (and the channel or lease it is paid from) in each session row of the list.

## Not ours to change

This app runs the node image as it is (`docker/dvpnd.Dockerfile`, upstream tree). A change goes upstream as a pull
request from the bot's fork (fleet rule: PRs only, nothing pushed upstream). The eff4 run (50877733722) repeats this
table with the new per-phase counters.

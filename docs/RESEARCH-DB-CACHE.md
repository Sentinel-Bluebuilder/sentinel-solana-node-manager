# Database and cache practice, read at the source (2026-12-22)

What other production code does with SQLite and with caches, compared with this app, and what we do about each.
Sources downloaded for this pass (kept outside the repo, `C:/Users/Connect/research/`): 13 MB on databases
(`snm-db`: VS Code storage, Signal Desktop `ts/sql`, Actual Budget `loot-core`, Joplin, WatermelonDB, Litestream,
SQLite source `wal.c`/`pager.c`/`where.c`/`analyze.c`, sqlite.org docs, Datasette and sqlite-utils docs) and 16 MB on
caching (`snm-cache`: node-lru-cache, DataLoader, http-cache-semantics, Apollo `InMemoryCache`, urql graphcache,
Expensify Onyx). The first pass's 198 MB (RPC clients, TanStack Query, SWR, better-sqlite3) is not repeated.

## Database

| Practice | Where it is | Here | Action |
|---|---|---|---|
| WAL journal | Signal `Server.node.ts` (`journal_mode = WAL`), VS Code `storage.ts`, sqlite.org `wal.html` | yes (`metrics.ts`) | none |
| Keep the WAL file small: checkpoint with TRUNCATE (Signal `WalCheckpoints.std.ts`: after commits, throttled to 30 s; 5 s after deletes) | Signal | `journal_size_limit` 4 MB since 804ae84 (SQLite cuts the file back after its own checkpoints) | kept; DB8 checks that no reader stops the checkpoint |
| "Checkpoint starvation": a reader that stays open keeps the WAL from resetting, it grows without bound | sqlite.org `wal.html` | the wallet view is a second, long-lived connection; exports read a lot | **DB8** test: a long export while rounds write, WAL under a limit |
| `PRAGMA optimize`: long-lived connections run `optimize=0x10002` when they open and `optimize` periodically ("perhaps once per day"); also before close | sqlite.org `pragma.html`; Signal runs it before close | **never run**: the planner has no statistics | **DB7**: at open, after the daily trim, before close |
| `synchronous`: FULL syncs the WAL at every commit; NORMAL only at checkpoints, consistent either way, may lose the last commits on a power cut | sqlite.org `pragma.html`, `wal.html`; Signal keeps FULL (messages); Actual sets NORMAL | not set = FULL | **DB3**: measure, then owner's choice |
| Many small queries are fine in SQLite (no round trip), N+1 is not the problem it is on a server | sqlite.org `np1queryprob.html` | per-node statements each minute | none: cost is pages written (pass 3), not statement count |
| Prepared statements kept, not prepared per call | better-sqlite3 docs; our `usage.ts` `sql()` | `recordSample` and others prepare every call | **DB6** |
| `quick_check` on open after a crash, `integrity_check` on demand | VS Code `storage.ts`, Actual `absurd-migration.ts` | `quick_check` on node database copies only | DB10 (cost of a check at a year's size) |
| VACUUM only on explicit maintenance (VS Code `optimize()` = VACUUM, run by the user) | VS Code | none; free pages reused | kept (VACUUM rewrites the whole file) |
| `cache_size` set explicitly (Actual 64 MB) | Actual | 32 MB, plus `mmap_size` 256 MB, on two connections | **DB9**: RSS at a year's size |
| Batched, delayed writes (VS Code storage flushes on a delay; Onyx merge queue) | VS Code, Onyx | one batch per status round since 804ae84 | none |

## Cache

| Practice | Where it is | Here (`account-cache.ts`, `poll.ts`, view caches) | Action |
|---|---|---|---|
| Batch the reads of one tick into one request (DataLoader `batchScheduleFn`, `maxBatchSize`) | DataLoader | yes: reads gathered for `GATHER_MS`, one `getMultipleAccounts` | none |
| One fetch per key in flight; later callers share it | lru-cache `fetchMethod` ("inflight"), DataLoader | yes (`coming`) | none |
| Bounded size, least recently used out | lru-cache `max`/`maxSize`, Onyx eviction | yes (`KEEP_MAX` 20,000) | none |
| Expire lazily on read, no timers per entry (lru-cache `ttlAutopurge` off by default) | lru-cache | yes (age checked on read) | none |
| Each caller states how old an answer may be; money never from cache | http-cache-semantics (`max-age`), our rule | yes (`maxAgeMs`, money `0`) | none |
| Invalidate on a known change rather than wait for the age | Apollo `evict`, urql | yes (`changedAt` after our own transactions) | none |
| Serve the stale value at once and refresh behind it (stale-while-revalidate) | lru-cache `allowStale`, SWR, TanStack Query | no: a stale read waits for the chain | **C1**: for screens only (never money), measure first how often a screen waits on a stale read (`settle` answers in the measure lanes) |
| Notify only subscribers whose value changed (Onyx skips equal values; Apollo broadcasts changed watches only) | Onyx, Apollo | yes since pass 3 (pushes only on change: 60.9 -> 1.9 KB a minute) | none |

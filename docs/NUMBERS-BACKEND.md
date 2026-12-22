# Numbers: where the main process gets each one

One row per number the main process produces: its source, how it is calculated, and what it says when it could not be
read. What the screens do with them is in `NUMBERS-SCREENS.md`. Check them on a running app with
`node scripts/verify-numbers.mjs --socket <cli.sock>`: it uses no code of the app and recomputes everything from chain.

## Rules

- Money is counted in whole base units: 1 tDVPN = 1,000,000; 1 SOL = 1,000,000,000 lamports. Decimals are only for showing.
- 1 GB of data = 1,000,000,000 bytes, the size the node bills by. Memory and disk count in 1024s.
- A number that was not read is missing, or comes with the time it was read (`balanceReadAt`, `revenueReadAt`). It is never 0.
- The program fee is taken per payment and rounded down: `fee = floor(amount × bps / 10000)`. The rate is read from chain (200 = 2%).

## Wallet and node keys

| Number | Source and calculation | Not read |
|---|---|---|
| Wallet tDVPN, SOL | token account and system account, one call | last value with its old `balanceReadAt`; Refresh and `wallet.refreshBalance` fail with the reason |
| No `balanceReadAt` | the wallet was never read: 0 here means nothing | shown as a dash |
| Node key tDVPN, SOL | the same two accounts of the node key | last value |
| SOL kept back on Max | 10,000 fee + 890,880 rent, and 2,074,080 for a new token account when tDVPN is sent. The chain can charge less | |
| Deploy needs | 0.06 SOL (0.05 to the node key, 0.01 spare) + 1 tDVPN bond, times the deploys still waiting. Compared in whole lamports | the deploy is refused: balance not read |

## A node now (`nodes.status`)

| Number | Source and calculation | Not read |
|---|---|---|
| Prices, bond, revenue, fees | the node account | revenue: last value with `revenueReadAt`; the rest missing |
| Listing ends | `listed at + listing lifetime` (24 h), both from chain | missing |
| Uncollected | vouchers held by the node: sum of `cumulative − redeemed` over open channels and leases. Before the fee. Clients pay ahead (100 MB or 60 s), so it is a little more than was used | missing |
| Uncollected from leases | the same, leases only | missing |
| Lease `price` | deposit left: `deposit − collected`. `escrowDVPN` is the whole deposit | `linkedPlans` is empty; tell it from "none" by `uncollectedDVPN` being missing |
| Open sessions, bytes | the node's own session list, closed ones left out. In = sent by users, out = received by users | `sessionsUnread` is set and the counts mean nothing |
| Uptime | now − start time of the container | 0 = not known |
| `checkedAt` | start of this check | |

## Earnings record

Every reading of a node compares `on chain + on the node key` with the last one and files the rise in the quarter hour it was read.

| Number | Calculation |
|---|---|
| Earned | sum of the rises, after the fee. Equal to the sum of nodes, of months, of bars, and of user + subscription + not yet sorted |
| Paid out | every withdrawal and removal sweep, with the amount really sent |
| Unpaid | earned − paid out = revenue on chain + tDVPN on node keys |
| User or subscription | from the payments on chain: each has payer, amount, fee and net; net goes to the quarter hour it was filed in |
| Average per GB | earned ÷ data, in the time both were recorded. Includes subscription income, so it can be above the price per GB |
| Change from before | the window against an equally long one just before it |

## Usage record

Each session's totals are compared with the highest totals seen for it; the rise is spread over the quarter hours it covers.
A list that could not be read changes nothing, and a node that restarts keeps what was recorded.

| Number | Calculation |
|---|---|
| Data | up + down + a part whose direction an old version did not record |
| Connected time | seconds metered by the node, added over sessions: two sessions side by side count twice |
| Sessions | counted once, in the quarter hour they started; a period also counts those already open when it began |
| Users | different wallets with a session in the window; sessions without a name make it "at least" |
| Connected now | from the last check, when it is under 10 minutes old and the node answered |
| Leased time | the open time of every lease added up: two providers on one node for one hour are two hours |

## Subscriptions

| Number | Calculation |
|---|---|
| Rate of a lease | the stored rate; else the node's lease price when the lease was first seen, checked against what was really collected |
| Per day, 30 days | rate × 24, × 720, after the fee; only while the lease pays and the node is up |
| Still funded | (deposit − collected) after the fee |
| Funded until | opening time + deposit ÷ rate |
| Subscribers | subscriptions of the plan on chain that have not expired |

## This computer and Docker

| Number | Source |
|---|---|
| CPU load | difference of the core times between two samples, 1 s apart. A first reading is taken before the first figure is sent |
| Memory used | total − what programs can still get. On a Mac that includes the file cache, which macOS gives back on demand |
| Docker containers, cores, memory | `docker info` |
| Image size | sum of the image sizes; parts shared by two images count twice, as in `docker images` |
| Specs on chain | cores and memory of the server and of Docker, in MiB |

## How old a number can be

Defaults, changed in Settings: wallet and nodes 60 s (300 s with the window hidden), leases 60 s, search for new leases 600 s,
network 300 s, the end of a lease 600 s, RPC check 60 s. The same account is not read twice for two screens; a payment is always decided on a fresh read.

## Live proof, 2026-12-13 (devnet, own test nodes)

| Test | Result |
|---|---|
| 50 MB down, 10 MB up | client 53,382,940 / 10,808,384 bytes; app 53,404,964 / 10,807,712 (+0.04% / −0.01%) |
| 1 GB down, 100 MB up | client 1,066,185,092 / 111,872,820 bytes; app 1,068,065,448 / 111,033,896 (+0.18% / −0.75%), the same as the node's database |
| Why they differ | the node counts what it sends and what reaches it, the client the other end; the direction of every difference fits packets lost on the way (not measured separately) |
| Finished sessions against the database of the node | 13 sessions: same bytes both ways and 9,419 s in both |
| Two payments collected, 21,023 and 61,051 | fees 420 and 1,221; app and chain 80,433 |
| Vouchers worth 0.0646 collected at a restart | revenue 0.063308, which is 0.0646 after 2% |
| Withdraw 0.03; 0.01 to another address; 5 with 0.040433 left | sent 0.03, 0.01, 0.040433; record 0.080433 |
| Withdraw all during live collection | 0.474214 on chain + 0.05 collected at that moment, less 2% = 0.523214 sent |
| Bond returned and key swept at a removal | 1 tDVPN and 0.049975 SOL, plus 0.00076735 SOL rent |
| Chain out of reach | old values with their time; a withdrawal is refused |
| Node stopped | "Node down", nobody connected, record unchanged |

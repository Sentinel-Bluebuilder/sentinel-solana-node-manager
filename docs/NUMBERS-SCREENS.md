# Numbers: what each screen shows

One row per number on screen: the field it comes from, the calculation in the window, unit and rounding, and what stands
there when it was not read. Where the main process gets the field is in `NUMBERS-BACKEND.md`.

**Checked** says how: **T** = a test in `tests/renderer` or `tests/unit` fixes the figure, **S** = also seen in the running
window with sample data, **R** = the code was read, no test of its own.

## Rules

| Rule | Function |
|---|---|
| tDVPN that can be spent or withdrawn: 2 decimals, cut, never rounded up (5.996 is 5.99). Under 0.01: 6 decimals | `fmtSpendable` |
| tDVPN earned, paid or held: 2 decimals, rounded. Under 0.01: 6 decimals | `fmtDVPNExact` |
| tDVPN of one node, on its own page: up to 6 decimals, no zeros at the end | `tokenAmount` |
| SOL in a summary: 4 decimals, cut. Under 0.0001: 9 decimals | `fmtSpendable(n, 4, 9)` |
| SOL in full: up to 9 decimals | `fmtSol` |
| Data: 1 GB = 1,000,000,000 bytes, 1 decimal, unit chosen after rounding | `fmtBytes` |
| Memory and disk: GiB, 1024s | `fixed(mb / 1024, 1)` |
| Part of a total: whole percent, "< 1%" and "> 99%" at the ends | `fmtShare` |
| Not read: "—". Partly read: "0.25+". Last known value: a caption with the reason or the time. Never 0 | `atLeast`, `withdrawableText`, `usersText` |
| All languages keep the digits 0–9; the separators follow the language. Right to left the "+" stays behind the figure | `i18n/config.ts`, `atLeast` |

## Top bar, Overview, first start

| Number | Field and calculation | Format | Not read | Checked |
|---|---|---|---|---|
| Balance | `wallet.balanceDVPN` | spendable | — when there is no `balanceReadAt` | T S |
| Nodes online | nodes whose health is online / all nodes | count | a node that does not answer is not online | T S |
| Users now | different wallets on all nodes whose last check is under 10 minutes old | count, "2+" with unnamed sessions | — | T S |
| Open sessions | sum over the same nodes | count | left out | T S |
| Earned, all time | `earnings.lifetime` | exact | — | T S |
| tDVPN available, SOL for fees | wallet | spendable | — | T S |
| tDVPN in bonds | sum of `bondDVPN` | exact | "2.00+", — when none was read | T S |
| Minimum per node | `SOL_PER_NODE` 0.06, `DVPN_PER_NODE` 1 | fixed | | T S |
| Node list: users, data, to withdraw | `connectedTo`, `bytesIn + bytesOut`, `withdrawableText` | count, data, spendable | — or "+" | T S |
| First node: needed and present | the minimum; wallet | spendable | "Balance not read yet", the deploy is not blocked and checks again | T S |
| Network map time | snapshot time | age | title without a time | R |

## My Nodes

| Number | Field and calculation | Format | Not read | Checked |
|---|---|---|---|---|
| All, Local, SSH; Start all, Stop all | count of nodes; of those that can be started or stopped | count | | T S |
| Withdrawable | `balanceDVPN + revenueDVPN` | spendable | "0.25+", or — | T S |
| Claim all | the same sum over the nodes that can withdraw | spendable | "6.24+", or — | T S |
| Tooltip | node key, revenue on chain, and when it was read | 6 decimals | — | R |
| Created, funded | age of `createdAt`, `fundedAt` | age | | R |
| Claim result | sum of `amountDVPN` really sent | exact | | T |

## One node

| Number | Field and calculation | Format | Not read | Checked |
|---|---|---|---|---|
| Withdrawable, Available to withdraw | node key + revenue; the same on Overview and Wallet | 6 decimals | "0.25+" with the reason, or — | T S |
| Active sessions, users, data | `sessions`, `connectedTo`, `bytesIn + bytesOut` | count, data | — | T S |
| Uptime | now − container start, counted on in the window | two largest units | — | T S |
| Prices per GB, hour, lease hour | `chainPrices` | 6 decimals | — | T S |
| Node assets: tDVPN, SOL, revenue | node key, revenue on chain | 6 and 9 decimals | revenue — | T S |
| Earned, data sold | earnings of this node | exact, data | — | T S |
| Session: down, up, time, metered | `bytesOut`, `bytesIn`, `durationSeconds`, `meteredSeconds` | data, time | metered — ; 0 stays 0 | T |
| Lease: deposit, collected, left | `escrowDVPN`, `redeemedDVPN`, `price` | 6 decimals | — | T |
| Remaining escrow | sum of `price` | 6 decimals | — while `uncollectedDVPN` is missing | T |
| Withdraw: at most, stays on the node | node key + revenue; that − amount | 6 decimals, cut | | T |
| Withdraw: network fee | 5,000 lamports, twice when there is revenue on chain | SOL in full, "≈" | | T S |
| Withdraw result | `amountDVPN` really sent | 6 decimals | | T |
| Bond, revenue, protocol fees, listing hours | node account | 6 decimals; hours 1 decimal | — | R |
| Connection test: time, downloaded, metered | result of the test | seconds 1 decimal, data | left out | R |

## Wallet

| Number | Field and calculation | Format | Not read | Checked |
|---|---|---|---|---|
| Wallet balance, Sentinel | wallet | spendable | — | T S |
| Solana | wallet | SOL in full | — | T S |
| To withdraw from nodes | the sum of Claim all | spendable; * = last known value | "6.24+", or — | T S |
| Activity amount | event amount; + for money in | exact | — ; an event of 0 has no amount | T S |
| Send: at most tDVPN | wallet | 6 decimals | — | T |
| Send: at most SOL | `maxSendableSol`: wallet − fee and rent (`src/shared/sol-reserve.ts`) | SOL in full | — | T |
| Network fee | 5,000 lamports before, the real fee after sending | SOL in full | | T |
| Wallet setup: balance, recommended | wallet; the minimum per node | spendable | — and "Balance not read yet" | T S |

## Earnings

| Number | Field and calculation | Format | Not read | Checked |
|---|---|---|---|---|
| Earned, change | `earned`; against the period before | exact, whole percent | the page says it could not be read | T S |
| Not collected yet | sum of `uncollectedDVPN` after the fee | exact | — | T S |
| Ready to withdraw | the sum of Claim all | spendable | caption: last known value | T S |
| Withdrawn | `paid`, number of withdrawals | exact, count | | T S |
| Paid by users, protocol fee | earned ÷ (1 − fee); that − earned | exact, rate from chain | left out without a rate | T |
| Average per GB | `earnedWithData` ÷ GB | exact | — under 0.001 GB | T |
| Average per day, per node per day; 30-day estimate | earned ÷ days, ÷ nodes; × 30. Days on record in the period | exact | — while under 24 hours are on record; the estimate is left out | T |
| By node: earned, share, types, data, per GB, waiting, ready | the row; share of the total | exact, `fmtShare`, data | — | T S |
| By month | opening + earned − withdrawn = closing | exact | | T |
| Payments: paid, fee, net | the payment on chain | exact | | T |
| Subscriptions: per hour, earned, left, funded until, 30 days | lease and provider rows | exact, date | —, also for a lease that is closing | T |

## Usage

| Number | Field and calculation | Format | Not read | Checked |
|---|---|---|---|---|
| Users, new, returning | different wallets in the period | count, "41+" | "Minimum users this period" | T S |
| Data served | down + up + direction not recorded | unit in the label, 2 decimals | the page says it could not be read | T S |
| Connected time, leased time | `seconds`, `leasedSeconds` | unit in the label, 2 decimals | | T S |
| Average per session, per day; 30-day estimate | seconds ÷ sessions; total ÷ days; × 30 | time, data | — without sessions, or under 24 hours on record; the estimate is left out | T |
| By payment, protocol, node, month, user, session | the row | the same units as the card | — | T |
| Connected now | reading under 10 minutes old | count | "Not known who is connected now" | T S |

## Charts

The bars add up to the figure above them, the axis starts at 0, and the tooltip shows the value of the bar. Periods follow
the time zone of the computer. Tested with no data, one bar, a bar so small it would read 0, and 90 days. **T S**

## Deploying, this computer, Docker, Settings

| Number | Field and calculation | Format | Not read | Checked |
|---|---|---|---|---|
| Deploy: bond, minimum SOL, its two parts | constants of `deploy.ts` and `chain.ts` (0.05 + 0.01) | fixed | | T S |
| Deploy: available, short by | wallet; needed − wallet | spendable; up to 9 decimals | "Balance unavailable", the deploy is not blocked | T S |
| Many servers: needed, covered | nodes × 0.06 SOL and × 1 tDVPN; the smaller of the two limits | up to 9 decimals | not blocked; each deploy checks | T S |
| Download size of the image | about 100 MB (97 MB and 90 MB measured) | fixed text | | R |
| Memory: installed, in use, free, percent | `systemStats` | GiB 1 decimal | — | T S |
| Processor: load, cores, speed | `systemStats` | percent, count, GHz 2 decimals | — | T S |
| Free disk | `freeDiskGb` | GiB whole | — | T S |
| Users one node can serve | the smaller of the processor and the memory limit | count, estimate | | T S |
| Docker: containers, memory, cores, images | `docker info`, sum of image sizes | count, GiB, data | — | T S |
| Docker clean-up result | `reclaimedBytes` | data | | R |
| Specs on chain | MiB of the record ÷ 1024 | GiB 1 decimal | — | T |
| Activity: per group, per day, amount | count of events; event amount | count, exact | — | T S |
| RPC calls today, refused, paused until | `RpcServerUsage` | count, time | left out | T |

## Seen in the window

Built app in a hidden window with sample data, at 1024x640 and 1280x720, English and Arabic: every page with all data read
and with nothing read, the first start with too little money and with an unread wallet, and the dialogs Withdraw, Claim all and
Send. No page shows NaN, undefined or a cut-off figure. Corrected because of this: the "+" of a partly read figure stood in front in Arabic, the Wallet page of a node
left the "+" out, an icon stood on top of its title, and the Withdraw dialog named no network fee.

# Node workspace and analytics review

## Delivery queue

| Work | State | Acceptance or next decision |
| --- | --- | --- |
| Node workspace | Integrated in the Solana desktop renderer | Open a managed node from My Nodes. Overview, Earnings, Usage, Activity, Wallet and Settings use the app store and preload APIs. |
| Workspace verification | Checked in an isolated Electron renderer | Active-node entry, disappearance during refresh, six sections at 1024 × 640 and 1280 × 720, scoped activity, wallet receive, pricing editor, protocols and logs. Operating controls tested with sample data. |
| Usage preview | Approved reference preview | Open Usage, choose a node, inspect its users and sessions, then open its workspace. |
| Earnings preview | Approved reference preview | Open Earnings, choose a node, inspect P2P, subscriptions and withdrawals, then open its workspace. |
| Usage integration | Integrated in the desktop app | U1–U4 below. |
| Earnings integration | Integrated in the desktop app | E1–E4 below. |

The Desktop folder **Sentinel Reports** contains the two review entry files and the sample node workspace. They share a deterministic fixture with 12 nodes and 96 days of records. The sample includes a multi-protocol node, archived node, zero-traffic node, offline and stale readers, unnamed sessions and legacy bytes with unknown direction. It has zero live sessions at the cutoff. Report-table CSV downloads cover the filtered rows across pages.

## Navigation contract

| Entry | Destination | Context to retain |
| --- | --- | --- |
| My Nodes → node | Operational node Overview | The six sections share one immutable node ID. |
| Usage → node row | Usage report for one node | Range, measure and relevant filters. Back restores the fleet view. |
| Earnings → node row | Earnings report for one node | Range and payment context. Never substitute the fleet balance for a node balance. |
| Node report → Open node | The selected node’s workspace | Return path to that report with its range, filters and subview. |
| Archived report | Historical Usage or Earnings | Retain records after removal. Only managed nodes have operational controls. |
| Workspace → rich report | Matching report in Usage or Earnings | Carry the current chart period. Keep quick operational views available in the workspace. |

Use the existing app route stack. Add separate report destinations keyed by node ID, independent of the wallet selection. Reject late reads from the previous node. Restore sort, search, page and scroll on return. Directly opened node reports can return to the fleet list even without a history entry.

## Usage

Fleet Overview answers how much service was delivered, who used it and which nodes contributed. The node report adds protocol mix, identified wallets and session records. Both start with Users, Data served, Connected time and Leased time.

| Surface | Information and actions | Existing implementation and constraints |
| --- | --- | --- |
| Overview | Four readings, time series, busiest hours, payment mix, ranked nodes. Node reports add protocol mix, new/returning wallets and recent sessions. | usage.summary, usage.nodes, UsageChart and UsersChart. Use production bucket boundaries, local dates and DST. The fixed-clock preview labels its hour profile UTC. |
| Filters | 24h, 7d, 30d, 90d or all time. Bytes or connected time. Payment, protocol, direction, location, hosting, node and totals where meaningful. | UsageQuery and UsageFilter. Lock filter.nodeId on node routes. Reserved lease time follows its own scope even when payment and protocol narrow traffic. |
| Nodes | Host, country, users, bytes, time, sessions, payment mix, trends and record coverage. | Join UsageNodeRow with inventory by ID. Retain zero-use managed nodes and removed nodes with history. Preserve existing sorting. |
| Users | Named wallet, first/last seen, nodes, sessions, payment mix, bytes, duration. Select a wallet to see its sessions. | usage.users(query, page). A wallet using two nodes counts once fleet-wide. First seen is global across recorded history. Report unidentified sessions separately. |
| Sessions | ID, node, wallet, protocol, payment basis, lifecycle, start/end, duration, traffic and closure reason when known. | usage.sessions(query, page). Historical sessions differ from the live list on the node. Full-session totals can differ from range-clipped chart deltas. |
| History and CSV | Directional totals, unclassified bytes, duration, sessions and node count. Preserve usage, users, sessions and monthly exports. | usage.months and usage.exportCsv. History groups the selected UTC dates by hour, day, week or month. All time with Month grouping reproduces the full monthly statement. Traffic filters apply before grouping. |

**U1. Routes and queries.** Keep the current fleet page and filters. Introduce the node report as a separate route. Pass range, measure, split, filter, locked node ID and originating view explicitly.

**U2. Report composition.** Share the existing people, payment, time-series, busiest-hours, users, sessions and monthly components. Put summary and leading nodes on Overview. Move full searchable lists into sections. Retain existing per-node trends and row details on the richer report.

**U3. Data contracts.** Apply scope before aggregation, pagination and export. Legacy mixed bytes have unknown direction. Render unavailable live readings distinctly from verified zero. Show incomplete-node counts and previous-period comparisons only when their coverage supports them. Keep last-good values and their timestamp on refresh failure.

**U4. Acceptance.** Reconcile a node row, summary, series and CSV over the same period. Exercise a shared wallet, unnamed sessions, legacy bytes, multiple protocols, no fresh reading, late refresh, archived/new nodes and large independent pagers. Verify returning from a session restores the source list.

## Earnings

Use separate time semantics for the four readings. Earned and Withdrawn belong to the chosen period. Not collected yet and Ready to withdraw describe the latest readings. Reuse the balance calculation and withdrawal confirmation from the existing wallet and node flows.

| Surface | Information and actions | Existing implementation and constraints |
| --- | --- | --- |
| Overview | Four readings, chart, busiest hours, payment types and ranked nodes. Node reports show provider commitments and recent payments. | earnings.summary accepts range, nodeId, payment and split. Show the confirmed direct-payment total when some receipts lack a billing method. Use earnings.nodes and lib/claim.ts. Preserve fee uncertainty, cached revenue, returning removal funds and partial reads. |
| P2P | Earnings, uncollected direct payments, payment count, current paying users, chart, payer, position, signature, gross, fee and net. | earnings.payments accepts range, type and nodeId. Open-channel users differ from historical payers and channel count. Keep these labels and denominators distinct. |
| Subscriptions | Recorded earnings, provider, plan, lease state, opening rate, funded escrow, expected cash flow and collected payments. | earnings.subscriptions(force) is fleet-shaped. Retain measured/estimated rates, paying, closing, ended, unfunded and node-down states, unleased nodes and manual refresh. |
| Nodes | Per-node earnings, payment sources, trend, contribution, available funds and eligibility. | Join inventory with the ledger and preserve removed nodes. Keep eligible withdrawal actions and confirmations distinct from navigation. |
| Withdrawals and earnings history | Node, time, amount, destination/signature when available, monthly earned/paid/source mix. | earnings.payouts(range) and earnings.months() lack a node parameter. Scope before aggregating and slicing. Retain full-history semantics wherever promised. |
| CSV | Earnings, payouts, months, P2P, subscriptions and leases. | earnings.exportCsv(range, what) is fleet-shaped. Extend preload, validated IPC and ledger queries backward-compatibly. Exports should match the table across all pages. |

**E1. Routes and balances.** Reuse period controls and chart components. Scope each balance read to the selected ID and preserve freshness/fee caveats. Show historical earnings for archived nodes and suppress withdrawal controls.

**E2. Payment and lease detail.** Reuse P2PTab, SubscriptionsTab and shared payment rows. Query payments by node. Select matching leases/plans, deduplicate providers and recompute funded/forecast totals. A shared provider’s other nodes must never contribute to this node’s figures.

**E3. Scoped APIs.** Extend payouts, months and CSV to accept node scope while preserving fleet callers. Add server-side paging/counts where a payment cap currently truncates rows. Keep revenue without matching receipts in total earnings and show payment-type coverage. Calculate yield per GB using only earnings matched to recorded traffic.

**E4. Acceptance.** Reconcile earnings, fees, withdrawals and CSV across both scopes. Exercise shared providers, late attribution, failed chain reads with cached values, unknown fees, no payments, an archived node, exhausted lease escrow, large histories and failed exports. Navigation must never initiate a transfer.

## Review gates

Check light and dark themes, keyboard navigation, 1024 × 640, 1280 × 720 and compact stacking. Verify axis units, zero baselines, long identifiers, header alignment, table scrolling and independent pagination. Test loading, retry, stale, offline, empty, partial, archived and multi-protocol cases with the real bridges before release.

The interactive reviews exercise report navigation, date ranges, filters, histories, table CSV and the node handoff using sample records. The owner subsequently approved native integration. The final checks below identify the live, fixture and scale results.

## Data coverage audit, 14 December 2026

The comparison covers the six integrated node sections, the existing fleet reports, and the proposed fleet and single-node reports. The HTML files in Desktop/Sentinel Reports run on synthetic data. The desktop app reads its own store, daemon and Solana. The figures below describe the tested fixture and the boundaries of the comparison.

### Usage

| Source | Where to find it | Scope, units and missing readings |
| --- | --- | --- |
| `UsageSummary`, `UsageQuery`, `UsageFilter` | Overview headline, chart, hour profile, payment breakdown and Period detail | Scoped bytes in decimal GB, connected hours, directional and unknown bytes, sessions, provider-reserved time and provider count. The chart accepts data or time. Payment, protocol, hosting, country and node filters support multiple values. Named-wallet counts are lower bounds when sessions omit a wallet. |
| `UsagePeople` and `UsersChart` | Users → User activity, Users over time and its accompanying figures | Global first appearance determines new versus returning. Includes unique users per payment type, previous named users and unnamed sessions, peak bucket, named sessions per user, current named users, current sessions and current unnamed sessions. A wallet can count under multiple payment types. Offline readers have no current count. |
| `UsageNodeRow` | Nodes → View trend, or open the single-node report | Identity, location, hosting, data, connected time, sessions, wallets, last use, 12 trend intervals, share, payment mix, lease time and last status reading. The node Overview contains its protocol mix. A removed node keeps historical rows. A new node can have no readings. |
| `UsageUserRow`, `UsageUsers` | Users → wallet → Sessions | Nodes, payment mix, sessions, bytes, connection time, global first seen, most recent use and connected state. Unnamed sessions have their own aggregate row. Each named wallet counts once fleet-wide. |
| `UsageSessionRow` | Sessions → expand session ID | Full ID, wallet or unnamed, node, protocol, payment basis, provider, payment position, start, end or last seen, closure reason, upload, download, unknown-direction traffic and duration. The operational Usage tab separately shows the currently open sessions. |
| `UsageMonth` | History → Month | Monthly totals for the selected dates under the traffic and node filters. Total and directional traffic, unclassified bytes, connected time, sessions started, nodes used, distinct named users and payment-type bytes and time. |
| `exportUsageCsv` | Overview → Export daily CSV, or Export CSV in Users, Sessions and History | Four export families. Daily records group by date, node, payment and protocol. Raw amounts use bytes and seconds. The legacy Monthly URL opens all recorded months. The audit compares downloaded contents across pages with independent fixture sums. |

### Earnings

| Source | Where to find it | Scope, units and missing readings |
| --- | --- | --- |
| `EarningsSummary`, `EarningsBar`, current balances | Overview headlines, Earnings over time, Earnings by source and Period detail | Period earned and withdrawn, current uncollected and available balances, last-known indication, gross, fee, net, previous period, daily average per earning node, estimates, lifetime, recorded GB, net per GB and busiest hours. Income without a matching receipt counts toward the ledger total. The payment breakdown reports the share with a known type. Averages use observed data. |
| `EarningsNodeRow` | Nodes → View trend, or open a node | Node identity, hosting and country, earned, P2P, subscriptions, unsorted, share, lifetime, data, yield, latest earning, available balance and 12 trend intervals. |
| `PaymentRow`, `PaymentsAnswer` | P2P or Subscriptions → Payments | Timestamp, node, payer or provider, channel or lease position, signature, gross, fee and net. Current users with open payment channels are separate from historical payers, live VPN sessions and channel count. |
| `LeaseRow`, `ProviderRow`, `PlanRow`, `SubscriptionsView` | Subscriptions → Provider leases, Subscription plans and Available for lease | Provider, lease, node, plan, lease state, opening rate and basis, opening time, net received, expected daily and 30-day amounts, funded balance and funding horizon. Plans include price, duration, allowance, open state, subscribers, node membership and dated confirmation. An unavailable subscriber count stays unknown. Funded escrow forms part of the estimate. |
| `Payout` and `EarningsMonth` | Withdrawals and History | Withdrawal versus removal sweep, timestamp, node, tDVPN and transaction. Statements include opening unpaid, earned, withdrawn, closing unpaid, payout count, bytes, earning nodes and payment-source subtotals. An archived sample node has a final sweep. |
| `earningsCsv`, `payoutsCsv`, `monthsCsv`, `paymentsCsv`, `leasesCsv` | Daily export on Overview. Table exports on Withdrawals, History, Direct payments, subscription Payments and Provider leases | Six export families. Native tDVPN amounts retain six-decimal precision. The test verifies the monthly balance identity and carry-forward in integer base units. It also compares the report and workspace balances against the underlying records. |

### Integrated node workspace

| Section | Fields and controls traced | Verification |
| --- | --- | --- |
| Overview | Node identity and hosting, four readings, key and chain revenue, cached revenue, listing and expiry, current sessions and bytes, uptime, protocol decisions, all three rates and the two history cards. Actions menu contains lifecycle controls and recovery. | Active and disappeared nodes at both desktop sizes. Exact withdrawal amount, failed reads, retry, start, stop, restart, remove, double click, rejection and cancellation tested with fixtures. |
| Earnings | Node-scoped income by source and period, providers, plans and projected receipts. Plans listing a node remain visible even when the provider currently pays another node. | Dedicated regression for plan membership and exclusion of the other node's income. Chart retries and same-period stale readings use the shared read hook. Range changes mount a fresh reader. |
| Usage | Historical data, users and open-session counts. Live sessions expose identity, peer, subscriber, position, metered time, age, status and directional traffic. Leases expose account, owner/provider, mode, escrow, redeemed, remaining, open date, age and status. Each list has its own pager. | Populated fixture with 123 sessions and 114 leases. Opened peer details. Unread and disconnected states use explicit messaging. Session closure is wired to the node ID and session ID. |
| Activity | Node filter is applied to the existing activity feed, including the hardware-report history shortcut. | A second node's event is excluded. The store retains the latest 5,000 events across the fleet. Older per-node history can fall outside that window. |
| Wallet | Node-scoped wallet, balance, receive and existing wallet actions, withdrawal destination and amount, confirmation and errors. | Opening Receive, validating and submitting a simulated withdrawal, cancelling, and handling an error. Network fee currency is SOL. Display and confirmation preserve token precision. |
| Settings | Connection, HNS, specs publication/history, identifiers and recovery, chain state and listing, SSH recovery, protocol and image changes, pricing and on-chain differences, paid testing, inspect, redeem, re-list, removal and bond recovery. Logs expand in General and export as TXT, LOG or JSON. | Located each control in current source. Exercised protocol selectors, mismatched prices, SSH login prompt, pending hardware report, two removal failure states, log formats/save/cancel/failure, copying complete identifiers, Explorer links and phrase reveal/hide in fixtures. |

### Recorded checks

- The independent report harness downloaded 43 CSVs covering all ten export types. It reconciled 94 monthly statements across the fleet and all 12 sample nodes. Full-history month continuity, payment-type bytes, session counts, wallet deduplication and filtered records across pages passed.
- Three cross-page checks compared the effective balance in Earnings, the matching node Overview and the underlying records, including a stale reading. Archived and unknown direct workspace URLs showed the appropriate unavailable state.
- Six renderer matrices passed with 512 checks. A subsequent exact-balance regression brought the node-page matrix from 54 to 55 passing cases. Three SQLite ledger suites passed all 63 cases using the installed Electron ABI and forked workers. Both TypeScript checks passed.
- An isolated Electron window exercised the six node tabs at 1024 × 640 and 1280 × 720. The standalone reviews also passed node-to-fleet return, archived and empty nodes, wallet-to-session drilldown, light theme and narrow-screen overflow checks.

### Boundaries of the original preview audit

- Static reports use a fixed UTC clock and complete synthetic sessions. The production ledger uses local calendar boundaries, DST, readings inside a session and gap-marked chart buckets. The ledger invariant suites exercise the production calculations separately. The fixtures do not demonstrate a partial-session cut at a boundary or a backfilled chart bar.
- The HTML files have no live bridge. First-load failures, a failed file save, changing lease confirmations, missing fee parameters, refreshed balances and transaction execution must be tested against the approved integration. A fixture's zero live users says nothing about a real node.
- At preview time, the initial payment result stopped at 5,000 rows and the user and session CSV queries had a one-million-row limit. The native integration now pages payment results on demand and exports the complete matching rows. A successfully downloaded fixture does not establish production-scale completeness.
- Standalone report filters, tables and exports are verified on the fixture. Saved-view persistence, locale-specific display, production sort and search behavior, provider-versus-node plan grouping, and in-report claim actions still need comparison during integration. Production fee uncertainty, plans without a current lease, measured lease rates, unfunded and ended leases, and restoration after read failures require real bridge or dedicated fixture coverage.
- Provider identities, addresses, rates, markets, dates and funds in the reports are illustrative. No real withdrawal, session closure, paid test, protocol change or node removal was needed to establish these results.

The reproducible standalone check is `node_modules/electron/dist/electron.exe tools/check-report-previews.cjs` from the manager checkout. An optional directory argument selects a different report folder. The node-page, node-inventory, fleet Usage, fleet Earnings and earnings-tab renderer matrices exercise the application independently. The native ledger invariant suites require a runtime with the installed SQLite ABI and forked workers for the timezone cases.


## Integrated node page recheck

Compared the committed `NodeDetails` and `SolanaNodePanel` with the current node route, then opened a node through the actual My Nodes inventory row. The check followed the selected ID through Overview, Earnings, Usage, Activity, Wallet and Settings.

| Check | Result |
| --- | --- |
| Prior fields and controls | All 38 fields previously read directly from the node object, 19 from its live status object and five from its hardware snapshot have current references. Checked the old session, lease, inspect and test-result fields as well. Of 25 direct bridge methods on the former page, 24 remain direct calls. The previous independent sessions poll now comes through the live status feed. Usage still exposes the session ID and calls the same close-session method. The Activity categories account for all 30 event kinds in the shared type. |
| Hardware history | The shortcut opens both successful and failed publications for the selected node, including failure before its first transaction. A pending publication and a previous transaction can appear together. The test excludes another node's report and unrelated lifecycle events. |
| Wallet and chain identity | Node wallet balances, revenue and recorded transfers retain six decimal places. The scoped table shows transfer magnitudes since the stored signs refer to the app wallet. An unread SOL balance shows a dash. The chain panel exposes the full node ID and recorded bond. An unknown remote host no longer displays as loopback. |
| Earnings | Period earnings, withdrawals and data sold are separate from lifetime earnings, current payment-channel users and outstanding vouchers before fees. The daemon's provider subtotal and direct-payment remainder appear when available. A ledger failure leaves independently readable provider plans and live facts accessible. |
| Usage and recovery | Session-history failure has a retry control and preserves any same-period samples already loaded. A test closes the 61st session using the selected node and session IDs, then reaches the 54th lease using its independent pager. |
| Inspection and tests | An absent TLS comparison shows “Not checked”. A confirmed match, mismatch and returned inspection error have distinct render paths. The paid-test disclosure includes its outcome, any returned error, protocol, elapsed time, channel/session identifiers, downloaded and metered traffic, and the existing step log. |

Verification used an isolated renderer and test bridges. The five targeted renderer suites passed 277 tests. Node and renderer TypeScript checks passed. Electron exercised all six sections at 1024 × 640 and 1280 × 720, plus populated history, SSH, removal, report-pending, unavailable and missing-node cases. The delivered standalone node workspace was also opened directly and checked for its own payout amounts, earnings figures and confirmed sample test result. The fleet Activity screen and the approval gates for the proposed reports retain their existing behavior.

The comparison establishes coverage of the previous user-facing page within the tested states. The 5,000-event fleet retention window, daemon log tail and availability of optional daemon fields still bound what a particular live node can show. No operation was submitted to a real node or wallet during verification.

## Terminology and information coverage, 14 December 2026

The node Overview and Wallet use **Ready to withdraw** for the same combined balance. **Listing** identifies discoverability. **Open sessions over time** selects the historical chart, while **Open sessions** opens the current peer records. Settings identifies the copyable **Node address**. All eleven language catalogs cover the chart label.

Usage and Earnings now group their Overview details under **Selected period**, **Comparison and forecast**, and **History and reporting coverage**. The Users view distinguishes wallets active during the period from the latest live counts. Table labels identify duration, traffic direction, payment type and payment amounts in tDVPN. Monthly history and current provider leases have scope-specific empty states.

| Before-and-after check | Result |
| --- | --- |
| Usage and Earnings | Compared 132 fleet and node views across all tabs, including both subscription subviews. Source fixtures, exported headers and rows, table values, pagination and filter controls matched. The only removed navigation link was “View users” on the Users tab itself. |
| Node workspace | Compared the visible contents of six tabs and three Settings views with the previous delivered workspace for ddv-us-wireguard. All 14 Activity events remain. The current app groups hardware publication under On chain, moving one count from Node lifecycle. |
| Functional checks | 383 tests passed across seven suites, including localization and cross-screen financial figures. Both TypeScript projects passed. Electron verified the six node tabs at 1024 × 640 and 1280 × 720, the narrow report layout, and all ten export types in 43 downloads covering 94 monthly statements. |

The comparisons used isolated renderers and the synthetic report ledger. The live-integration boundaries recorded above still apply.

## History in the report previews

History is available from the fleet and individual node reports. Date presets and inclusive custom dates control the reporting window. Group by selects Hour, Day, Week or Month. Weeks start on Monday and all boundaries use UTC. The initial interval follows the length of the range. A manually selected interval stays selected when dates change. Earnings carries the unpaid balance from earlier records into the first visible period. Rows represent periods with recorded activity. The Payment breakdown toggle expands the payment-type columns. CSV contents are independent of column visibility. The existing monthly bookmarks retain the all-time monthly view. The native implementation now queries wallet-scoped ledger intervals and marks periods containing backfilled readings.

## Approved native integration and verification

Usage and Earnings are available from the Solana desktop sidebar. Both provide fleet and individual-node reports with a return path to the originating list. Managed node reports open their operational workspace. Archived records retain their ledger views. Fleet Activity still uses its existing screen.

| Area | Delivered and checked |
| --- | --- |
| Usage | Overview, Nodes, Users, Sessions and History. The user table sorts by the chosen metric until the user selects a column. Session search includes node, wallet, protocol, channel, provider, lease and session identifiers. Table CSV uses the selection across pages. |
| Earnings | Overview, Nodes, Direct payments, Subscriptions, Withdrawals and History. Subscriptions groups provider leases separately from subscription payments. Plan membership, lease revenue, estimates and recorded payments retain their own scope. The native monthly statement remains available in local time. |
| History | Rolling presets and inclusive custom UTC dates, with hourly, daily, Monday-week and monthly grouping. Custom dates and interval choices survive tab changes. Intervals with delayed readings are flagged. Usage counts a named wallet once per overlapping period. Opening unpaid earnings carry through the range and payout-only periods remain visible. CSV saves the exact selected and sorted snapshot. |
| Navigation | Each report route carries its node ID. Returning to the fleet list restores the table filter, search, sorting, page and scroll. Returning from the operational workspace restores the report. A wallet change clears the report return stack. |
| Live reconciliation | The running Manager’s read-only CLI returned 30-day totals for the connected wallet. Fleet earnings equaled the sum of nine node earnings records to the token’s base unit. Fleet traffic equaled both usage rows in bytes. Separate node queries agreed with those rows for earned amounts, traffic and session counts. |
| Native window checks | Isolated Electron exercised the fleet and node report routes, all primary tabs, custom dates, interval persistence, filtered History CSV and node-to-fleet return in 1024 × 640 dark and 1280 × 720 light. The six operational node tabs were exercised again at both sizes. The live desktop started from the built checkout and its local CLI listener was verified. |
| Regression checks | Six report and node renderer matrices passed, including a separate rerun of subscription navigation. The native SQLite cases cover wallet isolation, all four history groupings, overlapping sessions, channel search, full filtered session CSV, and payments beyond row 5,000. The production build and both TypeScript checks passed. |
| Performance and localization | All 38 Earnings scale checks passed after removing unnecessary per-node grouping from the fleet traffic total. In the opt-in Usage benchmark with 1,000 nodes and 600,000 sessions, four of five timing groups exceeded their budgets on this machine. The report label check passed in all eleven languages. Concurrent Network, deployment and wallet edits left the repository-wide localization check open. |

The reconciliation covers the records available at the time of the read. Financial execution, node shutdown and destructive recovery were exercised only with fixtures. The report integration does not seed or rewrite the live ledger.

## Earnings Fees tab and information map

Fees replaces Details on fleet and individual-node reports. It keeps the shared Earnings title, range control and actions. Existing saved Details selections open Fees.

| Former Details section | Destination |
| --- | --- |
| Payment receipts | The strip at the top of **Fees** shows paid, protocol fees, received and the average fee rate; the current protocol fee is on hover. The toolbar CSV exports the recorded totals, their scope and any coverage gaps. |
| Record coverage | **Fees → Check records against Solana** shows the receipt count, nodes with receipts, log gaps and the all-time count of nodes whose receipt and ledger totals match. **History → Selected period** carries the first ledger date and lifetime recorded earnings. |
| Check receipt history | **Fees → Check records against Solana** (last on the page) compares the scoped ledger with the returned Solana transaction logs. Progress, stop, retry, per-node outcomes and a separate verification CSV remain available. Returned fees stay separate from the recorded totals, with incomplete or unavailable histories identified. |
| Traffic | **History → Selected period** carries data sold, recorded earnings per GB, earnings outside traffic intervals and the daily average per earning node. |
| Comparison and forecast | **History → Selected period** carries the previous-period total and comparison, and the 30-day estimate when record coverage supports it. Its label identifies the preset even when the History table uses custom dates. |
| Latest reading | **Overview** shows the uncollected and withdrawable amounts with their reading and availability notes on the values. **Direct payments** shows users with an open payment channel and reporting coverage on the Users value. |

The Fees tab uses the wallet-scoped receipt summary for the selected window. An available summary with zero receipts remains eligible for a receipt check. A missing summary or an unchecked history never appears as a verified zero. Loading, refresh failure and verification results preserve their scope.

The effective fee rate divides recorded fees by gross paid. The current protocol fee comes from the latest program settings read. Neither rate replaces the exact amounts on historical receipts.

| Fees section | How to use it |
| --- | --- |
| Fees over time | Stacked direct-payment and subscription fees by local hour, day or week, with the totals, average per day and per payment, and the highest period above the plot. Hover for paid, received, payments and rate. The CSV has all of these per bucket. |
| Fees by payment type, hosting or country | Switch the grouping in the card. A payment type shows its rate, amount paid and payment count, and opens its tab. Older receipts with an unknown type keep their own row. One node's report shows payment types only. |
| Nodes | Sort by any column; search by name, node ID, host or country. A row opens that node's Fees tab for the same range. Removed nodes with receipts are included. The CSV covers all search matches. |
| Direct payments, Subscription payments | Every payment with its payer, fee and transaction link (`PaymentsCard`). One node's report starts here. |

The breakdown reads the connected wallet’s ledger at the Earnings cutoff and uses that same snapshot for its totals, buckets and tables. It loads on the Fees tab without an extra Solana request. The last answer stays on screen during a refresh and after a failed one. Receipt verification continues to show the scope of its own check.

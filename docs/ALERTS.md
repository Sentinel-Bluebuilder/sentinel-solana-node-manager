# Alerts: what the app says, when, and how it ends

Every alert is checked against these rules. Add a row here when you add an alert.

1. **Off is not an error.** What the owner can switch off (a server, Docker, a node) reads grey. Red = a failure, or money or keys at risk.
2. **Say it once.** The row says it; a page notice only adds what the row cannot.
3. **The advice works** in every state that shows it.
4. **A destructive button is never the main answer** to a state that may fix itself.
5. **It ends** with its cause, or when dismissed.
6. **Times include the day** when they can be older than today (`fmtDayTime`).
7. **Failures are never silent.**

## Node state (`src/shared/node-health.ts`, the one source for every screen and the CLI)
| State | Tone | Trigger | Advice | Ends | Verdict |
|---|---|---|---|---|---|
| Online | good | answers and is listed | none | - | kept |
| Listed | neutral | public address could not be checked | none | next check | kept |
| Starting, Restarting | busy | start or change running | wait | it answers | kept |
| Checking, Can't check | neutral | not read yet, or not readable | none | next check | kept |
| Stopped | neutral | the owner stopped it | press Start | started | kept |
| Closed | neutral | closed on chain | remove it from the list | removed | kept |
| **Server off** | neutral | the server does not answer | none: it comes back by itself | the server answers | **was red, told you to remove the node** |
| **Waiting for Docker** | neutral | Docker is off on this computer | start Docker | Docker runs | **was red** |
| Not listed | busy | the listing ended | restart | listed | kept |
| Users cannot connect | bad | the public port refuses, or no user gets in | **restart or check ports** / open Network | reachable | **advice added** |
| Relay not connected | bad | relay down | open Network | connected | kept |
| Node down | bad | server answers, node does not | restart | it answers | kept |
| Deploy failed | bad | never finished | remove it to get the funds back | removed | kept |

My Nodes shows shorter words for some of these (`HEALTH_BADGE_LABELS` in `Nodes.tsx`); the tone is the same.

## Page notices
| Where | Notice | Tone | Ends | Verdict |
|---|---|---|---|---|
| My Nodes | N servers are off | quiet, last in the list | Dismiss, or the server answers (the next outage is shown again) | **was a red banner with a red Remove button** |
| My Nodes | nodes found on the wallet, SSH login required | accent, warning | added, logged in | kept |
| My Nodes, chip | closed node, server cleanup left | grey when the server is off, else warning | cleanup done | **was "Server down"** |
| Node page, symbol beside the status | server is off | grey | the server answers | **new; the bond is explained here, beside Remove** |
| Node page, same symbol | last error | red | next success | **"keeps retrying" only for the status check; date added** |
| Node page, same symbol | protocols on chain differ from the saved ones | yellow | next start | kept, was a line in the box |
| Node page, same symbol | interrupted change | yellow | restarted | **was a line that made the box grow** |
| Node page, removal | SSH login needed, last failure | warning, red | logged in, next step works | **date added; "Log in when the server is on"** |
| Node page, Network | server is off | grey | the server answers | **asked for a login that could not work** |
| Node page, HNS | on, not read yet | grey | read | **was a warning** |
| Earnings, lease state | stopped, removing, server or Docker off | grey, with its own advice | state changes | **all were red "Start it again"** |
| Network | verdict of this network (9) | by verdict | next check | kept |
| Network, relay tag | Docker is off | grey | Docker runs | **was red** |
| Network, relay setup | server unusable, firewall, damaged settings | red or yellow | fixed | kept |
| Wallet setup | wrong phrase, network not reachable | red | fixed | kept |
| Settings, Wallet, deploy forms | refused value, with the reason | red or yellow | corrected | kept |
| GitHub Verify | mismatch red; GitHub not reachable yellow | - | next check | kept |
| Activity, specs, settings not readable | states it, with Retry | - | Retry works | kept |

## Unasked
| Where | What | Verdict |
|---|---|---|
| Sidebar | network problem: triangle, one toast per start | kept |
| Tray | "still running", once ever | kept |
| Activity | events from the checks keep the text of their time | kept; old entries still say "remove this node" |

## Toasts (172) and confirm dialogs (18)
Errors and warnings stay 12 s, others 5 s; pointing at one or focusing it pauses them all (was 5 s for all, also while read).
Changed: "Nothing to withdraw" and "No wallet yet" are information, not a warning or error; "Failed" for a server key now says
what failed; three Copy buttons that failed silently now say so; the HNS toast no longer says "running" for a stopped node.
The red confirm dialogs all describe something that cannot be undone, or that stops running work: kept.

<details><summary>All toasts</summary>

| File | Text | Tone |
|---|---|---|
| `AppPasswordCard.tsx` | The app was not locked | error |
| `AppPasswordCard.tsx` | App password set / App password changed / App password removed | success |
| `CLI.tsx` | Could not load CLI commands | error |
| `CLI.tsx` | CLI server failed to start | error |
| `CLI.tsx` | CLI server started | success |
| `CLI.tsx` | CLI server failed to start | error |
| `CLI.tsx` | CLI server stopped | info |
| `CLI.tsx` | Start the CLI server first | warn |
| `CLI.tsx` | Could not open PowerShell | error |
| `CLI.tsx` | Copied. Paste it into your terminal. | success |
| `CLI.tsx` | Could not copy | error |
| `CLI.tsx` | Copied to clipboard | success |
| `CLI.tsx` | Could not copy | error |
| `CLI.tsx` | Address copied | success |
| `CLI.tsx` | Could not copy | error |
| `ChainHostCard.tsx` | Chain-call server connected | success |
| `DeployLocal.tsx` | Setting not saved | error |
| `DeployLocal.tsx` | Could not start Docker Desktop | error |
| `DeployLocal.tsx` | Docker did not come up | warn |
| `DeployLocal.tsx` | Could not check Docker Desktop | error |
| `DeployLocal.tsx` | Could not start deploy | error |
| `DeploySsh.tsx` | Users cannot reach this server | warn |
| `DeploySsh.tsx` | SSH works | success |
| `DeploySsh.tsx` | SSH failed | error |
| `DeploySsh.tsx` | Could not start deploy | error |
| `DeploySshBatch.tsx` | Nothing was imported | error |
| `DeploySshBatch.tsx` | Nothing was imported | warn |
| `DeploySshBatch.tsx` | Only the first {MAX_BATCH_ROWS} lines were loaded | warn |
| `DeploySshBatch.tsx` | Imported | success |
| `DeploySshBatch.tsx` | Credentials missing | warn |
| `DeploySshBatch.tsx` | Test SSH first | warn |
| `DeploySshBatch.tsx` | Not enough in the wallet | default |
| `DeploySshBatch.tsx` | Batch finished: {done} of {ended} nodes deployed | default |
| `DeploySshBatch.tsx` | Copied | success |
| `DeploySshBatch.tsx` | Copy failed | error |
| `Earnings.tsx` | Earnings exported | success |
| `Earnings.tsx` | Could not export the earnings | error |
| `Earnings.tsx` | Could not export the earnings | error |
| `GetStarted.tsx` | Could not copy | error |
| `GetStarted.tsx` | Could not start Docker Desktop | error |
| `GitHubVerify.tsx` | Could not copy | error |
| `Help.tsx` | Update install failed | error |
| `Help.tsx` | Update install failed / Update check failed | error |
| `Help.tsx` | Diagnostics exported | success |
| `Help.tsx` | Export failed | error |
| `HnsResolverControl.tsx` | HNS resolver on / HNS resolver off | success |
| `HnsResolverControl.tsx` | HNS resolver change failed | error |
| `LanguagePicker.tsx` | Could not change the language | error |
| `ManageDocker.tsx` | Docker Desktop terminated | success |
| `ManageDocker.tsx` | Force-quit finished with errors | warn |
| `ManageDocker.tsx` | Force-quit failed | error |
| `ManageDocker.tsx` | Stopped with errors / Sentinel containers stopped | default |
| `ManageDocker.tsx` | Unable to stop containers | error |
| `ManageDocker.tsx` | Nothing to prune / Prune complete | default |
| `ManageDocker.tsx` | Unable to prune images | error |
| `ManageDocker.tsx` | Opening Docker Desktop | info |
| `ManageDocker.tsx` | Unable to open Docker Desktop | warn |
| `Network.tsx` | Port test failed | error |
| `Network.tsx` | Ports opened on the router | success |
| `Network.tsx` | The router did not open the ports | error |
| `Network.tsx` | The router did not open the ports | error |
| `Network.tsx` | The relay works | success |
| `Network.tsx` | The relay does not work | error |
| `Network.tsx` | The relay does not work | error |
| `Network.tsx` | Relay removed | r.error ? warn : success |
| `Network.tsx` | The relay was not removed | error |
| `Network.tsx` | The relay was not removed | error |
| `NodeDetails.tsx` | Simulation | error |
| `NodeDetails.tsx` | (text from the caller) | default |
| `NodeDetails.tsx` | Session closed | success |
| `NodeDetails.tsx` | Session update failed | error |
| `NodeDetails.tsx` | Docker is not running | error |
| `NodeDetails.tsx` | Starting {moniker} | info |
| `NodeDetails.tsx` | Start failed | error |
| `NodeDetails.tsx` | Restarted {moniker} | success |
| `NodeDetails.tsx` | Restart failed | error |
| `NodeDetails.tsx` | Stopped {moniker} | info |
| `NodeDetails.tsx` | Stop failed | error |
| `NodeDetails.tsx` | Removing {moniker} | info |
| `NodeDetails.tsx` | Removal failed | error |
| `NodeDetails.tsx` | No wallet yet | info |
| `NodeDetails.tsx` | Nothing to withdraw | info |
| `NodeDetails.tsx` | Nothing to export | warn |
| `NodeDetails.tsx` | Logs exported | success |
| `NodeDetails.tsx` | Export failed | error |
| `NodeDetails.tsx` | Export failed | error |
| `NodeDetails.tsx` | Withdrew {claimedAmount} tDVPN from {claimed} node | success |
| `NodeDetails.tsx` | Withdrawal failed | error |
| `NodeDetails.tsx` | Withdrawal failed | error |
| `NodeDetails.tsx` | {label} copied | success |
| `NodeDetails.tsx` | Could not copy {label} | error |
| `NodeDetails.tsx` | Pricing updated | success |
| `NodeDetails.tsx` | Pricing update failed | error |
| `NodeDetails.tsx` | Pricing update failed | error |
| `NodeDetails.tsx` | Could not show the recovery phrase | error |
| `NodeDetails.tsx` | Could not show the recovery phrase | error |
| `NodeDetails.tsx` | Recovery phrase copied | success |
| `NodeDetails.tsx` | Key file saved | success |
| `NodeDetails.tsx` | Could not save the key file | error |
| `NodeNetworkPanel.tsx` | Port test failed | error |
| `Nodes.tsx` | The search did not finish | warn |
| `Nodes.tsx` | 1 node is back, with its key / {back} nodes are back, with their keys | success |
| `Nodes.tsx` | 1 removal continues / {finishing} removals continue | success |
| `Nodes.tsx` | Found {found} node from your wallet | r.found.length ? success : info |
| `Nodes.tsx` | Could not search for your nodes | error |
| `Nodes.tsx` | Docker is not running | error |
| `Nodes.tsx` | Starting {targets} nodes… | info |
| `Nodes.tsx` | Started {nodes} | success |
| `Nodes.tsx` | Started {fulfilled}, {failed} failed | warn |
| `OnChainSpecs.tsx` | Could not read this computer | error |
| `OnChainSpecs.tsx` | Could not copy | error |
| `Progress.tsx` | The deploy could not be cancelled | error |
| `Progress.tsx` | Save your recovery phrase first | warn |
| `ReportExport.tsx` | (text from the caller) | success |
| `ReportExport.tsx` | (text from the caller) | error |
| `ReportExport.tsx` | (text from the caller) | error |
| `SavedLoginsCard.tsx` | Login for {host} forgotten | success |
| `SavedLoginsCard.tsx` | Could not forget the login | error |
| `SeedPhraseModal.tsx` | Save the recovery phrase first | warn |
| `SeedPhraseModal.tsx` | Recovery phrase copied to clipboard | success |
| `SeedPhraseModal.tsx` | Recovery phrase exported | success |
| `SeedPhraseModal.tsx` | Could not export the phrase | error |
| `Sidebar.tsx` | Users cannot reach your local node | warn |
| `Sidebar.tsx` | Logged out | success |
| `Sidebar.tsx` | Logout failed | error |
| `SolanaNodePanel.tsx` | Node removed | success |
| `SolanaNodePanel.tsx` | Continuing removal without the server | success |
| `SolanaNodePanel.tsx` | Could not skip server cleanup / Could not continue removal | error |
| `SolanaNodePanel.tsx` | Server cleanup complete / Removal step completed | success |
| `SolanaNodePanel.tsx` | Reconnected | success |
| `SolanaNodePanel.tsx` | Reconnect failed | error |
| `SolanaNodePanel.tsx` | Action failed | error |
| `SolanaNodePanel.tsx` | Starting Docker Desktop | info |
| `SolanaNodePanel.tsx` | Could not start Docker Desktop | error |
| `SolanaNodePanel.tsx` | Bond withdrawn | success |
| `SolanaNodePanel.tsx` | Now serving {protocols} | success |
| `SolanaNodePanel.tsx` | Now serving {protocol} | success |
| `SolanaNodePanel.tsx` | Test session passed / Test session failed | r.ok ? success : error |
| `SolanaNodePanel.tsx` | Test session passed / Blocked before reaching the server (nothing spent) / Test session failed | r.ok ? success : r.blockedUpstream ? w |
| `SolanaNodePanel.tsx` | Vouchers redeemed | success |
| `SolanaNodePanel.tsx` | Listing extended 24 h | success |
| `SolanaNodePanel.tsx` | Specs published | success |
| `System.tsx` | Could not read this computer | error |
| `System.tsx` | Could not copy | error |
| `TestEscrowCard.tsx` | Nothing to do yet | info |
| `TestEscrowCard.tsx` | Reclaim partly failed | error |
| `TestEscrowCard.tsx` | Test escrow | success |
| `TestEscrowCard.tsx` | Reclaim failed | error |
| `Topbar.tsx` | Simulation | error |
| `TrustServerKey.tsx` | The new key was not trusted | error |
| `Usage.tsx` | Usage exported | success |
| `Usage.tsx` | Could not export the usage | error |
| `Usage.tsx` | Could not export the usage | error |
| `Wallet.tsx` | Could not copy address | error |
| `Wallet.tsx` | Logged out | success |
| `Wallet.tsx` | Logout failed | error |
| `WalletSetup.tsx` | Wallet created | success |
| `WalletSetup.tsx` | Wallet restored | success |
| `WalletSetup.tsx` | Wallet imported from key file | success |
| `WalletSetup.tsx` | Could not copy address | error |
| `app.ts` | The balance was not updated | warn |
| `app.ts` | Cleared {dropped} stuck node | success |
| `app.ts` | Could not clear stuck nodes | error |
| `app.ts` | Hardware Specs posted On-Chain | success |
| `app.ts` | The deploy could not be cancelled | error |
| `app.ts` | Live Specs unavailable | error |
| `app.ts` | Users cannot connect / Node is listed / Node deployed | p.unreachable ? warn : unverified ? info : success |
| `app.ts` | Deployment failed | error |
| `claim.ts` | Withdrawing from {claimable} node… | info |
| `claim.ts` | Withdrew {claimedAmount} tDVPN from {claimed} node | success |
| `claim.ts` | Withdrew from {claimed}, {failures} failed | claimed > 0 ? warn : error |
| `parts.tsx` | Could not copy | error |

</details>

<details><summary>All confirm dialogs</summary>

| File | Text | Tone |
|---|---|---|
| `HnsResolverControl.tsx` | Turn on the HNS resolver? / Turn off the HNS resolver? | info |
| `ManageDocker.tsx` | Force-quit Docker Desktop? | danger |
| `ManageDocker.tsx` | Stop all Sentinel containers? | warning |
| `ManageDocker.tsx` | Prune dangling images? | info |
| `Network.tsx` | Remove the relay only here? / Remove the relay? | default |
| `NodeDetails.tsx` | Restart {moniker}? | warning |
| `NodeDetails.tsx` | Stop {moniker}? | warning |
| `NodeDetails.tsx` | Remove {moniker}? | danger |
| `Nodes.tsx` | Clear {stuckCount} stuck node? | warning |
| `Nodes.tsx` | Start {targets} nodes? | mode === stop ? warning : info |
| `Sidebar.tsx` | Log out of this wallet? | danger |
| `SolanaNodePanel.tsx` | Skip server cleanup? / Continue removal without the server? | danger |
| `SolanaNodePanel.tsx` | Run a paid test session? | info |
| `SolanaNodePanel.tsx` | Run a paid test from this computer? | info |
| `TrustServerKey.tsx` | Trust the new key of {host}? | warning |
| `Wallet.tsx` | Log out of this wallet? | danger |
| `WalletSetup.tsx` | Replace the current wallet? | danger |
| `claim.ts` | Withdraw rewards from {claimable} node? | info |

</details>

## For the owner to decide (node behaviour, not changed)
- The node page still offers Restart and Stop while the server is off. Neither can work until the server is on.

Tests: `tests/renderer/calm-alerts.test.tsx`, `nodes-matrix.test.tsx`, `first-start-matrix.test.tsx`, `tests/unit/node-health.test.ts`, `subscriptions.test.ts`.

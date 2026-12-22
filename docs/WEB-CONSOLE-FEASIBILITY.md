# Web Console Feasibility — "Run a node" on app.sentinel.co

Research note, 2026-11-27. Question: can Node Manager (Solana, #28b) become the "Run a node"
section of the sentinel.co console (Initia-style SPA; teardown in
`Desktop/sentinel-homepage/research/INITIA-TEARDOWN.md`, not read for this note)?
Answered from this repo's code at v0.3.3. Nothing below is built yet.

## Verdict

**Partly, and fully if the browser gets SSH through a blind relay.** The renderer is already
Electron-free; every action that does real work needs Docker, SSH, the node key and `dvpnctl`
(which exists only inside the node image).

## What's tied to Electron

- Renderer (`src/renderer`, ~16k lines) imports no `fs`/`path`/`child_process`/`electron`/
  ssh2/dockerode/web3. Its only bridge is `window.api` (`src/preload/index.ts`: 85 invoke calls
  + event subscriptions over the 91-entry `IPC` table at `src/shared/types.ts:727`).
  → An HTTP/WS (or browser-SSH) implementation of the same `api` shape reuses the screens.
  Exceptions: `window.api.platform` (`Sidebar.tsx:102`, `ManageDocker.tsx:698`), desktop-only
  calls (`docker.start`, `openSettings`, `cli.openPowerShell`, save-dialog exports), and
  `wallet.create/restore/importKey` (becomes a wallet-adapter connect).
- Main process: dockerode (`docker.ts`), ssh2 + host-key pinning (`ssh.ts`, `host-keys.ts`,
  `ssh-vault.ts`), `safeStorage` for the app wallet / SSH logins / node-key backups
  (`wallet.ts:77`, `ssh-vault.ts:34`, `node-backup.ts:19`), better-sqlite3 metrics, tray,
  updater. 22 files under `src/main` import `electron`.
- CLI server (`cli-server.ts`): NDJSON over a named pipe / unix socket, single active client,
  OS-user permissions only, no auth. Commands in `cli-registry.ts` mirror `ipc.ts` — a second
  hand-written handler table. Fold both into one table before adding an HTTP layer.

## Keys — who signs what

- **User wallet** signs only the funding tx: SOL + 1 tDVPN bond → node key (`deploy.ts:450`).
  Phantom can do this.
- **Node key** = the node's on-chain owner (`deploy.ts:44-45`, `:491-495`). Signs open, list,
  delist, close, withdraw revenue, withdraw bond, pricing — all via `dvpnctl` in the image
  (`dvpnctl.ts:23`, functions at `:303-398`). The daemon signs with it continuously.
  It must live on the node host (`ctl/keys/owner.json`); never in a browser.
- **Open question:** `deploy.ts:491-493` says "an operator equal to the owner needs no grant" —
  the program may allow owner ≠ operator, which would let Phantom be owner. Not verified; check
  the #28 program source for which instructions need owner vs operator.

## Designs, ranked

1. **Browser + blind SSH relay** (added later in the session, preferred for cloud nodes):
   SSH client runs in the page, a WebSocket→TCP relay forwards ciphertext to the server's port
   22. Relay sees no credentials or commands. Covers everything the app does remotely, because
   the remote runtime is just SSH exec (`node-runtime.ts`).
2. **(d) Mix:** browser does wallet/funding/dashboard, a headless companion (main services
   without Electron) does deploy/manage.
3. **(b) Companion only.**
4. **(c) Browser + wallet only:** funding and reads only — node actions are node-key signed.
5. **(a) Hosted backend holding users' SSH logins:** custodial, single target. Rejected.

## Browser feature map (with SSH relay)

| Feature | How | Signer |
|---|---|---|
| Deploy | Docker install + image download + node key + open on chain, over SSH | Phantom funds; node key opens |
| Start/stop/restart/remove | docker over SSH | — |
| Logs, status, CPU/RAM | read over SSH | — |
| Sessions, disconnect | daemon socket via `docker exec` (`dvpnctl.ts:76`) | node key |
| Node wallet balance | chain read | — |
| Top up SOL | plain transfer | Phantom |
| Withdraw earnings | `withdraw-node-revenue` then send node key → Phantom | node key |
| Prices, list/delist | dvpnctl over SSH | node key |
| Shut down + bond back | close → unbond wait → withdraw bond | node key |
| Back up node key | download key file to the user's computer | — |

**Not possible from the browser:** a node on the user's own PC. The relay connects from the
internet; home PCs sit behind NAT/firewalls and run no SSH server by default, and remote steps
assume Linux (`node-runtime.ts:381`, get.docker.com). Own PC stays with the desktop app.

## Security requirements

- Relay: SSH ports only; block localhost, private and link-local ranges (else it reaches our
  own box / internal network); per-user connection + rate limits; stores nothing.
- Browser SSH must pin host keys like `host-keys.ts` (else the relay could impersonate a server).
- XSS on app.sentinel.co = control of every open session → strict CSP, no stored logins
  server-side, confirm destructive actions, recommend a dedicated node login, site runs only
  node commands.
- All inputs through the existing `validate.ts`; remote steps build shell strings
  (e.g. `prebuilt-image.ts:106`).
- A localhost companion (if built) needs Origin allowlist + Host check (DNS rebinding), header
  token not cookie, strict CORS / Private Network Access.

## Chain, image, data

- Devnet only: program, mint, genesis hard-coded in `chain.ts:11-17`.
- Image: `node-manager/dvpnd:prebuilt-0.3.7` from public release `node-image-0.3.7`, SHA-256
  pinned, built from sentinel-dvpnd final6.5 (90014b2) + HNS layer (`prebuilt-image.ts:8-15`).
  Already public as an image; the private upstream source is not shipped.
- #12 (Cosmos) shares screen names (`screens/` diff empty) but has 52 vs 85 preload calls and
  Cosmos signing → share only the outer shell; network switch at the app switcher.
- Browser can read directly: balances (`wallet.ts:240`), node account exists
  (`node-manager.ts:467`), tx/memo history (`recovery.ts:108`, `node-specs.ts:247`).
  Node account fields need a TS decoder for the deployed layout (app uses `dvpnctl node show`;
  layouts differ from the source IDL, `dvpnctl.ts:14-16`). Sessions/redeem/positions/logs are
  daemon-only. Public devnet RPC rate-limits (`solana-client.ts:20-22`) and the Helius key
  can't ship to browsers → need our own read-only RPC proxy. Network-wide stats and
  earnings-over-time need an indexer/API.

## Safe path now (works with what exists)

"Run a node" v1 = explainer + download links to the published v0.3.3 desktop app + read-only
monitoring page. No SSH, no keys, no signing. Owner direction 2026-11-27: SSH management is
still being deliberated; v1 is monitoring of nodes, earnings and the node wallet.

What v1 monitoring can show without SSH (user pastes a wallet / node address, or connects
Phantom read-only):

| Data | Source | Notes |
|---|---|---|
| Node wallet SOL + tDVPN balance | RPC, browser via proxy | `wallet.ts:240` pattern |
| Node registered / closed | RPC `getAccountInfo(node PDA)` | `node-manager.ts:467` |
| Activity: funding, heartbeats, withdrawals, redeems | RPC `getSignaturesForAddress` + memos | `node-specs.ts:247`, `recovery.ts:108` |
| Status, prices, protocols, country, earned revenue (node account fields) | our read-only API running `dvpnctl node show` (no key needed) | project rule: never re-implement the program in TS; layout differs from IDL |
| Leases on the node | our API, `dvpnctl` lease search (`dvpnctl.ts:463`) | read-only |
| Online / reachable from the internet | our API probes the node's public URI | Node Tester style |
| Earnings over time, network ranking | our indexer storing snapshots | history isn't one RPC call |
| Live sessions, unredeemed earnings, logs, CPU/RAM | NOT available | node daemon / server only → SSH or desktop app |

So v1 needs two small backend pieces: a read-only RPC proxy and a read-only API that runs
`dvpnctl` queries (plus a snapshot job for history). Neither holds keys or logins.

## Roadmap after v1

1. 2-3 day prototype: browser → relay → one test node, run a status command.
2. ~2 weeks, first release: connect, node list, status, logs, balance, SOL top-up,
   withdraw earnings, restart.
3. Full table above: ~4-6 weeks one dev (estimate). Deploy and shut-down last (money at risk
   mid-flow); they stay in the desktop app until then.
4. Node-account decoder; companion for own-PC nodes only if wanted.

## Blockers

- Azure subscription disabled (handoff STATE): test-node withdraw + key sweep pending.
- No browser-safe RPC proxy yet.
- Browser SSH library not chosen (ssh2 is Node-only).

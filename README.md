# Sentinel Node Manager — Solana devnet

Desktop app (Electron + React) to host Sentinel dVPN nodes on the **Sentinel Solana
program** (devnet), on this machine (Docker Desktop) or on a VPS over SSH.

| | |
|---|---|
| Program | `J52dyXW3a6mkatvrQct3fo6dA9vqUtcsdBt5gGqrTBXs` |
| Token | tDVPN, Token-2022 mint `Hen2LVP6KooGaXEvdSyCHWghsEY4gLLn7wix8z6zHFSa`, 6 decimals |
| Node image | `node-manager/dvpnd:prebuilt-0.3.7` — `dvpnd` + `dvpnctl` + every protocol binary, linux amd64 + arm64 |
| Protocols | WireGuard, AmneziaWG, V2Ray, Xray, OpenVPN, Hysteria2 |

## Download

> **Work in progress.** The code on `main` is ahead of the latest release (0.3.3): it is the coming 0.4.0, still being
> tested. For a finished build use the downloads below.

Latest release: [**Releases**](https://github.com/Sentinel-Bluebuilder/sentinel-solana-node-manager/releases/latest)

| System | File | Install |
|---|---|---|
| Windows 10/11 x64 | `Sentinel-Node-Manager-0.3.3-win-x64-setup.exe` | Run it. One click, no admin prompt; the app opens when setup ends |
| Windows 11 arm64 | `Sentinel-Node-Manager-0.3.3-win-arm64-setup.exe` | Same as x64 |
| Windows, no install | `Sentinel-Node-Manager-0.3.3-win-x64-portable.exe` | Run it from any folder |
| macOS Apple silicon | `Sentinel-Node-Manager-0.3.3-mac-arm64.dmg` (or `.zip`) | Open, drag to Applications |
| macOS Intel | `Sentinel-Node-Manager-0.3.3-mac-x64.dmg` (or `.zip`) | Open, drag to Applications |
| Ubuntu / Debian | `Sentinel-Node-Manager-0.3.3-linux-amd64.deb` / `-linux-arm64.deb` | `sudo apt install ./<file>.deb` |
| Fedora / RHEL | `Sentinel-Node-Manager-0.3.3-linux-x86_64.rpm` / `-linux-aarch64.rpm` | `sudo dnf install ./<file>.rpm` |
| Any Linux x86_64 | `Sentinel-Node-Manager-0.3.3-linux-x86_64.AppImage` | `chmod +x <file>.AppImage`, then run it (arm64: use the deb or rpm) |

> **Devnet only, unsigned builds.** Tokens on Solana devnet have no value. The installers are not code-signed:
> on Windows choose *More info → Run anyway*; on macOS (13 or later) open the app once, then allow it in
> *System Settings → Privacy & Security → Open Anyway* (macOS 13 and 14: right-click the app → *Open* also works).
> Verify downloads: `sha256sum -c --ignore-missing SHA256SUMS` (SHA256SUMS and the files in one folder).
> What can be proven about a release, and how: [docs/GITHUB-VERIFY.md](docs/GITHUB-VERIFY.md). The standard behind it:
> [docs/GITHUB-PROVABILITY-STANDARD.md](docs/GITHUB-PROVABILITY-STANDARD.md).

**First node in a few clicks:** create a wallet → send it devnet SOL + tDVPN (0.06 SOL and 1 tDVPN per node; the
Get started card shows the address and the live balance) → *Host on this computer* or *Host on a server (SSH)* →
Deploy. No source code and no build: the app downloads the node image once (about 90 MB), checks its SHA-256
against the hash pinned in the app, and loads it into Docker.

- **This computer** needs Docker: Docker Desktop on Windows/macOS, Docker Engine on Linux.
- **A server over SSH** needs a Linux server (x86_64 or arm64) you can reach over SSH; the app installs Docker there
  if it is missing.

**Node images** (also on the release, for running a node without the app):
`sentinel-dvpnd-image-0.3.7-linux-{amd64,arm64}.tar.gz` (`gunzip -c <file> | docker load`).

## How it works

- **Wallet** — a Solana keypair (24-word phrase, or an imported solana-keygen key file),
  encrypted with the OS keychain. It funds nodes and receives their revenue.
- **Deploy** — the app generates a node key (the node's on-chain owner), funds it with
  0.05 SOL and the 1 tDVPN bond, runs `dvpnd init`, pins every protocol to the node's
  5-port block, opens the node on chain (`open_node`) and starts the daemon, which lists
  itself; the listing lasts 24 h and the running daemon renews it before it ends
  (it checks every hour and renews when one hour or less is left).
- **Program calls** go through `dvpnctl` inside the image. The deployed devnet program
  differs from the source IDL, and `dvpnctl` carries the compatibility patches.
- **Changes** (prices, protocol) edit the node's config and restart it; the daemon pushes
  the change on chain (`update_node`) at start-up.
- **Test node** — a throwaway client container pays a voucher channel from your wallet,
  pulls 1 MB through the node, and checks the redeemed revenue on chain.
- **Remove** — redeem, stop, delist, close (bond enters 1 h unbonding), withdraw the bond,
  sweep the node key back to the wallet. Resumes after a restart.
- **Remote hosts** — SSH credentials are never stored; after an app restart use
  `nodes.reconnect` (or the Reconnect prompt on the node page) and remote work resumes.
- **Server IP address changed** (a cloud server restarted without a fixed address): **Reconnect servers**
  with the new address. The app finds the node's folder there, checks that it holds the node's own key and
  that the old address no longer runs the node, then moves the node to the new address. If users reached
  the node at the old IP, its public address follows too (the node restarts and the chain is updated).
  A removal that was waiting goes on by itself. When the old address still has the node, nothing moves:
  stop the node there first, so two copies never run with one key.
- **Reachability** — `nodes.inspect` checks the node the way a client does (signed metadata, TLS
  pin, discoverable) and tells you which ports to open if it is listed but unreachable.

## Run

```sh
npm install
npm run dev            # or: powershell scripts/restart-dev.ps1 (CLI server on)
```

By default the node image is downloaded (see **Download**). Developers can build it from a Sentinel Solana
source checkout instead: Settings → Node image → *Build from source*, then set the source folder.

## CLI and end-to-end test

The app exposes every function over a local CLI server (`bin/sentinel-node-manager.js`,
or the in-app CLI screen). **Every command, with arguments, replies and examples: [docs/CLI.md](docs/CLI.md).**

`tests/e2e/cli-e2e.mjs` drives them from the user's side and re-verifies every chain effect
against devnet RPC. `tests/e2e/cli-rest.mjs` covers the commands the first one does not reach,
one phase at a time; its last phase fails for any command that was never seen working:

```sh
node tests/e2e/cli-e2e.mjs                 # full run, local target
node tests/e2e/cli-e2e.mjs --finish        # after unbonding / channel grace: bond back, refunds
node tests/e2e/cli-e2e.mjs --target remote --ssh-host H --ssh-user U --ssh-key KEY
node tests/e2e/cli-rest.mjs --help          # the phases and their order
node tests/e2e/cli-args.mjs                 # every option of every command: given, missing, wrong, unknown id
node tests/e2e/cli-combos.mjs --logins F    # deploy.start with every login and option; changing commands repeated
```

Reports land in `tests/e2e/reports/`. Unit tests: `npm test` (CLI parser, secret
scrubber, TOML patchers, program decoding, keys).

CLI conventions: every flag a command accepts is declared, so a mistyped flag fails
loudly instead of running the un-flagged action; `help <command>` prints one command;
`nodes.sweepTestChannels --dry-run` previews; settings read over the pipe never carry
RPC API keys.

Function-by-function map from the Cosmos app: `docs/SOLANA-MAPPING.md`.
Network page, relay and the port check before a server deploy: `docs/NETWORK.md`.

## Contributing

Report a bug, suggest an idea or send code: [CONTRIBUTING.md](CONTRIBUTING.md). Security problems: [SECURITY.md](SECURITY.md).

## Licences and notices

Built on Sentinel. https://sentinel.co

This repository is under the [Sentinel dVPN License](LICENSE). Third-party components keep their own licenses: see
[CREDITS.md](CREDITS.md).

- The node daemon and CLI inside the node image (and the server files on the release) come from the Sentinel source
  tree and are under the **Sentinel dVPN License**. Their source is not part of this repository. The image
  carries their licence and the licences of its other programs (Xray-core MPL-2.0, Hysteria, hnsd,
  amneziawg-tools GPL-2.0, amneziawg-go, wireguard-go) at `/usr/share/licenses/node-image/`.
- npm packages the app ships: `THIRD-PARTY-NOTICES.md`. Regenerate it with
  `node tools/gen-notices.mjs` after any dependency change.

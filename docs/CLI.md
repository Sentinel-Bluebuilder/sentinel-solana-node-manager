# Command line reference

Everything the app does can be done from a terminal or a script. The commands run **inside the running
desktop app**: the client only sends them. This page lists every command, checked against
`src/main/services/cli-registry.ts`. A unit test (`tests/unit/cli-docs.test.ts`) fails when a command or an
argument is missing here or no longer exists.

- [Start the server](#start-the-server)
- [Use the client](#use-the-client)
- [Rules for arguments](#rules-for-arguments)
- [Replies, failures and exit codes](#replies-failures-and-exit-codes)
- [Security](#security)
- [Write your own client](#write-your-own-client)
- [Common tasks](#common-tasks)
- [What differs per system](#what-differs-per-system)
- Commands: [system](#system) · [docker](#docker) · [settings](#settings) · [wallet](#wallet) · [events](#events) ·
  [earnings](#earnings) · [usage](#usage) · [ssh](#ssh) · [deploy](#deploy) · [verify](#verify) · [updater](#updater) · [nodes](#nodes) · [logins](#logins)

The network is **Solana devnet**. tDVPN is a test token.

## Start the server

The app must be running and its command server must be on. Two ways:

1. In the app: **CLI** screen → **Start server**.
2. When the app starts, with both environment variables set. The second one is a deliberate confirmation; without
   it the first is ignored and the app log says so.

   ```sh
   SNM_AUTO_START_CLI=1
   SNM_AUTO_START_CLI_TOKEN=i-understand-this-opens-a-local-control-channel
   ```

The server runs inside the app, so it stops when the app quits.

## Use the client

The client is one file, `bin/sentinel-node-manager.js`, and needs Node.js. An installed app has it in its resources folder:
on Windows **CLI** screen → **Open in PowerShell** starts it, on macOS and Linux **Copy terminal command** gives the full line for
your terminal. From the project folder:

```sh
node bin/sentinel-node-manager.js                     # interactive prompt
node bin/sentinel-node-manager.js -e "nodes.list"     # run one command and exit (long form: --exec)
node bin/sentinel-node-manager.js --agent             # same as the prompt, shown as "AI agent" in the app
node bin/sentinel-node-manager.js --help
```

Lines piped into it run one after another:

```sh
printf 'wallet.get\nnodes.list\nexit\n' | node bin/sentinel-node-manager.js
```

In the prompt, `help` lists every command, `help <command>` explains one, and `exit` or `quit` leaves.

The client finds the app through a small file the app writes while the server runs. To point it somewhere else, set
`SENTINEL_NODE_MANAGER_CLI_ENDPOINT` to the pipe or socket path.

**One client at a time.** The first terminal or agent to connect gets control and the in-app prompt becomes read-only.
Anyone who connects after that can only watch: they see each command and its reply, with secrets replaced by `***`.
When the active client leaves, the in-app prompt works again.

## Rules for arguments

- `<name>` is given by position, `--name value` by flag. `--name=value` works too.
- Names are case sensitive, and a flag the command does not have is an error. A typo never runs the command without it.
- Too many arguments are an error. Put a value with spaces in quotes: `--moniker "My node"`.
- In double quotes, `\"` and `\\` are the only escapes. Single quotes take everything as it is. An unquoted Windows path
  keeps its backslashes: `--file C:\keys\node.json`.
- Switches such as `--dry-run` take no value. To turn one off in a script, write `--dry-run=false` (with the equals sign).
- A value that begins with `--` must use the equals form: `--memo=--hello`.
- Amounts are in whole coins (`1.5` = 1.5 tDVPN), not base units. tDVPN has 6 decimals and SOL has 9; an amount with more is refused, never rounded.
- `<nodeId>` is this app's id for a node, from `nodes.list`. `<nodeAddress>` is its address on Solana (`nodePda`).
- Files named in a flag are read by the **app**, on the app's computer. Use full paths.

Your shell reads quotes too. This form works in bash, zsh, cmd.exe and every PowerShell: double quotes around the whole command,
single quotes inside.

```sh
node bin/sentinel-node-manager.js -e "wallet.importKey --file 'C:\my keys\key 1.json'"
```

JSON (`settings.set`) needs double quotes inside, which the PowerShell built into Windows (5.1) removes. Type such a command into the
interactive prompt, or pipe it in. In bash and zsh: `-e 'settings.set --json "{\"stopNodesOnQuit\":false}"'`.

## Replies, failures and exit codes

A reply is JSON, except `help`, `wallet.qrSvg` (SVG text) and commands that return nothing, which print `(ok — no value)`.

A command can fail in two ways:

- **It could not run**: a wrong argument, an unknown node. The client prints the error text.
- **It ran and was refused or did not work**: the reply holds `"ok": false` and `"error"`
  (the Docker Desktop commands say `"started": false` or `"quit": false`).

| Exit code of `-e` | Meaning |
|---|---|
| 0 | It worked |
| 1 | Either kind of failure above, or the connection failed |
| 2 | The app's command server was not found |
| 3 | Another client is in control |
| 4 | The app has a password and none, or a wrong one, was given |

Two replies need a look at the content, because the exit code stays 0: `deploy.cancel` (`true` / `false`) and
`nodes.adopt` (`outcome`).

The reply goes to standard output and everything else (connection messages, what others do) to standard error, so
`-e` can be piped straight into a JSON tool.

In the interactive prompt and with piped lines, a failed command does not stop the next one.

## Security

- **Whoever can connect controls the wallet and the nodes.** On Linux and macOS only your user can open the socket. The Windows
  pipe is named after your user.
- **With an app password set, the command line asks for it too.** The client prompts for it, with the typed text hidden. For
  scripts, set `SNM_APP_PASSWORD` in the environment. With no terminal to ask in, the client stops with exit code 4. After
  3 wrong tries the connection closes. After 5 wrong passwords in a row, from the app or the command line, every try waits
  one minute. Locking the app, or setting or changing its password, signs every connected client out: it must connect
  again and give the password.
- Passwords and recovery phrases on a command line can stay in your shell history. Prefer `--ssh-key-file`, and type phrases into
  the interactive prompt.
- These replies contain a secret in plain text: `wallet.create` and `nodes.revealMnemonic`.
- Watchers and the in-app screen see secrets as `***`. `settings.get` never shows RPC keys. `deploy.status` never shows a phrase.

## Write your own client

Connect to the pipe or socket and exchange one JSON object per line (UTF-8, ending in `\n`, 1 MiB at most).

```text
→ {"type":"hello","client":"agent"}
← {"type":"welcome","endpoint":"…","sessionStartedAt":"…","mode":"active"}
→ {"type":"run","line":"nodes.list","id":1}
← {"type":"event","event":{"seq":4,"ts":"…","source":"agent","kind":"input","text":"$ nodes.list"}}
← {"type":"event","event":{"seq":5,"ts":"…","source":"agent","kind":"ok","text":"[]"}}
← {"type":"result","ok":true,"text":"[]","id":1}
→ {"type":"bye"}
← {"type":"goodbye"}
```

- `client` is `shell` or `agent`. `id` is optional (text or number) and comes back in the result.
- `text` in a result is itself a string: parse it again to get the JSON.
- Commands on one connection run strictly in order.
- If someone else is in control you get `{"type":"busy","holder":"shell"}` and then a welcome with `"mode":"watcher"`.
- If the app has a password, send it in the hello: `{"type":"hello","client":"agent","password":"…"}`. Without it, or with a wrong
  one, the answer is `{"type":"auth-required","error":"…","retry":true}`. Send the hello again. `"retry":false` means the
  connection closes now.
- Events are copies for watchers, with secrets removed. Use the `result` for your own data.
- Some commands take minutes (`nodes.test`, `nodes.setProtocol`, a first deploy). Allow at least 7 minutes before giving up.

## Common tasks

**Start the first node on this computer**

```text
wallet.create                          # write the phrase down; send SOL and tDVPN to the address
wallet.refreshBalance                  # at least 0.06 SOL and 1 tDVPN
system.report                          # dockerReachable must be true
deploy.start --target local --moniker my-node --gb 0.002 --hr 0.001 --service wireguard --port 20000
deploy.status <jobId>                  # repeat until phase is "done"
nodes.test <nodeId>                    # a real paid session
```

Users can only reach the node when the port block (here 20000 to 20004, TCP and UDP) is open in the router and firewall.

**Start a node on a server**: the same, with `--target remote --ssh-host 1.2.3.4 --ssh-user root --ssh-key-file /path/key`.

**Serve several protocols**: `nodes.setProtocols <nodeId> --protocols wireguard,v2ray,xray`. The first one is the primary.
The node then needs more ports: 1, plus 3 each for V2Ray and Xray, plus 1 for each other protocol.

**Use your nodes on a new computer**

```text
wallet.restore --mnemonic "…"
nodes.discover                         # finds the nodes this wallet paid for
nodes.recoveryServers                  # the servers they run on
nodes.adopt --ssh-host 1.2.3.4 --ssh-user root --ssh-key-file /path/key --remember
```

Copying the app's own folder is not a backup. The wallet, the node keys and the saved logins in it are encrypted with a key that the
system keeps elsewhere: the keyring on Linux (`~/.local/share/keyrings`, opened by your login password), the login keychain on macOS,
your Windows user on Windows. Without that key the copy cannot be read. Keep the recovery phrase or the key file of the wallet, and the phrase of
each node that has one.

**After restarting the app**, server logins are gone unless they were saved:
`nodes.reconnect --ssh-host 1.2.3.4 --ssh-user root --ssh-key-file /path/key --remember`.

**Remove a node and get the bond back**

```text
nodes.remove <nodeId>                  # replies at once; the steps run in the background
nodes.get <nodeId>                     # removalStage, unbondsAt, removalError
nodes.withdrawBond <nodeId>            # optional: the app does this itself when the bond unlocks
```

Keep the app running, or open it again after the bond unlocks (1 hour on devnet). The node disappears from `nodes.list` when all
is done.

**The server is gone**: run `nodes.remove` anyway. The bond and the node's funds come back without the server. If the removal
waits at any stage because of the server, run `nodes.forgetServer <nodeId>`: it goes on without it.

## What differs per system

| | Windows | macOS | Linux |
|---|---|---|---|
| Connection | `\\.\pipe\sentinel-node-manager-solana-<user>` | `~/.sentinel-node-manager-solana/cli.sock` | same as macOS |
| App data and `cli-endpoint.json` | `%APPDATA%\sentinel-node-manager-solana` | `~/Library/Application Support/sentinel-node-manager-solana` | `~/.config/sentinel-node-manager-solana` (or `$XDG_CONFIG_HOME`) |
| `docker.start`, `docker.quit`, `docker.forceQuit` | Docker Desktop | Docker Desktop | Refused, with the `systemctl` command to use |
| `docker.forceQuit` also stops | **every WSL distribution** (`wsl --shutdown`) | nothing else | |
| `dockerSocket` setting | named pipe, such as `//./pipe/docker_engine` | socket file | socket file |

Everything else behaves the same on all three.

# Commands

Words used below. **Sends a transaction**: it changes something on Solana and costs a small SOL fee. **Spends**: money leaves
the wallet. **Needs Docker**: on this computer for a local node, on its server for a remote one. Fields marked `?` can be missing.

## system

### `system.report`

This computer and its Docker, in one snapshot. Read only.

Usage: `system.report [--memory-hardware]`

| Argument | Required | Meaning |
|---|---|---|
| `--memory-hardware` | no | Also read the memory modules. Slower |

Returns `osCompatible`, `osLabel`, `platform`, `arch`, `memoryMb`, `memoryOk`, `freeMemoryMb`, `cpuModel`, `cpuCores`, `cpuSpeedMhz`,
`diskFreeGb`, `diskOk`, `dockerInstalled`, `dockerVersion?`, `dockerReachable`, `dockerError?`, `dockerReason?`, `dockerDesktop?`,
`wsl2Backend`, `cqap`, `cqapDetail?`.

### `system.exportDiagnostics`

Writes a support file (zip) to the system's temporary folder: the app's data without secrets, its settings without RPC keys, and logs.

Usage: `system.exportDiagnostics`

Returns `{ ok, path }`, or `{ ok: false, error }`. A second export on the same day replaces the first.

### `program.status`

The settings of the dVPN program on Solana and whether parts of it are paused. Read only. Needs Docker on this computer.

Usage: `program.status`

Returns `params` (bond, fees, waiting periods), `status` and `image` (version of the node image's tool).

## network

What this computer's connection can do, and how a node here becomes reachable. Background: `docs/NETWORK.md`.

### `network.status`

Reads the network and says whether it can host a node. Takes 5 to 30 seconds. Changes nothing.

Usage: `network.status [--fresh]`

| Argument | Required | Meaning |
|---|---|---|
| `--fresh` | no | Read again instead of giving a reading under a minute old |

Returns `{ facts, verdict, outside? }`. `verdict.code` is `reachable`, `direct`, `ports`, `two-routers`,
`carrier`, `vpn`, `unknown` or `offline`; `verdict.sure` is `false` when it is the likely reading, not a
measured one. `facts.missing` lists what did not answer.

### `network.checkPort`

Asks computers in three parts of the world to connect to a TCP port here. When no node uses the port, the app
answers on it during the check. UDP cannot be checked this way: use `nodes.test`.

Usage: `network.checkPort --port 20000`

| Argument | Required | Meaning |
|---|---|---|
| `--port` | yes | Port, 1024 to 65535 |

Returns `{ host, port, state, from, tried, by?, error? }`. `state` is `open`, `closed` or `unknown` (the
checking service gave no answer, or nobody got through while no node used the port: this computer's firewall can stop the app and still let a
node through; `error` says which).

### `network.checkServer`

Do users reach a node's ports on a server? The server counts what arrives, TCP and UDP, port by port, so nothing is installed and nothing
has to run there. The ports are open in the server's own firewall for 90 seconds. What does not arrive was stopped by the provider's firewall.
`deploy.start` does the same check before it pays.

Usage: `network.checkServer --ssh-host 203.0.113.7 --ssh-key-file ~/.ssh/id_ed25519 --ports 41000-41004`

| Argument | Required | Meaning |
|---|---|---|
| `--ssh-host` | yes | Address of the server |
| `--ssh-user` | no | Default `root` |
| `--ssh-port` | no | Default 22 |
| `--ssh-key-file` | no | Path of a private key file |
| `--ssh-password` | no | Password. Without key and password a saved login is used |
| `--ports` | yes | One port or one range, 31 ports at most |
| `--host` | no | Address the node will publish. Default: the server's |

Returns `{ ok, address, ports, tcpBlocked, udpBlocked, busy, message?, unproven? }`. `message` says what to open. `unproven` means the
check could not decide, for example because this computer's own network stops the connections; `ok` is `true` then.

### `network.checkNode`

Asks computers in three parts of the world to connect to a node's public address, TCP only. For a node here or on a server.

Usage: `network.checkNode <id>`

| Argument | Required | Meaning |
|---|---|---|
| `<id>` | yes | Node id |

Returns the same as `network.checkPort`.

### `network.node`

The network a node runs on. A node here gives this computer's network. A node on a server is read over its SSH login, which changes
nothing there, and one reading is kept for ten minutes.

Usage: `network.node <id> [--fresh]`

| Argument | Required | Meaning |
|---|---|---|
| `<id>` | yes | Node id |
| `--fresh` | no | Read again instead of the reading kept for ten minutes |

Returns `place` (`here` or `server`), `address`, `code` (the verdict, for a node here) and `facts` in the form of `network.status`.
`problem` says why a server's own facts are missing: `login` (no SSH login for it) or `failed` with a `message`.

### `network.openPorts`

Forwards ports on the home router to this computer, TCP and UDP, through UPnP. If one port fails, all are
taken back. An entry that leads to another device is never replaced.

Usage: `network.openPorts --ports 20000-20004`

| Argument | Required | Meaning |
|---|---|---|
| `--ports` | yes | One port or one range, 31 ports at most |

Returns `{ ok, opened, error? }`.

### `network.closePorts`

Removes the entries `network.openPorts` made. Entries of other programs stay.

Usage: `network.closePorts --ports 20000-20004`

| Argument | Required | Meaning |
|---|---|---|
| `--ports` | yes | One port or one range, 31 ports at most |

Returns `{ ok, closed, error? }`, with the number of entries removed.

## relay

A server of yours takes the node's ports on its public address and sends them to this computer through a
tunnel. One relay per computer, for up to all of its nodes. How to choose a server: `docs/NETWORK.md`.

### `relay.status`

The relay of this computer. Does not contact the server.

Usage: `relay.status`

Returns `{ relay, state, handshakeAgeSec?, receivedBytes?, sentBytes?, nodeIds, otherNodes }`. `state` is `none`,
`working`, `no-tunnel`, `ports-closed` (the tunnel is up, but the server passes nothing on), `stopped`, `docker-off` or
`damaged` (the saved settings cannot be used: set the relay up again). `otherNodes` counts nodes of other wallets on this computer.

### `relay.checkServer`

Logs in and checks that the server can be a relay: Linux with systemd, public IPv4 address, WireGuard, free
ports. Changes nothing on it.

Usage: `relay.checkServer --ssh-host 203.0.113.7 --ssh-key-file ~/.ssh/id_ed25519`

| Argument | Required | Meaning |
|---|---|---|
| `--ssh-host` | yes | Server address |
| `--ssh-user` | no | User, default `root` |
| `--ssh-port` | no | SSH port, default 22 |
| `--ssh-key-file` | no | Private key file |
| `--ssh-password` | no | Password |
| `--ports` | no | Port ranges, default `20000-20100` |

Returns `{ ok, os?, publicIp?, checks, otherRelay?, error? }`. Without key and password a saved login is used.

### `relay.setup`

Installs WireGuard and nftables on the server when missing, sets up the tunnel, starts the relay container
here, and checks every node port through the server's public address. A first setup that fails takes back what
it made. Running it again keeps the keys and applies the ports.

Usage: `relay.setup --ssh-host 203.0.113.7 --ssh-key-file ~/.ssh/id_ed25519 --remember`

| Argument | Required | Meaning |
|---|---|---|
| `--ssh-host` | yes | Server address |
| `--ssh-user` | no | User, default `root` |
| `--ssh-port` | no | SSH port, default 22 |
| `--ssh-key-file` | no | Private key file |
| `--ssh-password` | no | Password |
| `--ports` | no | Port ranges, default `20000-20100` |
| `--remember` | no | Keep the login, encrypted by the operating system |
| `--replace` | no | Take over a server that relays for another computer |

Returns `{ ok, relay?, ports?, error? }`. When only the provider's firewall is closed, `ok` is `false`, the relay
stays set up, and `ports` lists what is blocked: open it and run `relay.recheck`.

### `relay.recheck`

Checks the tunnel and the ports again. Changes nothing.

Usage: `relay.recheck`

| Argument | Required | Meaning |
|---|---|---|
| `--ssh-host` | no | Server address |
| `--ssh-user` | no | User, default `root` |
| `--ssh-port` | no | SSH port, default 22 |
| `--ssh-key-file` | no | Private key file |
| `--ssh-password` | no | Password |

Returns the same as `relay.setup`. The login is only needed when it is not saved.

### `relay.repair`

Runs the setup again with the same server and ports, for a server that was reinstalled or a tunnel that does
not come back.

Usage: `relay.repair`

| Argument | Required | Meaning |
|---|---|---|
| `--ssh-host` | no | Server address |
| `--ssh-user` | no | User, default `root` |
| `--ssh-port` | no | SSH port, default 22 |
| `--ssh-key-file` | no | Private key file |
| `--ssh-password` | no | Password |
| `--replace` | no | Take the server over when it relays for another computer, or this computer lost its relay key |

Returns the same as `relay.setup`. The login is only needed when it is not saved.

### `relay.useFor`

Gives a node on this computer the relay's address. The node restarts, and the command waits until the chain
shows the new address. Ports the relay does not carry yet are added on the server first.

Usage: `relay.useFor <nodeId>`

| Argument | Required | Meaning |
|---|---|---|
| `<nodeId>` | yes | Node id |

Returns `{ ok, error? }`. To deploy a new node behind the relay, pass the relay's address: `deploy.start --host 203.0.113.7`.

### `relay.remove`

Takes the relay down on the server and here. This wallet's nodes get the public address of this connection back
and restart. Installed packages stay on the server.

Usage: `relay.remove`

| Argument | Required | Meaning |
|---|---|---|
| `--ssh-host` | no | Server address |
| `--ssh-user` | no | User, default `root` |
| `--ssh-port` | no | SSH port, default 22 |
| `--ssh-key-file` | no | Private key file |
| `--ssh-password` | no | Password |
| `--forget-server` | no | Only clean this computer, for a server that is gone |

Returns `{ ok, moved, serverCleaned, error? }`, with the number of nodes that got a new address.

## docker

These act on Docker **on this computer**, never on a server.

### `docker.overview`

Docker's version, resources, and the containers and images of this app. Read only.

Usage: `docker.overview`

Returns `reachable`, `version?`, `apiVersion?`, `os?`, `arch?`, `kernel?`, `serverTime?`, `totalMemoryMb?`, `ncpu?`, `rootDir?`,
`containers` (`total`, `running`, `paused`, `stopped`), `images` (`count`, `sizeBytes`), `sentinelContainers`, `sentinelImages`, `desktop?`,
`error?`, `reason?`. When Docker is off, `reachable` is `false`; the command itself still succeeds.

### `docker.diskSpace`

Reads disk usage for this Docker engine.

Usage: `docker.diskSpace`

Returns `images`, `containers`, `volumes`, and `buildCache`. Each category includes the object count, bytes used, and reclaimable bytes when available. Image usage accounts for shared layers.

### `docker.start`

Opens Docker Desktop. It replies as soon as Docker Desktop was launched; check `docker.overview` until `reachable` is `true`.

Usage: `docker.start`

Returns `{ started, launchPath?, error? }`. On Linux: `started: false` and the `systemctl` command to use.

On Windows, Docker Desktop can wait in its own window ("Privileged helper service is not running") when its service was stopped. Choose
**Start service** there.

### `docker.quit`

Asks Docker Desktop to close, like its own Quit menu. **Every container on this computer stops**, not only nodes.

Usage: `docker.quit`

Returns `{ quit, error? }`. `quit: true` means that its engine has stopped, or was already stopped. The command waits for that, up to
about 45 seconds after the request. `quit: false` with an error means that Docker Desktop is still running. Without Docker Desktop installed: `quit: false`.

### `docker.forceQuit`

Kills a Docker Desktop that hangs. Use `docker.quit` first. **Every container stops**, and on Windows every WSL distribution is shut
down as well, so unsaved work in WSL is lost.

Usage: `docker.forceQuit`

Returns `{ quit, steps: [{ name, ok, detail? }], error? }`. `quit` is `true` only when every step worked. On Windows
a step that ends a program counts as done when that program no longer runs.

### `docker.stopAllSentinel`

Stops every running node container on this computer. The nodes stay listed on chain until their listing runs out. `nodes.start`
brings one back.

Usage: `docker.stopAllSentinel`

Returns `{ stopped, failed }`. Fails when Docker cannot be reached.

### `docker.prune`

Deletes untagged leftover images, **including those of other projects**. Named images are kept.

Usage: `docker.prune`

Returns `{ removed, reclaimedBytes }`.

## settings

### `settings.get`

All settings. RPC keys are hidden.

Usage: `settings.get`

Returns the fields listed under `settings.set`.

### `inspect.state`

Screen inspection: whether its port is open, the port, and `portFile` (holds the token; never printed).
Turn it on or off with `settings.set --json '{"screenInspection":true}'`. How it works: `docs/SCREEN-INSPECTION.md`.

Usage: `inspect.state`

Returns `{ on, port, headless, portFile, turnOn }`.

### `settings.set`

Changes the fields you name and keeps the rest. One invalid field and nothing is changed.

Usage: `settings.set --json '{"stopNodesOnQuit":false}'`

| Argument | Required | Meaning |
|---|---|---|
| `--json` | yes | A JSON object with the fields to change |

| Field | Accepts | Default |
|---|---|---|
| `rpcUrls` | List of `https://` addresses, tried in order (`http://` only for localhost or a private network; nodes run in Docker and skip a localhost address). `[]` restores the default list | built-in list |
| `priorityFeeMicroLamports` | Whole number, 0 to 10000000 | built in |
| `nodeImageSource` | `prebuilt` (download) or `source` (build) | `prebuilt` |
| `upstreamDir` | Folder of the node source, only for `source`. It must hold a `sentinel-dvpnd` folder | |
| `dockerSocket` | Docker's pipe or socket; `""` finds it automatically | `""` |
| `screenInspection` | `true` opens the screen inspection port (loopback, token, read-only); `false` closes it at once | `false` |
| `rpcMaxPerSecond` | Most calls a second to each RPC server: whole number, 0 to 50. 0 is automatic. The public server never gets more than it allows | 0 |
| `walletRefreshIntervalSec` | Whole number, 10 to 600. This and the next seven are the jobs of `poll.show`, in seconds | 60 |
| `nodeRefreshIntervalSec` | Whole number, 15 to 600 | 60 |
| `hiddenRefreshIntervalSec` | Whole number, 60 to 3600 | 300 |
| `leaseRefreshIntervalSec` | Whole number, 60 to 3600 | 60 |
| `scanIntervalSec` | Whole number, 60 to 7200 | 600 |
| `networkRefreshIntervalSec` | Whole number, 60 to 3600 | 300 |
| `leaseEndIntervalSec` | Whole number, 60 to 3600 | 600 |
| `rpcCheckIntervalSec` | Whole number, 15 to 3600 | 60 |
| `stopNodesOnQuit` | `true` / `false` | `false` |
| `stopCliServerOnQuit` | `true` / `false`; no effect any more, kept for old scripts | `true` |
| `minimizeToTrayOnClose` | `true` / `false` | `true` |
| `seenOnboarding`, `trayHintShown` | `true` / `false`; the app's own markers | `false` |

Returns all settings after the change. Fails on an unknown field or a value outside its range.

### `settings.chainHealth`

Tests every RPC address in the settings. Read only.

Usage: `settings.chainHealth`

Returns a list of `{ rpcUrl, reachable, latencyMs?, chainId?, blockHeight?, error? }`. Keys in `rpcUrl` are hidden.

### `settings.nodesOnOldRpc`

How many nodes still use an RPC server that is no longer in Settings. `nodes.restart` moves a node to the current one.

Usage: `settings.nodesOnOldRpc`

Returns `{ nodes }`.

### `settings.rpcUsage`

Counts what the app asked each RPC server since midnight. Calls of the nodes themselves are not in it. Read only.

Usage: `settings.rpcUsage`

Returns `fromMemory` (account reads that needed no call) and `servers`, a list of `{ host, day, calls, refused, failed, credits, methods, lanes, resting?, lastOkAt?, latencyMs? }`.
`resting` is there while the app leaves a server alone: `{ until, kind, why }`, where `kind` is `busy`, `credits` or `down`.

### `poll.show`

Shows how often the app reads the chain by itself. Read only.

Usage: `poll.show`

Returns `jobs`, a list of `{ job, seconds, default, min, max, kind }`, `callsPerDay`, an estimate of the app's own calls with the window in use all day, and `callsPerDayAway`, the same while you are away. The nodes' own calls are not in them.

| Job | What is read |
|---|---|
| `wallet` | SOL and tDVPN of the wallet |
| `nodes` | Status, revenue and balances of your nodes |
| `hidden` | Slowest pace of the two above while the window is hidden, or after 5 minutes without mouse or keyboard |
| `leases` | Leases on record, while a page shows them |
| `scan` | New leases, plans and subscribers, while a page shows them |
| `network` | All nodes of the network, for the globe |
| `settle` | The exact end of a lease that just ended |
| `rpc` | The check of the RPC servers, while the Settings page is open |

### `poll.set`

Changes one or more of them. Nothing is saved if one is wrong.

Usage: `poll.set wallet=60 nodes=120`

| Argument | Required | Meaning |
|---|---|---|
| `<job>` | yes | `job=seconds`, one or more |

Returns the same as `poll.show`. It works at once, without a restart.

### `poll.reset`

Puts jobs back to their default.

Usage: `poll.reset wallet`

| Argument | Required | Meaning |
|---|---|---|
| `<job>` | no | One or more jobs; none means all |

Returns the same as `poll.show`.

### `poll.run`

Runs a timer now and waits for it. Read only.

Usage: `poll.run nodes`

| Argument | Required | Meaning |
|---|---|---|
| `<job>` | no | `wallet` or `nodes`; none means both |

Returns a list of `{ name, at, ms, ok }`. Fails if a job fails.

### `poll.watch`

Watches the timers and checks that each keeps its pace. Read only.

Usage: `poll.watch --seconds 150 --hidden`

| Argument | Required | Meaning |
|---|---|---|
| `--seconds` | no | How long to watch, 10 to 3600. Default 150 |
| `--hidden` | no | Behave as with a hidden window meanwhile |

Returns `jobs`, a list of `{ name, everySec, runs, shortestGapSec, ok, why }`, and `runs`. Fails if a job runs too early or not at all.

## security

The optional app password. While the app is locked, every command outside this group is refused with
`The app is locked. Enter the app password first.` Nodes keep running. A password typed in a shell can stay in the
history of that shell; the window is the safer place to set one.

### `security.status`

Whether the app has a password, and whether it must be entered now.

Usage: `security.status`

Returns `{ on, locked }`.

### `security.unlock`

Unlocks the app. Does nothing when it is not locked.

Usage: `security.unlock --password "..."`

| Argument | Required | Meaning |
|---|---|---|
| `--password` | yes | The app password |

Returns the same as `security.status`. A wrong password is refused.

### `security.lock`

Locks the app and its window. Refused while a node is being deployed, and without an app password.

Usage: `security.lock`

Returns the same as `security.status`.

### `security.setPassword`

Sets the app password, or changes it. **A forgotten password cannot be reset**: save the recovery phrase or key file first.

Usage: `security.setPassword --password "..." [--current-password "..."]`

| Argument | Required | Meaning |
|---|---|---|
| `--password` | yes | The new password, at least 8 characters |
| `--current-password` | when one is set | The present password |

Returns the same as `security.status`.

### `security.removePassword`

Takes the app password off. The keychain of the computer goes on protecting the keys.

Usage: `security.removePassword --password "..."`

| Argument | Required | Meaning |
|---|---|---|
| `--password` | yes | The present password |

Returns the same as `security.status`.

## wallet

### `wallet.get`

The app's wallet with the balances last read.

Usage: `wallet.get`

Returns `address`, `balanceDVPN`, `balanceSOL?`, `createdAt`, `hasMnemonic`, `secretKind?`. `address` is `null` without a wallet.
`hasMnemonic` means that a secret is stored, of either kind. `secretKind` tells which: `mnemonic` or `keyfile`.

### `wallet.refreshBalance`

Reads the balances from Solana now. Read only.

Usage: `wallet.refreshBalance`

Returns the same fields as `wallet.get`. When Solana cannot be read the command fails with "The balance could not be read: …"; `wallet.get`
still gives the last known balance.

### `wallet.create`

Makes a new wallet. **The recovery phrase is in this reply and is never shown again.** Refused while a wallet is signed in:
save that one, then run `wallet.logout`.

Usage: `wallet.create`

Returns `{ wallet, mnemonic }`. Fails when the computer has no keychain to encrypt the secret.

### `wallet.restore`

Opens a wallet from its recovery phrase. Refused while another wallet is signed in: run `wallet.logout` first.

Usage: `wallet.restore --mnemonic "word1 word2 …" [--path "m/44'/501'/0'"]`

| Argument | Required | Meaning |
|---|---|---|
| `--mnemonic` | yes | 12, 15, 18, 21 or 24 English words |
| `--path` | no | Another address of the phrase. Without it: `m/44'/501'/0'/0'` (Phantom, Solflare). Also `m/44'/501'/0'`, `m/44'/501'`, `solana-keygen` (that tool without a path) and `m/44'/501'/1'/0'` to `m/44'/501'/4'/0'` for further accounts |

Returns the same fields as `wallet.get`. An invalid phrase is refused and the current wallet stays.

### `wallet.importKey`

Opens a wallet from a Solana key file (the JSON list of 64 numbers that `solana-keygen` writes). Refused while another wallet is signed in.
Such a wallet has no recovery phrase: keep the file.

Usage: `wallet.importKey --file /full/path/key.json`

| Argument | Required | Meaning |
|---|---|---|
| `--file` | yes | Path of the key file |

Returns the same fields as `wallet.get`.

### `wallet.send`

**Spends.** Sends tDVPN, SOL or both in one transaction. It is sent at once, without a question, and cannot be undone.

Usage: `wallet.send --to <address> --amount 1.5 [--sol 0.01] [--memo "hello"]`

| Argument | Required | Meaning |
|---|---|---|
| `--to` | yes | Solana wallet address that receives it |
| `--amount` | yes | tDVPN; `0` is fine together with `--sol` |
| `--sol` | no | SOL |
| `--memo` | no | Public text stored with the transaction |

Returns `{ ok, txHash?, height?, gasUsed?, accountRent?, error?, errorCode? }`. `height` is the slot, `gasUsed` the fee in lamports. `accountRent` is what Solana charged, in lamports, to open the tDVPN account of an address that never held any. With `errorCode` `unconfirmed` the payment may have arrived: look up `txHash` before you send again. `errorCode` is one of
`insufficient-funds`, `invalid-amount`, `invalid-address`, `timeout`, `unconfirmed`, `rpc-unavailable`, `chain-mismatch`, `gas-estimation-failed`,
`program-error`, `unknown`. After a `timeout`, look at the balance before you send again: the first one may have arrived.

### `wallet.qrSvg`

Draws a QR code for any text, for example an address.

Usage: `wallet.qrSvg --text <address>`

| Argument | Required | Meaning |
|---|---|---|
| `--text` | yes | What the code contains |

Returns an SVG image as text.

### `wallet.logout`

**Deletes the wallet from this computer. Cannot be undone** without its phrase or key file. Nodes keep running and stay in the list.

Usage: `wallet.logout`

Returns nothing.

## events

### `events.list`

What the app did, newest first: deploys, payments, removals, failures.

Usage: `events.list [--limit 50]`

| Argument | Required | Meaning |
|---|---|---|
| `--limit` | no | How many. Default 50, at most 5000, which is all the app keeps |

Returns a list of `{ id, kind, title, subtitle, timestamp, amountDVPN?, amountSOL?, relatedNodeId?, txHash? }`. `amountSOL` is there for a send that included SOL.

## earnings

All amounts are tDVPN **after** the protocol's fee, counted from the first time this app read the node. Times are milliseconds since 1970.
Removed nodes stay included. Read only.

### `earnings.summary`

The total for a time range, with the bars of the app's chart.

Usage: `earnings.summary [--range 30d] [--split hosting] [--payment p2p] [--nodeId <id>]`

| Argument | Required | Meaning |
|---|---|---|
| `--range` | no | `24h`, `7d`, `30d`, `90d` or `all`. Default `30d` |
| `--split` | no | Bars by `payment` (P2P or subscription), `hosting` (cloud or local), `country` or `none`. Default `hosting` |
| `--payment` | no | Only `p2p` (paid by users) or only `subscription` (paid by providers) |
| `--nodeId` | no | Only this node |

Returns `range`, `start`, `end`, `bucket`, `keys`, `bars`, `earned`, `byType` (`p2p`, `subscription` and `unsorted`, which add up to
everything earned), `previousEarned?` (the same length of time before), `bytes`, `paid`,
`payouts`, `lifetime`, `firstAt?`, `feeBps?` (protocol fee, 100 = 1%), `updatedAt?`, `hours` (24 values, midnight first),
`coversRange` (`false` when the record starts later than the range does).

### `earnings.nodes`

Earnings per node.

Usage: `earnings.nodes [--range 30d] [--nodeId <id>]`

| Argument | Required | Meaning |
|---|---|---|
| `--range` | no | `24h`, `7d`, `30d`, `90d` or `all`. Default `30d` |
| `--nodeId` | no | Only this node, removed nodes included |

Returns a list of `{ nodeId, moniker, country?, target?, host?, removedAt?, earned, p2p, subscription, bytes, lifetime, lastEarnedAt?, trend }`. `trend` is 12
equal steps, oldest first.

### `earnings.payouts`

Money that left the nodes for a wallet, newest first: withdrawals and the final payout of a removal.

Usage: `earnings.payouts [--range all] [--nodeId <id>]`

| Argument | Required | Meaning |
|---|---|---|
| `--range` | no | `24h`, `7d`, `30d`, `90d` or `all`. Default `all` |
| `--nodeId` | no | Only this node, removed nodes included |

Returns a list of `{ id, nodeId, moniker, at, amount, txHash?, kind }`.

### `earnings.payments`

The payments collected on chain, newest first, 5,000 at most. `earnings.export` has all of them.

Usage: `earnings.payments [--type p2p] [--range 30d] [--nodeId <id>]`

| Argument | Required | Meaning |
|---|---|---|
| `--type` | no | `p2p` (from users) or `subscription` (from providers). Default `p2p` |
| `--range` | no | `24h`, `7d`, `30d`, `90d` or `all`. Default `30d` |
| `--nodeId` | no | Only this node |

Returns `total` and `rows`: `{ id, signature, type, at, nodeId, moniker, position, payer?, paid, fee, net }`. `position` is the payment
channel or the lease, `net` what the node received.

### `earnings.fees`

Read the connected wallet’s recorded gross payments, protocol fees, net earnings and receipt gaps, with a breakdown by payment type, node and time. Amounts are in tDVPN. Use `earnings.verifyReceipts` to compare these records with returned chain history.

Usage: `earnings.fees [--range 30d] [--nodeId <id>]`

| Argument | Required | Meaning |
|---|---|---|
| `--range` | no | `24h`, `7d`, `30d`, `90d` or `all`. Default `30d` |
| `--nodeId` | no | Only this node, including an archived node with recorded receipts |

Returns `receipts` (totals and gaps), `keys` (payment types), `bars` (fees per hour, day or week, one value per key), `amounts` (paid, fee, net and count of each bar, in the same order), `byPayment` and `byNode`.

### `earnings.verifyReceipts`

Compare recorded payments with the devnet history for your nodes. The check reads public transaction history and leaves the ledger intact. Checks with a long history can take several minutes.

Usage: `earnings.verifyReceipts [--range 30d] [--nodeId <id>]`

| Argument | Required | Meaning |
|---|---|---|
| `--range` | no | `24h`, `7d`, `30d`, `90d` or `all`. Default `30d` |
| `--nodeId` | no | Only this node, including a verified archived node |

Returns the UTC interval `from` and `through` in epoch milliseconds and the result for each node. The end of the interval is exclusive. Each row includes the history status, unreadable transactions, matched receipts, receipts missing from either side, differences, and fees observed on chain in base units.

### `earnings.subscriptions`

Which subscription plans have which of your nodes, and the income to expect. Reads the chain and asks the providers.
A provider pays a node by the hour through one lease, however many of its plans have the node. Subscribers pay the provider.

Usage: `earnings.subscriptions`

Returns `providers`, each with its `plans` (`address`, `price`, `durationSeconds`, `subscribers`, `nodeIds`, `confirmedAt`) and `leases`
(`nodeId`, `state`, `perHour`, `earned`, `perDay`, `next30Days`, `funded`, `fundedUntil`); `unleased` (nodes no provider pays for),
`next30Days`, `funded` (part of what is expected, never on top of it), `paying`, `readAt`, and `stale` (`true` when Solana could not be read).
A lease with `state: closing` or `ended` has `funded` 0 and no `fundedUntil`: what is left goes back to the provider.

### `earnings.months`

The whole record by calendar month, in local time.

Usage: `earnings.months [--nodeId <id>]`

| Argument | Required | Meaning |
|---|---|---|
| `--nodeId` | no | Only this node, removed nodes included |

Returns a list of `{ month, earned, bytes, paid, payouts, opening, closing, nodes }`. `opening` and `closing` are what was earned but not yet
withdrawn when the month began and ended.

### `earnings.export`

Writes a CSV file to the system's temporary folder.

Usage: `earnings.export [--range all] [--what earnings] [--nodeId <id>]`

| Argument | Required | Meaning |
|---|---|---|
| `--range` | no | `24h`, `7d`, `30d`, `90d` or `all`. Default `all`. Not used for `months` and `leases` |
| `--what` | no | `earnings` (per node per day), `payouts`, `months`, `p2p`, `subscription` (payments) or `leases`. Default `earnings` |
| `--nodeId` | no | Only this node, removed nodes included |

Returns `{ ok, path }`.

## usage

Data served and time connected, from the app's own record of every session. Removed nodes stay in it. Payment types: `subscription`
(through a provider's plan), `gb` and `hour` (peer-to-peer, paid per GB or per hour), `unknown` (the node's image does not report it).
Bytes: `tx` is what users downloaded, `rx` what they uploaded, `mixed` older data whose direction was not recorded. 1 GB = 1,000,000,000 bytes.

### `usage.summary`

Totals and chart bars of a range.

Usage: `usage.summary [--range 24h|7d|30d|90d|all] [--split payment|protocol|node|hosting|country|direction|none] [--measure data|time] [--payment subscription,gb,hour,unknown] [--protocol wireguard,xray] [--hosting cloud|local] [--country FR,IN] [--nodeId <id>]`

| Argument | Required | Meaning |
|---|---|---|
| `--range` | no | `24h`, `7d`, `30d`, `90d` or `all`. Default `30d` |
| `--split` | no | What the bars are split by. Default `payment`. `direction` only with `--measure data` |
| `--measure` | no | `data` (bytes) or `time` (connected seconds) for `bars`, `previous` and `hours`. Default `data` |
| `--payment` | no | Only these payment types, separated by commas: `subscription`, `gb`, `hour`, `unknown` |
| `--protocol` | no | Only these protocols, separated by commas. `unknown` = not reported by the node |
| `--hosting` | no | `cloud` or `local` |
| `--country` | no | Only nodes in these countries: two-letter codes separated by commas |
| `--nodeId` | no | Only this node |

Returns `{ rx, tx, mixed, seconds, sessions, byPayment, bars, keys, previous?, people, hours, leasedSeconds, leaseProviders, incompleteNodes, … }`.
`leasedSeconds` is the time providers had a node reserved; it is not connected time and is not cut by payment type or protocol.

### `usage.nodes`

Usage per node.

Usage: `usage.nodes [--range 24h|7d|30d|90d|all] [--payment subscription,gb,hour,unknown] [--protocol wireguard,xray] [--hosting cloud|local] [--country FR,IN] [--nodeId <id>]`

| Argument | Required | Meaning |
|---|---|---|
| `--range` | no | `24h`, `7d`, `30d`, `90d` or `all`. Default `30d` |
| `--payment` | no | Only these payment types, separated by commas: `subscription`, `gb`, `hour`, `unknown` |
| `--protocol` | no | Only these protocols, separated by commas. `unknown` = not reported by the node |
| `--hosting` | no | `cloud` or `local` |
| `--country` | no | Only nodes in these countries: two-letter codes separated by commas |
| `--nodeId` | no | Only this node |

Returns a list of `{ nodeId, moniker, rx, tx, mixed, seconds, sessions, byPayment, trend, lastUsedAt?, leasedSeconds, users, unnamed, incomplete, … }`.

### `usage.users`

The users of a range. One user is one wallet, however many sessions, nodes and payment types it used. Totals cover the user's whole sessions, as in `usage.sessions`. Sessions whose user the node did not report are added up in `unnamed` and never counted as users.

Usage: `usage.users [--range 24h|7d|30d|90d|all] [--payment subscription,gb,hour,unknown] [--protocol wireguard,xray] [--hosting cloud|local] [--country FR,IN] [--nodeId <id>] [--sort data|time|sessions|nodes|first|last] [--up] [--search <text>] [--limit 50] [--offset 0]`

| Argument | Required | Meaning |
|---|---|---|
| `--range` | no | `24h`, `7d`, `30d`, `90d` or `all`. Default `30d` |
| `--payment` | no | Only these payment types, separated by commas: `subscription`, `gb`, `hour`, `unknown` |
| `--protocol` | no | Only these protocols, separated by commas. `unknown` = not reported by the node |
| `--hosting` | no | `cloud` or `local` |
| `--country` | no | Only nodes in these countries: two-letter codes separated by commas |
| `--nodeId` | no | Only this node |
| `--sort` | no | `data`, `time`, `sessions`, `nodes`, `first` or `last`. Default `data`, largest first |
| `--up` | no | Smallest or oldest first |
| `--search` | no | Only wallets whose address contains this text |
| `--limit` | no | 1 to 500. Default 50 |
| `--offset` | no | How many to skip. Default 0 |

Returns `{ total, rows, unnamed }`, each row `{ user, nodes, paidBy, rx, tx, seconds, sessions, firstAt, lastAt, connected }`. The number of users, new and returning ones, those connected now and users per payment type are in `people` of `usage.summary`.

### `usage.sessions`

Sessions that were open in the range, newest first. Their totals cover the whole session, also the part outside the range.

Usage: `usage.sessions [--range 24h|7d|30d|90d|all] [--payment subscription,gb,hour,unknown] [--protocol wireguard,xray] [--hosting cloud|local] [--country FR,IN] [--nodeId <id>] [--user <wallet>] [--limit 50] [--offset 0]`

| Argument | Required | Meaning |
|---|---|---|
| `--range` | no | `24h`, `7d`, `30d`, `90d` or `all`. Default `30d` |
| `--payment` | no | Only these payment types, separated by commas: `subscription`, `gb`, `hour`, `unknown` |
| `--protocol` | no | Only these protocols, separated by commas. `unknown` = not reported by the node |
| `--hosting` | no | `cloud` or `local` |
| `--country` | no | Only nodes in these countries: two-letter codes separated by commas |
| `--nodeId` | no | Only this node |
| `--user` | no | Only sessions of this wallet |
| `--limit` | no | 1 to 500. Default 50 |
| `--offset` | no | How many to skip. Default 0 |

Returns `{ total, rows }`, each row `{ nodeId, moniker, id, paidBy, protocol, user?, provider?, startedAt, endedAt?, rx, tx, seconds, closeReason? }`.

### `usage.months`

The whole record by calendar month, in local time.

Usage: `usage.months [--payment subscription,gb,hour,unknown] [--protocol wireguard,xray] [--hosting cloud|local] [--country FR,IN] [--nodeId <id>]`

| Argument | Required | Meaning |
|---|---|---|
| `--payment` | no | Only these payment types, separated by commas: `subscription`, `gb`, `hour`, `unknown` |
| `--protocol` | no | Only these protocols, separated by commas. `unknown` = not reported by the node |
| `--hosting` | no | `cloud` or `local` |
| `--country` | no | Only nodes in these countries: two-letter codes separated by commas |
| `--nodeId` | no | Only this node |

Returns a list of `{ month, rx, tx, mixed, seconds, sessions, byPayment, nodes }`.

### `usage.export`

Writes a CSV file to the system's temporary folder.

Usage: `usage.export [--what usage|users|sessions|months] [--range 24h|7d|30d|90d|all] [--payment subscription,gb,hour,unknown] [--protocol wireguard,xray] [--hosting cloud|local] [--country FR,IN] [--nodeId <id>]`

| Argument | Required | Meaning |
|---|---|---|
| `--what` | no | `usage` (per node per day), `users`, `sessions` or `months`. Default `usage` |
| `--range` | no | `24h`, `7d`, `30d`, `90d` or `all`. Default `30d`. Not used for `months` |
| `--payment` | no | Only these payment types, separated by commas: `subscription`, `gb`, `hour`, `unknown` |
| `--protocol` | no | Only these protocols, separated by commas. `unknown` = not reported by the node |
| `--hosting` | no | `cloud` or `local` |
| `--country` | no | Only nodes in these countries: two-letter codes separated by commas |
| `--nodeId` | no | Only this node |

Returns `{ ok, path }`.

## ssh

### `ssh.test`

Logs in to a server once to check the login and that the user is root or may use `sudo` without a password. Changes nothing on the server. The first successful contact stores the server's
fingerprint; if it changes later, the app refuses to connect.

Usage: `ssh.test --host 1.2.3.4 --username root --key-file /path/key`

| Argument | Required | Meaning |
|---|---|---|
| `--host` | yes | Address of the server |
| `--port` | no | SSH port. Default 22 |
| `--username` | yes | User on the server |
| `--password` | no | Password |
| `--key-file` | no | Path of a private key file |
| `--privateKey` | no | The key itself, on one line. Most keys have several lines: use `--key-file` |
| `--passphrase` | no | Passphrase of the key |

Returns `{ ok, message, osInfo?, latencyMs? }`.

### `ssh.forgetHostKey`

Forgets a server's stored fingerprint. Use it only when you know why it changed, for example after reinstalling the server.

Usage: `ssh.forgetHostKey --host 1.2.3.4 [--port 22]`

| Argument | Required | Meaning |
|---|---|---|
| `--host` | yes | Address of the server |
| `--port` | no | SSH port. Default 22 |

Returns `{ ok, host, port }`.

## deploy

### `deploy.start`

**Spends. Sends transactions. Needs Docker.** Creates a node: makes its key, pays its bond and costs, starts it, lists it on chain. It replies
at once; the work goes on in the background.

It takes 0.05 SOL and 1 tDVPN (the bond) from the wallet, and the wallet must hold at least 0.06 SOL. The bond comes back when you remove the node.

Usage: `deploy.start --target local --moniker my-node --gb 0.002 --hr 0.001 --service wireguard --port 20000`

| Argument | Required | Meaning |
|---|---|---|
| `--target` | yes | `local` (this computer) or `remote` (a server) |
| `--moniker` | yes | Public name |
| `--gb` | yes | Price per GB in tDVPN, 0.000001 to 1,000,000,000, at most 6 decimals |
| `--hr` | yes | Price per hour in tDVPN, same limits |
| `--lease` | no | Lease price per hour. Default: same as `--hr` |
| `--service` | one of the two | One of `wireguard`, `amneziawg`, `v2ray`, `xray`, `openvpn`, `hysteria2` |
| `--protocols` | one of the two | Several of them, separated by commas, primary first |
| `--port` | yes | First port of the node's block, 1024 or higher. One protocol takes 5 ports |
| `--host` | no | Public address users connect to. Default: the server's address, or this computer's public IP |
| `--remoteUrl` | no | Other name for `--host` |
| `--country` | no | Two letters, such as `US`. Default: looked up from the IP |
| `--hns` | no | Also resolve Handshake names for the node's users |
| `--node-key` | no | `separate` (default): a new key with its own 24 words; `nodes.revealMnemonic` shows them. `wallet`: the next key of the wallet's recovery phrase, so there is nothing new to save and that phrase brings the node back. Needs a wallet with a phrase, not a key file |
| `--ssh-host` | for `remote` | Address of the server |
| `--ssh-user` | no | Default `root` |
| `--ssh-port` | no | Default 22 |
| `--ssh-key-file` | no | Path of a private key file |
| `--ssh-password` | no | Password |
| `--skip-port-check` | no | Deploy although users cannot get in yet: closed ports on a server, or a blocked connection on this computer |
| `--remember` | no | Remote: keep the SSH login on this computer, encrypted, so the node can be managed after the app restarts. Without it the node needs `nodes.reconnect` after every restart |
| `--ssh` | no | The whole login as JSON instead of the `--ssh-…` flags |

Returns `{ jobId, nodeId }`. On a server the ports are checked first (`network.checkServer`): closed ports stop the deploy, and nothing is paid. On this computer the connection is checked first (`network.status`): a working relay is used by itself when the connection is blocked, and without one the deploy stops before it pays. Refused, before any money moves, when: no wallet, not enough funds, ports outside the range or used by another
node, a fourth node on this computer, another deploy already running on the same machine, or no keychain.

### `deploy.capabilities`

What the node image of this version can do.

Usage: `deploy.capabilities`

Returns `{ multiProtocol, imageTag, singleProtocolWhy? }`. `multiProtocol` is true only when a deploy started now may serve
several protocols: the node image supports them and Settings uses the prebuilt image. When false, `singleProtocolWhy`
says why.

### `deploy.status`

The latest step of a deploy, or of all of them.

Usage: `deploy.status [<jobId>]`

| Argument | Required | Meaning |
|---|---|---|
| `<jobId>` | no | From `deploy.start`. Without it: a list of all |

Returns `{ jobId, nodeId, phase, percent, message, log, mnemonicForBackup?, operatorAddress?, txSig? }`, or `null`. `mnemonicForBackup` is always
hidden here. `phase` ends as `done`, `error` or `cancelled`. **A finished deploy is dropped after 60 seconds** and then gives `null`: use
`nodes.get <nodeId>` from then on.

### `deploy.cancel`

Stops a running deploy. Money already sent to the node comes back by itself; if the bond was already paid, through the normal removal with its
waiting time.

Usage: `deploy.cancel <jobId>`

| Argument | Required | Meaning |
|---|---|---|
| `<jobId>` | yes | From `deploy.start` |

Returns `true`, or `false` when no such deploy is running.

## verify

Checks this app against its public source on GitHub. Reads the public GitHub API without an account. Changes nothing.
What each answer means: `docs/GITHUB-VERIFY.md`.

### `verify.status`

Usage: `verify.status`

Returns the last check of this version. Without one, `checkedAt` is empty, every link is `unread` and only the facts of this
computer are filled in. Does not ask GitHub.

### `verify.run`

Reads GitHub, checks the signed build proof and hashes the files of this installation. Takes 3 to 20 seconds. GitHub allows 60
requests an hour for each address; one check uses about 10, so an answer under 10 minutes old is given again.

When GitHub cannot be read, the answer has `stale` (`offline`, `rate-limited` or `github-error`) with the last check or the facts of
this computer.

Usage: `verify.run --force`

| Argument | Required | Meaning |
|---|---|---|
| `--force` | no | Read GitHub again even when the last check is under 10 minutes old |

Returns `{ checkedAt, stale?, app, proofs, repo, commits, runs, releases, provenance, files, nodeImage, packages }`. Each entry of
`proofs` (`source`, `commit`, `build`, `release`, `computer`) has a `state`: `ok` passed, `bad` does not match, `none` has no proof to
check, `unread` could not be read now. Only `ok` is a pass. `stale` means GitHub could not be read and older facts are shown.

## updater

This version has no update channel. All three say so, and nothing is downloaded or installed.

### `updater.status`

Usage: `updater.status`

Returns `{ stage, version?, percent?, error?, checkedAt? }`.

### `updater.check`

Usage: `updater.check`

Returns the same as `updater.status`.

### `updater.install`

Would install a downloaded update and restart the app.

Usage: `updater.install`

Returns `{ ok: false, error }` in this version.

## nodes

For a node on a server, commands that talk to the node need its login in this session: from the deploy, `nodes.reconnect`, or a saved login.

### `nodes.list`

The nodes of the connected wallet, with their last known state. Nodes belonging to other wallets keep running. The node list is empty while signed out. Earnings, usage, activity and managed Docker containers use the same wallet scope.

Usage: `nodes.list`

Returns a list of nodes. The main fields: `id`, `moniker`, `target`, `host?`, `status` (`online`, `offline`, `loading`, `error`), `country?`, `operatorAddress`
(the node's own key), `nodePda?` (its address on Solana), `port`, `portCount?`, `serviceType`, `serviceTypes?`, `gigabytePriceDVPN`, `hourlyPriceDVPN`,
`leaseHourlyPriceDVPN?`, `balanceDVPN`, `balanceSOL?`, `registeredOnChain`, `handshakeDns?`, `imageTag?`, `lastError?`. During a removal: `removalStage?`, `unbondsAt?`,
`removalError?`, `pendingHostCleanup?`.

Also, mostly for support: `name`, `region?`, `countryName?`, `createdAt`, `startedAt?`, `chainNodeId?`, `tlsSha256?`, `openTx?`, `chainRevenueDVPN?`,
`chainRevenueAt?`, `remoteUrl?`, `runtimeId?` (container), `priceMode?`, and the published hardware: `specs?`, `specsTxHash?`, `specsPublishedAt?`,
`specsPublishPending?`.

### `nodes.get`

One node, with the same fields as in `nodes.list`.

Usage: `nodes.get <nodeId>`

| Argument | Required | Meaning |
|---|---|---|
| `<nodeId>` | yes | Node id |

Returns the node. An id the connected wallet does not own, or that the app does not know, is refused with
`Node not found in the connected wallet.`, as by every node command.

### `nodes.status`

Checks a node now: does it answer, what does Solana say, what is it serving.

Usage: `nodes.status <nodeId>`

| Argument | Required | Meaning |
|---|---|---|
| `<nodeId>` | yes | Node id |

Returns `health` (what the app shows), `reachable`, `answers?`, `sessions`, `bytesIn`, `bytesOut`, `uptimeMs`, `chainStatus?` (`listed`, `delisted`, `not-found`),
`listingExpiresAt?`, `revenueDVPN?` (can be withdrawn), `uncollectedDVPN?` (paid by users, not collected yet), `earnedDVPN?`, `bondDVPN?`, `payers?` (the wallets with an open payment channel),
`protocolBits?`, `chainPrices?`, `chainUri?`, `activeSubscriptions`, `linkedPlans`, `hnsdRunning?`, `hnsSync?`, `configChange?`, `logTail`, `error?` and more.

### `nodes.start`

Starts a stopped node. Needs Docker.

Usage: `nodes.start <nodeId>`

| Argument | Required | Meaning |
|---|---|---|
| `<nodeId>` | yes | Node id |

Returns nothing. Refused for a node that is being removed.

### `nodes.stop`

Stops a node. Users are cut off. **It stays listed on chain until its 24 hour listing runs out**; use `nodes.remove` to take it off now.

Usage: `nodes.stop <nodeId>`

| Argument | Required | Meaning |
|---|---|---|
| `<nodeId>` | yes | Node id |

Returns nothing.

### `nodes.restart`

Restarts a node. Users are cut off for a moment.

Usage: `nodes.restart <nodeId>`

| Argument | Required | Meaning |
|---|---|---|
| `<nodeId>` | yes | Node id |

Returns nothing. Refused while another change on this node is running.

### `nodes.logs`

The last 200 log lines of the node.

Usage: `nodes.logs <nodeId>`

| Argument | Required | Meaning |
|---|---|---|
| `<nodeId>` | yes | Node id |

Returns a list of lines.

### `nodes.exportLogs`

Writes the log to a file in the system's temporary folder.

Usage: `nodes.exportLogs <nodeId> --format txt`

| Argument | Required | Meaning |
|---|---|---|
| `<nodeId>` | yes | Node id |
| `--format` | yes | `txt`, `log` or `json` |
| `--lines` | no | A JSON list of lines to write instead of the last 200 |

Returns `{ ok, path }`.

### `nodes.history`

The app's measurements of a node over time.

Usage: `nodes.history <nodeId> --window 24h`

| Argument | Required | Meaning |
|---|---|---|
| `<nodeId>` | yes | Node id |
| `--nodeId` | no | Other way to give the id |
| `--window` | yes | `1h`, `24h`, `7d` or `30d` |

Returns a list of `{ nodeId, ts, peers, bytesIn, bytesOut, earningsUdvpn, chainHeight?, reachable, transfer? }`. `transfer` (`received`, `sent`) is the traffic since the previous measurement. `earningsUdvpn` is in base units (1 tDVPN = 1000000).

### `nodes.updatePricing`

**Sends a transaction.** Changes the prices. The node restarts, and the command waits until Solana shows the new prices (up to 6 minutes).

Usage: `nodes.updatePricing --nodeId <id> --gb 0.002 --hr 0.001 [--lease 0.001]`

| Argument | Required | Meaning |
|---|---|---|
| `--nodeId` | yes | Node id |
| `--gb` | yes | Price per GB in tDVPN, 0.000001 to 1,000,000,000, at most 6 decimals |
| `--hr` | yes | Price per hour in tDVPN, same limits |
| `--lease` | no | Lease price per hour. Default: unchanged |

Returns `{ ok, error? }`.

### `nodes.setProtocol`

**Sends a transaction.** Makes the node serve exactly one protocol. If it served several, the others are switched off. The node restarts, and the command
waits until Solana shows it.

Usage: `nodes.setProtocol <nodeId> --service v2ray`

| Argument | Required | Meaning |
|---|---|---|
| `<nodeId>` | yes | Node id |
| `--service` | yes | `wireguard`, `amneziawg`, `v2ray`, `xray`, `openvpn` or `hysteria2` |

Returns `{ ok, error? }`.

### `nodes.setProtocols`

**Sends a transaction.** Sets the full list of protocols. Protocols you leave out are switched off. The node restarts, and the command waits until Solana shows it.

Usage: `nodes.setProtocols <nodeId> --protocols wireguard,v2ray`

| Argument | Required | Meaning |
|---|---|---|
| `<nodeId>` | yes | Node id |
| `--protocols` | yes | Separated by commas, primary first |

Returns `{ ok, error? }`. Refused when the extra ports are in use or overlap another node, or when the node runs an image built from source.

### `nodes.setHost`

Change the public address users connect to, for example after a home connection got a new IP, or to put a
relay in front of the node (`docs/NETWORK.md`). The daemon restarts and the command waits until the
chain shows the new address. The port stays the same.

Usage: `nodes.setHost <nodeId> --host 203.0.113.7`

| Argument | Required | Meaning |
|---|---|---|
| `<nodeId>` | yes | Node id |
| `--host` | yes | Public IP address or domain name |

Returns `{ ok, error? }`. Refused when the address is private.

### `nodes.setHns`

Turns Handshake names on or off for the node's users. The node restarts.

Usage: `nodes.setHns <nodeId> on`

| Argument | Required | Meaning |
|---|---|---|
| `<nodeId>` | yes | Node id |
| `<state>` | yes | `on` or `off` |

Returns `{ ok, error? }`. After `on`, names work once the resolver has caught up: see `hnsSync` in `nodes.status`.

### `nodes.relist`

**Sends a transaction.** Lists the node for another 24 hours. A running node does this itself.

Usage: `nodes.relist <nodeId>`

| Argument | Required | Meaning |
|---|---|---|
| `<nodeId>` | yes | Node id |

Returns `{ ok, txHash?, error? }`.

### `nodes.redeem`

**Sends transactions** when there is something to collect. Collects the payments users already made, so that they become revenue. The node does this itself from time
to time. The node must be running.

Usage: `nodes.redeem <nodeId>`

| Argument | Required | Meaning |
|---|---|---|
| `<nodeId>` | yes | Node id |

Returns `{ ok, result?, error? }`.

### `nodes.withdraw`

**Sends transactions.** Moves the node's revenue to a wallet.

Usage: `nodes.withdraw --nodeId <id> [--amount 1.5] [--to <address>]`

| Argument | Required | Meaning |
|---|---|---|
| `--nodeId` | yes | Node id |
| `--amount` | no | tDVPN. Default: everything. More than there is sends everything |
| `--to` | no | Address of a Solana wallet. Default: the app's wallet. The address of a program or a token account is refused, and nothing is sent |

Returns `{ ok, txHash?, amountDVPN?, error? }`. `amountDVPN` is the tDVPN sent, which is less than `--amount` when the node had less; it is missing
when nothing was sent. With nothing to pay out: `ok: false`, "Nothing to withdraw yet".

### `nodes.test`

**Spends** up to 0.2 tDVPN. A throwaway client connects to the node as a paying user, downloads 1,000,000 bytes through it, and checks that the node gets paid. Takes about
a minute. What was not used comes back with `nodes.sweepTestChannels`. Needs Docker where the client runs.

Usage: `nodes.test <nodeId> [--client here] [--service v2ray]`

| Argument | Required | Meaning |
|---|---|---|
| `<nodeId>` | yes | Node id |
| `--client` | no | `host` (on the node's machine, default) or `here` (this computer: for a node on a server, a true test from outside) |
| `--hns-probe` | no | Also look up a Handshake name and a normal name. Always done when Handshake is on |
| `--service` | no | Which protocol to test. Default: the primary |
| `--mode` | no | How the test pays the node: `voucher` (per GB, default) or `stream` (per hour) |

Returns `ok`, `nodeId`, `serviceType`, `channel?`, `sessionId?`, `downloadedBytes?`, `clientBytes?`, `revenueBefore?` and `revenueAfter?` (base units), `hnsDns?`, `icannDns?`, `durationMs`,
`steps`, `error?`, `clientLog?`, `clientOn?`, `directReach?`. `unsupported` means this machine cannot run that client. `blockedUpstream` means a firewall outside the
server blocks the node; no money was spent.

### `nodes.sweepTestChannels`

**Sends transactions.** Gets back what `nodes.test` did not use. It takes two runs: the first closes the test payments, the second, 2 hours later, returns the money.

Usage: `nodes.sweepTestChannels [--dry-run]`

| Argument | Required | Meaning |
|---|---|---|
| `--dry-run` | no | Only show what would happen |

Returns `{ dryRun, startedClose, closed, pending, withdrawnBase, userBalanceBase, errors }`. Each entry of `pending` has the time it `maturesAt`. Amounts are base units.

It only knows the test payments that this installation made. After a fresh install, or on another computer, the same wallet does not bring
that list back: the leftover of those tests (at most 0.2 tDVPN each, plus a little SOL) stays locked. So run it before you move or remove the app.

### `nodes.chain`

A node's account exactly as stored on Solana. Works for any node, also without Docker. Read only.

Usage: `nodes.chain <node>`

| Argument | Required | Meaning |
|---|---|---|
| `<node>` | yes | A node id of this app, or any node's Solana address |

Returns `address`, `nodeIdHex`, `owner`, `status` (1 listed, 0 not), `listedAt`, `prices`, `protocols`, `country`, `uri`, `bond`, `revenue`, `feesAccrued`, `rentPayer`,
`openedAt`, or `null`. Amounts are base units, times are seconds. `protocols` is a sum: 1 WireGuard, 2 V2Ray, 4 OpenVPN, 8 AmneziaWG, 16 Xray, 32 Hysteria2.

### `nodes.testEscrow`

What test payments still hold of this wallet. With `--reclaim` it **sends transactions**: what is due comes back now.

Usage: `nodes.testEscrow [--reclaim]`

| Argument | Required | Meaning |
|---|---|---|
| `--reclaim` | no | Get back what is due now |

Returns `{ channels, open, refundPending }`.

### `nodes.leases`

Who rents this node by the hour in advance. Works for any node. Read only.

Usage: `nodes.leases <node>`

| Argument | Required | Meaning |
|---|---|---|
| `<node>` | yes | A node id of this app, or any node's Solana address |

Returns a list of `{ id, denom, price, escrowDVPN, redeemedDVPN?, durationDays, provider?, status? }`. Amounts are tDVPN: `escrowDVPN` is the whole deposit,
`redeemedDVPN` what the node collected of it (before the fee), and `price` what is left. `durationDays` is the number of whole days since the lease opened.

### `nodes.inspect`

Checks the node the way a user's app does: can it be reached from here, is its certificate the right one, can it be found.

Usage: `nodes.inspect <nodeId>`

| Argument | Required | Meaning |
|---|---|---|
| `<nodeId>` | yes | Node id |

Returns `reachable`, `tlsPinMatches?`, `discoverable`, `inspect?`, `answersOnHost?`, `blockedUpstream?`, `error?`, `guidance?`. `guidance` says what to do, for example which
ports to open.

### `nodes.daemon`

Status and version reported by the node program itself. The node must be running.

Usage: `nodes.daemon <nodeId>`

| Argument | Required | Meaning |
|---|---|---|
| `<nodeId>` | yes | Node id |

Returns `{ status, version }`. `status` is `SERVING` when the node accepts users; `version` has the image `tag`, `commit`, `network`,
`program_id` and `mint`.

### `nodes.sessions`

The open sessions of the node. The node must be running.

Usage: `nodes.sessions <nodeId>`

| Argument | Required | Meaning |
|---|---|---|
| `<nodeId>` | yes | Node id |

Returns a list of `{ id, credential, subject, peer_id, usage: { rx_bytes, tx_bytes, seconds }, status, created_at, updated_at }`.
`subject` is the account the user pays with (its channel), `rx_bytes` and `tx_bytes` are seen from the node, and the times are Unix
seconds. A session that lost its connection stays in the list until the node notices it, or until `nodes.closeSession`.

Commands on one connection run one after the other: while `nodes.test` runs, this command waits for it to end.

### `nodes.session`

One session. The node must be running.

Usage: `nodes.session <nodeId> --id <sessionId>`

| Argument | Required | Meaning |
|---|---|---|
| `<nodeId>` | yes | Node id |
| `--id` | yes | Session id from `nodes.sessions` |

Returns `{ session }` with the fields of `nodes.sessions`. An unknown id is refused with `record not found`.

### `nodes.closeSession`

Disconnects one user. Also frees a place that a lost connection still holds (`peer_limit_reached`).

Usage: `nodes.closeSession <nodeId> --id <sessionId>`

| Argument | Required | Meaning |
|---|---|---|
| `<nodeId>` | yes | Node id |
| `--id` | yes | Session id from `nodes.sessions` |

Returns `{ ok, result?, error? }`.

### `nodes.positions`

The payment channels and leases from which the node can collect. The node must be running.

Usage: `nodes.positions <nodeId>`

| Argument | Required | Meaning |
|---|---|---|
| `<nodeId>` | yes | Node id |

Returns a list of `{ address, kind, owner, mode, status, escrow, redeemed, cumulative, opened_at }`. `kind` is `channel` or `lease`. `escrow` is what
the user put in and `redeemed` what the node collected, in base units. `status: closing`: the user has left and gets the rest back.

### `nodes.redemptions`

Payments the node has collected so far. The node must be running.

Usage: `nodes.redemptions <nodeId>`

| Argument | Required | Meaning |
|---|---|---|
| `<nodeId>` | yes | Node id |

Returns `{ redemptions: [{ signature, kind, subjects, status, sent_at, confirmed_at, error }] }`, newest first. `subjects` are the channels or
leases that were collected.

### `nodes.specs`

Reads the hardware details the node last published on Solana. Read only.

Usage: `nodes.specs <nodeId>`

| Argument | Required | Meaning |
|---|---|---|
| `<nodeId>` | yes | Node id |

Returns `{ signature, memo }`, or `null` when nothing was published.

### `nodes.publishSpecs`

**Sends a transaction**, paid by the node. Publishes processor, cores and memory of the node's machine. Anyone can read them. A deploy already does this once.

Usage: `nodes.publishSpecs <nodeId> [--force]`

| Argument | Required | Meaning |
|---|---|---|
| `<nodeId>` | yes | Node id |
| `--force` | no | Publish again. Without it, nothing is sent when they were already published |

Returns `{ ok, txHash?, error? }`.

### `nodes.remove`

**Sends transactions. Cannot be undone.** Takes a node down and brings all money back. It replies at once; the steps run in the background and start again after a failure or an
app restart. Follow `removalStage` in `nodes.get`:

| Stage | What happens |
|---|---|
| `redeem` | Collects outstanding payments |
| `stop` | Removes the container |
| `close` | Takes the node off the list and closes its account; the bond starts to unlock |
| `unbonding` | Waits, 1 hour on devnet |
| `withdraw-bond` | The bond comes back |
| `sweep` | Everything left on the node's key goes to the wallet; firewall rules and files are removed |
| `done` | The node leaves the list |

Usage: `nodes.remove <nodeId>`

| Argument | Required | Meaning |
|---|---|---|
| `<nodeId>` | yes | Node id |

Returns nothing. Refused during a deploy (cancel that instead) or another change on the node.

### `nodes.withdrawBond`

Finishes a removal now instead of at the app's next check, once the bond has unlocked.

Usage: `nodes.withdrawBond <nodeId>`

| Argument | Required | Meaning |
|---|---|---|
| `<nodeId>` | yes | Node id |

Returns `{ ok, error? }`. Too early, the error names the time it unlocks.

### `nodes.retryRemoval`

**Sends transactions.** Goes on with a removal that stopped, now instead of at the next timer.

Usage: `nodes.retryRemoval <nodeId>`

| Argument | Required | Meaning |
|---|---|---|
| `<nodeId>` | yes | Node id |

Returns nothing, or an error that says why the removal cannot go on.

### `nodes.reapStuck`

**Sends transactions.** Goes on with every removal that stopped.

Usage: `nodes.reapStuck`

Returns what was done.

### `nodes.sshStatus`

Does the app hold a login for the node's server in this session?

Usage: `nodes.sshStatus <nodeId>`

| Argument | Required | Meaning |
|---|---|---|
| `<nodeId>` | yes | Node id |

Returns `{ connected }`.

### `nodes.otherLocal`

Ports that nodes of other wallets use on this computer, so a new node can avoid them.

Usage: `nodes.otherLocal`

Returns a list of `{ port, portCount, removalStage? }`.

### `nodes.network`

Every node listed on the network, by country: the map on Home.

Usage: `nodes.network [--force]`

| Argument | Required | Meaning |
|---|---|---|
| `--force` | no | Read again, at most every 30 seconds |

Returns the counts and the list the map shows.

### `nodes.exportKey`

**Writes a secret.** Saves a node's key as a Solana key file. Whoever has the file controls the node and its bond.

Usage: `nodes.exportKey <nodeId> --file ./node-key.json`

| Argument | Required | Meaning |
|---|---|---|
| `<nodeId>` | yes | Node id |
| `--file` | yes | New file; an existing one is never replaced |

Returns `{ ok, path }`.

### `nodes.forgetServer`

Goes on with a removal when the server no longer exists, at any stage. The node is closed on Solana, and its bond and funds return to the wallet. Payments the node had not collected yet are lost.
Refused while the node still answers. If the server does still exist, its firewall rules and the node's folder stay on it.

Usage: `nodes.forgetServer <nodeId>`

| Argument | Required | Meaning |
|---|---|---|
| `<nodeId>` | yes | Node id |

Returns `{ ok, continues?, error? }`. `continues: true`: the removal goes on by itself; follow it with `nodes.get`.

### `nodes.reconnect`

Gives the app the login of a server again, for all its nodes in the list. Removals that waited for the login go on.

Usage: `nodes.reconnect --ssh-host 1.2.3.4 --ssh-user root --ssh-key-file /path/key [--remember]`

| Argument | Required | Meaning |
|---|---|---|
| `--ssh-host` | yes | Address of the server |
| `--ssh-user` | no | Default `root` |
| `--ssh-port` | no | Default 22 |
| `--ssh-key-file` | no | Path of a private key file |
| `--ssh-password` | no | Password |
| `--remember` | no | Keep the login on this computer, encrypted, for the next start |

Returns `{ ok, nodes, error?, saved?, saveError? }`. `nodes` holds the names of the nodes on that server.

### `nodes.discover`

Finds nodes of this wallet that are not in the list. Needs no Docker and no server.

- Nodes deployed with `--node-key wallet` come back into the list with their key, so you can withdraw from them at once. Removals that were not finished are picked up again, and their bond returns to the wallet.
- Other nodes this wallet paid for are found from its history on Solana, view only. Follow with `nodes.adopt` to manage them.

Usage: `nodes.discover [--wallet <address>] [--from-start]`

| Argument | Required | Meaning |
|---|---|---|
| `--wallet` | no | Look at another address. Read only, nothing is stored |
| `--from-start` | no | Read every payment again. Normally a payment that was read once is remembered |

Returns `{ found, fundedOnly, alreadyManaged, scannedTxs, recovered?, finishing?, incomplete? }`. `fundedOnly` counts keys without a node now, such as removed nodes.
`recovered` and `finishing` name the nodes and removals put back from the wallet phrase. `incomplete` says why part of the search could not be read: run it again, because nodes may be missing.

### `nodes.discovered`

The nodes `nodes.discover` found that are still not in the list.

Usage: `nodes.discovered`

Returns a list of `{ operatorAddress, moniker, fundTx, fundedAt, nodePda?, chainNodeIdHex?, chainStatus?, host?, noNodeOnChain?, unverified?,
checkedAt? }`. `chainStatus` 1 means listed. `unverified: true`: Solana did not answer, so it may no longer exist.

### `nodes.recoveryServers`

Servers the app knows: used before, home of a found node, or waiting for a login.

Usage: `nodes.recoveryServers`

Returns a list of `{ host, port, listedWaiting, discovered, connected }`.

### `nodes.adopt`

Connects a server and adds every node on it that belongs to this wallet and is missing from the list. Nodes of others are left alone.

Usage: `nodes.adopt --ssh-host 1.2.3.4 --ssh-user root --ssh-key-file /path/key [--remember]`

| Argument | Required | Meaning |
|---|---|---|
| `--ssh-host` | yes | Address of the server |
| `--ssh-user` | no | Default `root` |
| `--ssh-port` | no | Default 22 |
| `--ssh-key-file` | no | Path of a private key file |
| `--ssh-password` | no | Password |
| `--remember` | no | Keep the login on this computer, encrypted |

Returns `{ host, outcome, message, adopted, alreadyListed, skipped, saved?, saveError? }`. `outcome` is `reconnected`, `wrong-login`, `not-answering`, `host-key-changed`,
`no-node-found` or `error`.

### `nodes.chainHost`

Runs the app's Solana tool on a server when this computer has no Docker, so removals and bond withdrawals still work. Withdrawing earnings never needs it. Kept until the app closes.

Usage: `nodes.chainHost [--ssh-host 1.2.3.4 --ssh-user root --ssh-key-file /path/key] [--off]`

| Argument | Required | Meaning |
|---|---|---|
| `--ssh-host` | no | Server to use. Without any argument: show the current one |
| `--ssh-user` | no | Default `root` |
| `--ssh-port` | no | Default 22 |
| `--ssh-key-file` | no | Path of a private key file |
| `--ssh-password` | no | Password |
| `--off` | no | Stop using a server |

Returns `{ label }` when showing, otherwise `{ ok, label, error? }`. `label` is `null` when none is set.

### `nodes.cleanHostLeftovers`

**Deletes folders.** Removes the folders of nodes the app no longer has, on this computer or a server. A folder is deleted only when the app knows the node's key and that key is empty;
all others stay, with the reason. Try `--dry-run` first.

Usage: `nodes.cleanHostLeftovers --dry-run [--ssh-host 1.2.3.4 --ssh-user root --ssh-key-file /path/key]`

| Argument | Required | Meaning |
|---|---|---|
| `--dry-run` | no | Only show what would be deleted |
| `--ssh-host` | no | Server to clean. Without any `--ssh-…` argument: this computer |
| `--ssh-user` | no | Default `root` |
| `--ssh-port` | no | Default 22 |
| `--ssh-key-file` | no | Path of a private key file |
| `--ssh-password` | no | Password |

Returns `{ host, found: [{ nodeId, owner?, removed, kept? }] }`.

### `nodes.watch`

Follows a node of someone else, read only.

Usage: `nodes.watch <nodeAddress> [--label "name"]`

| Argument | Required | Meaning |
|---|---|---|
| `<nodeAddress>` | yes | Its Solana address |
| `--label` | no | Your name for it. Cut after 64 characters |

Returns `{ address, label?, addedAt, chain }`. Refused for a node that is already in `nodes.list` or does not exist.

### `nodes.unwatch`

Stops following a node.

Usage: `nodes.unwatch <nodeAddress>`

| Argument | Required | Meaning |
|---|---|---|
| `<nodeAddress>` | yes | Its Solana address |

Returns `{ removed }`.

### `nodes.watched`

All followed nodes with their state on Solana now.

Usage: `nodes.watched`

Returns a list of `{ address, label?, addedAt, chain }`, as `nodes.watch` does.

### `nodes.revealMnemonic`

**Shows a secret.** The recovery phrase of a node's own key. Whoever has it controls the node's money.

Usage: `nodes.revealMnemonic <nodeId>`

| Argument | Required | Meaning |
|---|---|---|
| `<nodeId>` | yes | Node id |

Returns `{ ok, mnemonic }`, or `{ ok: false, error }`. A node added with `nodes.adopt` has a key but no phrase.

### `nodes.backupMnemonic`

**Replaces the stored phrase of a node.** A deploy already stores the right one; you need this only to put a lost one back. The app checks that the phrase is valid, **not that it belongs to
this node**: with a wrong phrase the app can no longer withdraw from or remove the node.

Usage: `nodes.backupMnemonic <nodeId> --mnemonic "word1 word2 …"`

| Argument | Required | Meaning |
|---|---|---|
| `<nodeId>` | yes | Node id |
| `--mnemonic` | yes | The node's recovery phrase |

Returns `{ ok, error? }`.

## logins

### `logins.list`

Server logins saved with `--remember`. Passwords and keys are never shown.

Usage: `logins.list`

Returns a list of `{ host, port, username, method, savedAt }`. `method` is `password` or `key`.

### `logins.forget`

Deletes a saved login from this computer. Nodes on that server keep running.

Usage: `logins.forget --ssh-host 1.2.3.4 [--ssh-port 22]`

| Argument | Required | Meaning |
|---|---|---|
| `--ssh-host` | yes | Address of the server |
| `--ssh-port` | no | Default 22 |

Returns `{ removed }`.

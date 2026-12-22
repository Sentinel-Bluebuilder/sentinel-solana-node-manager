# Many wallets, live on devnet

Checks that one wallet never sees or touches the data of another, that money is never lost when the wallet changes at a
bad moment, and that crashes and damaged files are survived. It uses a second copy of the app with its own data.

1. Copy this folder to an empty folder **outside** the project and work there. It will hold devnet phrases in
   `wallets.json`: never copy that file back.
2. `export SNM_PROJECT=<project folder, with / at the end>` and `SNM_FUND_KEY=<devnet key file>`.
3. `bash build.sh` freezes and builds the source. `SNM_PROJECT/node_modules` is linked, so remove the link
   (`cmd //c rmdir app\\node_modules`) before deleting the folder.
4. Fund the wallets A, B and C with `node fund.cjs <address> <tDVPN> <SOL>`, then run in this order:

| Script | What | Docker |
|---|---|---|
| `a.mjs` | Ten wallets, phrases, key files, fast switches | no |
| `b1.mjs` | Wallet A deploys two nodes, paid sessions | yes |
| `b2.mjs` | Every command as another wallet and signed out | yes (`NO_DOCKER=1` without) |
| `c2.mjs`, `c2send.mjs` | Log-out during payments, withdrawals, price change | yes, no |
| `c1.mjs` | Removal with an empty node key, log-out during deploys | yes |
| `d.mjs crash`, `d.mjs damage` | Killed app, damaged files | no |
| `d4.mjs` | A new computer with only the words | no |
| `r.mjs <ip> <user> <ssh key> [port]` | Node on a server: no secrets there, another wallet refused, recovery from the words, bond. Wallet R needs 4 tDVPN. `NO_BOND=1` skips the hour | no |
| `p.mjs` | App password: typed in the window, lock, kill, wrong, change, forgotten, removed | no |
| `e.mjs` | Every page as each wallet, with screenshots | no |
| `fin.mjs` | Removes the nodes, collects bonds, returns the money | yes |

Never run `docker.prune`, `docker.quit` or `docker.forceQuit` here: they affect the whole computer.

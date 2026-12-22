# Node keys

Every node signs with its own key. When a node is deployed, its key is made in one of two ways:

| | Create a new key (default) | Use my wallet phrase |
|---|---|---|
| Comes from | 24 new random words | the wallet's recovery phrase, as key number N |
| To save | those 24 words | nothing new |
| On another computer | the words, or the login of its server | the wallet phrase alone |
| Who can control it | anyone with the words or the server | also anyone with the wallet phrase |

The choice is made on the deploy page or with `deploy.start --node-key separate|wallet`. It cannot be
changed later. A wallet from a key file has no phrase, so it can only create new keys.

## The rules

- **Path:** `m/44'/501'/7368'/N'` (SLIP-0010, ed25519). `solana-keygen` gives the same key with
  `prompt://?key=7368/N`. Personal accounts use other numbers, so a server never holds a personal key.
  These keys do not appear in Phantom or other wallets.
- **A number is used once.** It is written down right before the payment and never handed out again.
- **Two computers cannot share a key.** The payment creates the key's account, which Solana does only once.
  The second computer is refused, pays nothing, and gets the next number on the next try.
- **Recovery** looks at keys 0, 1, 2… until 20 unused ones in a row. "Used" means history, money, a node or a
  waiting bond. It also compares the first 500 keys with all nodes and bonds on chain and with the wallet's own
  payments, so a node is found even when servers have dropped old history.
- **A failed read is never "nothing found".** The search says that it did not finish and can be repeated.
- **No server needed:** a recovered node can be withdrawn from and removed, bond included, without its server.
- **What leaves the app:** a server receives the key of its own node, never the wallet phrase. The phrase is never logged.

## Known limits

- A stolen wallet phrase exposes every node made from it. The deploy page says so.
- Earnings the node had not yet settled on Solana are lost if its server is lost, as with any node.
- The server keeps its node's key unencrypted, because the node signs with it.
- If the app is killed in the middle of a clash between two computers, both can keep an unfinished entry for the
  same key. Removing either one returns the money to the wallet.
- Recovery does not bring back the deposit of a paid test session that was still open (about 0.2 tDVPN each). Only the
  app that ran the test refunds it, two hours later.
- A finished removal stays in the list while its server still has files to clean up.

## Outside review (2026-12-14)

| Question | Answer | Source |
|---|---|---|
| Is the path valid? | Yes. Ed25519 allows only hardened steps, and all five are hardened. | [SLIP-0010](https://github.com/satoshilabs/slips/blob/master/slip-0010.md) |
| Can another wallet use the same numbers? | None found. Phantom looks at 20 accounts on each of three paths. A GitHub code search for `501'/7368'` found nothing. | [Phantom FAQ](https://docs.phantom.com/resources/faq), [Phantom paths](https://help.phantom.com/hc/en-us/articles/12988493966227) |
| Is 20 the right gap? | Yes. It is the BIP-44 value, and Brave uses it for Solana. | [BIP-44](https://github.com/bitcoin/bips/blob/master/bip-0044.mediawiki), [Brave source](https://github.com/brave/brave-core/blob/master/components/brave_wallet/browser/account_discovery_manager.cc) |
| Is history enough to call a key used? | No. Solana servers keep limited history. This led to the comparison of the first 500 keys with all nodes and bonds. | [Alchemy on Solana history](https://www.alchemy.com/overviews/solana-archival-data) |
| Does Solana refuse a second creating payment? | Yes. `create_account` returns `AccountAlreadyInUse` when the account holds any money. The newer `CreateAccountAllowPrefund` does not, so it must not be used here. | [Solana system program](https://github.com/anza-xyz/agave/blob/master/programs/system/src/system_processor.rs) |
| Do wallets lose accounts on import? | Yes, mostly through unknown paths. Hence one fixed path and the `solana-keygen` check. | [Phantom: missing accounts](https://help.phantom.com/hc/en-us/articles/4408314557459-Missing-accounts-after-importing-my-wallet) |
| Are the crypto libraries sound? | `noble-curves` was audited by Kudelski (2023), Cure53 (2024) and Trail of Bits (2026); for `scure-bip39` see its security notes. | [noble-curves](https://github.com/paulmillr/noble-curves#security), [scure-bip39](https://github.com/paulmillr/scure-bip39#security) |
| Is `@solana/web3.js` affected by the 2024 theft? | No. The bad versions were 1.95.6 and 1.95.7; the app uses 1.99.0. | [CVE-2024-54134](https://nvd.nist.gov/vuln/detail/CVE-2024-54134) |

`npm audit` still reports older problems in packages that came with `@solana/web3.js`, `@solana/spl-token` and
`dockerode`, not with this feature:

- [`bigint-buffer`](https://github.com/advisories/GHSA-3gc7-fjrx-p6mg) (high)
- [`ws`](https://github.com/advisories/GHSA-37g9-w4hg-h9qr) (high; fixed in newer releases)
- [`stream-json`](https://github.com/advisories/GHSA-528h-pc64-c93x) and [`uuid`](https://github.com/advisories/GHSA-w5hq-g745-h8pq) (moderate)

## Tests

- **Keys:** 28 published values, 5 from `solana-keygen`, and 5,000 random pairs against `micro-key-producer`
  (`tests/unit/node-key-derivation.test.ts`).
- **Logic:** a failure at every single read, two deploys at once, number reuse, unfinished removals
  (`tests/unit/node-keys.test.ts`, `adopt-link.test.ts`). Breaking each of 23 safety checks on purpose makes a test fail.
- **Screens:** `tests/renderer/node-key-choice.test.tsx`.
- **Devnet:** deploy, paid session, withdraw without Docker, recovery from the phrase alone, network cut during the
  search, reconnect, removal without a server, wallet switch, and two computers racing for one key.

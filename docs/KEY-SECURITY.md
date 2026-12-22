# Key security

How the app makes, keeps and uses keys, compared with the official rules. Reviewed 2026-12-14.

Sources: [Electron security checklist](https://github.com/electron/electron/blob/main/docs/tutorial/security.md),
[`safeStorage`](https://github.com/electron/electron/blob/main/docs/api/safe-storage.md),
[Electron fuses](https://github.com/electron/electron/blob/main/docs/tutorial/fuses.md),
[BIP-39](https://github.com/bitcoin/bips/blob/master/bip-0039.mediawiki),
[SLIP-10](https://github.com/satoshilabs/slips/blob/master/slip-0010.md),
[OWASP Password Storage](https://github.com/OWASP/CheatSheetSeries/blob/master/cheatsheets/Password_Storage_Cheat_Sheet.md),
[libuv pipes](https://github.com/libuv/libuv/blob/v1.x/src/win/pipe.c).

## What holds today

| Rule | In the app |
|---|---|
| Strong, standard phrase | 24 words, 256 bits, `@scure/bip39`; path `m/44'/501'/0'/0'`, checked against a second library |
| Keys encrypted on disk by the operating system | `safeStorage`: Windows DPAPI, macOS Keychain, Linux keyring. Without one the app refuses to save a wallet |
| The window cannot reach Node.js | `sandbox`, `contextIsolation`, no `nodeIntegration`, strict content policy, no foreign pages |
| Only the app's own page may call the app (rule 17) | `window-guard.ts`, one check in front of every call |
| Web permissions refused (rule 5) | Only writing to the clipboard is allowed |
| Safe build switches (rule 19) | `electronFuses` in `electron-builder.yml`: no bare Node.js, no debugger, only the original `app.asar` |
| Phrases do not linger | A copied phrase leaves the clipboard after one minute or when the app closes |
| Phrases do not reach logs | `redact-phrase.ts` hides phrases and key numbers inside any text |
| Other users of the computer cannot pose as the app | The command-line pipe on Windows has a random name, kept in the user's own folder |
| A crash cannot lose the wallet | `os-key.ts`: the first secret waits until Windows' key is on disk |
| Optional app password against other programs of the same user | `app-password.ts`: scrypt (N=2^17, r=8, p=1) opens one random AES-256-GCM key, which encrypts the wallet, node key backups and saved server logins, also in old copies of the app data. Off until set in Settings |
| The command line needs the app password too | `cli-server.ts`: with a password set, a client sends it in its hello before any command runs. Locking the app, or setting or changing the password, cuts off every connected client at once. 3 wrong tries close the connection. 5 wrong passwords in a row, anywhere, make each new try wait a minute (`app-password.ts`) |
| The inspection port cannot drive the wallet | `inspect/commands.ts`: in the live window it may read and capture the screen, never point, click or type, and refuses to read or capture while a phrase or key is on screen or typed in a field. Clicks work only in the simulation and in a headless run |
| A node container cannot change the server's kernel | `docker.ts` `nodeProcConfig`: `/proc/sys` stays read-only except `net` (dvpnd writes `ip_forward`), the other `/proc` paths stay read-only and masked, and `systempaths=unconfined` is gone. A remote node is created through the Docker API over SSH (`docker system dial-stdio`), because the `docker` command line cannot set read-only paths |
| A node cannot lead the app to other files of its server | `node-home-files.ts`: the node container writes to its own folder as root, so it can put a link there. Root steps on a server go into the folder first, check that it is the real one, and refuse a link; a file is checked after it is opened |
| Router forwards close with their node | `router-ports.ts`: at most 31 ports per request, only forwards to this computer are removed, the ranges opened are written down and closed when the node is removed |
| Provider keys stay out of logs | `redactUrlKeys`: keys in a URL path (`…/v2/<key>`) are hidden like keys in a query |
| A new wallet counts only once its phrase was checked | `wallet.ts` `draftWallet` / `saveDraftedWallet`: until the words typed back are right, the phrase is only in memory and the wallet signed in before stays. The CLI's `wallet.create` has no check and saves at once |
| The wallet phrase can be shown again | Wallet page, `revealWalletPhrase`: needs the app password when one is set, window only, never the CLI. A wallet whose copy was never checked (`phraseChecked`) shows a notice there |
| A wallet file that does not open is never deleted | `setAsideUnreadable` renames it to `wallet.secret.unreadable-…`, only when it really does not open; a new file must open again before it replaces the old one |
| A phrase from another wallet opens the right address | `keys.ts` `WALLET_PATHS`: the restore page asks when another address of the phrase has funds, or when Solana cannot be read |
| A wallet is never replaced silently | `wallet.create`, `restore` and `importKey` refuse while another wallet is signed in |

## Known limits

1. **Other programs of the same user.** `safeStorage` on Windows protects from other users, not from other
   programs the user runs. The app password closes this for the files on disk. It does not help while the app is
   unlocked (the key is in its memory), nor against a program that records the keyboard. Backups of the disk made
   before the password was set still hold the secrets without it. A forgotten password cannot be reset: "Forgot
   password?" puts the locked data in a `locked-…` folder and starts without a wallet. A locked app does nothing
   in the background until it is unlocked once after its start.
2. **A node's own key is a plain file** next to the node (mode 600), on this computer or the server. The node daemon
   signs with it and has no encrypted format. It holds the bond and unpaid earnings, never the wallet.
3. **Windows clipboard history (Win+V)** keeps copied text if the user turned it on. Saving to a file avoids it.
4. **Electron stays on 45 until `safeStorage` is moved.** Version 46 removes the calls the app uses; they must become
   the `…Async` ones first. Secrets saved under version 39 open in 45 with both kinds of call (tested on Windows).
5. **A server is trusted the first time (owner's decision, 2026-12-16).** The first connection to a server saves its
   SSH host key without asking, so a deploy to many servers needs no clicks. From then on a different key is refused
   (`ssh.ts` `hostVerifier`, `host-keys.ts`). Someone between this computer and a NEW server can pose as it once.
6. **The node test runs with the app wallet's key on the node's server (owner's decision, 2026-12-16).** By default the
   test client runs on the node's own server and signs its payment with the app wallet, so the wallet key file is on
   that server for the minutes of the test (mode 600, removed at the end, also by the script's exit trap). Root on
   that server can read it then; an app killed mid-test leaves it there until the folder is cleaned. Test with
   "client on this computer" to keep the key here.
7. **On Windows the data folder keeps the access rights it inherits (owner's decision, 2026-12-16).** The app does not
   set its own access list on `%APPDATA%\sentinel-node-manager-solana`; mode 600 means nothing there. Another account
   with rights on the user's AppData (one test laptop had `CodexSandboxUsers`) can read the plain node key files
   (`nodes\<id>\keys\operator.json`) and delete or replace the encrypted wallet, which it still cannot open.
8. **Libraries with reports and no simple fix:** `bigint-buffer` (through `@solana/spl-token`), `ws` and `uuid`.
   `cross-spawn` is reported as critical, but is reached only with fixed commands, never with text from a user.
9. **Links in a node folder on this computer** are refused by a look beforehand. On Linux with rootful Docker and
   passwordless sudo, a hacked node could still swap a folder at the right moment, or close it to the app's user so
   the look sees nothing, and the app would follow it as root. Rootless Docker closes this.

## Tests

`tests/unit/app-password.test.ts` (also an app that dies halfway), `key-security.test.ts`, `node-home-files.test.ts` (Linux only), `os-key.test.ts`, `wallet-lifecycle.test.ts`, `wallet-scope.test.ts`, and live with
several wallets: `tests/e2e/wallets/README.md`.

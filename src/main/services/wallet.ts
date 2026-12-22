import { BrowserWindow, app, safeStorage } from 'electron';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  PublicKey,
  SystemProgram,
  TransactionInstruction,
  type Keypair,
} from '@solana/web3.js';
import {
  TOKEN_2022_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  createTransferCheckedInstruction,
  getAssociatedTokenAddressSync,
  unpackAccount,
} from '@solana/spl-token';
import {
  DECIMALS,
  MEMO_PROGRAM,
  MINT,
  baseToDisplay,
  displayToBase,
  lamportsToSol,
  solToLamports,
} from './chain';
import { readAccounts } from './account-cache';
import { sendTx, UnsureTxError } from './solana-client';
import {
  isValidMnemonic,
  isWalletAddress,
  keypairFromJson,
  keypairFromMnemonic,
  newMnemonic,
  nodeKeysFromMnemonic,
  phraseAddresses,
  SOLANA_HD_PATH,
  normalizeMnemonic,
} from './keys';
import { readStore, writeStore } from './store';
import { addEvent } from './events';
import { log } from './logger';
import { osKeySaved } from './os-key';
import { AppLockedError, checkPassword, isLocked, passwordOn, openText, resealed, sealText, underPassword } from './app-password';
import { IPC, type SendTxRequest, type PhraseWallets, type SendTxResult, type WalletDraft, WalletState } from '../../shared/types';
import { MEMO_MAX_BYTES, memoBytes } from '../../shared/memo';

function broadcastWallet(w: WalletState | null): void {
  for (const win of BrowserWindow.getAllWindows()) win.webContents.send(IPC.WALLET_CHANGED, w);
}

/**
 * App-level Solana wallet.
 *
 *   • Secret — a 24-word BIP-39 phrase (derived at m/44'/501'/0'/0', Phantom
 *     compatible) OR an imported solana-keygen key file (64-byte JSON). The
 *     funded devnet test key has no phrase, so import is first-class.
 *   • At rest — Electron safeStorage (OS keychain). No encryption → refuse.
 *   • Balances — SOL (fees, rent) + tDVPN (Token-2022 ATA).
 *   • Sends — one transaction carrying a tDVPN transferChecked and/or a SOL
 *     transfer, priority fee + 429 backoff via solana-client.sendTx.
 */

const SECRET_FILE = 'wallet.secret';

/** `path`: only for an address that is not the standard one of the phrase (keys.ts WALLET_PATHS). */
type StoredSecret = { kind: 'mnemonic'; mnemonic: string; path?: string } | { kind: 'keyfile'; secretKey: number[] };

let vaultQueue: Promise<unknown> = Promise.resolve();
let balanceRequest = 0;
let lastBalanceApplied = 0;

function useVault<T>(operation: () => Promise<T>): Promise<T> {
  const result = vaultQueue.then(operation);
  vaultQueue = result.then(() => undefined, () => undefined);
  return result;
}

function secretPath(): string {
  return path.join(app.getPath('userData'), SECRET_FILE);
}

async function requireEncryption(): Promise<void> {
  if (!safeStorage.isEncryptionAvailable()) {
    const fix =
      process.platform === 'linux'
        ? 'Turn on a system keyring (such as gnome-keyring or KWallet), then try again.'
        : process.platform === 'darwin'
          ? 'Open the app from Finder or the Dock while signed in to your Mac (the login keychain must be unlocked), then try again.'
          : 'Sign in to your Windows user account and open the app normally (not as another user), then try again.';
    throw new Error(`This computer cannot safely save your wallet key. ${fix}`);
  }
}

function canOpenAgain(sealed: Buffer, secret: StoredSecret): boolean {
  try {
    const again = keypairFromSecret(JSON.parse(openText(sealed)) as StoredSecret);
    return again.publicKey.equals(keypairFromSecret(secret).publicKey);
  } catch (err) {
    // Only the error class: the message can quote the secret.
    log.warn('wallet.secret: the new file does not open', { kind: err instanceof Error ? err.name : typeof err });
    return false;
  }
}

async function saveSecret(secret: StoredSecret): Promise<void> {
  await requireEncryption();
  await osKeySaved();
  const enc = sealText(JSON.stringify(secret));
  const target = secretPath();
  await fs.mkdir(path.dirname(target), { recursive: true });
  const stage = `${target}.${randomUUID()}.tmp`;
  try {
    const file = await fs.open(stage, 'wx', 0o600);
    try {
      await file.writeFile(enc);
      await file.sync();
    } finally {
      await file.close();
    }
    // The wallet that is there now is only replaced by a file that is proven to open again.
    if (!canOpenAgain(await fs.readFile(stage), secret)) throw new Error('The wallet could not be saved safely. Nothing was changed. Try again.');
    await fs.rename(stage, target);
  } finally {
    await fs.rm(stage, { force: true }).catch((err: unknown) => log.warn('wallet: could not remove temporary vault file', { err: (err as Error).message }));
  }
}

async function loadSecret(): Promise<StoredSecret> {
  // No wallet is the likelier cause: say so before any keyring message.
  if (!(await hasSecretFile())) throw new Error('No wallet yet. Create or import a wallet first.');
  await requireEncryption();
  if (isLocked()) throw new AppLockedError();
  // Files written by earlier versions were readable by other users of the computer.
  await fs.chmod(secretPath(), 0o600).catch((err: unknown) => log.warn('wallet.secret: could not restrict the file mode', { err: (err as Error).message }));
  let stage = 'read';
  try {
    const sealed = await fs.readFile(secretPath());
    stage = 'decrypt';
    const raw = openText(sealed);
    stage = 'parse';
    return JSON.parse(raw) as StoredSecret;
  } catch (err) {
    // Only the stage and the error class: a parse or decrypt message can quote the secret itself.
    log.warn('wallet.secret: could not be opened', { stage, kind: err instanceof Error ? err.name : typeof err });
    throw new Error('The encrypted wallet could not be opened.');
  }
}

async function hasSecretFile(): Promise<boolean> {
  try {
    await fs.access(secretPath());
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
}

function keypairFromSecret(secret: StoredSecret): Keypair {
  if (secret?.kind === 'mnemonic') return keypairFromMnemonic(secret.mnemonic, secret.path);
  if (secret?.kind === 'keyfile') return keypairFromJson(JSON.stringify(secret.secretKey));
  throw new Error('The wallet key file could not be read.');
}

/** The wallet file written again when the app password was set or taken off (security.ts). */
export function resealWallet(): Promise<void> {
  return useVault(async () => {
    if (!(await hasSecretFile())) return;
    const blob = await fs.readFile(secretPath());
    // One the keychain cannot open (saved under an OS key this computer lost) was unreadable before and stays
    // as it is, like the other secrets (security.ts resealBlobs): the password must not half-change over it.
    try {
      underPassword(blob);
    } catch (err) {
      log.warn('the wallet file could not be read, so it was left as it is', { err: (err as Error).message });
      return;
    }
    if (!resealed(blob)) return;
    await saveSecret(await loadSecret());
  });
}

/** The app password is forgotten: the wallet it protects moves into `folder` and the app is signed out. */
export function putWalletAside(folder: string): Promise<void> {
  return useVault(async () => {
    if (!(await hasSecretFile()) || !underPassword(await fs.readFile(secretPath()))) return;
    await fs.copyFile(secretPath(), path.join(folder, SECRET_FILE));
    await fs.unlink(secretPath());
    await publishWallet(null);
  });
}

/** The app wallet's keypair (signs funding, sends, test-session channels). */
export function appKeypair(expectedAddress?: string): Promise<Keypair> {
  return useVault(async () => {
    const secret = await loadSecret();
    const key = keypairFromSecret(secret);
    const address = key.publicKey.toBase58();
    if (address !== (await readStore()).wallet?.address || (expectedAddress && address !== expectedAddress)) {
      throw new Error('The connected wallet changed. Check the wallet and try again.');
    }
    return key;
  });
}

/** Fresh 24-word phrase + derived keypair for a new node (the node's owner key). */
export async function generateNodeKey(): Promise<{ mnemonic: string; address: string; keypair: Keypair }> {
  const mnemonic = newMnemonic();
  const keypair = keypairFromMnemonic(mnemonic);
  return { mnemonic, address: keypair.publicKey.toBase58(), keypair };
}

export interface NodeKeyring {
  /** Address of the wallet whose phrase makes these keys. */
  wallet: string;
  at: (index: number) => Keypair;
}

/** The node keys of the app wallet's phrase, by number. The phrase itself never leaves this module. */
export async function nodeKeyring(): Promise<NodeKeyring> {
  return useVault(async () => {
    const secret = await loadSecret();
    if (secret.kind !== 'mnemonic') {
      throw new Error('This wallet was imported from a key file and has no recovery phrase, so it cannot make node keys. Create a new key for the node instead.');
    }
    const wallet = keypairFromSecret(secret).publicKey.toBase58();
    if ((await readStore()).wallet?.address !== wallet) throw new Error('The connected wallet changed. Check the wallet and try again.');
    return { wallet, at: nodeKeysFromMnemonic(secret.mnemonic) };
  });
}

/** Rebuild a node's keypair from its backed-up phrase. */
export function signerFromMnemonic(mnemonic: string): Keypair {
  return keypairFromMnemonic(mnemonic);
}

export function tokenAccount(owner: PublicKey | string): PublicKey {
  const o = typeof owner === 'string' ? new PublicKey(owner) : owner;
  return getAssociatedTokenAddressSync(new PublicKey(MINT), o, false, TOKEN_2022_PROGRAM_ID);
}

// ─── Public API ───

const disconnected = (): WalletState => ({ address: null, balanceDVPN: 0, balanceSOL: 0, createdAt: null, hasMnemonic: false });

async function publishWallet(wallet: WalletState | null): Promise<void> {
  const store = await readStore();
  store.wallet = wallet;
  const saved = writeStore(store).catch((err: unknown) => log.warn('could not save wallet metadata', { err: (err as Error).message }));
  // Queue the renderer reset before any reads can reply under the new identity.
  broadcastWallet(wallet);
  await saved;
}

export function getWallet(): Promise<WalletState> {
  return useVault(async () => {
    // Locked is not signed out: the wallet stays known, only its key is out of reach.
    if (isLocked()) return { ...((await readStore()).wallet ?? disconnected()) };
    let secret: StoredSecret | undefined;
    let address: string | undefined;
    try {
      if (await hasSecretFile()) {
        secret = await loadSecret();
        address = keypairFromSecret(secret).publicKey.toBase58();
      }
    } catch (err) {
      log.warn('wallet vault is unavailable', { err: (err as Error).message });
    }
    const current = (await readStore()).wallet;
    if (!secret || !address) {
      if (current?.address) await publishWallet(null);
      if (!(await hasSecretFile())) return disconnected();
      // No keychain key (macOS: the person chose Deny) says nothing about the file: it must not be set aside.
      return { ...disconnected(), vaultUnreadable: true, ...(safeStorage.isEncryptionAvailable() ? {} : { keychainRefused: true }) };
    }
    if (current?.address === address && current.secretKind === secret.kind && current.hasMnemonic === (secret.kind === 'mnemonic')) return { ...current };
    const wallet = walletMetadata(secret, address, current?.address === address ? current : undefined);
    await publishWallet(wallet);
    return { ...wallet };
  });
}

export interface CreateWalletResult {
  wallet: WalletState;
  mnemonic: string;
}

/** `replace: false`: never put another wallet in the place of the one that is signed in, whose phrase may not be saved. */
export interface OpenWalletOptions { replace?: boolean }

export async function createWallet(expected?: string | null, opts: OpenWalletOptions = {}): Promise<CreateWalletResult> {
  await requireEncryption();
  const mnemonic = newMnemonic();
  const wallet = await persist({ kind: 'mnemonic', mnemonic }, 'wallet-created', expected, opts, false);
  return { wallet, mnemonic };
}

// ─── A wallet whose phrase is not checked yet ───
// The window shows a new phrase and asks for some of its words back. Until those are right the wallet is only here,
// in memory: nothing on disk changes, the wallet that is signed in stays, and closing the app leaves no trace.
let draft: { address: string; mnemonic: string } | null = null;

/** Every reason to refuse the save is told here, before anybody writes down 24 words. */
export async function draftWallet(expected?: string | null): Promise<WalletDraft> {
  await requireEncryption();
  if (isLocked()) throw new AppLockedError();
  await osKeySaved();
  await useVault(() => mayReplace(expected));
  const mnemonic = newMnemonic();
  draft = { address: keypairFromMnemonic(mnemonic).publicKey.toBase58(), mnemonic };
  return { ...draft };
}

export function discardWalletDraft(): void {
  draft = null;
}

/** The phrase was checked: the wallet is saved and signed in. Refused for any wallet but the one last shown. */
export async function saveDraftedWallet(address: string, expected?: string | null): Promise<WalletState> {
  const checked = draft;
  if (!checked || checked.address !== address) throw new Error('The connected wallet changed. Check the wallet and try again.');
  const wallet = await persist({ kind: 'mnemonic', mnemonic: checked.mnemonic }, 'wallet-created', expected, {}, true);
  if (draft === checked) draft = null;
  return wallet;
}

/** The phrase of the wallet that is signed in, for the window. Under an app password only against that password. */
export async function revealWalletPhrase(password?: unknown): Promise<string> {
  if (passwordOn()) await checkPassword(password);
  return useVault(async () => {
    const secret = await loadSecret();
    if (secret.kind !== 'mnemonic') throw new Error('This wallet has no recovery phrase. Its key file is the only backup.');
    return secret.mnemonic;
  });
}

/** The person typed words of their own copy back and they were right. */
export function markPhraseChecked(address: string): Promise<WalletState> {
  return useVault(async () => {
    const current = (await readStore()).wallet;
    if (!current?.address || current.address !== address) throw new Error('The connected wallet changed. Check the wallet and try again.');
    const next = { ...current, phraseChecked: true };
    await publishWallet(next);
    return { ...next };
  });
}

/**
 * A wallet file that does not open blocks every new wallet. It is renamed, never deleted. If it opens after all
 * (a keychain that was not ready), it is not touched and the wallet is signed in again.
 */
export async function setAsideUnreadable(): Promise<{ path?: string; wallet: WalletState }> {
  const aside = await useVault(async () => {
    await requireEncryption(); // without a keychain no file opens: that says nothing about this one
    if (isLocked()) throw new AppLockedError();
    if (!(await hasSecretFile())) return undefined;
    try {
      keypairFromSecret(await loadSecret());
      return undefined;
    } catch (err) {
      const target = `${secretPath()}.unreadable-${new Date().toISOString().replace(/[:.]/g, '-')}`;
      await fs.rename(secretPath(), target);
      log.warn('a wallet file that does not open was set aside', { target, err: (err as Error).message });
      return target;
    }
  });
  return { path: aside, wallet: await getWallet() };
}

/** The addresses a phrase can open, with what is on them. `read` is false when Solana did not answer. */
export async function findPhraseWallets(phrase: string): Promise<PhraseWallets> {
  const list = phraseAddresses(checkedPhrase(phrase))
    .map((w) => ({ ...w, standard: w.path === SOLANA_HD_PATH, balanceSOL: 0, balanceDVPN: 0 }));
  try {
    const atas = list.map((w) => tokenAccount(w.address));
    const read = await readAccounts([...list.map((w) => w.address), ...atas.map((a) => a.toBase58())], {});
    return {
      read: true,
      wallets: list.map((w, i) => {
        const token = read[list.length + i].info;
        return {
          ...w,
          balanceSOL: lamportsToSol(read[i].info?.lamports ?? 0),
          balanceDVPN: token ? baseToDisplay(unpackAccount(atas[i], token, TOKEN_2022_PROGRAM_ID).amount) : 0,
        };
      }),
    };
  } catch (err) {
    log.warn('the addresses of a phrase could not be read', { err: (err as Error).message });
    return { read: false, wallets: list };
  }
}

function checkedPhrase(phrase: string): string {
  const normalized = normalizeMnemonic(phrase);
  if (!isValidMnemonic(normalized)) {
    throw new Error(
      "That recovery phrase doesn't look right. Please enter the 12, 15, 18, 21, or 24 English words from your wallet backup, separated by single spaces.",
    );
  }
  return normalized;
}

export async function restoreWallet(phrase: string, expected?: string | null, opts: OpenWalletOptions & { path?: string } = {}): Promise<WalletState> {
  const normalized = checkedPhrase(phrase);
  const path = opts.path && opts.path !== SOLANA_HD_PATH ? { path: opts.path } : {};
  return persist({ kind: 'mnemonic', mnemonic: normalized, ...path }, 'wallet-restored', expected, opts, true);
}

/**
 * Import a solana-keygen key file (64-byte JSON array) — e.g. the funded
 * devnet test wallet. `body` is the file's text, never a path, so the
 * renderer reads the file and the secret is encrypted before it touches disk.
 */
export async function importKeyFile(body: string, expected?: string | null, opts: OpenWalletOptions = {}): Promise<WalletState> {
  const kp = keypairFromJson(body.trim());
  return persist({ kind: 'keyfile', secretKey: Array.from(kp.secretKey) }, 'wallet-restored', expected, opts);
}

function walletMetadata(secret: StoredSecret, address: string, previous?: WalletState): WalletState {
  return {
    balanceDVPN: 0, balanceSOL: 0, createdAt: new Date().toISOString(), ...previous,
    address, hasMnemonic: secret.kind === 'mnemonic', secretKind: secret.kind,
  };
}

/** The wallet that is signed in now; throws when it is not the one the person saw, or a wallet file nobody could open is there. */
async function mayReplace(expected?: string | null): Promise<WalletState | null> {
  const current = (await readStore()).wallet;
  if (expected !== undefined && (current?.address ?? null) !== expected) throw new Error('The connected wallet changed. Check the wallet and try again.');
  if (!current?.address && (await hasSecretFile())) {
    throw new Error('An encrypted wallet still exists on this device. Open it or explicitly log out before replacing it.');
  }
  return current;
}

async function persist(secret: StoredSecret, kind: 'wallet-created' | 'wallet-restored', expected?: string | null, { replace = true }: OpenWalletOptions = {}, phraseChecked?: boolean): Promise<WalletState> {
  const wallet = await useVault(async () => {
    const current = await mayReplace(expected);
    const address = keypairFromSecret(secret).publicKey.toBase58();
    // Opening the same wallet again is fine, but not its key file over its phrase: the phrase makes the node keys.
    if (!replace && current?.address && (current.address !== address || (current.hasMnemonic && secret.kind === 'keyfile'))) {
      throw new Error('A wallet is already signed in. Save its recovery phrase or key file, run wallet.logout, then try again.');
    }
    await saveSecret(secret);
    const next = { ...walletMetadata(secret, address, current?.address === address ? current : undefined), ...(phraseChecked === undefined ? {} : { phraseChecked }) };
    await publishWallet(next);
    await addEvent({
      kind,
      wallet: address,
      title: kind === 'wallet-created' ? 'Wallet created' : secret.kind === 'keyfile' ? 'Wallet imported from key file' : 'Wallet restored',
      subtitle: `${address.slice(0, 6)}…${address.slice(-6)}`,
    }).catch((err: unknown) => log.warn('could not record wallet change', { err: (err as Error).message }));
    return { ...next };
  });
  refreshWalletBalance().catch((err) => log.debug('initial balance refresh skipped', { err: String(err) }));
  return wallet;
}

/**
 * Wipe the app wallet. Per-node keys (encrypted in store.nodeBackups) are
 * not touched. Running nodes keep running.
 */
export function logoutWallet(expected?: string | null): Promise<void> {
  return useVault(async () => {
    const left = (await readStore()).wallet?.address ?? null;
    if (expected !== undefined && left !== expected) throw new Error('The connected wallet changed. Check the wallet and try again.');
    try {
      await fs.unlink(secretPath());
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    await publishWallet(null);
    if (left) {
      await addEvent({ kind: 'wallet-logout', title: 'Wallet logged out', subtitle: 'Encrypted vault cleared', wallet: left })
        .catch((err: unknown) => log.warn('could not record wallet logout', { err: (err as Error).message }));
    }
  });
}

/**
 * Read the wallet's balances again. Background callers get the last known wallet when the chain
 * cannot be read; `strict` (the person pressed Refresh) throws instead, so the screen can say
 * that the balance was not read rather than show an old or zero figure as fresh.
 */
export async function refreshWalletBalance(opts: { strict?: boolean; maxAgeMs?: number } = {}): Promise<WalletState> {
  const wallet = (await readStore()).wallet;
  const address = wallet?.address;
  if (!wallet || !address) return getWallet();
  const request = ++balanceRequest;
  try {
    const b = await fetchBalances(address, { maxAgeMs: opts.maxAgeMs });
    return await useVault(async () => {
      const store = await readStore();
      if (store.wallet !== wallet) return store.wallet ? { ...store.wallet } : disconnected();
      if (request < lastBalanceApplied) return { ...wallet };
      lastBalanceApplied = request;
      wallet.balanceDVPN = b.dvpn;
      wallet.balanceSOL = b.sol;
      wallet.balanceReadAt = Date.now();
      await writeStore(store);
      broadcastWallet(wallet);
      return { ...wallet };
    });
  } catch (err) {
    const current = (await readStore()).wallet;
    if (current !== wallet) return current ? { ...current } : disconnected();
    log.warn('wallet balance refresh failed', { err: (err as Error).message });
    // The value is cut, not the sentence: a sentence cut short no longer matches its translation.
    if (opts.strict) {
      const reason = (err as Error).message.slice(0, 180);
      throw new Error(`The balance could not be read: ${reason}`);
    }
  }
  return { ...wallet };
}

export interface Balances {
  /** SOL (display). */
  sol: number;
  lamports: number;
  /** tDVPN (display). */
  dvpn: number;
  /** tDVPN base units. */
  dvpnBase: bigint;
  /** Whether the Token-2022 ATA exists. */
  hasTokenAccount: boolean;
  /** RPC observation time of the token account, including cached reads. */
  dvpnReadAt?: number;
}

/**
 * SOL and tDVPN of an address in one call. Read from the chain now unless the
 * caller allows an older answer: a payment is never sized or decided on one (`maxAgeMs` is for showing only).
 */
export async function fetchBalances(address: string, age: { maxAgeMs?: number } = {}): Promise<Balances> {
  const ata = tokenAccount(new PublicKey(address));
  const [{ info: key }, { info, readAt }] = await readAccounts([address, ata.toBase58()], age);
  const lamports = key?.lamports ?? 0;
  const dvpnBase = info ? unpackAccount(ata, info, TOKEN_2022_PROGRAM_ID).amount : 0n;
  return {
    sol: lamportsToSol(lamports),
    lamports,
    dvpn: baseToDisplay(dvpnBase),
    dvpnBase,
    hasTokenAccount: !!info,
    dvpnReadAt: readAt,
  };
}

/**
 * Instructions moving tDVPN and/or SOL from `from` to `to`. Creates the
 * recipient's ATA idempotently (payer = sender) when tDVPN is moved.
 */
export function transferInstructions(
  from: PublicKey,
  to: PublicKey,
  amountBase: bigint,
  lamports: number,
  memo?: string,
): TransactionInstruction[] {
  const ixs: TransactionInstruction[] = [];
  if (lamports > 0) {
    ixs.push(SystemProgram.transfer({ fromPubkey: from, toPubkey: to, lamports }));
  }
  if (amountBase > 0n) {
    const mint = new PublicKey(MINT);
    const dest = tokenAccount(to);
    ixs.push(createAssociatedTokenAccountIdempotentInstruction(from, dest, to, mint, TOKEN_2022_PROGRAM_ID));
    ixs.push(
      createTransferCheckedInstruction(tokenAccount(from), mint, dest, from, amountBase, DECIMALS, [], TOKEN_2022_PROGRAM_ID),
    );
  }
  if (memo) ixs.push(memoInstruction(memo, from));
  return ixs;
}

export function memoInstruction(text: string, signer: PublicKey): TransactionInstruction {
  return new TransactionInstruction({
    programId: new PublicKey(MEMO_PROGRAM),
    keys: [{ pubkey: signer, isSigner: true, isWritable: false }],
    data: Buffer.from(text, 'utf8'),
  });
}

/** Send tDVPN and/or SOL from the app wallet. */
export async function sendTokens(req: SendTxRequest): Promise<SendTxResult> {
  if (typeof req?.to !== 'string' || (req.from !== undefined && (typeof req.from !== 'string' || !isWalletAddress(req.from)))) {
    return { ok: false, error: 'Invalid wallet address.', errorCode: 'invalid-address' };
  }
  const to = req.to.trim();
  if (!isWalletAddress(to)) {
    return { ok: false, error: `Recipient "${req.to}" is not a valid Solana wallet address.`, errorCode: 'invalid-address' };
  }
  const amountSOL = req.amountSOL ?? 0;
  if (!Number.isFinite(req.amountDVPN) || !Number.isFinite(amountSOL) || req.amountDVPN < 0 || amountSOL < 0 || (req.amountDVPN === 0 && amountSOL === 0)) {
    return { ok: false, error: 'Amount must be greater than 0.', errorCode: 'invalid-amount' };
  }
  // Below one base unit the chain moves nothing: the send paid a fee, sent nothing and was filed as sent.
  if ((req.amountDVPN > 0 && displayToBase(req.amountDVPN) === 0n) || (amountSOL > 0 && solToLamports(amountSOL) === 0)) {
    return { ok: false, error: 'The amount is smaller than the smallest unit (0.000001 tDVPN, 0.000000001 SOL).', errorCode: 'invalid-amount' };
  }
  if (req.memo !== undefined && (typeof req.memo !== 'string' || memoBytes(req.memo) > MEMO_MAX_BYTES)) {
    return { ok: false, error: 'Memo is too long: at most 512 bytes.', errorCode: 'invalid-memo' };
  }
  let wallet: string | undefined;
  try {
    const signer = await appKeypair(req.from);
    wallet = signer.publicKey.toBase58();
    return await sendFrom(signer, to, req.amountDVPN, amountSOL, req.memo, { title: 'Send confirmed', wallet, ...(amountSOL > 0 ? { amountSOL: -amountSOL } : {}) });
  } catch (err) {
    const msg = (err as Error).message ?? 'Unknown error';
    log.error('sendTokens failed', { err: msg });
    if (!wallet) return { ok: false, error: plainSendError(msg), errorCode: classifyErr(msg) };
    const history = { wallet, amountDVPN: -req.amountDVPN, ...(amountSOL > 0 ? { amountSOL: -amountSOL } : {}) };
    const logHistoryError = (error: unknown) => log.warn('could not record send outcome', { err: (error as Error).message });
    if (err instanceof UnsureTxError) {
      // "Failed" would make the person send it again, and it may well have arrived (W43).
      await addEvent({ ...history, kind: 'withdraw-unsure', title: 'Send not confirmed', subtitle: 'It may have arrived. Open the transaction before you send again.', txHash: err.signature }).catch(logHistoryError);
      return { ok: false, txHash: err.signature, error: sanitizeErr(msg), errorCode: 'unconfirmed' };
    }
    await addEvent({ ...history, kind: 'withdraw-failed', title: 'Send failed', subtitle: plainSendError(msg) }).catch(logHistoryError);
    return { ok: false, error: plainSendError(msg), errorCode: classifyErr(msg) };
  }
}

/** Shared send path for the app wallet and node keys (withdraw / sweep). */
export async function sendFrom(
  signer: Keypair,
  to: string,
  amountDVPN: number,
  amountSOL: number,
  memo?: string,
  event: { title: string; subtitle?: string; destination?:string; nodeOutflowDVPN?:number; amountDVPN?: number; amountSOL?: number; relatedNodeId?: string; wallet?: string } = { title: 'Send confirmed' },
  /** The key behind `to`: the payment then creates its account, and Solana refuses the whole payment if that account exists. */
  newAccount?: Keypair,
): Promise<SendTxResult> {
  const dest = new PublicKey(to);
  const lamports = solToLamports(amountSOL);
  const ixs = transferInstructions(signer.publicKey, dest, displayToBase(amountDVPN), newAccount ? 0 : lamports, memo);
  if (newAccount) {
    if (!newAccount.publicKey.equals(dest)) throw new Error('The new account does not belong to the address being paid.');
    ixs.unshift(SystemProgram.createAccount({ fromPubkey: signer.publicKey, newAccountPubkey: dest, lamports, space: 0, programId: SystemProgram.programId }));
  }
  const res = await sendTx(ixs, signer, newAccount ? [newAccount] : [], 'transfer');
  log.info('send confirmed', { from: signer.publicKey.toBase58(), to, amountDVPN, amountSOL, sig: res.signature, feeLamports: res.feeLamports });
  // The payment is on chain: a history entry that cannot be written must not turn it into a
  // reported failure (the person would send again).
  await addEvent({
    kind: 'withdraw-sent',
    title: event.title,
    subtitle: event.subtitle ?? `to ${to.slice(0, 6)}…${to.slice(-6)}`,
    amountDVPN: event.amountDVPN ?? -amountDVPN,
    ...(event.amountSOL ? { amountSOL: event.amountSOL } : {}),
    relatedNodeId: event.relatedNodeId,
    destination: event.destination,
    nodeOutflowDVPN: event.nodeOutflowDVPN,
    wallet: event.wallet,
    txHash: res.signature,
  }).catch((err: unknown) => log.error('payment sent, but its history entry was not written', { sig: res.signature, err: (err as Error).message }));
  refreshWalletBalance().catch((err) => log.debug('post-send refresh skipped', { err: String(err) }));
  // Solana charges the sender for the tDVPN account of an address that never had one (W42).
  const extra = amountDVPN > 0 && !newAccount && res.spentLamports !== undefined ? res.spentLamports - res.feeLamports - lamports : 0;
  return { ok: true, txHash: res.signature, height: res.slot, gasUsed: res.feeLamports || undefined, ...(extra > 0 ? { accountRent: extra } : {}) };
}

// The Memo program escapes the memo for its log; non-Latin text (emoji) costs it so much that a long one runs out of
// compute and the whole send fails in simulation (chaos round 5, run 50936464241: 512 bytes of emoji). Nothing moves.
const MEMO_OUT_OF_COMPUTE = /MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr failed: exceeded CUs meter/;

export function classifyErr(raw: string): SendTxResult['errorCode'] {
  if (MEMO_OUT_OF_COMPUTE.test(raw)) return 'invalid-memo';
  if (/insufficient (funds|lamports)|0x1\b|custom program error: 0x1"?\b|Attempt to debit an account but found no record|may not be used to pay transaction fees/i.test(raw)) return 'insufficient-funds';
  if (/invalid (address|public key)|Invalid public key|WrongSize/i.test(raw)) return 'invalid-address';
  if (/timed out|did not confirm .* within|TransactionExpired|block height exceeded|Blockhash not found/i.test(raw)) return 'timeout';
  if (/429|ECONNREFUSED|ETIMEDOUT|fetch failed|Could not connect/i.test(raw)) return 'rpc-unavailable';
  if (/not devnet|genesis/i.test(raw)) return 'chain-mismatch';
  if (/custom program error|Error Number|AnchorError/i.test(raw)) return 'program-error';
  if (/simulat/i.test(raw)) return 'gas-estimation-failed';
  return 'unknown';
}

/** The error the person reads for a failed send: a memo the chain cannot process says so; others as before. */
export function plainSendError(msg: string | undefined): string {
  if (msg && MEMO_OUT_OF_COMPUTE.test(msg)) {
    return 'The memo has too many emoji or other special characters for Solana to process. Shorten it or use plain letters, then send again. Nothing was sent.';
  }
  return sanitizeErr(msg);
}

export function sanitizeErr(msg: string | undefined): string {
  if (!msg) return 'Unknown error';
  return msg.replace(/https?:\/\/\S+/g, '[rpc]').slice(0, 300);
}

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { ComputeBudgetProgram, Keypair, Transaction } from '@solana/web3.js';
import { keypairFromMnemonic, nodeKeysFromMnemonic, newMnemonic } from '../../src/main/services/keys';

const io = vi.hoisted(() => ({
  dir: '',
  failVaultRename: false,
  badSeal: false,
  noKeychain: false,
  beforeMetadataRename: undefined as (() => Promise<void>) | undefined,
  balance: vi.fn(),
  updates: [] as (string | null)[],
}));

vi.mock('electron', () => ({
  app: { getPath: () => io.dir },
  safeStorage: {
    isEncryptionAvailable: () => !io.noKeychain,
    encryptString: (value: string) => Buffer.from(io.badSeal ? 'garbage' : value, 'utf8'),
    decryptString: (value: Buffer) => value.toString('utf8'),
  },
  BrowserWindow: { getAllWindows: () => [{ webContents: { send: (name: string, value: { address: string } | null) => {
    if (name === 'wallet:changed') io.updates.push(value?.address ?? null);
  } } }] },
}));
vi.mock('node:fs/promises', async (original) => {
  const real = await original<typeof import('node:fs/promises')>();
  return {
    ...real,
    default: {
      ...real.default,
      rename: async (source: string, target: string) => {
        if (io.failVaultRename && path.basename(target) === 'wallet.secret') throw new Error('vault write failed');
        if (path.basename(target) === 'store.json') await io.beforeMetadataRename?.();
        return real.rename(source, target);
      },
    },
  };
});
vi.mock('../../src/main/services/account-cache', () => ({
  readAccounts: async (keys: string[]) => [{ info: { lamports: await io.balance(keys[0]) } }, { info: null }],
}));
vi.mock('../../src/main/services/os-key', () => ({ osKeySaved: async () => undefined }));
vi.mock('../../src/main/services/logger', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const keyA = Keypair.generate();
const keyB = Keypair.generate();
const encode = (key: Keypair) => JSON.stringify([...key.secretKey]);
const addrA = keyA.publicKey.toBase58();
const addrB = keyB.publicKey.toBase58();
const wallet = await import('../../src/main/services/wallet');
const { readStore, writeStore } = await import('../../src/main/services/store');

beforeEach(async () => {
  if (!io.dir) io.dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sentinel-wallet-lifecycle-'));
  io.failVaultRename = false;
  io.beforeMetadataRename = undefined;
  await wallet.logoutWallet();
  io.balance.mockReset().mockResolvedValue(0);
  io.updates.length = 0;
});
afterAll(async () => {
  if (io.dir) await fs.rm(io.dir, { recursive: true, force: true });
});

describe('a new wallet whose phrase is not checked yet', () => {
  it('changes nothing until it is saved: no file, no announcement, the old wallet still signs', async () => {
    await wallet.importKeyFile(encode(keyA), null);
    const file = path.join(io.dir, 'wallet.secret');
    const sealed = await fs.readFile(file);
    io.updates.length = 0;
    const draft = await wallet.draftWallet();
    expect(keypairFromMnemonic(draft.mnemonic).publicKey.toBase58()).toBe(draft.address);
    expect(await fs.readFile(file)).toEqual(sealed);
    expect(io.updates).not.toContain(draft.address); // a late balance of the old wallet may arrive
    expect((await wallet.getWallet()).address).toBe(addrA);
    expect((await wallet.saveDraftedWallet(draft.address, addrA)).address).toBe(draft.address);
    expect((await wallet.appKeypair()).publicKey.toBase58()).toBe(draft.address);
  });

  it('only the wallet shown last can be saved, once, and not after it was dropped', async () => {
    const first = await wallet.draftWallet();
    const second = await wallet.draftWallet();
    await expect(wallet.saveDraftedWallet(first.address, null)).rejects.toThrow(/wallet changed/);
    wallet.discardWalletDraft();
    await expect(wallet.saveDraftedWallet(second.address, null)).rejects.toThrow(/wallet changed/);
    expect((await wallet.getWallet()).address).toBeNull();
  });

  it('refuses before a phrase is shown, not after it was written down', async () => {
    await wallet.importKeyFile(encode(keyA), null);
    await expect(wallet.draftWallet(addrB)).rejects.toThrow(/wallet changed/);
    await fs.writeFile(path.join(io.dir, 'wallet.secret'), 'damaged test fixture');
    expect((await wallet.getWallet()).address).toBeNull();
    await expect(wallet.draftWallet(null)).rejects.toThrow('An encrypted wallet still exists');
  });

  it('a new file that does not open again never replaces the wallet that is there', async () => {
    await wallet.importKeyFile(encode(keyA), null);
    const draft = await wallet.draftWallet(addrA);
    io.badSeal = true;
    await expect(wallet.saveDraftedWallet(draft.address, addrA)).rejects.toThrow('could not be saved safely');
    io.badSeal = false;
    expect((await wallet.getWallet()).address).toBe(addrA);
    expect(await fs.readdir(io.dir)).not.toContainEqual(expect.stringMatching(/^wallet\.secret\..*tmp$/));
  });

  it('a save that fails keeps the draft, so the same phrase can be saved again', async () => {
    const draft = await wallet.draftWallet();
    io.failVaultRename = true;
    await expect(wallet.saveDraftedWallet(draft.address, null)).rejects.toThrow('vault write failed');
    io.failVaultRename = false;
    expect((await wallet.saveDraftedWallet(draft.address, null)).address).toBe(draft.address);
    await expect(wallet.saveDraftedWallet(draft.address)).rejects.toThrow(/wallet changed/);
  });
});

describe('the phrase of the wallet that is signed in', () => {
  const phrase = `${'abandon '.repeat(11)}about`;

  it('can be shown again; a key file has none', async () => {
    const draft = await wallet.draftWallet(null);
    const saved = await wallet.saveDraftedWallet(draft.address, null);
    expect(saved.phraseChecked).toBe(true);
    expect(await wallet.revealWalletPhrase()).toBe(draft.mnemonic);
    await wallet.importKeyFile(encode(keyA));
    await expect(wallet.revealWalletPhrase()).rejects.toThrow('no recovery phrase');
  });

  it('a wallet made without the check is marked so until its copy was checked, also after a balance read', async () => {
    const { wallet: made } = await wallet.createWallet(null);
    expect(made.phraseChecked).toBe(false);
    await expect(wallet.markPhraseChecked(addrA)).rejects.toThrow(/wallet changed/);
    expect((await wallet.markPhraseChecked(made.address!)).phraseChecked).toBe(true);
    await wallet.refreshWalletBalance();
    expect((await wallet.getWallet()).phraseChecked).toBe(true);
  });

  it('opens another address of the phrase, and keeps it', async () => {
    const { wallets } = await wallet.findPhraseWallets(phrase);
    expect(wallets.filter((w) => w.standard)).toHaveLength(1);
    const other = wallets.find((w) => w.path === "m/44'/501'/0'")!;
    expect((await wallet.restoreWallet(phrase, null, { path: other.path })).address).toBe(other.address);
    expect((await wallet.getWallet()).address).toBe(other.address);
    expect((await wallet.appKeypair()).publicKey.toBase58()).toBe(other.address);
    await expect(wallet.restoreWallet(phrase, other.address, { path: 'nonsense' })).rejects.toThrow(/Unknown kind/);
    expect((await wallet.getWallet()).address).toBe(other.address);
  });

  it('sets a file that does not open aside without deleting it, and never one that opens', async () => {
    await wallet.importKeyFile(encode(keyA), null);
    expect((await wallet.setAsideUnreadable()).path).toBeUndefined();
    expect((await wallet.getWallet()).address).toBe(addrA);
    await fs.writeFile(path.join(io.dir, 'wallet.secret'), 'damaged test fixture');
    expect(await wallet.getWallet()).toMatchObject({ address: null, vaultUnreadable: true });
    const { path: kept } = await wallet.setAsideUnreadable();
    expect(await fs.readFile(kept!, 'utf8')).toBe('damaged test fixture');
    await fs.rm(kept!);
    expect((await wallet.getWallet()).vaultUnreadable).toBeUndefined();
    expect((await wallet.importKeyFile(encode(keyB), null)).address).toBe(addrB);
  });

  it('a wallet the keychain refuses (macOS Deny) is told as a keychain refusal, and is never set aside', async () => {
    await wallet.importKeyFile(encode(keyA), null);
    io.noKeychain = true;
    try {
      expect(await wallet.getWallet()).toMatchObject({ address: null, vaultUnreadable: true, keychainRefused: true });
      await expect(wallet.setAsideUnreadable()).rejects.toThrow(/cannot safely save/);
    } finally {
      io.noKeychain = false;
    }
    expect((await wallet.getWallet()).address).toBe(addrA);
    expect((await wallet.getWallet()).keychainRefused).toBeUndefined();
  });
});

describe('wallet identity and vault updates', () => {
  it('announces a wallet switch before delayed metadata persistence can leave the renderer on the old wallet', async () => {
    await wallet.importKeyFile(encode(keyA), null);
    await wallet.refreshWalletBalance();
    let release!: () => void;
    let started!: () => void;
    const blocked = new Promise<void>((resolve) => { started = resolve; });
    const resume = new Promise<void>((resolve) => { release = resolve; });
    io.beforeMetadataRename = async () => {
      started();
      await resume;
    };
    const switching = wallet.importKeyFile(encode(keyB), addrA);
    try {
      await blocked;
      expect((await readStore()).wallet?.address).toBe(addrB);
      expect(io.updates.at(-1)).toBe(addrB);
    } finally {
      io.beforeMetadataRename = undefined;
      release();
      await switching;
    }
  });
  it('keeps the previous key when replacing the encrypted vault fails', async () => {
    await wallet.importKeyFile(encode(keyA), null);
    io.failVaultRename = true;
    await expect(wallet.importKeyFile(encode(keyB), addrA)).rejects.toThrow('vault write failed');
    expect((await wallet.getWallet()).address).toBe(addrA);
    expect((await wallet.appKeypair()).publicKey.toBase58()).toBe(addrA);
    expect((await fs.readdir(io.dir)).filter((name) => name.startsWith('wallet.secret'))).toEqual(['wallet.secret']);
  });

  it('recovers the vault’s real identity when stale profile metadata names the wrong wallet', async () => {
    await wallet.importKeyFile(encode(keyB), null);
    const store = await readStore();
    await writeStore({ ...store, wallet: { ...store.wallet!, address: addrA, balanceDVPN: 42 } });
    await expect(wallet.appKeypair()).rejects.toThrow('wallet changed');
    await expect(wallet.getWallet()).resolves.toMatchObject({ address: addrB, hasMnemonic: false, balanceDVPN: 0 });
  });

  it('rejects a stale replacement, logout, or send tied to the previous wallet', async () => {
    await wallet.importKeyFile(encode(keyA), null);
    await wallet.importKeyFile(encode(keyB), addrA);
    await expect(wallet.importKeyFile(encode(keyA), null)).rejects.toThrow('wallet changed');
    await expect(wallet.logoutWallet(addrA)).rejects.toThrow('wallet changed');
    await expect(wallet.sendTokens({ from: addrA, to: addrB, amountDVPN: 1 })).resolves.toMatchObject({ ok: false, error: expect.stringContaining('wallet changed') });
    expect((await wallet.getWallet()).address).toBe(addrB);
  });

  it('refuses an amount below one base unit before anything is signed', async () => {
    for (const req of [{ amountDVPN: 0.0000004 }, { amountDVPN: 0, amountSOL: 0.0000000004 }, { amountDVPN: 0.0000001, amountSOL: 0.01 }]) {
      await expect(wallet.sendTokens({ to: addrB, ...req }), JSON.stringify(req)).resolves.toMatchObject({ ok: false, errorCode: 'invalid-amount' });
    }
  });

  it('refuses a memo longer than 512 bytes before anything is signed, and nothing is filed as a failed send', async () => {
    for (const memo of ['a'.repeat(513), '€'.repeat(171)]) {
      await expect(wallet.sendTokens({ to: addrB, amountDVPN: 1, memo })).resolves.toMatchObject({ ok: false, errorCode: 'invalid-memo', error: expect.stringContaining('512 bytes') });
    }
  });

  it('the largest send (SOL + tDVPN + new account + priority fee + 512-byte memo) still fits one transaction', () => {
    const from = Keypair.generate();
    const to = Keypair.generate().publicKey;
    const ixs = [ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1_000_000 }),
      ...wallet.transferInstructions(from.publicKey, to, 1_000_000n, 1_000_000, '€'.repeat(170) + 'ab')];
    const tx = new Transaction({ feePayer: from.publicKey, recentBlockhash: Keypair.generate().publicKey.toBase58() }).add(...ixs);
    tx.sign(from);
    expect(tx.serialize().length).toBeLessThanOrEqual(1232);
  });

  it('leaves an unreadable vault on disk until an explicit logout', async () => {
    await wallet.importKeyFile(encode(keyA), null);
    const vault = path.join(io.dir, 'wallet.secret');
    await fs.writeFile(vault, 'damaged test fixture');
    expect((await wallet.getWallet()).address).toBeNull();
    await expect(wallet.importKeyFile(encode(keyB), null)).rejects.toThrow('An encrypted wallet still exists');
    expect(await fs.readFile(vault, 'utf8')).toBe('damaged test fixture');
    await wallet.logoutWallet(null);
    await expect(wallet.importKeyFile(encode(keyB), null)).resolves.toMatchObject({ address: addrB });
  });

  it('notes why the vault could not be opened without logging any of its contents', async () => {
    await wallet.importKeyFile(encode(keyA), null);
    const { log } = await import('../../src/main/services/logger');
    vi.mocked(log.warn).mockClear();
    await fs.writeFile(path.join(io.dir, 'wallet.secret'), '{"mnemonic":"zebra secret words', 'utf8');
    await expect(wallet.appKeypair()).rejects.toThrow('The encrypted wallet could not be opened.');
    const call = vi.mocked(log.warn).mock.calls.find(([msg]) => msg === 'wallet.secret: could not be opened');
    expect(call?.[1]).toEqual({ stage: 'parse', kind: 'SyntaxError' });
    expect(JSON.stringify(vi.mocked(log.warn).mock.calls)).not.toContain('zebra');
  });

  it('the command line never puts another wallet in the place of the one that is signed in', async () => {
    const { runCommand } = await import('../../src/main/services/cli-registry');
    const phrase = newMnemonic();
    const { address } = await wallet.restoreWallet(phrase, null);
    const file = path.join(io.dir, 'other.json');
    const same = path.join(io.dir, 'same.json');
    await fs.writeFile(file, encode(keyA));
    await fs.writeFile(same, encode(keypairFromMnemonic(phrase)));
    for (const line of ['wallet.create', `wallet.restore --mnemonic "${newMnemonic()}"`, `wallet.importKey --file "${file}"`, `wallet.importKey --file "${same}"`]) {
      expect((await runCommand(line)).error, line).toContain('already signed in');
      expect((await readStore()).wallet).toMatchObject({ address, hasMnemonic: true });
    }
    expect((await wallet.nodeKeyring()).wallet).toBe(address);
    expect(await runCommand(`wallet.restore --mnemonic "${phrase}"`)).toMatchObject({ ok: true });
    await wallet.logoutWallet();
    expect(await runCommand(`wallet.importKey --file "${file}"`)).toMatchObject({ ok: true });
  });

  it('a command that did something reports it, also when the wallet changed meanwhile; an answer is not shown', async () => {
    const { runCommand, MAIN_COMMANDS } = await import('../../src/main/services/cli-registry');
    const during = (name: string) => vi.spyOn(MAIN_COMMANDS.find((c) => c.name === name)!, 'exec').mockImplementation(async () => {
      await wallet.logoutWallet();
      return { ok: true, txHash: 'sig' };
    });
    await wallet.importKeyFile(encode(keyA), null);
    during('wallet.send');
    // --amount is required (0 with --sol): checkArgs names a line without it before the command runs.
    const sent = await runCommand(`wallet.send --to ${addrB} --amount 0 --sol 0.1`);
    expect(sent).toMatchObject({ ok: true });
    expect(sent.text).toContain('sig');
    await wallet.importKeyFile(encode(keyA), null);
    during('events.list');
    expect((await runCommand('events.list')).error).toContain('wallet changed');
    vi.restoreAllMocks();
  });

  it('keeps a newly written recovery phrase tied to its wallet and distinguishes key files', async () => {
    const phrase = newMnemonic();
    const w = await wallet.restoreWallet(phrase, null);
    expect(w.hasMnemonic).toBe(true);
    const ring = await wallet.nodeKeyring();
    expect(ring.wallet).toBe(w.address);
    expect(ring.at(0).publicKey.equals(nodeKeysFromMnemonic(phrase)(0).publicKey)).toBe(true);
    const imported = await wallet.importKeyFile(encode(keyA), w.address);
    expect(imported.hasMnemonic).toBe(false);
    await expect(wallet.nodeKeyring()).rejects.toThrow('has no recovery phrase');
  });

  it('discards a balance read that finishes after a wallet switch and keeps newer store data', async () => {
    await wallet.importKeyFile(encode(keyA), null);
    let finish!: (value: number) => void;
    let started!: () => void;
    const startedRead = new Promise<void>((resolve) => { started = resolve; });
    io.balance.mockImplementationOnce(() => {
      started();
      return new Promise<number>((resolve) => { finish = resolve; });
    });
    const oldRead = wallet.refreshWalletBalance({ strict: true });
    await startedRead;
    await wallet.importKeyFile(encode(keyB), addrA);
    const current = await readStore();
    await writeStore({ ...current, nodeWallets: { audit: addrB } });
    io.updates.length = 0;
    finish(2_000_000_000);
    expect(await oldRead).toMatchObject({ address: addrB, balanceSOL: 0 });
    expect((await readStore()).nodeWallets).toEqual({ audit: addrB });
    expect(io.updates).not.toContain(addrA);
  });

  it('keeps the newer balance when an older request answers later', async () => {
    await wallet.importKeyFile(encode(keyA), null);
    // Let the import’s initial refresh settle before ordering the two manual reads.
    await wallet.refreshWalletBalance();
    let finish!: (value: number) => void;
    let started!: () => void;
    const startedRead = new Promise<void>((resolve) => { started = resolve; });
    io.balance.mockImplementationOnce(() => {
      started();
      return new Promise<number>((resolve) => { finish = resolve; });
    }).mockResolvedValueOnce(3_000_000_000);
    const slow = wallet.refreshWalletBalance();
    await startedRead;
    expect(await wallet.refreshWalletBalance()).toMatchObject({ balanceSOL: 3 });
    finish(1_000_000_000);
    expect(await slow).toMatchObject({ balanceSOL: 3 });
  });
});

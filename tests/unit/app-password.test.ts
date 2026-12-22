import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// A keychain that any program of this user can open, which is what the app password is for.
const h = vi.hoisted(() => ({ dir: '', deploying: false, keychain: true, sent: [] as unknown[] }));
vi.mock('electron', () => ({
  app: { getPath: () => h.dir, getVersion: () => '0.0.0', on: () => undefined, isPackaged: false },
  ipcMain: { handle: () => undefined },
  BrowserWindow: { getAllWindows: () => [{ webContents: { send: (_c: string, s: unknown) => h.sent.push(s) } }] },
  safeStorage: {
    isEncryptionAvailable: () => h.keychain,
    encryptString: (s: string) => Buffer.from(`os:${s}`),
    decryptString: (b: Buffer) => {
      if (!b.toString().startsWith('os:')) throw new Error('not ours');
      return b.toString().slice(3);
    },
  },
}));
vi.mock('../../src/main/services/os-key', () => ({ osKeySaved: async () => undefined }));
// No balance from the network: its late answer would be saved into the folder of the next app.
vi.mock('../../src/main/services/account-cache', () => ({ readAccounts: () => new Promise(() => undefined) }));
vi.mock('../../src/main/services/deploy', () => ({ deploysRunning: () => h.deploying }));

const WORDS = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const NODE_WORDS = 'legal winner thank year wave sausage worth useful legal winner thank yellow';
const PASS = 'correct horse battery';

async function start() {
  vi.resetModules();
  const pw = await import('../../src/main/services/app-password');
  const security = await import('../../src/main/services/security');
  const wallet = await import('../../src/main/services/wallet');
  const store = await import('../../src/main/services/store');
  const backup = await import('../../src/main/services/node-backup');
  const ssh = await import('../../src/main/services/ssh-vault');
  await pw.initAppPassword();
  return { pw, security, wallet, store, backup, ssh };
}
const at = (name: string) => path.join(h.dir, name);
/** Everything on disk as another program of this user reads it: the keychain opened. */
function seenByOthers(): string {
  const all: string[] = [];
  const walk = (dir: string): void => fs.readdirSync(dir, { withFileTypes: true }).forEach((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return walk(p);
    const text = fs.readFileSync(p, 'utf8');
    all.push(text, ...[...text.matchAll(/"(?:kp1:)?([A-Za-z0-9+/=]{20,})"/g)].map((m) => Buffer.from(m[1], 'base64').toString('utf8')));
  });
  walk(h.dir);
  return all.join('\n');
}
async function filled() {
  const app = await start();
  const w = await app.wallet.restoreWallet(WORDS);
  const s = await app.store.readStore();
  s.nodes = [{ id: 'n1', operatorAddress: 'x' } as never];
  s.nodeBackups = { n1: app.pw.sealText(NODE_WORDS).toString('base64'), n2: app.backup.encodeKeypairBackup('[11,22,33,44,55]') };
  await app.store.writeStore(s);
  await app.ssh.saveLogin({ host: 'h.example', port: 22, username: 'root', password: 'server-secret' } as never);
  return { app, address: w.address };
}
const SECRETS = [WORDS, NODE_WORDS, '[11,22,33,44,55]', 'server-secret'];

// A late background write of a test can create its folder again: all are removed once more at the end.
const made: string[] = [];
afterAll(async () => {
  await new Promise((r) => setTimeout(r, 500));
  for (const dir of made) await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch((err: unknown) => console.warn('test folder not removed', (err as Error).message));
});
afterEach(async () => {
  await fs.promises.rm(h.dir, { recursive: true, force: true, maxRetries: 3 }).catch((err: unknown) => console.warn('test folder not removed', (err as Error).message));
});

beforeEach(() => {
  h.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'snm-pw-'));
  made.push(h.dir);
  h.deploying = false;
  h.keychain = true;
  h.sent = [];
});

// Each test runs the real scrypt (128 MB, about 1 s here) several times: 5 s is too short on a shared Windows or macOS
// runner, and a test cut off mid-way keeps writing while the next one runs (CI 12-20: a decrypt error one test later).
describe('the optional app password', { timeout: 60_000 }, () => {
  it('is off until it is set, and then no secret is readable by another program', async () => {
    const { app, address } = await filled();
    expect(app.pw.passwordStatus()).toEqual({ on: false, locked: false });
    fs.copyFileSync(at('store.json'), at('store.before-x.json'));
    fs.mkdirSync(at('before-y'));
    fs.copyFileSync(at('store.json'), at('before-y/store.json'));
    for (const s of SECRETS) expect(seenByOthers()).toContain(s);

    await app.security.setAppPassword(PASS);
    for (const s of [...SECRETS, PASS]) expect(seenByOthers()).not.toContain(s);
    expect((await app.wallet.appKeypair()).publicKey.toBase58()).toBe(address);
    expect(app.backup.decodeBackup((await app.store.readStore()).nodeBackups.n1!)).toEqual({ kind: 'mnemonic', mnemonic: NODE_WORDS });
    expect((await app.ssh.savedLoginFor('h.example', 22))?.password).toBe('server-secret');
  });

  it('starts locked, stays signed in, gives out no key, and opens with the password only', async () => {
    const { app, address } = await filled();
    await app.security.setAppPassword(PASS);

    const next = await start();
    expect(next.pw.isLocked()).toBe(true);
    let resumed = false;
    void next.pw.whenUnlocked().then(() => (resumed = true));
    expect((await next.wallet.getWallet()).address).toBe(address);
    expect((await next.store.readStore()).wallet?.address).toBe(address);
    await expect(next.wallet.appKeypair()).rejects.toThrow('locked');
    await expect(next.wallet.restoreWallet(NODE_WORDS)).rejects.toThrow('locked');
    const blob = (await next.store.readStore()).nodeBackups.n2!;
    expect(() => next.backup.decodeBackup(blob)).toThrow('locked');
    expect(() => next.backup.encodeKeypairBackup('[1]')).toThrow('locked');
    await expect(next.security.unlockApp('wrong password')).rejects.toThrow('Wrong password.');
    expect([next.pw.isLocked(), resumed]).toEqual([true, false]);

    await next.security.unlockApp(PASS);
    await Promise.resolve();
    expect(resumed).toBe(true);
    expect((await next.wallet.appKeypair()).publicKey.toBase58()).toBe(address);
    expect(next.backup.decodeBackup(blob)).toEqual({ kind: 'keypair', keyJson: '[11,22,33,44,55]' });
  });

  it('puts new secrets under the password too', async () => {
    const { app } = await filled();
    await app.security.setAppPassword(PASS);
    await app.wallet.logoutWallet();
    const made = await app.wallet.createWallet();
    expect(seenByOthers()).not.toContain(made.mnemonic);
    expect((await app.wallet.appKeypair()).publicKey.toBase58()).toBe(made.wallet.address);
  });

  it('changes with the present password only, and the old one stops working', async () => {
    const { app } = await filled();
    await expect(app.security.setAppPassword('short')).rejects.toThrow('8 characters');
    expect(app.pw.passwordOn()).toBe(false);
    await app.security.setAppPassword(PASS);
    await expect(app.security.setAppPassword('another password')).rejects.toThrow('Wrong password.');
    await expect(app.security.setAppPassword('another password', 'bad guess')).rejects.toThrow('Wrong password.');
    await app.security.setAppPassword('another password', PASS);
    const next = await start();
    await expect(next.security.unlockApp(PASS)).rejects.toThrow('Wrong password.');
    await next.security.unlockApp('another password');
    await next.wallet.appKeypair();
  });

  it('comes off with the password, and everything opens without it, old copies too', async () => {
    const { app, address } = await filled();
    await app.security.setAppPassword(PASS);
    await app.store.writeStore(await app.store.readStore());
    await expect(app.security.removeAppPassword('bad guess')).rejects.toThrow('Wrong password.');
    expect(app.pw.passwordOn()).toBe(true);
    await app.security.removeAppPassword(PASS);
    const next = await start();
    expect(next.pw.passwordStatus()).toEqual({ on: false, locked: false });
    expect((await next.wallet.appKeypair()).publicKey.toBase58()).toBe(address);
    expect(seenByOthers()).not.toContain('pw1:');
  });

  it.each(['setting', 'removing'])('loses nothing when the app dies while %s it', async (when) => {
    const { app, address } = await filled();
    if (when === 'removing') await app.security.setAppPassword(PASS);
    const died = async () => {
      await app.wallet.resealWallet(); // the wallet is done, the nodes and logins are not
      throw new Error('died');
    };
    await expect(when === 'setting' ? app.pw.setPassword(PASS, undefined, died) : app.pw.removePassword(PASS, died)).rejects.toThrow('died');

    const next = await start();
    expect(next.pw.isLocked()).toBe(true);
    await next.security.unlockApp(PASS);
    expect((await next.wallet.appKeypair()).publicKey.toBase58()).toBe(address);
    const s = await next.store.readStore();
    expect(next.backup.decodeBackup(s.nodeBackups.n1!)).toEqual({ kind: 'mnemonic', mnemonic: NODE_WORDS });
    for (const x of SECRETS) expect(seenByOthers()).not.toContain(x);
  });

  it('survives a damaged password file, and never takes two damaged ones for "no password"', async () => {
    const { app, address } = await filled();
    await app.security.setAppPassword(PASS);
    fs.writeFileSync(at('app-password.json'), '{"v":1');
    const second = await start();
    await second.security.unlockApp(PASS);
    expect((await second.wallet.appKeypair()).publicKey.toBase58()).toBe(address);
    expect(JSON.parse(fs.readFileSync(at('app-password.json'), 'utf8')).v).toBe(1); // repaired

    fs.writeFileSync(at('app-password.json'), '');
    fs.writeFileSync(at('app-password.bak.json'), '');
    const third = await start();
    expect(third.pw.isLocked()).toBe(true);
    await expect(third.security.unlockApp(PASS)).rejects.toThrow('damaged');
    expect((await third.wallet.getWallet()).address).toBe(address);
  });

  it('forgotten: signs out, deletes nothing, and the password still opens what was put aside', async () => {
    const { app, address } = await filled();
    await app.security.setAppPassword(PASS);
    await expect(app.security.forgetAppPassword()).rejects.toThrow('not locked');
    const next = await start();
    const { folder } = await next.security.forgetAppPassword();
    expect(next.pw.passwordStatus()).toEqual({ on: false, locked: false });
    expect((await next.wallet.getWallet()).address).toBeNull();
    const s = await next.store.readStore();
    expect([s.nodes.length, Object.keys(s.nodeBackups), Object.keys(s.sshVault ?? {})]).toEqual([1, [], []]);
    expect((await next.wallet.restoreWallet(WORDS)).address).toBe(address);

    h.dir = folder;
    const old = await start();
    await old.security.unlockApp(PASS);
    expect((await old.wallet.appKeypair()).publicKey.toBase58()).toBe(address);
    expect(old.backup.decodeBackup((await old.store.readStore()).nodeBackups.n1!)).toEqual({ kind: 'mnemonic', mnemonic: NODE_WORDS });
  });

  it('does not lock during a deploy, locks after it, and tells the window', async () => {
    const { app } = await filled();
    await app.security.setAppPassword(PASS);
    h.deploying = true;
    await expect(app.security.lockApp()).rejects.toThrow('being deployed');
    h.deploying = false;
    await app.security.lockApp();
    await expect(app.wallet.appKeypair()).rejects.toThrow('locked');
    expect(h.sent.at(-1)).toEqual({ on: true, locked: true });
    await expect(app.security.removeAppPassword(PASS)).rejects.toThrow('locked');
    await expect(app.security.setAppPassword('another password', PASS)).rejects.toThrow('locked');
  });

  it('keeps the password when the keychain is away while taking it off', async () => {
    const { app } = await filled();
    await app.security.setAppPassword(PASS);
    h.keychain = false;
    await expect(app.security.removeAppPassword(PASS)).rejects.toThrow('keychain');
    h.keychain = true;
    const next = await start();
    await next.security.unlockApp(PASS);
    await next.wallet.appKeypair();
  });

  // Windows campaign 12-21: a wallet saved under an OS key that was lost (v0.3.3 stopped right after its first
  // start) answered "Error while decrypting ..." to setting a password, yet the password was on afterwards.
  it('sets and takes off the password around a wallet the keychain cannot open, leaving that file as it is', async () => {
    const { app } = await filled();
    const lost = Buffer.from('sealed under an OS key this computer no longer has');
    fs.writeFileSync(at('wallet.secret'), lost);

    await app.security.setAppPassword(PASS);
    expect(app.pw.passwordStatus()).toEqual({ on: true, locked: false });
    expect(fs.readFileSync(at('wallet.secret'))).toEqual(lost);
    for (const s of SECRETS.slice(1)) expect(seenByOthers()).not.toContain(s);
    expect((await app.ssh.savedLoginFor('h.example', 22))?.password).toBe('server-secret');

    await app.security.removeAppPassword(PASS);
    expect(app.pw.passwordStatus()).toEqual({ on: false, locked: false });
    expect(fs.readFileSync(at('wallet.secret'))).toEqual(lost);
    expect(seenByOthers()).toContain('server-secret');
  });
});

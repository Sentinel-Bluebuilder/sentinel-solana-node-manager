// ─── The client that sets the app password logs in again with it (live eff5b lane 2, 2026-12-22) ───
// The lane's "locked" phase set the password over the command line, then every new connection was refused
// ("app password refused: empty or too long", 5 in a row, then a minute's wait, again and again for 2 hours):
// the app stayed locked, its node key could not be saved and ~0.05 SOL + 1 tDVPN stayed in a lost node wallet.
// The real cli-server and app-password, the same client the lanes use (tests/e2e/ci-lib.mjs).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ dir: '', refused: [] as string[] }));
vi.mock('electron', () => ({
  app: { getPath: () => h.dir },
  BrowserWindow: { getAllWindows: () => [] },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (s: string) => Buffer.from(`os:${s}`),
    decryptString: (b: Buffer) => b.toString().slice(3),
  },
}));
vi.mock('node:os', async (load) => {
  const actual = await load<typeof import('node:os')>();
  return { ...actual, default: { ...actual.default, homedir: () => h.dir } };
});
vi.mock('../../src/main/services/logger', () => ({
  log: {
    debug: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    info: (msg: string, meta?: { why?: string }) => {
      if (msg === 'app password refused') h.refused.push(meta?.why ?? '');
    },
  },
}));
vi.mock('../../src/main/services/store', () => ({ readStore: async () => ({ wallet: { address: 'wallet-a' } }) }));
vi.mock('../../src/main/services/cli-registry', async () => {
  const pw = await import('../../src/main/services/app-password');
  const flag = (line: string, name: string) => line.match(new RegExp(`--${name} "([^"]*)"`))?.[1];
  const none = async () => undefined;
  return {
    runCommand: async (line: string) => {
      const [name] = line.split(' ');
      if (name === 'security.setPassword') await pw.setPassword(flag(line, 'password'), flag(line, 'current-password'), none);
      else if (name === 'security.lock') await pw.lock();
      else if (name === 'security.unlock') await pw.unlock(flag(line, 'password'), none);
      else if (name === 'security.removePassword') await pw.removePassword(flag(line, 'password'), none);
      return { ok: true, text: JSON.stringify({ hasPassword: pw.passwordOn(), locked: pw.isLocked() }) };
    },
  };
});

afterEach(() => {
  fs.rmSync(h.dir, { recursive: true, force: true });
});

it('sets the password, logs in again with it, locks, unlocks and takes it off (the lane locked phase)', async () => {
  h.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'snm-cli-relogin-'));
  const pw = await import('../../src/main/services/app-password');
  await pw.initAppPassword();
  const { startCliServer, stopCliServer } = await import('../../src/main/services/cli-server');
  // @ts-expect-error plain JS helper shared with the live lanes
  const { AppCli } = await import('../e2e/ci-lib.mjs');
  const { endpoint } = (await startCliServer()) as { endpoint: string };
  const PASS = 'lane-2-pw-test1234';
  try {
    let cli = new AppCli(endpoint);
    await cli.connect();
    await cli.call(`security.setPassword --password "${PASS}"`, 60_000).catch((err: Error) => {
      if (!/socket closed|not connected|ECONNRESET|EPIPE/i.test(err.message)) throw err;
    });
    cli.socket.destroy();
    cli = new AppCli(endpoint);
    await cli.connect(PASS);
    await cli.call('security.lock', 60_000).catch((err: Error) => {
      if (!/socket closed|not connected|ECONNRESET|EPIPE/i.test(err.message)) throw err;
    });
    cli.socket.destroy();
    cli = new AppCli(endpoint);
    await cli.connect(PASS);
    await cli.call(`security.unlock --password "${PASS}"`, 60_000);
    await cli.call(`security.removePassword --password "${PASS}"`, 60_000).catch((err: Error) => {
      if (!/socket closed|not connected|ECONNRESET|EPIPE/i.test(err.message)) throw err;
    });
    cli.socket.destroy();
    expect(pw.passwordOn()).toBe(false);
    expect(h.refused).toEqual([]);
  } finally {
    await stopCliServer();
  }
}, 60_000);

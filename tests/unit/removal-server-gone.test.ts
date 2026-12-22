import net from 'node:net';
import { PublicKey } from '@solana/web3.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeployedNode } from '../../src/shared/types';

// A node on a terminated VPS must still be closed and give its bond back (user report, v0.3.3, 2026-12-14: the removal
// stayed at "stop" with "Timed out while waiting for handshake", and "Server is gone" was refused before "sweep").
// The real stage machine runs; chain, wallet, SSH and the liveness probes are stand-ins.

const KEY = '42tTD4uQeZ1PAeq4bUCCfPUzsZFRWnW4knCbyp9F1gBh';
const APP = 'FS4xGCdswkAUsy3fXXkjo315HQqa2shMDTzGstQ7yw8S';
const ID = '00000000-0000-4000-8000-000000000002';
const HOST = '203.0.113.9';
const SSH_DEAD = `${HOST}:22 does not answer over SSH (Timed out while waiting for handshake).`;

const s = vi.hoisted(() => ({
  store: { wallet: { address: '' }, nodes: [] as unknown[], nodeWallets: {} as Record<string, string>, nodeBackups: {} as Record<string, string>, logs: {}, events: [] as unknown[] },
  lamports: 10_000_000,
  looksGone: false,
  pageLoads: false,
  localDocker: true,
  /** What opening the node's own server does. */
  server: 'dead' as 'dead' | 'disk-full' | 'fresh',
  /** Is the node image on that server? */
  image: true,
  /** Holds the next SSH attempt until it is called. */
  hold: undefined as Promise<void> | undefined,
  steps: [] as string[],
}));

vi.mock('electron', () => ({ app: { getPath: () => '/tmp/snm-gone', isPackaged: true }, BrowserWindow: { getAllWindows: () => [] }, safeStorage: { isEncryptionAvailable: () => true } }));
vi.mock('../../src/main/services/logger', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('../../src/main/services/docker', async (original) => ({
  ...(await original<object>()),
  localCtlImageTag: async () => {
    if (!s.localDocker) throw new Error('Docker is not running');
    return 'fixture-image';
  },
}));
vi.mock('../../src/main/services/store', () => ({ readStore: async () => s.store, writeStore: async () => undefined, updateStore: async (fn: (x: unknown) => unknown) => fn(s.store) }));
vi.mock('../../src/main/services/host-liveness', async (original) => ({
  ...(await original<object>()),
  internetSeenRecently: () => true,
  serverLooksGone: async () => s.looksGone,
  nodePageLoads: async () => s.pageLoads,
}));
vi.mock('../../src/main/services/node-backup', () => ({ keypairFromBackup: () => ({ publicKey: new PublicKey(KEY), secretKey: new Uint8Array(64) }) }));
vi.mock('../../src/main/services/wallet', async (original) => ({
  ...(await original<object>()),
  fetchBalances: async () => ({ sol: 0, dvpn: 0, dvpnBase: 0n, lamports: s.lamports, hasTokenAccount: true }),
  refreshWalletBalance: async () => undefined,
  appKeypair: async () => ({ publicKey: new PublicKey(APP) }),
  sendFrom: async () => {
    throw new Error('Transaction simulation failed: Attempt to debit an account but found no record of a prior credit.');
  },
}));
vi.mock('../../src/main/services/node-runtime', async (original) => {
  const runtime = (kind: 'local' | 'remote') => ({
    kind, label: kind, imageTag: 'x', close: async () => undefined, prepare: async () => undefined, imageReady: async () => kind === 'local' || s.image,
    buildImage: async () => {
      s.image = true;
    },
    listHomes: async () => [],
    removeContainer: async () => undefined, isRunning: async () => false, removeFile: async () => undefined, removeHome: async () => undefined, readFile: async () => '',
    writeFile: async () => {
      if (kind === 'remote' && s.server !== 'fresh') throw new Error('No space left on device');
    },
  });
  return {
    ...(await original<object>()),
    openRuntime: async (node: { target: 'local' | 'remote' }) => {
      if (node.target === 'remote') {
        s.steps.push('ssh');
        await s.hold;
        if (s.server === 'dead') throw new Error(SSH_DEAD);
      }
      return runtime(node.target);
    },
  };
});
// The chain's clock is not read here: the removal falls back to this computer's.
vi.mock('../../src/main/services/account-cache', async (original) => ({
  ...(await original<object>()),
  readAccount: async () => {
    throw new Error('no chain in this test');
  },
}));
vi.mock('../../src/main/services/dvpnctl', async (original) => ({
  ...(await original<object>()),
  showNode: async () => ({ status: 1, revenue: 0 }),
  programParams: async () => ({ unbondingSeconds: 3600, vault: KEY, feeBps: 0 }),
  closeNode: async (rt: { kind: string }) => void s.steps.push(`close on ${rt.kind}`),
  showUnbonding: async () => ({ address: KEY, closedAt: Math.floor(Date.now() / 1000), amount: 1_000_000 }),
}));

const { advanceRemoval, forgetServerNow, rememberSSH, useChainHost } = await import('../../src/main/services/node-manager');
const { noteHostUp, serverLooksGone, sshGreets } = await vi.importActual<typeof import('../../src/main/services/host-liveness')>('../../src/main/services/host-liveness');
const shared = await import('../../src/main/services/host-liveness');
const node = () => s.store.nodes[0] as DeployedNode;

beforeEach(() => {
  Object.assign(s, { looksGone: false, pageLoads: false, localDocker: true, server: 'dead', image: true, hold: undefined, steps: [] });
  noteHostUp(HOST);
  shared.noteHostUp(HOST);
  s.store.wallet.address = APP;
  s.store.nodeWallets[ID] = APP;
  s.store.nodeBackups = { [ID]: 'sealed' };
  s.store.events = [];
  s.store.nodes = [{ id: ID, moniker: 'a', target: 'remote', host: HOST, port: 7777, sshPort: 22, tlsSha256: 'ab', status: 'loading', operatorAddress: KEY, nodePda: KEY, chainNodeId: 'ab', registeredOnChain: true, removalStage: 'redeem' } as Partial<DeployedNode>];
  rememberSSH(ID, { host: HOST, port: 22, username: 'root', password: 'x' });
});

describe('a removal whose server is gone', () => {
  it('closes the node by itself when the server is seen to be gone', async () => {
    s.looksGone = true;
    await advanceRemoval(ID);
    expect(node().removalStage).toBe('unbonding');
    // The server was tried once; the chain step went straight to this computer.
    expect(s.steps).toEqual(['ssh', 'close on local']);
  });

  it('waits while the server may still be there, then goes on when the user says it is gone', async () => {
    await expect(advanceRemoval(ID)).rejects.toThrow(/waiting for handshake/);
    // Not past "redeem": the step after it deletes the container, with the payments it has not redeemed yet.
    expect(node()).toMatchObject({ removalStage: 'redeem', removalError: { stage: 'redeem' } });
    s.steps = [];
    expect(await forgetServerNow(ID)).toEqual({ ok: true, continues: true });
    await vi.waitFor(() => expect(node().removalStage).toBe('unbonding'));
    expect(s.steps).toEqual(['close on local']);
    expect(node().removalError).toBeUndefined();
    expect(s.store.nodeBackups[ID]).toBe('sealed'); // the key is needed to withdraw the bond
  });

  it('is heard while a step still waits for the dead server', async () => {
    let release = (): void => undefined;
    s.hold = new Promise((r) => (release = r));
    const running = advanceRemoval(ID);
    await vi.waitFor(() => expect(s.steps).toEqual(['ssh']));
    expect(await forgetServerNow(ID)).toEqual({ ok: true, continues: true });
    release();
    await running;
    expect(node().removalStage).toBe('unbonding');
  });

  it('refuses while the node itself still answers', async () => {
    node().removalStage = 'stop';
    s.pageLoads = true;
    expect(await forgetServerNow(ID)).toMatchObject({ ok: false, error: expect.stringMatching(/still responding/) });
    expect(node()).toMatchObject({ removalStage: 'stop' });
    expect(node().serverGone).toBeUndefined();
  });

  it('never tells the user to reconnect to a server that is gone when this computer has no Docker', async () => {
    s.looksGone = true;
    s.localDocker = false;
    await expect(advanceRemoval(ID)).rejects.toThrow(/Start Docker Desktop, or connect a server/);
    expect(node().removalError?.message).not.toMatch(/Reconnect/);
  });
});

it('an empty wallet is named, with the address to send SOL to', async () => {
  s.looksGone = true;
  s.lamports = 0;
  await expect(advanceRemoval(ID)).rejects.toThrow(new RegExp(`too little SOL .* to ${APP}`));
  s.lamports = 10_000_000;
});

it('a server that cannot take the files hands the chain step to this computer', async () => {
  s.server = 'disk-full';
  node().removalStage = 'close';
  await advanceRemoval(ID);
  expect(s.steps).toEqual(['ssh', 'close on local']);
  expect(node().removalStage).toBe('unbonding');
});

describe('a working server on the address of the node, with no Docker on this computer', () => {
  beforeEach(() => {
    s.localDocker = false;
    s.server = 'fresh';
    node().removalStage = 'close';
  });

  it('a new server that got the old address signs, after "Server is gone"', async () => {
    node().serverGone = true;
    expect(await useChainHost({ host: HOST, port: 22, username: 'root', password: 'x' })).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(node().removalStage).toBe('unbonding'));
    expect(s.steps).toContain('close on remote');
    await useChainHost(null);
  });

  it('a reinstalled server gets the node image back and signs', async () => {
    s.image = false;
    await advanceRemoval(ID);
    expect(s.steps).toContain('close on remote');
    expect(node().removalStage).toBe('unbonding');
  });
});

describe('serverLooksGone', () => {
  const o = { host: 'h', nodePort: 41000, sshPort: 2222, tlsSha256: 'ab' };
  const no = async () => false;
  it('one sign of life is enough to keep waiting, also on the second look', async () => {
    expect(await serverLooksGone(o, async () => true, no)).toBe(false);
    expect(await serverLooksGone(o, no, async () => true)).toBe(false);
    let asked = 0;
    expect(await serverLooksGone(o, no, async () => ++asked > 1)).toBe(false);
    expect(await serverLooksGone(o, no, no)).toBe(true);
  });
});

describe('sshGreets', () => {
  let server: net.Server | undefined;
  afterEach(() => void server?.close());
  const listen = (onConnect: (c: net.Socket) => void): Promise<number> =>
    new Promise((resolve) => {
      server = net.createServer((c) => {
        c.on('error', () => undefined);
        onConnect(c);
      });
      server.listen(0, '127.0.0.1', () => resolve((server!.address() as net.AddressInfo).port));
    });

  it('a greeting counts, also after other lines', async () => {
    expect(await sshGreets('127.0.0.1', await listen((c) => c.write('SSH-2.0-OpenSSH_9.6\r\n')), 2_000)).toBe(true);
    server?.close();
    expect(await sshGreets('127.0.0.1', await listen((c) => c.write('Welcome\r\nSSH-2.0-x\r\n')), 2_000)).toBe(true);
  });

  it('an accepted connection that stays silent, closes, or is not SSH does not', async () => {
    expect(await sshGreets('127.0.0.1', await listen(() => undefined), 300)).toBe(false);
    server?.close();
    expect(await sshGreets('127.0.0.1', await listen((c) => c.end()), 2_000)).toBe(false);
    server?.close();
    expect(await sshGreets('127.0.0.1', await listen((c) => c.end('HTTP/1.1 400 Bad Request\r\n\r\n')), 2_000)).toBe(false);
  });
});

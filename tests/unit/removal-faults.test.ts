import { PublicKey } from '@solana/web3.js';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeployedNode, RemovalStage } from '../../src/shared/types';

// ─── Fault simulator for removals ───
// The real stage machine runs against a chain that keeps balances, a server that can fail in every way seen so far,
// and a clock. After every run the money is counted. SNM_FAULT_FULL=1 runs every
// combination (3 min) instead of every fifth; SNM_FAULT_RUNS=20000 is the long random run, SNM_FAULT_SEED=<n> one of it.

const KEY = '42tTD4uQeZ1PAeq4bUCCfPUzsZFRWnW4knCbyp9F1gBh';
const APP = 'FS4xGCdswkAUsy3fXXkjo315HQqa2shMDTzGstQ7yw8S';
const PDA = '9cXjFSHXzJLCb8vDiN2wHwKRGzLhgCNrrvhJVQ6xS6Rc';
const CLOCK = 'SysvarC1ock11111111111111111111111111111111';
const ID = '00000000-0000-4000-8000-000000000002';
const HOST = '203.0.113.9';
const HELPER = '198.51.100.7';
const OTHER = '00000000-0000-4000-8000-000000000009';
const BOND = 1_000_000;
const REVENUE = 250_000;
const UNREDEEMED = 40_000;
const FUNDING = 10_000_000;

type Server =
  | 'alive' | 'off' | 'refused' | 'silent' | 'other-ssh' | 'other-web' | 'ssh-blocked' | 'no-docker' | 'docker-hung'
  | 'docker-down' | 'disk-full' | 'read-only' | 'drops' | 'stalls';
const SERVERS: Server[] = ['alive', 'off', 'refused', 'silent', 'other-ssh', 'other-web', 'ssh-blocked', 'no-docker', 'docker-hung', 'docker-down', 'disk-full', 'read-only', 'drops', 'stalls'];
/** Nothing of the node is left to answer. */
const GONE: Server[] = ['off', 'refused', 'silent', 'other-ssh', 'other-web'];
type Login = 'good' | 'none' | 'wrong' | 'key-changed';
const LOGINS: Login[] = ['good', 'none', 'wrong', 'key-changed'];
type Docker = 'on' | 'off' | 'no-image';
const DOCKERS: Docker[] = ['on', 'off', 'no-image'];

const w = vi.hoisted(() => ({
  store: {} as Record<string, unknown> & { nodes: unknown[] },
  disk: '',
  server: 'alive' as string,
  login: 'good' as string,
  docker: 'on' as string,
  helper: false,
  /** Container on the node's server, its node folder (with the key), and payments only the daemon knows. */
  host: { container: true, home: true, vouchers: 0 },
  chain: { node: true, revenue: 0, bond: null as null | { closedAt: number; amount: number }, keyTokens: 0, keyAccount: true, keyLamports: 0, appTokens: 0, vault: 0, now: 0 },
  count: { close: 0, withdraw: 0, sent: 0 },
  /** Chance of each chain fault per call, and the random source. */
  chaos: 0,
  /** The RPC server dvpnctl asks lags: it finds no account. */
  lags: false,
  rnd: (): number => 1,
  /** Throws instead of going on: the app was killed here. */
  kill: undefined as undefined | ((where: string) => void),
  trace: [] as string[],
  /** The paying wallet's tDVPN account; a wallet can close its own (gas floors, 2026-12-16). */
  walletAta: '',
  walletAccount: true,
  /** An RPC connection for the few reads a test answers itself. */
  conn: undefined as unknown,
}));

class Killed extends Error {}
const dead = (): never => {
  throw new Error(`${HOST}:22 does not answer over SSH (Timed out while waiting for handshake).`);
};

/** Every chain call: refused, or done with the answer lost. */
async function chainCall<T>(what: string, write: boolean, run: () => T): Promise<T> {
  w.kill?.(`before ${what}`);
  const r = w.rnd();
  if (r < w.chaos) throw new Error('429 Too Many Requests');
  const out = run();
  w.kill?.(`after ${what}`);
  if (write && r < w.chaos * 2) throw new Error('timed out waiting for confirmation');
  return out;
}

vi.mock('electron', () => ({ app: { getPath: () => '/tmp/snm-faults', isPackaged: true }, BrowserWindow: { getAllWindows: () => [] }, safeStorage: { isEncryptionAvailable: () => true } }));
vi.mock('../../src/main/services/logger', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('../../src/main/services/local-privileged', async (original) => ({ ...(await original<object>()), removePath: async () => undefined }));
vi.mock('../../src/main/services/docker', async (original) => ({
  ...(await original<object>()),
  removeContainer: async () => undefined,
  localCtlImageTag: async () => {
    if (w.docker === 'on') return 'fixture-image';
    throw Object.assign(new Error(w.docker === 'off' ? 'Docker Desktop is not running.' : 'the image is missing'), { reason: w.docker === 'off' ? 'desktop-not-running' : 'no-image' });
  },
}));
vi.mock('../../src/main/services/store', () => ({
  readStore: async () => w.store,
  writeStore: async () => {
    w.kill?.('before save');
    w.disk = JSON.stringify(w.store);
    w.kill?.('after save');
  },
  updateStore: async (fn: (x: unknown) => unknown) => fn(w.store),
}));
vi.mock('../../src/main/services/host-liveness', async (original) => ({
  ...(await original<object>()),
  internetSeenRecently: () => true,
  nodePageLoads: async () => ownPage(),
  sshGreets: async () => greets(),
  serverLooksGone: async () => !ownPage() && !greets(),
}));
vi.mock('../../src/main/services/node-backup', () => ({
  keypairFromBackup: () => ({ publicKey: new PublicKey(KEY), secretKey: new Uint8Array(64) }),
}));
vi.mock('../../src/main/services/account-cache', async (original) => ({
  ...(await original<object>()),
  readAccount: async (address: string) =>
    chainCall('read', false, () => {
      const data = Buffer.alloc(40);
      data.writeBigInt64LE(BigInt(Math.floor(w.chain.now / 1000)), 32);
      const there = address === w.walletAta ? w.walletAccount : address === CLOCK || (address === PDA ? w.chain.node : w.chain.bond !== null);
      return { info: there ? { data, lamports: 1 } : null, slot: 1, readAt: Date.now() };
    }),
}));
vi.mock('../../src/main/services/solana-client', async (original) => ({
  ...(await original<object>()),
  pickRPC: async () => 'https://api.devnet.solana.com',
  connection: async () => {
    if (w.conn) return w.conn;
    throw new Error('no RPC in this test');
  },
  withRetry: async (fn: () => Promise<unknown>) => fn(),
  sendTx: async (ixs: Array<{ programId: PublicKey; data: Buffer }>, signer: { publicKey: PublicKey }, _x: unknown, label: string) =>
    chainCall(label, true, () => {
      w.count.sent += 1;
      const c = w.chain;
      if (label === 'sweep tokens') {
        // The key pays the rent of the wallet's token account when the wallet has none.
        if (!w.walletAccount && c.keyLamports < 2_074_080 + 10_000) throw new Error('Transaction simulation failed: insufficient lamports');
        c.appTokens += c.keyTokens;
        c.keyTokens = 0;
        c.keyAccount = false;
      } else if (label === 'sweep SOL') c.keyLamports = 0;
      else if (label === 'node token account') c.keyAccount = true;
      else throw new Error(`unexpected transaction ${label} (${ixs.length}, ${signer.publicKey.toBase58()})`);
      return { signature: `sig-${w.count.sent}` };
    }),
}));
vi.mock('../../src/main/services/wallet', async (original) => ({
  ...(await original<object>()),
  fetchBalances: async () =>
    chainCall('balances', false, () => ({ sol: 0, dvpn: w.chain.keyTokens / 1e6, dvpnBase: BigInt(w.chain.keyTokens), lamports: w.chain.keyLamports, hasTokenAccount: w.chain.keyAccount })),
  refreshWalletBalance: async () => undefined,
  appKeypair: async () => ({ publicKey: new PublicKey(APP) }),
  sendFrom: async () =>
    chainCall('gas top-up', true, () => {
      w.chain.keyLamports += 5_000_000;
      return { ok: true, txHash: 'gas' };
    }),
}));
vi.mock('../../src/main/services/node-runtime', async (original) => {
  /** A command on the node's server, as its state lets it end. */
  const onServer = (files = false): void => {
    w.kill?.('server command');
    if (w.server === 'drops' || w.server === 'stalls') throw new Error(`The connection to ${HOST} was lost while a command was running.`);
    if (GONE.includes(w.server as Server) || w.server === 'ssh-blocked') dead();
    if (files && w.server === 'disk-full') throw new Error('No space left on device');
    if (files && w.server === 'read-only') throw new Error('Read-only file system');
  };
  const docker = (): void => {
    onServer();
    if (w.server === 'docker-hung') throw new Error('remote command timed out after 60s: docker');
    if (w.server === 'docker-down') throw new Error('Cannot connect to the Docker daemon');
  };
  const node = {
    kind: 'remote',
    label: HOST,
    imageTag: 'x',
    homeOnHost: '/root/x',
    close: async () => undefined,
    prepare: async () => onServer(true),
    writeFile: async () => onServer(true),
    readFile: async () => '',
    removeFile: async () => {
      onServer();
      if (w.server === 'read-only') onServer(true);
    },
    imageReady: async () => {
      docker();
      return w.server !== 'no-docker';
    },
    isRunning: async () => {
      if (w.server === 'no-docker') return false;
      docker();
      return w.host.container;
    },
    removeContainer: async () => {
      if (w.server !== 'no-docker') docker();
      w.host.container = false;
    },
    removeHome: async () => {
      onServer();
      if (w.server === 'read-only') onServer(true);
      w.host.home = false;
    },
    closePorts: async () => onServer(),
  };
  const elsewhere = (kind: 'local' | 'remote') => ({
    kind, label: kind, imageTag: 'x', homeOnHost: '/x', close: async () => undefined, prepare: async () => undefined, imageReady: async () => true, writeFile: async () => undefined,
    readFile: async () => '', removeFile: async () => undefined, removeHome: async () => undefined, removeContainer: async () => undefined, isRunning: async () => false, closePorts: async () => undefined, listHomes: async () => [],
  });
  return {
    ...(await original<object>()),
    openRuntime: async (n: { id: string; target: 'local' | 'remote'; host?: string }, creds?: { host: string }) => {
      if (n.target === 'local') return elsewhere('local');
      if (!creds) throw new Error(`This node runs on ${n.host}. Reconnect over SSH (Nodes → node → Reconnect) so the app can manage it.`);
      if (creds.host === HELPER) return elsewhere('remote');
      if (GONE.includes(w.server as Server) && w.server !== 'other-ssh') dead();
      if (w.server === 'ssh-blocked') dead();
      if (w.server === 'other-ssh' || w.login === 'key-changed') throw new Error('Host key mismatch');
      if (w.login === 'wrong') throw new Error('All configured authentication methods failed');
      return node;
    },
  };
});
vi.mock('../../src/main/services/usage', async (original) => ({ ...(await original<object>()), readSessions: async () => undefined, closeUsage: () => undefined }));
vi.mock('../../src/main/services/dvpnctl', async (original) => ({
  ...(await original<object>()),
  daemonRedeem: async () =>
    chainCall('redeem', true, () => {
      w.chain.revenue += w.host.vouchers;
      w.host.vouchers = 0;
    }),
  programParams: async () => ({ unbondingSeconds: 3600, vault: KEY, feeBps: 0 }),
  // A server that lags says "not found" about an account that is there.
  showNode: async () => chainCall('show node', false, () => (w.chain.node && !w.lags && !(w.rnd() < w.chaos / 2) ? { status: 1, revenue: w.chain.revenue } : null)),
  showUnbonding: async () => chainCall('show unbonding', false, () => (w.chain.bond && !w.lags && !(w.rnd() < w.chaos / 2) ? { address: KEY, closedAt: w.chain.bond.closedAt, amount: w.chain.bond.amount } : null)),
  closeNode: async () =>
    chainCall('close_node', true, () => {
      const c = w.chain;
      if (!c.node) throw new Error('AccountNotInitialized');
      // The unbonding account is paid by the node key before the node account's rent comes back (fees: 50,000).
      if (c.keyLamports < 1_955_760 + 50_000) throw new Error('Transaction simulation failed: insufficient lamports 1990000, need 2005760');
      w.count.close += 1;
      c.node = false;
      c.bond = { closedAt: Math.floor(c.now / 1000), amount: BOND };
      c.vault -= c.revenue;
      c.keyTokens += c.revenue;
      c.revenue = 0;
      return `close-${w.count.close}`;
    }),
  withdrawNodeBond: async () =>
    chainCall('withdraw_node_bond', true, () => {
      const c = w.chain;
      if (!c.bond) throw new Error('AccountNotInitialized');
      if (c.now / 1000 < c.bond.closedAt + 3600) throw new Error('custom program error: UnbondingNotElapsed');
      if (!c.keyAccount) throw new Error('the token account does not exist');
      w.count.withdraw += 1;
      c.keyTokens += c.bond.amount;
      c.vault -= c.bond.amount;
      c.bond = null;
      return `bond-${w.count.withdraw}`;
    }),
}));

function ownPage(): boolean {
  return w.host.container && !GONE.includes(w.server as Server) && w.server !== 'docker-down' && w.server !== 'no-docker';
}
const greets = (): boolean => !['off', 'refused', 'silent', 'other-web', 'ssh-blocked'].includes(w.server);

let app: typeof import('../../src/main/services/node-manager');
const node = (): DeployedNode | undefined => w.store.nodes.find((n) => (n as DeployedNode).id === ID) as DeployedNode | undefined;
let clock = 0; // this computer's clock minus the chain's

const setTime = (chainNow: number): void => {
  w.chain.now = chainNow;
  vi.setSystemTime(chainNow + clock);
};

/** A fresh run of the app: memory is gone, the saved file is read again. */
async function start(): Promise<void> {
  vi.resetModules();
  w.store = JSON.parse(w.disk) as typeof w.store;
  app = await import('../../src/main/services/node-manager');
  if (w.login !== 'none') app.rememberSSH(ID, { host: HOST, port: 22, username: 'root', password: 'x' });
  if (w.helper) {
    // Another node of this user, on a server the app is connected to.
    app.rememberSSH(OTHER, { host: HELPER, port: 22, username: 'root', password: 'x' });
  }
}

interface Start { stage: RemovalStage; server: Server; login: Login; docker: Docker; helper: boolean }

async function world(o: Start): Promise<void> {
  Object.assign(w, { server: o.server, login: o.login, docker: o.docker, helper: o.helper, chaos: 0, lags: false, rnd: () => 1, kill: undefined, trace: [] });
  Object.assign(w.count, { close: 0, withdraw: 0, sent: 0 });
  clock = 0;
  setTime(Date.UTC(2026, 11, 14, 12));
  const closed = ['unbonding', 'withdraw-bond', 'sweep'].includes(o.stage);
  const paid = o.stage === 'sweep';
  const now = Math.floor(w.chain.now / 1000);
  Object.assign(w.host, { container: o.stage === 'redeem' || o.stage === 'stop', home: true, vouchers: o.stage === 'redeem' ? UNREDEEMED : 0 });
  if (o.server === 'no-docker') Object.assign(w.host, { container: false, home: false, vouchers: 0 });
  Object.assign(w.chain, {
    node: !closed,
    revenue: closed ? 0 : REVENUE,
    bond: closed && !paid ? { closedAt: now - (o.stage === 'withdraw-bond' ? 4000 : 0), amount: BOND } : null,
    keyTokens: closed ? REVENUE + (paid ? BOND : 0) : 0,
    keyAccount: true,
    keyLamports: FUNDING,
    appTokens: 0,
    vault: 100 * BOND,
  });
  w.disk = JSON.stringify({
    wallet: { address: APP },
    nodes: [
      {
        id: ID, name: 'a', moniker: 'a', target: 'remote', host: HOST, port: 7777, sshPort: 22, tlsSha256: 'ab', status: 'loading', operatorAddress: KEY, nodePda: PDA, chainNodeId: 'ab'.repeat(32),
        registeredOnChain: true, removalStage: o.stage, balanceDVPN: 0, createdAt: new Date(w.chain.now).toISOString(),
        ...(closed ? { unbondsAt: new Date((now + (o.stage === 'unbonding' ? 3600 : -400)) * 1000).toISOString() } : {}),
      },
      ...(o.helper ? [{ id: OTHER, name: 'b', moniker: 'b', target: 'remote', host: HELPER, port: 7777, sshPort: 22, status: 'online', operatorAddress: APP, registeredOnChain: true }] : []),
    ],
    nodeWallets: { [ID]: APP, [OTHER]: APP },
    verifiedNodeWallets: { [ID]: APP, [OTHER]: APP },
    nodeBackups: { [ID]: 'sealed' },
    logs: {},
    events: [],
  });
  await start();
}

/** R1 and R2, by arithmetic, at any moment. */
function checkMoney(): void {
  const c = w.chain;
  expect(w.count.close, 'closed more than once').toBeLessThanOrEqual(1);
  expect(w.count.withdraw, 'bond withdrawn more than once').toBeLessThanOrEqual(1);
  const saved = JSON.parse(w.disk) as { nodes: unknown[]; nodeBackups: Record<string, string> };
  if (!saved.nodeBackups[ID]) {
    expect({ node: c.node, bond: c.bond, tokens: c.keyTokens }, 'the key was deleted while money hung on it').toEqual({ node: false, bond: null, tokens: 0 });
  }
}

/** Let what runs in the background run on for a moment. */
const settle = async (rounds = 25): Promise<void> => {
  for (let i = 0; i < rounds; i++) await new Promise((r) => setImmediate(r));
};

/** Wait until the step a button started in the background has ended. */
const idle = async (): Promise<void> => {
  for (let i = 0; i < 2_000 && node() && /running right now/.test((await app.retryRemovalNow(ID)).error ?? ''); i++) await new Promise((r) => setTimeout(r, 5));
};

const step = async (force = false): Promise<void> => {
  if (node()) await app.advanceRemoval(ID, { force }).catch((err: Error) => void w.trace.push(`${node()?.removalStage}: ${err.message}`));
  checkMoney();
};



/** Let the app work for `hours`, one round a minute while something moves, then in big steps. */
async function work(hours = 2): Promise<void> {
  for (let i = 0; i < 3 && node(); i++) {
    await step();
    setTime(w.chain.now + 60_000);
  }
  for (let i = 0; i < hours * 2 && node(); i++) {
    setTime(w.chain.now + 30 * 60_000);
    await step();
  }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
});

// ─── Every combination ───

const STAGES: RemovalStage[] = ['redeem', 'stop', 'delist', 'close', 'unbonding', 'withdraw-bond', 'sweep'];
const grid: Start[] = STAGES.flatMap((stage) => SERVERS.flatMap((server) => LOGINS.flatMap((login) => DOCKERS.flatMap((docker) => [false, true].map((helper) => ({ stage, server, login, docker, helper }))))));
// Left out: 'done' is never a saved stage (the record is deleted in the same step).

/** Somewhere to sign: this computer, another server, or the node's own server. */
const canSign = (o: Start): boolean => o.docker === 'on' || o.helper || (o.login === 'good' && o.server === 'alive');

describe('a removal in every state of the server, the login and Docker', () => {
  it.each(STAGES)('from "%s" it ends by itself or with one button that needs nothing that is gone', { timeout: 600_000 }, async (stage) => {
    const bad: string[] = [];
    // 5 divides none of the list lengths, so the sample meets every value of every list.
    const every = process.env.SNM_FAULT_FULL ? 1 : 5;
    for (const o of grid.filter((g) => g.stage === stage).filter((_g, i) => i % every === 0)) {
      const name = [o.server, o.login, `docker ${o.docker}`, o.helper ? 'helper' : ''].join(' / ');
      try {
        await world(o);
        await work();
        // R6: a server that shows any sign of life is never written off by the app itself.
        const alone = !node();
        if (node()) {
          const n = node()!;
          const why = n.removalError?.message ?? n.pendingHostCleanup?.reason ?? '';
          if (!why) bad.push(`${name}: waits at ${n.removalStage} without a reason`);
          // R4: nobody is told to reconnect to a server that is gone.
          if (GONE.includes(o.server) && o.server !== 'other-ssh' && n.removalStage !== 'sweep' && /Reconnect/.test(why)) bad.push(`${name}: says "${why}"`);
          // R3: the way out, without the server: the button, and Docker here when nothing else can sign.
          if (!canSign(o)) w.docker = 'on';
          if (ownPage()) {
            // The node still serves: refused until its owner switches the server off.
            const r = await app.forgetServerNow(ID);
            if (n.removalStage !== 'sweep' && r.ok) bad.push(`${name}: a live node was given up`);
            w.server = 'off';
          }
          await work();
          if (node()) {
            const r = await app.forgetServerNow(ID);
            if (!r.ok) bad.push(`${name}: the button says "${r.error}"`);
            await idle();
          }
          await work();
        }
        if (node()) bad.push(`${name}: stuck at ${node()!.removalStage}: ${node()!.removalError?.message ?? node()!.pendingHostCleanup?.reason}`);
        const c = w.chain;
        const want = BOND + REVENUE;
        if (!node() && c.appTokens < want) bad.push(`${name}: only ${c.appTokens} of ${want} came back`);
        if (!node() && c.keyLamports) bad.push(`${name}: SOL left on the key`);
        // "Removed" on a server that answers means the container and the key folder are gone from it.
        if (alone && ['alive', 'disk-full'].includes(o.server) && (w.host.container || w.host.home)) bad.push(`${name}: the container or the key stayed on the server`);
        if (alone && o.server === 'alive' && stage === 'redeem' && c.appTokens !== want + UNREDEEMED) bad.push(`${name}: payments not redeemed`);
      } catch (err) {
        bad.push(`${name}: ${(err as Error).message.split('\n')[0]}`);
      }
    }
    expect(bad.join('\n')).toBe('');
  });

  it('covers the whole grid', () => {
    expect(grid).toHaveLength(7 * 14 * 4 * 3 * 2);
  });
});

// ─── Single stories ───

describe('a removal and the clock', () => {
  it('does not report a second withdrawal as completed during an active removal', async () => {
    await world({ stage: 'withdraw-bond', server: 'alive', login: 'good', docker: 'on', helper: false });
    const results = await Promise.all([app.withdrawBondNow(ID), app.withdrawBondNow(ID)]);
    expect(results.filter(result => result.ok)).toHaveLength(1);
    expect(results.find(result => !result.ok)?.error).toMatch(/removal is running/);
  });

  it.each([-72, -2, 2, 72])('this computer is %d hours off: the bond comes back when the chain says so, without an error before', async (hours) => {
    await world({ stage: 'unbonding', server: 'alive', login: 'good', docker: 'on', helper: false });
    clock = hours * 3_600_000;
    setTime(w.chain.now);
    await step();
    expect(node()).toMatchObject({ removalStage: 'unbonding' });
    expect(node()!.removalError).toBeUndefined();
    expect(await app.withdrawBondNow(ID)).toMatchObject({ ok: false, error: expect.stringMatching(/unlocks at/) });
    setTime(w.chain.now + 61 * 60_000);
    await step();
    expect(node()).toBeUndefined();
    expect(w.chain.appTokens).toBe(BOND + REVENUE);
  });
});

describe('a node closed while this computer is off', () => {
  // Live, round 3: a clock 3 h slow read "unlocks at 14:58" at 10:58 for a bond that unlocked at 11:58 by its clock.
  it.each([-3, 3])('%d hours: the unlock is shown on its clock, and checked on the chain\'s', async (hours) => {
    await world({ stage: 'close', server: 'alive', login: 'good', docker: 'on', helper: false });
    clock = hours * 3_600_000;
    setTime(w.chain.now);
    await step();
    const n = node()!;
    expect(n.removalStage).toBe('unbonding');
    expect(n.unbondsAtChain).toBe(w.chain.bond!.closedAt + 3600);
    const shown = Date.parse(n.unbondsAt!) - Date.now();
    expect(shown).toBeGreaterThan(58 * 60_000);
    expect(shown).toBeLessThanOrEqual(60 * 60_000);
    setTime(w.chain.now + 61 * 60_000);
    await step();
    expect(node()).toBeUndefined();
  });
});

it('payments the daemon holds are collected when the login comes later', async () => {
  await world({ stage: 'redeem', server: 'alive', login: 'none', docker: 'on', helper: false });
  await step();
  expect(node()).toMatchObject({ removalStage: 'redeem', removalError: { message: expect.stringMatching(/Reconnect over SSH/) } });
  expect(w.host.container).toBe(true);
  app.rememberSSH(ID, { host: HOST, port: 22, username: 'root', password: 'x' });
  await work();
  expect(node()).toBeUndefined();
  expect(w.chain.appTokens).toBe(BOND + REVENUE + UNREDEEMED);
});

it('an RPC server that lags never makes the app delete the key to a bond', async () => {
  for (const stage of ['close', 'withdraw-bond'] as const) {
    await world({ stage, server: 'off', login: 'good', docker: 'on', helper: false });
    if (stage === 'close') Object.assign(w.chain, { node: false, bond: { closedAt: w.chain.now / 1000, amount: BOND } });
    w.lags = true;
    await step();
    expect(node(), stage).toMatchObject({ removalStage: stage, removalError: { message: expect.stringMatching(/do not agree/) } });
    w.lags = false;
    await work();
    await app.forgetServerNow(ID); // only the clean-up on the dead server is left
    expect(node(), stage).toBeUndefined();
    expect(w.chain.bond).toBeNull();
  }
});

describe('removals of several nodes', () => {
  it('a server that hangs does not hold up the others; one server is worked on once', async () => {
    await world({ stage: 'redeem', server: 'alive', login: 'good', docker: 'on', helper: false });
    const ran: string[] = [];
    let release = (): void => undefined;
    const hang = new Promise<void>((r) => (release = r));
    const round = (): void =>
      app.removalRound([
        ['dead', async () => { ran.push('dead'); await hang; }],
        ['dead', async () => void ran.push('dead 2')],
        ['b', async () => void ran.push('b')],
        ['c', async () => void ran.push('c')],
      ]);
    round();
    await settle();
    expect(ran).toEqual(['dead', 'b', 'c']);
    round();
    await settle();
    expect(ran).toEqual(['dead', 'b', 'c', 'b', 'c']);
    release();
    await settle();
    expect(ran.at(-1)).toBe('dead 2');
  });
});

// ─── Random runs ───

const mulberry = (seed: number) => (): number => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

async function randomRun(seed: number): Promise<void> {
  const rnd = mulberry(seed);
  const pick = <T,>(list: readonly T[]): T => list[Math.floor(rnd() * list.length)];
  await world({ stage: pick(STAGES), server: pick(SERVERS), login: pick(LOGINS), docker: pick(DOCKERS), helper: rnd() < 0.3 });
  w.rnd = rnd;
  w.chaos = rnd() < 0.7 ? rnd() * 0.25 : 0;
  const total = (): number => w.chain.appTokens + w.chain.keyTokens + w.chain.vault;
  const before = total();
  for (let i = 0; i < 4 + rnd() * 12 && node(); i++) {
    if (rnd() < 0.25) {
      let left = Math.floor(rnd() * 12);
      w.kill = () => {
        if (left-- <= 0) throw new Killed('killed');
      };
    }
    const act = rnd();
    if (act < 0.45) await step(rnd() < 0.3);
    else if (act < 0.55) await app.retryRemovalNow(ID);
    else if (act < 0.65) await app.withdrawBondNow(ID);
    else if (act < 0.72) await app.forgetServerNow(ID);
    else if (act < 0.78) await app.beginRemoval(ID).catch((err: Error) => void w.trace.push(err.message));
    else if (act < 0.9) {
      w.server = pick(SERVERS);
      if (w.server === 'no-docker') Object.assign(w.host, { container: false, home: false, vouchers: 0 });
    } else {
      await Promise.all([app.retryRemovalNow(ID), app.withdrawBondNow(ID), app.forgetServerNow(ID)]);
    }
    await settle(Math.floor(rnd() * 25));
    if (w.kill) {
      // Killed somewhere in there: only the saved file survives.
      w.kill = undefined;
      await idle();
      await start();
    }
    if (rnd() < 0.1) clock = pick([0, -72, -2, 2, 72]) * 3_600_000;
    if (rnd() < 0.2) w.docker = pick(DOCKERS);
    setTime(w.chain.now + rnd() * 40 * 60_000);
    checkMoney();
    expect(total(), 'money appeared or vanished').toBe(before);
  }
  // The faults stop, and the user does the one thing the card offers.
  Object.assign(w, { chaos: 0, rnd: () => 1, docker: 'on', server: 'off' });
  await work();
  if (node()) {
    await app.forgetServerNow(ID);
    await idle();
    await work();
  }
  expect(node()?.removalError?.message ?? node()?.removalStage, 'not finished').toBeUndefined();
  expect({ node: w.chain.node, bond: w.chain.bond, tokens: w.chain.keyTokens, lamports: w.chain.keyLamports }).toEqual({ node: false, bond: null, tokens: 0, lamports: 0 });
  expect(total()).toBe(before);
}

const RUNS = Number(process.env.SNM_FAULT_RUNS ?? 60);
const ONE = process.env.SNM_FAULT_SEED;
const FIRST = Number(process.env.SNM_FAULT_FIRST ?? 1);

it('random faults, kills, clicks and clock jumps always end with the money back', { timeout: 3_600_000 }, async () => {
  const failed: string[] = [];
  for (let seed = ONE ? Number(ONE) : FIRST; seed < (ONE ? Number(ONE) + 1 : FIRST + RUNS); seed++) {
    await randomRun(seed).catch((err: Error) => void failed.push(`seed ${seed}: ${err.message.split('\n').slice(0, 4).join(' ')}${ONE ? `\n${w.trace.join('\n')}` : ''}`));
    if (failed.length >= 10) break;
  }
  expect(failed.join('\n')).toBe('');
});

afterAll(() => void vi.useRealTimers());

describe('a node key with little SOL left (worker A sweep 2026-12-16)', () => {
  it('close_node gets the unbonding rent: a key at the old 0.002 SOL floor is topped up first', async () => {
    await world({ stage: 'close', server: 'alive', login: 'good', docker: 'on', helper: false });
    w.chain.keyLamports = 2_000_000; // exactly the old floor: no top-up, and 44,240 lamports left for the fees
    await step();
    expect(node()?.removalError).toBeUndefined();
    expect(node()).toMatchObject({ removalStage: 'unbonding' });
    expect(w.count.close).toBe(1);
  });

  it('calls side by side top the key up once, not once each (worker B finding)', async () => {
    await world({ stage: 'close', server: 'alive', login: 'good', docker: 'on', helper: false });
    w.chain.keyLamports = 0;
    const { ensureNodeKeyGas } = await import('../../src/main/services/node-manager');
    await Promise.all([ensureNodeKeyGas(node()!), ensureNodeKeyGas(node()!), ensureNodeKeyGas(node()!)]);
    expect(w.chain.keyLamports).toBe(5_000_000);
  });

  it('the sweep pays for the wallet\'s tDVPN account when the wallet closed its own', async () => {
    const { getAssociatedTokenAddressSync, TOKEN_2022_PROGRAM_ID } = await import('@solana/spl-token');
    await world({ stage: 'sweep', server: 'alive', login: 'good', docker: 'on', helper: false });
    w.walletAta = getAssociatedTokenAddressSync(new PublicKey('Hen2LVP6KooGaXEvdSyCHWghsEY4gLLn7wix8z6zHFSa'), new PublicKey(APP), false, TOKEN_2022_PROGRAM_ID).toBase58();
    w.walletAccount = false;
    w.chain.keyLamports = 2_050_000;
    try {
      await work();
      expect(node()).toBeUndefined();
      expect(w.chain.appTokens).toBe(BOND + REVENUE);
    } finally {
      Object.assign(w, { walletAta: '', walletAccount: true });
    }
  });
});

it('reads after withdraw_node_bond come from a server that has it (audit 17)', async () => {
  await world({ stage: 'withdraw-bond', server: 'alive', login: 'good', docker: 'on', helper: false });
  const { onLanded } = await import('../../src/main/services/rpc-gateway');
  const seen: Array<{ accounts: readonly string[]; slot: number }> = [];
  onLanded((accounts, slot) => void seen.push({ accounts, slot }));
  w.conn = { getSignatureStatus: async () => ({ context: { slot: 900 }, value: { slot: 888, err: null, confirmationStatus: 'confirmed' } }) };
  try {
    await step();
    expect(w.count.withdraw).toBe(1);
    expect(seen).toContainEqual({ accounts: expect.arrayContaining([KEY]), slot: 888 });
  } finally {
    w.conn = undefined;
  }
});

import { PublicKey } from '@solana/web3.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeployedNode } from '../../src/shared/types';
import { NODE_CONFIG, SERVICE_CONFIGS } from '../fixtures/node-home';

// ─── Fault simulator for deploys ───
// The real deploy and removal code against a chain that counts money and a server whose connection is cut, or an
// app that is killed, at every step in turn. At the end all money is back or the node is complete, and nothing was paid twice.

const KEY = '42tTD4uQeZ1PAeq4bUCCfPUzsZFRWnW4knCbyp9F1gBh';
const APP = 'FS4xGCdswkAUsy3fXXkjo315HQqa2shMDTzGstQ7yw8S';
const PDA = '9cXjFSHXzJLCb8vDiN2wHwKRGzLhgCNrrvhJVQ6xS6Rc';
const HOST = '8.8.8.8';
const BOND = 1_000_000;
const START = 5_000_000;

const w = vi.hoisted(() => ({
  store: {} as Record<string, unknown> & { nodes: unknown[]; nodeBackups: Record<string, string> },
  disk: '',
  files: {} as Record<string, string>,
  container: false,
  home: false,
  chain: { app: 0, key: 0, keyAccount: false, keyLamports: 0, node: false, bond: null as null | { closedAt: number; amount: number } },
  count: { fund: 0, open: 0 },
  at: 0,
  cut: 0,
  mode: 'before' as string,
  /** 'drop': this connection only. 'gone': the server for good. 'kill': the app. */
  how: 'drop' as string,
  gone: false,
  killed: false,
  steps: [] as string[],
  /** The store hands out a new object each time, so nothing rides on a shared one (audit 18). */
  copyStore: false,
  /** The wallet's balance read never answers (H5b: no way to any RPC, macOS). */
  balanceHang: false,
}));

/** One thing that can be interrupted: a command on the server, a transaction, a save. */
async function step<T>(name: string, kind: 'server' | 'chain' | 'save', run: () => T, line?: { lost: boolean }): Promise<T> {
  if (w.killed) return new Promise<never>(() => undefined);
  if (kind === 'server' && (w.gone || line?.lost)) throw new Error(`The connection to ${HOST} was lost while a command was running.`);
  w.at += 1;
  w.steps.push(name);
  const strike = (): Promise<never> => {
    if (w.how === 'kill') {
      w.killed = true;
      return new Promise<never>(() => undefined);
    }
    if (w.how === 'gone') w.gone = true;
    if (line) line.lost = true;
    throw new Error(kind === 'chain' ? 'fetch failed' : `The connection to ${HOST} was lost while a command was running.`);
  };
  // A save cannot fail halfway (store.ts writes and renames): only a killed app stops there.
  const strikes = w.at === w.cut && (kind !== 'save' || w.how === 'kill');
  if (strikes && w.mode === 'before') return strike();
  const out = run();
  return strikes ? strike() : out;
}

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/snm-deploy-faults', isPackaged: true },
  BrowserWindow: { getAllWindows: () => [] },
  safeStorage: { isEncryptionAvailable: () => true, encryptString: (x: string) => Buffer.from(x), decryptString: (x: Buffer) => x.toString() },
}));
vi.mock('../../src/main/services/logger', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('../../src/main/services/store', () => {
  const dead = (): boolean => w.killed;
  const never = (): Promise<never> => new Promise<never>(() => undefined);
  const save = async () => (dead() ? never() : step('save', 'save', () => void (w.disk = JSON.stringify(w.store))));
  return {
    readStore: async () => (dead() ? never() : w.copyStore ? { ...w.store, nodeBackups: { ...w.store.nodeBackups } } : w.store),
    writeStore: save,
    updateStore: async (fn: (x: unknown) => unknown) => {
      if (dead()) return never();
      const r = fn(w.store);
      await save();
      return r;
    },
  };
});
vi.mock('../../src/main/services/settings', async (original) => ({ ...(await original<object>()), getSettings: async () => ({ rpcUrls: ['https://rpc.test'], nodeImageSource: 'prebuilt' }) }));
vi.mock('../../src/main/services/events', () => ({ addEvent: async () => undefined }));
vi.mock('../../src/main/services/node-specs', () => ({ captureLocalSpecs: async () => ({}), publishNodeSpecs: async () => ({ ok: true }) }));
vi.mock('../../src/main/services/geoip', () => ({ resolveCountry: async () => ({ country: 'US', countryName: 'United States' }), resolveOwnCountry: async () => undefined, resolveOwnPublicIp: async () => HOST }));
vi.mock('../../src/main/services/usage', async (original) => ({ ...(await original<object>()), readSessions: async () => undefined, closeUsage: () => undefined, prepareUsage: async () => undefined }));
vi.mock('../../src/main/services/network-check', () => ({ checkOwnPort: async () => ({ state: 'unknown', tried: [] }), networkStatus: async () => ({ facts: {}, verdict: { code: 'ports' } }) }));
vi.mock('../../src/main/services/outside-check', () => ({ checkFromOutside: async () => ({ state: 'unknown' }) }));
vi.mock('../../src/main/services/relay', () => ({ relayForDeploy: async () => undefined, relayHere: async () => undefined, relayDownFor: async () => false }));
vi.mock('../../src/main/services/local-privileged', async (original) => ({ ...(await original<object>()), removePath: async () => undefined }));
vi.mock('../../src/main/services/docker', async (original) => ({
  ...(await original<object>()),
  dockerHealth: async () => ({ reachable: true, version: '1' }),
  resolveImageTag: async () => 'node-manager/dvpnd:prebuilt-0.3.11',
  localCtlImageTag: async () => 'fixture',
  removeContainer: async () => undefined,
}));
vi.mock('../../src/main/services/host-liveness', async (original) => ({
  ...(await original<object>()),
  internetSeenRecently: () => true,
  nodePageLoads: async () => w.container && !w.gone,
  sshGreets: async () => !w.gone,
  serverLooksGone: async () => w.gone,
}));
vi.mock('../../src/main/services/node-backup', async (original) => ({ ...(await original<object>()), keypairFromBackup: () => ({ publicKey: new PublicKey(KEY), secretKey: new Uint8Array(64) }) }));
vi.mock('../../src/main/services/cli-probe', () => ({ cliLayoutOf: async () => 'cb33', clearLayoutCache: () => undefined }));
vi.mock('../../src/main/services/account-cache', async (original) => ({
  ...(await original<object>()),
  readAccount: async (address: string) => {
    const data = Buffer.alloc(40);
    data.writeBigInt64LE(BigInt(Math.floor(Date.now() / 1000)), 32);
    const there = address === PDA ? w.chain.node : address.startsWith('SysvarC1ock') || w.chain.bond !== null;
    return { info: there ? { data, lamports: 1 } : null, slot: 1, readAt: Date.now() };
  },
}));
vi.mock('../../src/main/services/solana-client', async (original) => ({
  ...(await original<object>()),
  pickRPC: async () => 'https://api.devnet.solana.com',
  connection: async () => {
    throw new Error('no RPC in this test');
  },
  withRetry: async (fn: () => Promise<unknown>) => fn(),
  sendTx: async (_ixs: unknown, _signer: unknown, _x: unknown, label: string) =>
    step(label, 'chain', () => {
      const c = w.chain;
      if (label === 'sweep tokens') {
        c.app += c.key;
        c.key = 0;
        c.keyAccount = false;
      } else if (label === 'sweep SOL') c.keyLamports = 0;
      else if (label === 'node token account') c.keyAccount = true;
      return { signature: label };
    }),
}));
vi.mock('../../src/main/services/wallet', async (original) => ({
  ...(await original<object>()),
  appKeypair: async () => ({ publicKey: new PublicKey(APP) }),
  refreshWalletBalance: async () => undefined,
  generateNodeKey: async () => ({ mnemonic: 'x', address: KEY, keypair: { publicKey: new PublicKey(KEY), secretKey: new Uint8Array(64) } }),
  fetchBalances: async (a: string) =>
    a === APP && w.balanceHang
      ? new Promise<never>(() => undefined)
      : a === APP
      ? { sol: 5, dvpn: w.chain.app / 1e6, dvpnBase: BigInt(w.chain.app), lamports: 5e9, hasTokenAccount: true }
      : { sol: 0, dvpn: w.chain.key / 1e6, dvpnBase: BigInt(w.chain.key), lamports: w.chain.keyLamports, hasTokenAccount: w.chain.keyAccount },
  sendFrom: async (_a: unknown, _to: string, tokens: number) =>
    step(tokens ? 'fund' : 'gas', 'chain', () => {
      if (tokens) w.count.fund += 1;
      w.chain.app -= Math.round(tokens * 1e6);
      w.chain.key += Math.round(tokens * 1e6);
      w.chain.keyAccount = true;
      w.chain.keyLamports += 50_000_000;
      return { ok: true, txHash: 'fund-sig' };
    }),
}));
const chainNode = () =>
  w.chain.node
    ? {
        address: PDA, status: 1, listedAt: Math.floor(Date.now() / 1000), revenue: 0, feesAccrued: 0, bond: BOND, protocols: 1,
        uri: `https://${HOST}:41000`, prices: { perGb: 1_000_000, perHour: 1_000_000, leasePerHour: 1_000_000 },
      }
    : null;
vi.mock('../../src/main/services/chain-read', async (original) => ({
  ...(await original<object>()),
  readNodeAccount: async () => ({ node: chainNode(), slot: 1, readAt: Date.now() }),
  readProgramParams: async () => ({ feeBps: 0, nodeListingTtlSeconds: 86_400 }),
}));
vi.mock('../../src/main/services/dvpnctl', async (original) => ({
  ...(await original<object>()),
  nodePda: () => PDA,
  programParams: async () => ({ paused: 0, minNodeBond: BOND, vault: KEY, unbondingSeconds: 3600, nodeListingTtlSeconds: 86_400, feeBps: 0 }),
  openNode: async () =>
    step('open_node', 'chain', () => {
      w.count.open += 1;
      w.chain.node = true;
      w.chain.key -= BOND;
      return 'open-sig';
    }),
  showNode: async () => chainNode(),
  showUnbonding: async () => (w.chain.bond ? { address: KEY, ...w.chain.bond } : null),
  daemonRedeem: async () => undefined,
  closeNode: async () => {
    w.chain.node = false;
    w.chain.bond = { closedAt: Math.floor(Date.now() / 1000), amount: BOND };
    return 'close-sig';
  },
  withdrawNodeBond: async () => {
    if (!w.chain.bond) throw new Error('AccountNotInitialized');
    w.chain.key += w.chain.bond.amount;
    w.chain.bond = null;
    return 'bond-sig';
  },
}));
vi.mock('../../src/main/services/node-runtime', async (original) => ({
  ...(await original<object>()),
  openRuntime: async (n: { target: string; imageTag: string }) => {
    const line = { lost: false };
    const here = n.target !== 'remote';
    if (!here) await step('connect', 'server', () => undefined, line);
    const on = <T>(name: string, run: () => T): Promise<T> => (here ? Promise.resolve(run()) : step(name, 'server', run, line));
    return {
      kind: n.target, label: HOST, imageTag: n.imageTag, homeOnHost: '/x',
      close: async () => undefined,
      prepare: async () => undefined,
      reach: async () => on('reach', () => ({ ok: true })),
      ensureDocker: async () => on('ensureDocker', () => '29'),
      imageReady: async () => on('imageReady', () => true),
      buildImage: async () => undefined,
      busyPorts: async () => on('busyPorts', () => []),
      openPorts: async () => on('openPorts', () => ({ opened: true, detail: '' })),
      closePorts: async () => on('closePorts', () => undefined),
      listHomes: async () => [],
      readFile: async (f: string) => on(`read ${f}`, () => w.files[f] ?? ''),
      writeFile: async (f: string, t: string) =>
        on(`write ${f}`, () => {
          if (here) return;
          w.home = true;
          w.files[f] = t;
        }),
      writeFiles: async (x: Record<string, string>) => on('write files', () => void Object.assign(w.files, x)),
      removeFile: async () => undefined,
      runOnce: async (_e: string[], args: string[]) => {
        if (args[0] === 'version') return on('version', () => ({ exitCode: 0, output: '1' }));
        return on('init', () => {
          w.home = true;
          w.files['config.toml'] = NODE_CONFIG;
          for (const [t, text] of Object.entries(SERVICE_CONFIGS)) w.files[`${t}/config.toml`] = text;
          return { exitCode: 0, output: JSON.stringify({ role: 'node', id: 'd'.repeat(64), key: 'key', tls_sha256: 'pin' }) };
        });
      },
      exec: async () => ({ exitCode: 0, output: '' }),
      logs: async () => [],
      isRunning: async () => on('isRunning', () => w.container),
      startedAtMs: async () => Date.now() - 1000,
      startContainer: async () =>
        on('run container', () => {
          w.container = true;
          return 'c1';
        }),
      restartContainer: async () => on('restart', () => void (w.container = true)),
      stopContainer: async () => on('stop', () => void (w.container = false)),
      removeContainer: async () => on('rm container', () => void (w.container = false)),
      removeHome: async () => on('rm home', () => void (here || (w.home = false))),
    };
  },
}));

type Manager = typeof import('../../src/main/services/node-manager');
const creds = { host: HOST, port: 22, username: 'root', password: 'x' };
const node = () => w.store.nodes[0] as DeployedNode | undefined;

/** Moves the clock, and gives work that takes real time (a module that loads) its turn. */
async function forward(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
  for (let i = 0; i < 5; i += 1) await new Promise((r) => setImmediate(r));
}

/** Let time run until `until` says so. */
async function pass(until: () => boolean, maxMs = 1_800_000, stepMs = 1_000): Promise<boolean> {
  for (let ms = 0; ms < maxMs && !until(); ms += stepMs) await forward(stepMs);
  return until();
}

/** What the poller does each minute, for `rounds` minutes. */
async function rounds(app: Manager, count: number): Promise<void> {
  for (let i = 0; i < count && node(); i += 1) {
    void app.pollNodesNow().catch(() => undefined);
    await forward(60_000);
  }
}

/** One deploy with one interruption; then the app works on, and a person presses Remove if the node did not come up. */
async function run(cut: number, mode: string, how: string): Promise<{ where: string; result: string; steps: number }> {
  vi.resetModules();
  Object.assign(w, { files: {}, container: false, home: false, at: 0, cut, mode, how, gone: false, killed: false, steps: [] });
  Object.assign(w.chain, { app: START, key: 0, keyAccount: false, keyLamports: 0, node: false, bond: null });
  Object.assign(w.count, { fund: 0, open: 0 });
  w.store = { wallet: { address: APP }, nodes: [], nodeWallets: {}, nodeBackups: {}, logs: {}, events: [] } as never;
  w.disk = JSON.stringify(w.store);
  const { startDeploy } = await import('../../src/main/services/deploy');
  let last = '';
  let refused = '';
  let why = '';
  void startDeploy(
    { target: 'remote', ssh: creds, moniker: 'alpha', serviceType: 'wireguard', port: 41000, gigabytePriceDVPN: 1, hourlyPriceDVPN: 1 } as never,
    (p) => {
      last = p.phase;
      if (p.phase === 'error') why = p.log ?? '';
    },
  ).catch((e: Error) => (refused = e.message));
  await pass(() => w.killed || Boolean(refused) || last === 'done' || last === 'error');
  await forward(60_000);
  const steps = w.at;
  const where = `${how} ${mode} "${w.steps[cut - 1]}" (${cut})`;
  if (!cut || cut > steps) return { where, result: refused || [last, why].filter(Boolean).join(': '), steps };

  w.cut = 0;
  if (w.killed) {
    // What the killed app still had in hand stops at its next step, which never returns.
    await forward(600_000);
    w.killed = false;
    vi.resetModules();
    w.store = JSON.parse(w.disk) as typeof w.store;
  }
  const app = await import('../../src/main/services/node-manager');
  if (node()) app.rememberSSH(node()!.id, creds);
  await rounds(app, 6);

  const n = node();
  let result = 'gone by itself';
  if (n && !n.removalStage) {
    // R4: no node of a deploy that is over may read "Starting" for good.
    if (n.status === 'loading') expect.fail(`${where}: "Starting" for good`);
    if (n.status === 'online') result = 'online';
    else {
      if (n.registeredOnChain && !w.gone) {
        // Opened, so it is complete: Start is enough.
        await app.startNode(n.id);
        await rounds(app, 4);
        if (node()?.status !== 'online') expect.fail(`${where}: Start did not bring it up (${node()?.status})`);
      }
      await app.beginRemoval(n.id);
      result = 'removed';
    }
  }
  if (result !== 'online') {
    await rounds(app, 90);
    // The money is home; a server that is gone for good waits for the one button that says so.
    if (w.gone && node()) {
      if (w.chain.app !== START) expect.fail(`${where}: the money waits for a server that is gone`);
      const r = await app.forgetServerNow(node()!.id);
      if (!r.ok) expect.fail(`${where}: the button says ${r.error}`);
      await rounds(app, 5);
    }
    if (node()) expect.fail(`${where}: stuck at ${node()!.removalStage}: ${node()!.removalError?.message ?? node()!.pendingHostCleanup?.reason}; last steps ${w.steps.slice(-8).join(', ')}; ${JSON.stringify(w.chain)}`);
    const c = w.chain;
    if (c.app !== START || c.key || c.node || c.bond || c.keyLamports) expect.fail(`${where}: money left behind: ${JSON.stringify(c)}`);
    if (!w.gone && result === 'removed' && (w.container || w.home)) expect.fail(`${where}: the server still holds ${JSON.stringify({ container: w.container, home: w.home })}`);
  }
  if (w.count.fund > 1 || w.count.open > 1) expect.fail(`${where}: paid twice ${JSON.stringify(w.count)}`);
  return { where, result, steps };
}

beforeEach(() => {
  vi.useFakeTimers({ now: Date.UTC(2026, 11, 14, 12), toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
});

describe('a deploy that is interrupted', () => {
  it('works without an interruption', async () => {
    expect((await run(0, 'before', 'drop')).result).toBe('done');
    expect(w.count).toEqual({ fund: 1, open: 1 });
  });

  it.each([
    ['drop', 'before'], ['drop', 'after'], ['gone', 'before'], ['gone', 'after'], ['kill', 'before'], ['kill', 'after'],
  ])('%s %s each step: all money back, or a complete node', { timeout: 1_200_000 }, async (how, mode) => {
    const bad: string[] = [];
    const seen: string[] = [];
    for (let cut = Number(process.env.SNM_FAULT_CUT ?? 1); cut < 200; cut += 1) {
      try {
        const r = await run(cut, mode, how);
        if (cut > r.steps) {
          if (cut < 20) bad.push(`ended early: ${r.result}, ${r.steps} steps`);
          break;
        }
        seen.push(`${r.where}: ${r.result}`);
      } catch (err) {
        bad.push((err as Error).message);
      }
    }
    if (process.env.SNM_FAULT_SHOW) console.info(seen.join('\n'));
    if (bad.length) expect.fail(bad.join('\n'));
  });
});

describe('deploy guards before any payment (worker A sweep 2026-12-16)', () => {
  const fresh = (nodes: unknown[] = []): void => {
    vi.resetModules();
    Object.assign(w, { files: {}, container: false, home: false, at: 0, cut: 0, mode: 'before', how: 'drop', gone: false, killed: false, steps: [] });
    Object.assign(w.chain, { app: START, key: 0, keyAccount: false, keyLamports: 0, node: false, bond: null });
    Object.assign(w.count, { fund: 0, open: 0 });
    w.store = { wallet: { address: APP }, nodes, nodeWallets: {}, nodeBackups: {}, logs: {}, events: [] } as never;
  };

  it('pays nothing when the node key backup did not reach the store (audit 18)', async () => {
    fresh();
    w.copyStore = true;
    try {
      const { startDeploy } = await import('../../src/main/services/deploy');
      await expect(
        startDeploy({ target: 'remote', ssh: creds, moniker: 'alpha', serviceType: 'wireguard', port: 41000, gigabytePriceDVPN: 1, hourlyPriceDVPN: 1 } as never, () => undefined),
      ).rejects.toThrow(/backup could not be saved/);
      await forward(60_000);
      expect(w.count.fund).toBe(0);
      expect(w.chain.app).toBe(START);
    } finally {
      w.copyStore = false;
    }
  });

  // H5b (cli-os 50917465768, macOS, no way to devnet): the first deploy.start gave no answer in 60 s; the balance
  // read before it had no deadline of its own. It must refuse within 30 s, with nothing paid.
  it('refuses within 30 s when the balance read before the deploy never answers', async () => {
    fresh();
    w.balanceHang = true;
    try {
      const { startDeploy } = await import('../../src/main/services/deploy');
      const started = startDeploy({ target: 'remote', ssh: creds, moniker: 'alpha', serviceType: 'wireguard', port: 41000, gigabytePriceDVPN: 1, hourlyPriceDVPN: 1 } as never, () => undefined);
      const refused = expect(started).rejects.toThrow(/Could not check your wallet balance/);
      await forward(31_000);
      await refused;
      expect(w.count.fund).toBe(0);
    } finally {
      w.balanceHang = false;
    }
  });

  it('sees a node on the same server however its address was typed (audit 19)', async () => {
    const existing = { id: '00000000-0000-4000-8000-0000000000aa', moniker: 'old', target: 'remote', host: ' 8.8.8.8 ', port: 41000, operatorAddress: KEY, status: 'online' };
    fresh([existing]);
    const { startDeploy, sameServer } = await import('../../src/main/services/deploy');
    expect(sameServer(' Node.Example.COM ', 'node.example.com')).toBe(true);
    expect(sameServer(undefined, '')).toBe(false);
    await expect(
      startDeploy({ target: 'remote', ssh: creds, moniker: 'alpha', serviceType: 'wireguard', port: 41002, gigabytePriceDVPN: 1, hourlyPriceDVPN: 1 } as never, () => undefined),
    ).rejects.toThrow(/overlap/);
    expect(w.count.fund).toBe(0);
  });

  it('gives each deploy its own country lookup', async () => {
    fresh();
    const { pickCountry } = await import('../../src/main/services/deploy');
    const [typed, looked] = await Promise.all([pickCountry({ country: 'de' }, HOST), pickCountry({}, HOST)]);
    expect(typed).toEqual({ country: 'DE' });
    expect(looked).toEqual({ country: 'US', countryName: 'United States' });
  });
});

it('saves the node folder on the server with the record, for removal under any login', async () => {
  expect((await run(0, 'before', 'drop')).result).toBe('done');
  expect(node()).toMatchObject({ homeOnHost: '/x', homeHost: HOST });
});

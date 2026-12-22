import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeployedNode, DeployProgress } from '../../src/shared/types';

// Row D11 of memory/TEST-MATRIX.md: whatever happens around the funding payment, the node key is not thrown
// away while it may hold the bond. The real deploy code runs; server, Docker and chain are stand-ins.

const s = vi.hoisted(() => ({
  store: { wallet: { address: 'app' }, nodes: [] as unknown[], nodeBackups: {} as Record<string, string>, logs: {}, events: [] },
  /** What the node key holds on chain. */
  held: { dvpnBase: 0n, lamports: 0 },
  send: vi.fn(),
  sweep: vi.fn(),
  removal: vi.fn(),
  forgotten: [] as string[],
  duringFunding: undefined as undefined | (() => void),
  finishInit: false,
  outside: vi.fn(),
  elsewhere: vi.fn(async () => ({ state: 'unknown' })),
  closedBefore: false,
  verdict: 'ports',
  relay: undefined as undefined | { publicIp: string; working: boolean },
  finishDeployment: vi.fn(),
  saveLogin: vi.fn(async () => undefined),
}));
const KEY = '42tTD4uQeZ1PAeq4bUCCfPUzsZFRWnW4knCbyp9F1gBh';

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/snm-deploy-funding', isPackaged: true },
  BrowserWindow: { getAllWindows: () => [] },
  safeStorage: { isEncryptionAvailable: () => true, encryptString: (x: string) => Buffer.from(x) },
}));
vi.mock('../../src/main/services/logger', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('../../src/main/services/settings', () => ({ getSettings: async () => ({ rpcUrls: ['https://rpc.test'], nodeImageSource: 'prebuilt' }) }));
vi.mock('../../src/main/services/store', () => ({ readStore: async () => s.store, writeStore: async () => undefined }));
vi.mock('../../src/main/services/events', () => ({ addEvent: async () => undefined }));
vi.mock('../../src/main/services/earnings', () => ({ recordReading: () => undefined }));
vi.mock('../../src/main/services/solana-client', () => ({ pickRPC: async () => 'https://rpc.test' }));
vi.mock('../../src/main/services/node-specs', () => ({ captureLocalSpecs: async () => ({}), publishNodeSpecs: async () => ({ ok: true }) }));
vi.mock('../../src/main/services/geoip', () => ({ resolveCountry: async () => undefined, resolveOwnCountry: async () => undefined, resolveOwnPublicIp: async () => '8.8.8.8' }));
vi.mock('../../src/main/services/hnsd', () => ({ hnsdNotRunningMessage: () => '', waitForHnsd: async () => true }));
vi.mock('../../src/main/services/network-check', () => ({ checkOwnPort: s.outside, networkStatus: async () => ({ facts: { publicIp: '8.8.8.8' }, verdict: { code: s.verdict }, outside: s.closedBefore ? { state: 'closed' } : undefined }) }));
vi.mock('../../src/main/services/outside-check', () => ({ checkFromOutside: s.elsewhere }));
vi.mock('../../src/main/services/relay', () => ({ relayForDeploy: async (host: string) => (s.relay?.publicIp === host ? 'relay' : undefined), relayHere: async () => s.relay }));
vi.mock('../../src/main/services/docker', () => ({ CTL_HOME: '/h/ctl', NODE_HOME: '/h', dockerHealth: async () => ({ reachable: true, version: '1' }), resolveImageTag: async () => 'img:1' }));
vi.mock('../../src/main/services/wallet', () => ({
  appKeypair: async () => ({ publicKey: { toBase58: () => 'app' } }),
  fetchBalances: async (a: string) => (a === 'app'
    ? { sol: 5, dvpn: 5, dvpnBase: 5_000_000n, lamports: 5e9, hasTokenAccount: true }
    : { sol: 0, dvpn: 0, ...s.held, hasTokenAccount: s.held.dvpnBase > 0n }),
  generateNodeKey: async () => ({ mnemonic: 'x', address: KEY, keypair: { publicKey: { toBase58: () => KEY }, secretKey: new Uint8Array(64) } }),
  sendFrom: s.send,
  tokenAccount: () => ({ toBase58: () => 'ata' }),
}));
vi.mock('../../src/main/services/cli-layout', () => ({ binariesFor: () => ({ daemon: 'dvpnd' }), homePathsFor: () => ({ serviceConfig: () => 'service.toml', keysDir: 'keys', nodeConfig: 'node.toml', topConfig: 'config.toml' }), translateArgs: (_b: string, a: string[]) => a }));
vi.mock('../../src/main/services/dvpnctl', () => ({
  cliLayoutOf: async () => 'c1', ctlConfigToml: () => '', ctlPriorityFee: () => undefined, nodePda: () => 'pda', openNode: async () => 'open',
  showNode: async () => s.finishInit ? { status: 1, listedAt: Math.floor(Date.now() / 1000), uri: 'https://8.8.8.8:20000' } : null,
  programParams: async () => ({ paused: 0, minNodeBond: 1_000_000, vault: 'v', nodeListingTtlSeconds: 86400 }),
}));
vi.mock('../../src/main/services/node-runtime', () => {
  const rt = {
    label: 'test', busyPorts: async () => [], openPorts: async () => ({ opened: false, detail: '' }), imageReady: async () => true, prepare: async () => undefined,
    writeFile: async () => undefined, readFile: async (file: string) => file === 'service.toml' ? '[[inbounds]]\nport = 10001\n' : '',
    startContainer: async () => 'container', isRunning: async () => true,
    removeContainer: async () => undefined, removeHome: async () => undefined, close: async () => undefined,
    // `version` works; `init`, the first step after funding, does not.
    runOnce: async (_bin: string[], args: string[]) => {
      if (args[0] === 'version') return { exitCode: 0, output: '1' };
      if (!s.finishInit) return { exitCode: 1, output: 'init failed' };
      return { exitCode: 0, output: JSON.stringify({ role: 'node', id: 'd'.repeat(64), key: 'key', tls_sha256: 'pin' }) };
    },
  };
  return { openRuntime: async () => rt, isRemoteRuntime: () => false };
});
const nodes = () => s.store.nodes as DeployedNode[];
vi.mock('../../src/main/services/ssh-vault', () => ({ saveLogin: s.saveLogin }));
vi.mock('../../src/main/services/node-manager', () => ({
  ensureNodePersisted: async (n: DeployedNode) => void s.store.nodes.push(n),
  rememberSSH: () => undefined, markDeploying: () => undefined, finishDeployment: s.finishDeployment, mayBeThere: async () => true, portsToClose: async () => [],
  getNode: async (id: string) => nodes().find((n) => n.id === id),
  updateNode: async (id: string, patch: object) => void Object.assign(nodes().find((n) => n.id === id) ?? {}, patch),
  removeNode: async (id: string) => {
    s.forgotten.push(id);
    s.store.nodes = nodes().filter((n) => n.id !== id);
    delete s.store.nodeBackups[id];
  },
  beginRemoval: s.removal, nodeAccountState: async () => 'missing', removeIfOpened: async () => false, sweepNodeKey: s.sweep,
}));

const fund = () => { s.held = { dvpnBase: 1_000_000n, lamports: 50_000_000 }; };

async function deploy(cancelDuringFunding = false): Promise<string> {
  const d = await import('../../src/main/services/deploy');
  let over = () => undefined as void;
  const ended = new Promise<void>((r) => { over = r; });
  const { nodeId } = await d.startDeploy(
    { target: 'local', moniker: 'alpha', serviceType: 'wireguard', port: 20000, gigabytePriceDVPN: 1, hourlyPriceDVPN: 1 } as never,
    (p) => {
      if (p.phase === 'fund' && cancelDuringFunding) s.duringFunding = () => void d.cancelDeploy(p.jobId);
      if (p.phase === 'error' || p.phase === 'cancelled') over();
    },
  );
  await ended;
  await new Promise((r) => setTimeout(r, 50));
  return nodeId;
}

beforeEach(() => {
  vi.resetModules();
  Object.assign(s, { held: { dvpnBase: 0n, lamports: 0 }, forgotten: [], duringFunding: undefined, verdict: 'ports', relay: undefined, closedBefore: false });
  s.finishInit = false;
  s.outside.mockReset();
  s.finishDeployment.mockReset();
  s.store.nodes = [];
  s.store.nodeBackups = {};
  s.send.mockReset();
  s.removal.mockReset();
  s.sweep.mockReset().mockImplementation(async () => { s.held = { dvpnBase: 0n, lamports: 0 }; });
});

it.each([['open', true], ['closed', false], ['unknown', undefined]] as const)('publishes completion only after the public check returns %s', async (state, publicReachable) => {
  s.finishInit = true;
  s.send.mockImplementation(async () => { fund(); return { ok: true, txHash: 'sig' }; });
  let answer!: (result: { host: string; state: string }) => void;
  s.outside.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
  const d = await import('../../src/main/services/deploy');
  const frames: DeployProgress[] = [];
  const { jobId, nodeId } = await d.startDeploy({ target: 'local', moniker: 'alpha', serviceType: 'wireguard', port: 20000,
    gigabytePriceDVPN: 1, hourlyPriceDVPN: 1 } as never, (frame) => frames.push(frame));
  await vi.waitFor(() => expect(s.outside, frames.at(-1)?.log).toHaveBeenCalled());
  expect(frames.at(-1)).toMatchObject({ phase: 'verifying', percent: 99 });
  expect(s.finishDeployment).not.toHaveBeenCalled();
  answer({ host: '8.8.8.8', state });
  await vi.waitFor(() => expect(frames.at(-1)).toMatchObject({ phase: 'done', percent: 100, verification: { publicReachable } }));
  expect(s.finishDeployment).toHaveBeenCalledWith(nodeId, frames.at(-1)?.verification, undefined);
  expect(d.cancelDeploy(jobId)).toBe(false);
  expect(s.sweep).not.toHaveBeenCalled();
});

it('a relay that has not found the new node yet is asked again, instead of calling a good node unreachable', async () => {
  s.finishInit = true;
  s.relay = { publicIp: '8.8.8.8', working: true };
  s.send.mockImplementation(async () => { fund(); return { ok: true, txHash: 'sig' }; });
  const pageLoads = vi.fn(async () => true).mockResolvedValueOnce(false).mockResolvedValueOnce(false);
  vi.doMock('../../src/main/services/host-liveness', async (original) => ({ ...(await original<object>()), nodePageLoads: pageLoads }));
  try {
    const d = await import('../../src/main/services/deploy');
    const frames: DeployProgress[] = [];
    await d.startDeploy({ target: 'local', moniker: 'alpha', serviceType: 'wireguard', port: 20000, remoteUrl: '8.8.8.8',
      gigabytePriceDVPN: 1, hourlyPriceDVPN: 1 } as never, (frame) => frames.push(frame));
    await vi.waitFor(() => expect(frames.at(-1), frames.at(-1)?.log).toMatchObject({ phase: 'done', verification: { publicReachable: true } }), { timeout: 12_000 });
    expect(pageLoads).toHaveBeenCalledTimes(3);
  } finally {
    vi.doUnmock('../../src/main/services/host-liveness');
  }
}, 15_000);

describe('D11: the bond around a failed or cancelled deploy', () => {
  it('a later step fails: the money is swept back and the record goes', async () => {
    s.send.mockImplementation(async () => { fund(); return { ok: true, txHash: 'sig' }; });
    const id = await deploy();
    expect(s.sweep).toHaveBeenCalledTimes(1);
    expect([s.held.dvpnBase, s.forgotten]).toEqual([0n, [id]]);
  });

  it('cancelled while the payment is on its way: swept back too', async () => {
    s.send.mockImplementation(async () => { s.duringFunding?.(); fund(); return { ok: true, txHash: 'sig' }; });
    await deploy(true);
    expect(s.held.dvpnBase).toBe(0n);
  });

  it('the payment did not go out: nothing is left behind', async () => {
    s.send.mockRejectedValue(new Error('insufficient funds'));
    const id = await deploy();
    expect(s.forgotten).toEqual([id]);
  });

  it('the payment went out but was reported as failed: the key is not thrown away with the bond on it', async () => {
    s.send.mockImplementation(async () => { fund(); throw new Error('confirm transfer timed out'); });
    const id = await deploy();
    expect(s.send).toHaveBeenCalledTimes(1);
    expect(s.held.dvpnBase === 0n || id in s.store.nodeBackups, 'the bond is on a key that no longer exists').toBe(true);
  });

  it('the sweep fails: the key stays', async () => {
    s.send.mockImplementation(async () => { fund(); return { ok: true, txHash: 'sig' }; });
    s.sweep.mockRejectedValue(new Error('fetch failed'));
    const id = await deploy();
    expect([s.forgotten, id in s.store.nodeBackups]).toEqual([[], true]);
  });

  it('the next node of a batch waits while a failed one still returns its money, instead of being refused (W26)', async () => {
    const order: string[] = [];
    s.send.mockImplementation(async () => { fund(); return { ok: true, txHash: 'sig' }; });
    s.sweep.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 200));
      order.push('money back');
      s.held = { dvpnBase: 0n, lamports: 0 };
    });
    const d = await import('../../src/main/services/deploy');
    const start = (port: number, onEnd: () => void) =>
      d.startDeploy({ target: 'local', moniker: `n${port}`, serviceType: 'wireguard', port, gigabytePriceDVPN: 1, hourlyPriceDVPN: 1 } as never,
        (p) => void (p.phase === 'error' && onEnd()));
    await new Promise<void>((r) => void start(20000, r));
    const second = start(20010, () => undefined).then(() => order.push('second started'));
    await second;
    expect(order).toEqual(['money back', 'second started']);
    await new Promise((r) => setTimeout(r, 600));
  });
});

describe('a local deploy on a connection that lets nobody in', () => {
  beforeEach(() => { s.verdict = 'carrier'; });
  async function run(more: object = {}): Promise<{ frames: DeployProgress[]; nodeId: string; address?: string }> {
    s.send.mockRejectedValue(new Error('the payment was reached'));
    const d = await import('../../src/main/services/deploy');
    const frames: DeployProgress[] = [];
    let address: string | undefined;
    const { nodeId } = await d.startDeploy({ target: 'local', moniker: 'alpha', serviceType: 'wireguard', port: 20000, gigabytePriceDVPN: 1, hourlyPriceDVPN: 1, ...more } as never, (f) => {
      frames.push(f);
      address ??= nodes().find((n) => n.moniker === 'alpha')?.remoteUrl;
    });
    await vi.waitFor(() => expect(frames.at(-1)?.phase).toBe('error'));
    await new Promise((r) => setTimeout(r, 50));
    return { frames, nodeId, address };
  }

  it('stops before the payment, says why and leaves nothing behind', async () => {
    const { frames, nodeId } = await run();
    expect(s.send).not.toHaveBeenCalled();
    expect(frames.at(-1)?.log).toMatch(/Set up a relay.*Nothing was paid/);
    expect(s.forgotten).toEqual([nodeId]);
  });
  it('with a relay that is down: says to repair it', async () => {
    s.relay = { publicIp: '1.1.1.1', working: false };
    const { frames } = await run();
    expect(s.send).not.toHaveBeenCalled();
    expect(frames.at(-1)?.log).toMatch(/relay is not connected.*Nothing was paid/);
  });
  it('with a working relay: publishes its address without being asked', async () => {
    s.relay = { publicIp: '1.1.1.1', working: true };
    const { address } = await run();
    expect([address, s.send.mock.calls.length]).toEqual(['1.1.1.1', 1]);
  });
  it('a working relay also helps where the ports may be open, and is left out where users get in', async () => {
    s.relay = { publicIp: '1.1.1.1', working: true };
    s.verdict = 'two-routers';
    expect((await run()).address).toBe('1.1.1.1');
    s.verdict = 'reachable';
    expect((await run()).address).toBe('8.8.8.8');
  });
  it.each([['closed', 0], ['unknown', 1]])('another port was closed before: asks for this one, %s', async (state, paid) => {
    Object.assign(s, { verdict: 'unknown', closedBefore: true });
    s.outside.mockResolvedValue({ host: '8.8.8.8', state });
    await run();
    expect(s.outside).toHaveBeenCalledWith(20000);
    expect(s.send).toHaveBeenCalledTimes(paid);
  });
  it.each([['closed', ['x'], 0], ['unknown', ['x'], 0], ['unknown', [], 1], ['open', ['x'], 1]])('own address typed in past a working relay, nobody asked outside yet: asks first, %s %j', async (state, tried, paid) => {
    Object.assign(s, { verdict: 'unknown', relay: { publicIp: '1.1.1.1', working: true } });
    s.outside.mockResolvedValue({ host: '8.8.8.8', state, tried });
    const { frames } = await run({ remoteUrl: '8.8.8.8' });
    expect(s.send).toHaveBeenCalledTimes(paid);
    if (!paid) expect(frames.at(-1)?.log).toMatch(/address of your relay instead.*Nothing was paid/);
  });
  it('deploys anyway when told to', async () => {
    await run({ skipPortCheck: true });
    expect(s.send).toHaveBeenCalledTimes(1);
  });
  it('another address typed in is not judged by this connection', async () => {
    await run({ remoteUrl: '9.9.9.9' });
    expect(s.send).toHaveBeenCalledTimes(1);
  });
});

// A server deployed to lost its login at every app restart: deploy never saved it, only Reconnect did (rc1 chaos).
describe('remote deploy keeps the login when asked', () => {
  const ssh = { host: '203.0.113.9', port: 22, username: 'root', password: 'pw' };
  const start = async (rememberLogin?: boolean) => {
    const d = await import('../../src/main/services/deploy');
    const { jobId } = await d.startDeploy({ target: 'remote', ssh, moniker: 'alpha', serviceType: 'wireguard', port: 20000,
      gigabytePriceDVPN: 1, hourlyPriceDVPN: 1, ...(rememberLogin === undefined ? {} : { rememberLogin }) } as never, () => undefined);
    d.cancelDeploy(jobId);
  };
  beforeEach(() => { s.saveLogin.mockClear(); });

  it('saves the login, encrypted, before the deploy runs', async () => {
    await start(true);
    expect(s.saveLogin).toHaveBeenCalledWith(ssh);
  });
  it('saves nothing without the tick', async () => {
    await start(false);
    await start(undefined);
    expect(s.saveLogin).not.toHaveBeenCalled();
  });
  it('a login that cannot be saved does not stop the deploy', async () => {
    s.saveLogin.mockRejectedValueOnce(new Error('no OS keychain'));
    await expect(start(true)).resolves.toBeUndefined();
  });
});

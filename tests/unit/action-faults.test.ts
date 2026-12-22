import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeployedNode, VpnServiceType } from '../../src/shared/types';

// ─── Fault simulator for everything that changes a node on its server ───
// The real actions run against a server that keeps files and a container, and a daemon that puts its config on chain
// when it starts. The connection is cut at every single server command, before and after the command took effect.
// Rules: the app never claims what the server or the chain does not have, and the same action again finishes it.

const ID = '00000000-0000-4000-8000-000000000003';
const KEY = '42tTD4uQeZ1PAeq4bUCCfPUzsZFRWnW4knCbyp9F1gBh';
const APP = 'FS4xGCdswkAUsy3fXXkjo315HQqa2shMDTzGstQ7yw8S';
const PDA = '9cXjFSHXzJLCb8vDiN2wHwKRGzLhgCNrrvhJVQ6xS6Rc';
const HOST = '203.0.113.9';

interface Chain { perGb: number; perHour: number; leasePerHour: number; protocols: number; uri: string }

const w = vi.hoisted(() => ({
  store: {} as Record<string, unknown> & { nodes: unknown[]; events: unknown[] },
  files: {} as Record<string, string>,
  container: null as null | { running: boolean; ports: number[]; config: string },
  chain: {} as Record<string, unknown>,
  /** Server commands so far, and the one at which the connection goes (0 = never). */
  at: 0,
  cut: 0,
  mode: 'before' as 'before' | 'after',
  /** The app is killed at the cut, not the connection. */
  kill: false,
  killed: false,
  disk: '',
  /** Every later connection fails too. */
  dead: false,
  stays: false,
  /** The daemon starts but does not get its config onto the chain (a slow RPC). */
  noSync: false,
  /** This computer's clock runs ahead of the chain's by this much (negative: behind). */
  skewMs: 0,
  /** How long ago, by the chain's clock, the node was last listed. */
  listedAgoSec: 60,
  /** The node account is closed and its bond waits in the unbonding account. */
  closed: false,
  log: [] as string[],
  removedImages: [] as string[],
}));

vi.mock('electron', () => ({ app: { getPath: () => '/tmp/snm-actions', isPackaged: true }, BrowserWindow: { getAllWindows: () => [] }, safeStorage: { isEncryptionAvailable: () => true } }));
vi.mock('../../src/main/services/logger', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('../../src/main/services/store', () => ({ readStore: async () => (w.killed ? new Promise(() => undefined) : w.store), writeStore: async () => void (w.disk = w.killed ? w.disk : JSON.stringify(w.store)), updateStore: async (fn: (x: unknown) => unknown) => fn(w.store) }));
vi.mock('../../src/main/services/docker', async (original) => ({
  ...(await original<object>()),
  localCtlImageTag: async () => {
    throw Object.assign(new Error('Docker Desktop is not running.'), { reason: 'desktop-not-running' });
  },
}));
vi.mock('../../src/main/services/host-liveness', async (original) => ({ ...(await original<object>()), internetSeenRecently: () => true, probeStatusPort: async () => 'unknown', serverLooksGone: async () => w.dead }));
vi.mock('../../src/main/services/usage', async (original) => ({ ...(await original<object>()), readSessions: async () => undefined, closeUsage: () => undefined }));
vi.mock('../../src/main/services/cli-probe', () => ({ cliLayoutOf: async () => 'legacy', clearLayoutCache: () => undefined }));
vi.mock('../../src/main/services/solana-client', async (original) => ({ ...(await original<object>()), pickRPC: async () => 'https://api.devnet.solana.com' }));
vi.mock('../../src/main/services/node-backup', async () => {
  const { PublicKey } = await import('@solana/web3.js');
  return { keypairFromBackup: () => ({ publicKey: new PublicKey(KEY), secretKey: new Uint8Array(64) }) };
});

const { allocateServicePorts, getKey, patchNodeConfig, servicePublicPorts } = await import('../../src/main/services/node-config');
const list = (v: string | undefined): string[] => (v ?? '').replace(/[[\]'"\s]/g, '').split(',').filter(Boolean);
const { blockSizeFor, protocolMask } = await import('../../src/main/services/chain');

/** The daemon reads its config once, at start, and puts it on chain. */
function daemonStarts(): void {
  if (w.noSync) return;
  const toml = w.files['node/config.toml'];
  if (!/\[prices\]/.test(toml) || !/\[sessions\]/.test(toml)) return; // a damaged config: the daemon exits
  const many = list(getKey(toml, '', 'services'));
  const services = (many.length ? many : [getKey(toml, '', 'service')]) as VpnServiceType[];
  const addr = list(getKey(toml, 'api', 'addrs'))[0];
  w.chain = {
    perGb: Number(getKey(toml, 'prices', 'channel_per_gb')),
    perHour: Number(getKey(toml, 'prices', 'channel_per_hour')),
    leasePerHour: Number(getKey(toml, 'prices', 'lease_per_hour')),
    protocols: protocolMask(services),
    uri: `https://${addr}:${String(getKey(toml, 'api', 'port'))}`,
  };
}

const chainNow = () => {
  const c = w.chain as unknown as Chain;
  return { address: PDA, status: 1, listedAt: Math.floor((Date.now() - w.skewMs) / 1000) - w.listedAgoSec, revenue: 0, feesAccrued: 0, bond: 1_000_000, protocols: c.protocols, uri: c.uri, prices: { perGb: c.perGb, perHour: c.perHour, leasePerHour: c.leasePerHour } };
};

vi.mock('../../src/main/services/dvpnctl', async (original) => ({ ...(await original<object>()), showNode: async () => chainNow() }));
vi.mock('../../src/main/services/chain-read', async (original) => ({
  ...(await original<object>()),
  readNodeAccount: async () => ({ node: w.closed ? null : chainNow(), slot: 1, readAt: Date.now() }),
  readUnbonding: async (address: string) => (w.closed ? { address, nodeIdHex: 'ab', owner: APP, amount: 1_000_000, closedAt: 1_800_000_000 } : undefined),
  readProgramParams: async () => ({ feeBps: 200, nodeListingTtlSeconds: 86_400 }),
  chainClockOffset: async () => -w.skewMs,
}));

vi.mock('../../src/main/services/node-runtime', async (original) => {
  const LOST = `The connection to ${HOST} was lost while a command was running.`;
  return {
    ...(await original<object>()),
    openRuntime: async (n: { imageTag: string; target: string }) => {
      if (n.target === 'remote' && w.dead) throw new Error(`${HOST}:22 does not answer over SSH (Timed out while waiting for handshake).`);
      let lost = false;
      const step = async <T>(name: string, run: () => T): Promise<T> => {
        if (n.target !== 'remote') return run();
        if (w.killed) return new Promise<never>(() => undefined);
        if (lost) throw new Error(`Not connected`);
        w.at += 1;
        w.log.push(name);
        const now = w.at === w.cut;
        if (now && w.kill) {
          if (w.mode === 'after') run();
          w.killed = true;
          return new Promise<never>(() => undefined);
        }
        if (now && w.mode === 'before') {
          lost = true;
          w.dead = w.stays;
          throw new Error(LOST);
        }
        const out = run();
        if (now) {
          lost = true;
          w.dead = w.stays;
          throw new Error(LOST);
        }
        return out;
      };
      const rt = {
        kind: n.target,
        label: HOST,
        imageTag: n.imageTag,
        homeOnHost: '/x',
        close: async () => undefined,
        prepare: async () => undefined,
        imageReady: async () => step('imageReady', () => true),
        buildImage: async () => undefined,
        removeImage: async (tag: string) => step(`remove image ${tag}`, () => (w.removedImages.push(tag), true)),
        listHomes: async () => [],
        readFile: async (f: string) => step(`read ${f}`, () => w.files[f] ?? ''),
        writeFile: async (f: string, text: string) => step(`write ${f}`, () => void (w.files[f] = text)),
        writeFiles: async (files: Record<string, string>) => step(`write ${Object.keys(files).join(' ')}`, () => void Object.assign(w.files, files)),
        removeFile: async () => undefined,
        isRunning: async () => step('isRunning', () => Boolean(w.container?.running)),
        busyPorts: async () => step('busyPorts', () => []),
        openPorts: async () => step('openPorts', () => ({ opened: true, message: '' })),
        closePorts: async () => step('closePorts', () => undefined),
        logs: async () => [],
        stopContainer: async () => step('stop', () => void (w.container && (w.container.running = false))),
        restartContainer: async () =>
          step('restart', () => {
            if (!w.container) throw new Error('No such container');
            w.container = { ...w.container, running: true, config: w.files['node/config.toml'] };
            daemonStarts();
          }),
        startContainer: async (ports: number[]) =>
          step('run container', () => {
            w.container = { running: true, ports, config: w.files['node/config.toml'] };
            daemonStarts();
            return 'new-container';
          }),
        exec: async () => ({ exitCode: 0, output: getKey(w.container?.config ?? '', 'handshake_dns', 'enabled') === 'true' ? 'hnsd' : '' }),
      };
      return rt;
    },
  };
});

let manager = await import('../../src/main/services/node-manager');
const { NODE_CONFIG, SERVICE_CONFIGS } = await import('../fixtures/node-home');
const record = () => w.store.nodes[0] as DeployedNode;

const setUp = (): void => {
  Object.assign(w, { at: 0, cut: 0, mode: 'before', dead: false, stays: false, noSync: false, kill: false, killed: false, skewMs: 0, listedAgoSec: 60, closed: false, log: [], removedImages: [] });
  w.files = { 'config.toml': "[rpc]\nurl = 'https://api.devnet.solana.com'\n", 'node/config.toml': patchNodeConfig(NODE_CONFIG, { apiAddrs: [HOST], apiPort: 41000 }) };
  for (const [type, text] of Object.entries(SERVICE_CONFIGS)) w.files[`node/${type}/config.toml`] = text;
  w.container = { running: true, ports: [41000, 41001, 41002, 41003, 41004], config: w.files['node/config.toml'] };
  daemonStarts();
  const node: Partial<DeployedNode> = {
    id: ID, name: 'a', moniker: 'a', target: 'remote', host: HOST, remoteUrl: HOST, port: 41000, sshPort: 22, status: 'online', operatorAddress: KEY, nodePda: PDA, chainNodeId: 'ab',
    registeredOnChain: true, serviceType: 'wireguard', gigabytePriceDVPN: 0.001, hourlyPriceDVPN: 0.001, leaseHourlyPriceDVPN: 0.001,
    imageTag: 'node-manager/dvpnd:prebuilt-0.3.11', runtimeId: 'old-container', createdAt: '2026-12-01T00:00:00Z', firewallOpened: true,
  };
  w.store = { wallet: { address: APP }, nodes: [node], nodeWallets: { [ID]: APP }, nodeBackups: { [ID]: 'sealed' }, logs: {}, events: [], settings: {} } as never;
  w.disk = JSON.stringify(w.store);
  manager.rememberSSH(ID, { host: HOST, port: 22, username: 'root', password: 'x' });
};
beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: false, now: 1_800_000_000_000, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate', 'Date', 'performance'] });
  setUp();
});
afterEach(() => void vi.useRealTimers());

/** Runs `job` while the clock moves on by itself; how long it took, and what came of it. */
async function finish(job: Promise<unknown>): Promise<{ ok: boolean; error?: string; ms: number }> {
  const began = Date.now();
  let out: { ok: boolean; error?: string } | undefined;
  void job.then(
    (r) => (out = (r as { ok: boolean; error?: string } | undefined) ?? { ok: true }),
    (e: Error) => (out = { ok: false, error: e.message }),
  );
  while (!out) await vi.advanceTimersByTimeAsync(1_000);
  return { ...out, ms: Date.now() - began };
}

const ACTIONS: Record<string, { run: () => Promise<unknown>; done: () => void }> = {
  start: { run: () => manager.startNode(ID), done: () => expect(w.container?.running).toBe(true) },
  stop: { run: () => manager.stopNode(ID), done: () => (expect(w.container?.running ?? false).toBe(false), expect(record().status).toBe('offline')) },
  restart: { run: () => manager.restartNode(ID), done: () => expect(w.container?.running).toBe(true) },
  price: { run: () => manager.updateNodePricing(ID, 0.005, 0.006, { leaseHourlyPriceDVPN: 0.007 }), done: () => expect(chainNow().prices).toEqual({ perGb: 5000, perHour: 6000, leasePerHour: 7000 }) },
  'one protocol': { run: () => manager.setNodeProtocols(ID, ['v2ray']), done: () => expect(chainNow().protocols).toBe(protocolMask(['v2ray'])) },
  'two protocols': { run: () => manager.setNodeProtocols(ID, ['wireguard', 'v2ray']), done: () => expect(chainNow().protocols).toBe(protocolMask(['wireguard', 'v2ray'])) },
  'HNS on': { run: () => manager.setNodeHandshakeDns(ID, true), done: () => expect(getKey(w.container?.config ?? '', 'handshake_dns', 'enabled')).toBe('true') },
  address: { run: () => manager.setNodeHost(ID, '8.8.4.4'), done: () => expect(chainNow().uri).toBe('https://8.8.4.4:41000') },
};

/** One line that says where the connection went and what differs. */
function same(where: string, got: unknown, want: unknown): void {
  if (JSON.stringify(got) !== JSON.stringify(want)) expect.fail(`${where}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
}

/** What the app has on record against the server and the chain, once the node was looked at again. */
async function agrees(where: string): Promise<void> {
  // A status round of the poller, past the time a start is given.
  await vi.advanceTimersByTimeAsync(600_000);
  await finish(manager.liveStatus(ID, { fresh: true }));
  const n = record();
  const c = chainNow();
  const base = (v?: number) => Math.round((v ?? 0) * 1e6);
  const file = w.files['node/config.toml'];
  const services = list(getKey(file, '', 'services')) as VpnServiceType[];
  same(
    where,
    {
      prices: [base(n.gigabytePriceDVPN), base(n.hourlyPriceDVPN), base(n.leaseHourlyPriceDVPN)],
      mask: protocolMask((n.serviceTypes?.length ? n.serviceTypes : [n.serviceType]) as VpnServiceType[]),
      uri: `https://${n.remoteUrl}:${n.port}`,
      hns: n.handshakeDns === true,
      started: n.status === 'online' || n.status === 'loading',
      // A start from here on publishes every port the config on the server asks for.
      portsEnough: manager.nodePorts(n).length >= blockSizeFor(services.length ? services : ['wireguard']),
    },
    {
      prices: [c.prices.perGb, c.prices.perHour, c.prices.leasePerHour],
      mask: c.protocols,
      uri: c.uri,
      hns: getKey(file, 'handshake_dns', 'enabled') === 'true',
      started: Boolean(w.container?.running),
      portsEnough: true,
    },
  );
  // The listeners on the server were written with the config: each protocol it names listens where the block says.
  const named = services.length ? services : [getKey(file, '', 'service') as VpnServiceType];
  const block = allocateServicePorts(n.port, named, blockSizeFor(named));
  for (const t of named) {
    const want = named.length === 1 ? block.byType.get(named[0]) : block.byType.get(t);
    same(`${where}: ${t} listens`, servicePublicPorts(t, w.files[`node/${t}/config.toml`]), want?.slice(0, servicePublicPorts(t, w.files[`node/${t}/config.toml`]).length));
  }
}

// Cuts in a row of mixed actions, with the app closed in between: SNM_FAULT_RUNS=20000 is the long run, SNM_FAULT_SEED=<n> one of it.
describe('mixed actions with cuts', () => {
  const only = process.env.SNM_FAULT_SEED ? Number(process.env.SNM_FAULT_SEED) : undefined;
  const runs = only !== undefined ? 1 : Number(process.env.SNM_FAULT_RUNS ?? 300);
  it(`${runs} random runs end with app, server and chain the same`, async () => {
    const names = Object.keys(ACTIONS);
    for (let i = 0; i < runs; i += 1) {
      const seed = only ?? i + 1;
      let x = seed * 2_654_435_761;
      const pick = (n: number) => {
        x = (Math.imul(x ^ (x >>> 15), 2_246_822_519) + 0x6d2b79f5) | 0;
        return ((x ^ (x >>> 13)) >>> 0) % n;
      };
      setUp();
      const story: string[] = [`seed ${seed}`];
      for (let turn = 0; turn < 4; turn += 1) {
        const name = names[pick(names.length)];
        Object.assign(w, { at: 0, cut: pick(14), mode: pick(2) ? 'before' : 'after', stays: pick(3) === 0, dead: false });
        const out = await finish(ACTIONS[name].run());
        story.push(`${name}, cut ${w.cut} ${w.mode}${w.stays ? ' and down' : ''}: ${out.ok ? 'ok' : out.error}`);
        if (out.ms > 480_000) expect.fail(`${story.join(' | ')}: took ${out.ms / 1000} s`);
        Object.assign(w, { cut: 0, dead: false, stays: false });
        await agrees(story.join(' | '));
      }
      // Whatever happened, each kind of change still works.
      for (const name of ['start', 'two protocols', 'price', 'one protocol', 'HNS on', 'address']) {
        const out = await finish(ACTIONS[name].run());
        if (!out.ok) expect.fail(`${story.join(' | ')} | ${name} at the end: ${out.error}`);
        ACTIONS[name].done();
      }
      await agrees(`${story.join(' | ')} | at the end`);
    }
  }, 3_600_000);
});

describe("this computer's clock is wrong", () => {
  const H = 3_600_000;
  // [clock ahead of the chain, listed this long ago by the chain's clock, listed for real]
  it.each([
    [3 * H, 22 * 3600, true],
    [23 * H, 2 * 3600, true],
    [-3 * H, 25 * 3600, false],
    [0, 23 * 3600, true],
  ])('clock %d ms off, listed %d s ago: listed = %s, and a running node is never called down for it', async (skew, ago, listed) => {
    Object.assign(w, { skewMs: skew, listedAgoSec: ago });
    let s = {} as Awaited<ReturnType<typeof manager.liveStatus>>;
    const read = () => manager.liveStatus(ID, { fresh: true }).then((x) => void (s = x));
    const status = await finish(read());
    await vi.advanceTimersByTimeAsync(180_000);
    await finish(read());
    same('listed', s.chainStatus === 'listed' && Date.parse(s.listingExpiresAt ?? '') > Date.now(), listed);
    same('reachable', s.reachable, listed);
    if (listed) {
      same('status', record().status, 'online');
      same('events', (w.store.events as Array<{ kind: string }>).filter((e) => e.kind === 'node-unreachable').length, 0);
    }
    expect(status.ok).toBe(true);
  });
});

describe("this computer's clock jumps after a start", () => {
  const H = 3_600_000;
  const startThen = async (jumpMs: number): Promise<void> => {
    same('restart', (await finish(manager.restartNode(ID))).ok, true);
    vi.setSystemTime(Date.now() + jumpMs); // the clock is set; the time that really passed is not
  };
  const look = async (): Promise<void> => void (await finish(manager.liveStatus(ID, { fresh: true })));

  it('set back 3 h: a node that is not listed is called down within minutes, not hours', async () => {
    await startThen(-3 * H);
    w.listedAgoSec = 90_000; // and the chain shows it is not listed
    for (let i = 0; i < 10; i += 1) {
      await vi.advanceTimersByTimeAsync(60_000);
      await look();
    }
    same('status', record().status, 'error');
  });

  it('set forward 3 h: a node that just started is not called down', async () => {
    await startThen(3 * H);
    w.listedAgoSec = 90_000; // and the chain shows it is not listed
    await vi.advanceTimersByTimeAsync(5_000);
    await look();
    same('status', record().status, 'loading');
  });
});

describe('a node moved to the current image', () => {
  it('leaves no superseded node image behind on its server (data efficiency pass 3, DB11)', async () => {
    record().imageTag = 'node-manager/dvpnd:prebuilt-0.3.9';
    const out = await finish(manager.updateNodePricing(ID, 0.005, 0.006, { leaseHourlyPriceDVPN: 0.007 }));
    same('change', [out.ok, out.error], [true, undefined]);
    expect(record().imageTag).toBe('node-manager/dvpnd:prebuilt-0.3.11');
    expect(w.removedImages).toEqual(['node-manager/dvpnd:prebuilt-0.3.9']);
  });

  it('a node already on the current image removes nothing', async () => {
    const out = await finish(manager.updateNodePricing(ID, 0.005, 0.006, { leaseHourlyPriceDVPN: 0.007 }));
    same('change', [out.ok, out.error], [true, undefined]);
    expect(w.removedImages).toEqual([]);
  });
});

describe('the config on the server went empty (a full disk, live round 3)', () => {
  it('a change uses the copy kept at the last write, and the node runs again', async () => {
    w.files['node/config.toml.snm-old'] = w.files['node/config.toml']!;
    w.files['node/config.toml'] = "\n[prices]\nchannel_per_gb = 3000\n"; // what patching the empty file left
    const out = await finish(manager.updateNodePricing(ID, 0.005, 0.006, { leaseHourlyPriceDVPN: 0.007 }));
    same('change', [out.ok, out.error], [true, undefined]);
    await agrees('after the kept copy');
    expect(getKey(w.files['node/config.toml']!, '', 'owner')).toBeTruthy();
  });

  it('without a kept copy it says so at once, and nothing is written', async () => {
    w.files['node/config.toml'] = '';
    const out = await finish(manager.updateNodePricing(ID, 0.005, 0.006, { leaseHourlyPriceDVPN: 0.007 }));
    expect(out.error).toMatch(/settings file on 203\.0\.113\.9 is empty or damaged/);
    expect(out.ms).toBeLessThan(60_000);
    same('file', w.files['node/config.toml'], '');
  });
});

describe('a node whose bond is returning', () => {
  it('shows the bond from the unbonding account, not nothing (R5)', async () => {
    Object.assign(record(), { removalStage: 'unbonding', unbondingPda: '11111111111111111111111111111112', unbondsAt: new Date(Date.now() + 3_600_000).toISOString() });
    w.closed = true;
    let s = {} as Awaited<ReturnType<typeof manager.liveStatus>>;
    await finish(manager.liveStatus(ID, { fresh: true }).then((x) => void (s = x)));
    same('bond', [s.chainStatus, s.bondDVPN], ['not-found', 1]);
  });
});

describe('a removal next to a change', () => {
  it('starts at once while a change only waits for the chain', async () => {
    w.noSync = true; // the new prices do not reach the chain
    const change = manager.updateNodePricing(ID, 0.005, 0.006, { leaseHourlyPriceDVPN: 0.007 });
    await vi.advanceTimersByTimeAsync(20_000);
    w.dead = true; // and then the server is gone
    await vi.advanceTimersByTimeAsync(10_000);
    expect(manager.configChangeRunning(ID)).toBe('A price change');
    await manager.beginRemoval(ID);
    expect(record().removalStage).toBe('redeem');
    const out = await finish(change);
    expect(out.ms).toBeLessThan(60_000);
  });
});

describe.each(Object.keys(ACTIONS))('%s, cut at every server command', (name) => {
  const action = ACTIONS[name];
  const commands = async (): Promise<number> => {
    const r = await finish(action.run());
    same('no fault', [r.ok, r.error], [true, undefined]);
    action.done();
    return w.at;
  };

  it('works without a fault, and the app agrees with the server and the chain', async () => {
    expect(await commands()).toBeGreaterThan(0);
    await agrees('no fault');
  });

  it('the app is killed at every server command', { timeout: 600_000 }, async () => {
    const bad: string[] = [];
    for (const mode of ['before', 'after'] as const) {
      for (let cut = 1; cut <= 40; cut += 1) {
        setUp();
        Object.assign(w, { at: 0, cut, mode, kill: true, killed: false, dead: false, stays: false, log: [] });
        let over = false;
        void action.run().finally(() => (over = true)).catch(() => undefined);
        for (let i = 0; i < 900 && !over && !w.killed; i += 1) await vi.advanceTimersByTimeAsync(1_000);
        if (!w.killed) break;
        await vi.advanceTimersByTimeAsync(600_000);
        // A fresh run of the app: memory is gone, the saved file is read again.
        vi.resetModules();
        Object.assign(w, { kill: false, killed: false, cut: 0, store: JSON.parse(w.disk) });
        manager = await import('../../src/main/services/node-manager');
        manager.rememberSSH(ID, { host: HOST, port: 22, username: 'root', password: 'x' });
        const where = `killed ${mode} ${w.log[cut - 1]}`;
        try {
          await agrees(where);
          const again = await finish(action.run());
          same(`${where}, then again`, [again.ok, again.error], [true, undefined]);
          action.done();
          await agrees(`${where}, then again`);
        } catch (err) {
          bad.push((err as Error).message);
        }
      }
    }
    if (bad.length) expect.fail(bad.join('\n'));
  });

  for (const mode of ['before', 'after'] as const) {
    for (let cut = 1; cut <= 24; cut += 1) {
      it(`command ${cut}, ${mode} it took effect`, async (ctx) => {
        Object.assign(w, { cut, mode });
        const first = await finish(action.run());
        if (w.at < cut) return ctx.skip(); // the action has no such command
        const where = `${w.log[cut - 1]} (${mode})`;
        same(where, first.ms < 420_000, true);
        if (!first.ok && !/lost|Not connected/.test(first.error ?? '')) expect.fail(`${where}: the message does not name the cause: ${first.error}`);
        await agrees(where);
        w.cut = 0;
        const again = await finish(action.run());
        same(`${where}, then again`, [again.ok, again.error], [true, undefined]);
        action.done();
        await agrees(`${where}, then again`);
      });
    }
  }
});

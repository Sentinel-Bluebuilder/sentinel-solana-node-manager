import { beforeEach, describe, expect, it, vi } from 'vitest';
import { nodeKeysFromMnemonic } from '../../src/main/services/keys';

// A cloud server restarted without a fixed address comes back at a new IP with the node still on it (found
// live, round 2: "Reconnect servers" answered "this server runs no node of yours"). The node follows its server
// when the folder there holds its own key and the old address does not run it too.

const keyAt = nodeKeysFromMnemonic('electric monitor gentle copper nerve ordinary solution echo twenty brick cement bench');
const owner = keyAt(0).publicKey.toBase58();
const ID = '11111111-2222-4333-8444-555555555555';
const OLD = '203.0.113.7';
const NEW = '198.51.100.9';
const WALLET = 'W';

let store: Record<string, any>;
/** Folders per host: node id → key file text. */
let hosts: Record<string, Record<string, string>>;
/** Hosts that answer over SSH. */
let up: Set<string>;
const logins = new Map<string, unknown>();
const advanced: string[] = [];
const hostChanges: Array<[string, string]> = [];

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/snm-adopt-move', isPackaged: true },
  safeStorage: { isEncryptionAvailable: () => true, encryptString: (s: string) => Buffer.from(s) },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('../../src/main/services/logger', () => ({ log: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() } }));
vi.mock('../../src/main/services/store', () => ({ readStore: async () => store, writeStore: async (s: Record<string, any>) => void (store = s) }));
vi.mock('../../src/main/services/events', () => ({ addEvent: vi.fn() }));
vi.mock('../../src/main/services/recovery', () => ({ forgetDiscovered: vi.fn(), discoveredNodes: async () => [], payerOfKey: vi.fn() }));
vi.mock('../../src/main/services/ssh', () => ({
  testSSHConnection: async (c: { host: string }) => (up.has(c.host) ? { ok: true } : { ok: false, message: `${c.host}:22 does not answer over SSH (Timed out while waiting for handshake).` }),
}));
vi.mock('../../src/main/services/node-manager', () => ({
  advanceRemoval: async (id: string) => void advanced.push(id),
  ensureNodePersisted: async (n: any) => void store.nodes.push(n),
  listNodes: async () => store.nodes,
  reconnectHost: async () => ({ ok: true, nodes: [] }),
  rememberSSH: (id: string, c: unknown) => void logins.set(id, c),
  getSSH: (id: string) => logins.get(id),
  updateNode: async (id: string, patch: Record<string, unknown>) => {
    const n = store.nodes.find((x: { id: string }) => x.id === id);
    for (const [k, v] of Object.entries(patch)) if (v === undefined) delete n[k]; else n[k] = v;
  },
  setNodeHost: async (id: string, host: string) => {
    hostChanges.push([id, host]);
    return { ok: true };
  },
}));
vi.mock('../../src/main/services/dvpnctl', () => ({ ctl: async () => [], decodeNode: () => ({}) }));
vi.mock('../../src/main/services/node-runtime', () => ({
  openRuntime: async (n: { id: string; host: string }) => ({
    close: async () => undefined,
    listHomes: async () => Object.keys(hosts[n.host] ?? {}),
    containerImage: async () => undefined,
    isRunning: async () => true,
    readFile: async (rel: string) => {
      const k = hosts[n.host]?.[n.id];
      if (rel !== 'keys/operator.json' || k === undefined) throw new Error('no such file');
      return k;
    },
  }),
}));

const { adoptHost } = await import('../../src/main/services/adopt');
const creds = { host: NEW, port: 22, username: 'sl', privateKey: 'k' };
const key = (i: number) => JSON.stringify(Array.from(keyAt(i).secretKey));

beforeEach(() => {
  hosts = { [NEW]: { [ID]: key(0) } };
  up = new Set([NEW]);
  logins.clear();
  advanced.length = 0;
  hostChanges.length = 0;
  store = {
    wallet: { address: WALLET },
    nodes: [{ id: ID, moniker: 'm1a', target: 'remote', host: OLD, region: OLD, remoteUrl: OLD, sshPort: 22, sshUser: 'sl', operatorAddress: owner, status: 'online', createdAt: 'then', registeredOnChain: true, nodePda: 'PDA' }],
    nodeBackups: { [ID]: 'the key' }, nodeWallets: { [ID]: WALLET }, discoveredNodes: [],
  };
});

describe('a server that came back at a new address', () => {
  it('the node follows it, with the login, and its public address follows too', async () => {
    const r = await adoptHost(creds);
    expect(r).toMatchObject({ outcome: 'reconnected', moved: ['m1a'], alreadyListed: ['m1a'], adopted: [] });
    expect(r.message).toMatch(/moved to this address/);
    expect(store.nodes).toHaveLength(1);
    expect(store.nodes[0]).toMatchObject({ id: ID, host: NEW, region: NEW, operatorAddress: owner });
    expect([...logins.keys()]).toEqual([ID]);
    expect(hostChanges).toEqual([[ID, NEW]]);
    expect((await adoptHost(creds)).moved).toBeUndefined(); // the second time it is already here
  });

  it('a public address that is a name, not the old IP, stays', async () => {
    store.nodes[0].remoteUrl = 'node.example.org';
    await adoptHost(creds);
    expect(store.nodes[0].host).toBe(NEW);
    expect(hostChanges).toEqual([]);
  });

  it('a node being removed resumes its removal at the new address', async () => {
    store.nodes[0].removalStage = 'stop';
    await adoptHost(creds);
    expect(store.nodes[0].host).toBe(NEW);
    expect(advanced).toEqual([ID]);
    expect(hostChanges).toEqual([]);
  });

  it('a node closed on chain whose last cleanup waits for its server: follows it and finishes (round 3, S4)', async () => {
    Object.assign(store.nodes[0], {
      removalStage: 'sweep', status: 'offline', registeredOnChain: false,
      pendingHostCleanup: { reason: 'This node runs on the old address. Reconnect over SSH.', at: Date.now() },
    });
    await adoptHost(creds);
    expect(store.nodes[0].host).toBe(NEW);
    expect(advanced).toEqual([ID]);
  });

  it('a folder with another key leaves the node where it is', async () => {
    hosts[NEW][ID] = key(1);
    const r = await adoptHost(creds);
    expect(store.nodes[0].host).toBe(OLD);
    expect(r.skipped[0].reason).toMatch(/does not hold the key/);
    expect(logins.size).toBe(0);
  });

  it('the old address still runs the node: not moved, two daemons with one key would follow', async () => {
    up.add(OLD);
    hosts[OLD] = { [ID]: key(0) };
    const r = await adoptHost(creds);
    expect(store.nodes[0].host).toBe(OLD);
    expect(r.skipped[0].reason).toMatch(/still answers and still has this node/);
    expect(hostChanges).toEqual([]);
  });

  it('the old address answers but no longer has the node (reinstalled): moved', async () => {
    up.add(OLD);
    hosts[OLD] = {};
    await adoptHost(creds);
    expect(store.nodes[0].host).toBe(NEW);
  });

  it('a node of another wallet is not moved', async () => {
    store.wallet = { address: 'other' };
    await adoptHost(creds);
    expect(store.nodes[0].host).toBe(OLD);
    expect(logins.size).toBe(0);
  });
});

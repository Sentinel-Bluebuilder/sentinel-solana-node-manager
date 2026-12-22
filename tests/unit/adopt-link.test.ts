import { beforeEach, describe, expect, it, vi } from 'vitest';
import { nodeKeysFromMnemonic } from '../../src/main/services/keys';

// A node rebuilt from the wallet phrase has no folder or login until its server is reconnected. Reconnecting
// must connect that record to the folder on the server: one record, its key kept, a running removal resumed.

const keyAt = nodeKeysFromMnemonic('electric monitor gentle copper nerve ordinary solution echo twenty brick cement bench');
const owner = keyAt(0).publicKey.toBase58();
const HOME = '11111111-2222-4333-8444-555555555555';
const HOST = '203.0.113.7';
const keySource = { kind: 'wallet', wallet: 'W', index: 0 };

let store: Record<string, any>;
let folders: Record<string, string>;
let onChain: boolean;
let listingError: Error | undefined;
const logins = new Map<string, unknown>();
const advanced: string[] = [];

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/snm-adopt-link', isPackaged: true },
  safeStorage: { isEncryptionAvailable: () => true, encryptString: (s: string) => Buffer.from(s) },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('../../src/main/services/logger', () => ({ log: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() } }));
vi.mock('../../src/main/services/store', () => ({ readStore: async () => store, writeStore: async (s: Record<string, any>) => void (store = s) }));
vi.mock('../../src/main/services/events', () => ({ addEvent: vi.fn() }));
vi.mock('../../src/main/services/recovery', () => ({ forgetDiscovered: vi.fn(), discoveredNodes: async () => [], payerOfKey: vi.fn() }));
vi.mock('../../src/main/services/ssh', () => ({ testSSHConnection: async () => ({ ok: true }) }));
vi.mock('../../src/main/services/node-manager', () => ({
  advanceRemoval: async (id: string) => void advanced.push(id),
  ensureNodePersisted: async (n: any) => void store.nodes.push(n),
  listNodes: async () => store.nodes,
  reconnectHost: async () => ({ ok: true, nodes: [] }),
  rememberSSH: (id: string, c: unknown) => void logins.set(id, c),
}));
vi.mock('../../src/main/services/dvpnctl', () => ({
  ctl: async () => (onChain ? [{}] : []),
  decodeNode: () => ({ address: 'PDA', owner, nodeIdHex: 'ab', status: 1, uri: `https://${HOST}:20000`, country: 'DE', protocols: 1, prices: { perGb: 1, perHour: 1, leasePerHour: 1 }, openedAt: 1_760_000_000 }),
}));
vi.mock('../../src/main/services/node-runtime', () => ({
  openRuntime: async (n: { id: string }) => ({
    close: async () => undefined,
    listHomes: async () => { if (listingError) throw listingError; return Object.keys(folders); },
    containerImage: async () => 'node-manager/dvpnd:devnet-x',
    isRunning: async () => true,
    readFile: async (rel: string) => {
      if (folders[n.id] === 'unreadable') throw new Error('connection reset');
      if (folders[n.id] === 'no key') throw new Error(`reading ${rel} on runner@${HOST} failed: ${rel}: No such file or directory`);
      // What readScript (node-home-files.ts) prints when the key's folder itself is missing (journey 16, run 50800574305).
      if (folders[n.id] === 'no keys folder') throw new Error(`reading ${rel} on runner@${HOST} failed: No such folder: ${rel.split('/')[0]}`);
      return rel === 'keys/operator.json' ? folders[n.id] : 'service = "xray"\n[api]\nport = 20000\n';
    },
  }),
}));

const { adoptHost } = await import('../../src/main/services/adopt');
const { payerOfKey } = await import('../../src/main/services/recovery');
const creds = { host: HOST, port: 2222, username: 'root', password: 'x' };

beforeEach(() => {
  listingError = undefined;
  onChain = true;
  vi.mocked(payerOfKey).mockReset();
  folders = { [HOME]: JSON.stringify(Array.from(keyAt(0).secretKey)) };
  logins.clear();
  advanced.length = 0;
  store = {
    wallet: { address: keySource.wallet },
    nodes: [{ id: 'temp', name: 'berlin-1', moniker: 'berlin-1', target: 'remote', host: HOST, operatorAddress: owner, status: 'offline', createdAt: 'then', registeredOnChain: true, needsServer: true, keySource, imageTag: 'old' }],
    nodeBackups: { temp: 'the key' }, logs: { temp: ['line'] }, discoveredNodes: [],
  };
});

describe('reconnecting the server of a node recovered from the wallet phrase', () => {
  it('keeps one record, now with the folder, login, key and settings of the server', async () => {
    const r = await adoptHost(creds);
    expect(r).toMatchObject({ outcome: 'reconnected', adopted: ['berlin-1'], skipped: [] });
    expect(store.nodes).toHaveLength(1);
    expect(store.nodes[0]).toMatchObject({ id: HOME, moniker: 'berlin-1', createdAt: 'then', status: 'online', serviceType: 'xray', sshPort: 2222, keySource, imageTag: 'node-manager/dvpnd:devnet-x' });
    expect(store.nodes[0].needsServer).toBeUndefined();
    expect(store.nodeBackups).toEqual({ [HOME]: 'the key' });
    expect(store.logs).toEqual({ [HOME]: ['line'] });
    expect([...logins.keys()]).toEqual([HOME]);
    expect((await adoptHost(creds)).adopted).toEqual([]);
    expect(store.nodes).toHaveLength(1);
  });

  it.each([[true], [false]])('resumes a removal with the right folder (node still on chain: %s)', async (open) => {
    onChain = open;
    Object.assign(store.nodes[0], { removalStage: 'stop', status: 'loading', unbondingPda: 'U' });
    await adoptHost(creds);
    expect(store.nodes[0]).toMatchObject({ id: HOME, removalStage: 'stop', status: 'loading', unbondingPda: 'U' });
    expect(advanced).toEqual([HOME]);
  });

  it('a reinstalled server without the folder frees the record, so the bond can come back', async () => {
    folders = {};
    store.nodes[0].removalStage = 'stop';
    const r = await adoptHost(creds);
    expect(r.skipped[0].reason).toMatch(/no longer on this server/);
    expect(store.nodes[0].needsServer).toBeUndefined();
    expect(store.nodeBackups).toEqual({ temp: 'the key' });
    expect(advanced).toEqual(['temp']);
  });

  it('keeps the server requirement and pending removal after a failed directory listing', async () => {
    listingError = new Error('Could not inspect the server folders.');
    store.nodes[0].removalStage = 'stop';
    await expect(adoptHost(creds)).rejects.toThrow('Could not inspect');
    expect(store.nodes[0].needsServer).toBe(true);
    expect(advanced).toEqual([]);
  });

  it('a node of another server is not touched', async () => {
    folders = {};
    store.nodes[0].host = '198.51.100.1';
    await adoptHost(creds);
    expect(store.nodes[0]).toMatchObject({ id: 'temp', needsServer: true });
    expect(logins.size).toBe(0);
  });

  it('does not claim a recovered node for the wrong wallet even on the same server', async () => {
    store.wallet = { address: 'other-wallet' };
    const result = await adoptHost(creds);
    expect(result).toMatchObject({ outcome: 'no-node-found', adopted: [], alreadyListed: [] });
    expect(store.nodes[0]).toMatchObject({ id: 'temp', needsServer: true, keySource });
    expect(logins.size).toBe(0);
  });

  it('keeps a recovered node waiting if the folder has another wallet’s history', async () => {
    store.nodeWallets = { [HOME]: 'other-wallet' };
    expect((await adoptHost(creds)).adopted).toEqual([]);
    expect(store.nodes[0]).toMatchObject({ id: 'temp', needsServer: true });
    expect(store.nodeBackups).toEqual({ temp: 'the key' });
    expect(logins.size).toBe(0);
  });

  it('keeps an existing archive even when the new operator’s funding belongs to this wallet', async () => {
    store.nodes = [];
    store.retiredNodeOwners = { [HOME]: keyAt(1).publicKey.toBase58() };
    vi.mocked(payerOfKey).mockResolvedValue(keySource.wallet);
    expect((await adoptHost(creds)).adopted).toEqual([]);
    expect(store.nodes).toEqual([]);
    expect(logins.size).toBe(0);
  });

  it('a folder whose key could not be read keeps the record waiting', async () => {
    folders = { [HOME]: 'unreadable' };
    const r = await adoptHost(creds);
    expect(r.outcome).toBe('error');
    expect(store.nodes[0].needsServer).toBe(true);
  });

  // Journey 16 (run 50799122178): a server holding only leftovers (a node folder without a key) answered
  // "Could not verify the node folders. Check server access and retry." Access was fine and a retry changes nothing.
  it('a leftover folder with no key file answers no-node-found when no recovered node waits for this server', async () => {
    store.nodes = [];
    folders = { [HOME]: 'no key' };
    const r = await adoptHost(creds);
    expect(r).toMatchObject({ outcome: 'no-node-found', adopted: [] });
    expect(r.skipped).toEqual([{ home: HOME, reason: expect.stringMatching(/no node key/) }]);
    expect(store.nodes).toEqual([]);
  });

  // Journey 16 (run 50800574305): the leftover had no keys/ folder at all, and the server's answer
  // "No such folder: keys" still counted as unread.
  it('a leftover folder with no keys folder answers no-node-found too', async () => {
    store.nodes = [];
    folders = { [HOME]: 'no keys folder' };
    const r = await adoptHost(creds);
    expect(r).toMatchObject({ outcome: 'no-node-found', adopted: [] });
    expect(r.skipped).toEqual([{ home: HOME, reason: expect.stringMatching(/no node key/) }]);
  });

  it('a folder with no key file still keeps a recovered node of this server waiting', async () => {
    folders = { [HOME]: 'no key' };
    store.nodes[0].removalStage = 'stop';
    const r = await adoptHost(creds);
    expect(r.outcome).toBe('error');
    expect(store.nodes[0]).toMatchObject({ id: 'temp', needsServer: true });
    expect(advanced).toEqual([]);
  });
});

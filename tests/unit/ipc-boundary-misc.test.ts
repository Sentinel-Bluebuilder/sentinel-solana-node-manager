import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IPC, type WalletState } from '../../src/shared/types';

// ─── IPC boundary (C2 audit 2026-12-16): what a compromised renderer can make main do ───

const WALLET = '9enW4xCJrmytnEC6VsJYPbcT2ng3QTUwUkAHSrKR9Xrj';
const handlers = new Map<string, (...parameters: unknown[]) => unknown>();
const LOGIN = { host: '203.0.113.50', port: 22, username: 'root', password: 'pw' };

let tmp: string;
const store = {
  wallet: null as WalletState | null,
  nodes: [] as Array<Record<string, unknown>>,
  events: [] as unknown[],
  nodeWallets: {} as Record<string, string>,
  verifiedNodeWallets: {} as Record<string, string>,
  retiredNodeOwners: {} as Record<string, string>,
  nodeBackups: {} as Record<string, string>,
};

const ssh = vi.hoisted(() => ({
  testSSHConnection: vi.fn(async () => ({ ok: true, message: 'Connection successful' })),
  runAsRoot: vi.fn(async (_client: unknown, script: string) => (script.includes('iptables -w 5 -I') ? 'COUNTS yes\n' : '')),
}));
const probes = vi.hoisted(() => ({ tcp: [] as string[], udp: [] as string[], outside: [] as string[] }));
const net = vi.hoisted(() => ({ networkStatus: vi.fn(async () => ({ facts: { publicIp: '198.51.100.7' }, verdict: {}, outside: undefined })) }));

vi.mock('electron', () => ({
  app: { getPath: () => tmp, on: () => undefined, getVersion: () => '0.0.0', isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (value: string) => Buffer.from(value, 'utf8'),
    decryptString: (value: Buffer) => value.toString('utf8'),
  },
  ipcMain: { handle: (channel: string, handler: (...parameters: unknown[]) => unknown) => handlers.set(channel, handler) },
  dialog: { showSaveDialog: vi.fn() },
  shell: { showItemInFolder: vi.fn(), openExternal: vi.fn() },
}));
vi.mock('../../src/main/services/logger', () => ({ log: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() } }));
vi.mock('../../src/main/services/store', () => ({ readStore: async () => store, writeStore: vi.fn(async () => undefined) }));
vi.mock('../../src/main/services/ssh', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/services/ssh')>()),
  testSSHConnection: ssh.testSSHConnection,
  withSSH: async (_creds: unknown, fn: (client: unknown) => Promise<unknown>) => fn({}),
  runAsRoot: ssh.runAsRoot,
}));
vi.mock('../../src/main/services/host-liveness', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/services/host-liveness')>()),
  tcpProbe: vi.fn(async (host: string) => {
    probes.tcp.push(host);
    return { state: 'open' };
  }),
}));
vi.mock('../../src/main/services/outside-check', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/services/outside-check')>()),
  sendUdp: vi.fn(async (host: string) => void probes.udp.push(host)),
  checkFromOutside: vi.fn(async (host: string, port: number) => {
    probes.outside.push(host);
    return { host, port, state: 'open', from: [], tried: [], at: '' };
  }),
}));
vi.mock('../../src/main/services/network-check', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/services/network-check')>()),
  networkStatus: net.networkStatus,
  outgoingUdp: vi.fn(async () => 'open'),
}));

const viewing = vi.hoisted(() => ({ setViewedNode: vi.fn() }));
vi.mock('../../src/main/services/nodes', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/services/nodes')>()),
  setViewedNode: viewing.setViewedNode,
}));

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'sentinel-ipc-misc-'));
  vi.resetModules();
  handlers.clear();
  ssh.testSSHConnection.mockClear();
  net.networkStatus.mockClear();
  probes.tcp.length = 0;
  probes.udp.length = 0;
  probes.outside.length = 0;
  store.wallet = { address: WALLET } as WalletState;
  (await import('../../src/main/ipc')).registerIpcHandlers();
});
afterEach(async () => {
  (await import('../../src/main/services/metrics')).closeMetrics();
  await fs.rm(tmp, { recursive: true, force: true });
});

describe('SSH_TEST reach: the address to probe', () => {
  // Fixed 2026-12-16 (server-reach.ts probeTarget): a name is looked up once, refused when it leads to a non-public
  // IPv4, and the ports are probed at the address found.
  it('never probes a name that leads back to this computer or a private network', async () => {
    const test = handlers.get(IPC.SSH_TEST)!;
    for (const address of ['localhost.', '10.0.0.1.nip.io']) {
      const result = (await test({}, LOGIN, false, { address, first: 20000, count: 5 })) as { reach?: { ok: boolean } };
      expect(result.reach?.ok).toBe(false);
    }
    expect(probes.tcp).toEqual([]);
    expect(probes.udp).toEqual([]);
    expect(probes.outside).toEqual([]);
  }, 30_000);
});

describe('work a renderer can start in a loop', () => {
  it('SSH_TEST opens a limited number of SSH connections to new hosts', async () => {
    const test = handlers.get(IPC.SSH_TEST)!;
    const calls = Array.from({ length: 30 }, (_, i) => Promise.resolve(test({}, { ...LOGIN, host: `203.0.113.${i + 1}` })).catch((err: Error) => err));
    await Promise.race([Promise.all(calls), settle()]);
    expect(ssh.testSSHConnection.mock.calls.length).toBeLessThanOrEqual(10);
  });

  it('NETWORK_STATUS fresh shares the pace of the outside port check', async () => {
    const status = handlers.get(IPC.NETWORK_STATUS)!;
    const calls = Array.from({ length: 10 }, () => Promise.resolve(status({}, true)).catch((err: Error) => err));
    await Promise.race([Promise.all(calls), settle()]);
    expect(net.networkStatus.mock.calls.length).toBeLessThanOrEqual(3);
  });

  it('CLI_EXEC is rate limited like CLI_RUN (it reaches the same commands, wallet.send included)', async () => {
    const exec = handlers.get(IPC.CLI_EXEC)!;
    const results = await Promise.all(Array.from({ length: 40 }, () => Promise.resolve(exec({}, 'help')).then(() => 'ran', (err: Error) => err.message)));
    expect(results.filter((r) => r !== 'ran').length).toBeGreaterThan(0);
  });
});

describe('NODES_VIEWING: the node page the window shows', () => {
  // ab77e30: the background rounds read a container log tail only for this node. The renderer sends an id, or null
  // when the page closes; anything else (a number, an object) must clear it, never reach main as a node id.
  it('forwards a node id and clears on null or a value that is not a string', async () => {
    const view = handlers.get(IPC.NODES_VIEWING)!;
    viewing.setViewedNode.mockClear();
    await view({}, 'node-a');
    await view({}, null);
    await view({}, 42);
    await view({}, { id: 'node-a' });
    expect(viewing.setViewedNode.mock.calls).toEqual([['node-a'], [null], [null], [null]]);
  });
});

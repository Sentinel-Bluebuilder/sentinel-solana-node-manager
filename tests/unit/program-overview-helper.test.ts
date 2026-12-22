import { PublicKey } from '@solana/web3.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// program.status read only through this computer's Docker. On a host whose Docker runs Windows containers
// only (or is off) it failed even with a connected Linux server that could read it (lane 14 Windows,
// run 50828965935, 2026-12-21). Like every other chain call it now falls back to a server the app holds
// SSH credentials for (fix A), and refuses with the plain "no place to run" message when there is none.

const APP = 'FS4xGCdswkAUsy3fXXkjo315HQqa2shMDTzGstQ7yw8S';
const KEY = '42tTD4uQeZ1PAeq4bUCCfPUzsZFRWnW4knCbyp9F1gBh';
const ID = '00000000-0000-4000-8000-000000000003';
const HOST = '203.0.113.10';

const s = vi.hoisted(() => ({
  store: { wallet: { address: '' }, nodes: [] as unknown[], nodeWallets: {} as Record<string, string>, nodeBackups: {} as Record<string, string>, logs: {}, events: [] as unknown[] },
  localDocker: false,
  opened: [] as string[],
  rpcFor: [] as boolean[],
  removed: [] as string[],
}));

vi.mock('electron', () => ({ app: { getPath: () => '/tmp/snm-overview', isPackaged: true }, BrowserWindow: { getAllWindows: () => [] }, safeStorage: { isEncryptionAvailable: () => true } }));
vi.mock('../../src/main/services/logger', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('../../src/main/services/docker', async (original) => ({
  ...(await original<object>()),
  localCtlImageTag: async () => {
    if (!s.localDocker) throw Object.assign(new Error('Docker runs Windows containers only. Switch to Linux containers.'), { reason: 'windows-containers' });
    return 'fixture-image';
  },
}));
vi.mock('../../src/main/services/store', () => ({ readStore: async () => s.store, writeStore: async () => undefined, updateStore: async (fn: (x: unknown) => unknown) => fn(s.store) }));
vi.mock('../../src/main/services/solana-client', async (original) => ({
  ...(await original<object>()),
  pickRPC: async (o?: { forRemoteHost?: boolean }) => {
    s.rpcFor.push(Boolean(o?.forRemoteHost));
    return 'https://rpc.example';
  },
}));
vi.mock('../../src/main/services/node-runtime', async (original) => ({
  ...(await original<object>()),
  openRuntime: async (node: { target: 'local' | 'remote' }) => {
    s.opened.push(node.target);
    return {
      kind: node.target, label: node.target, imageTag: 'x', close: async () => undefined, prepare: async () => undefined,
      imageReady: async () => true, buildImage: async () => undefined, listHomes: async () => [], writeFile: async () => undefined,
      removeHome: async () => void s.removed.push(node.target),
    };
  },
}));
vi.mock('../../src/main/services/dvpnctl', async (original) => ({
  ...(await original<object>()),
  programParams: async (rt: { kind: string }) => ({ readOn: rt.kind, unbondingSeconds: 3600, vault: KEY, feeBps: 0 }),
  programStatus: async (rt: { kind: string }) => ({ readOn: rt.kind, paused: 0 }),
  ctlVersion: async (rt: { kind: string }) => ({ readOn: rt.kind }),
}));

const { programOverview, rememberSSH } = await import('../../src/main/services/node-manager');

beforeEach(() => {
  Object.assign(s, { localDocker: false, opened: [], rpcFor: [], removed: [] });
  s.store.wallet.address = APP;
  s.store.nodeWallets = { [ID]: APP };
  s.store.nodes = [{ id: ID, moniker: 'a', target: 'remote', host: HOST, port: 7777, sshPort: 22, status: 'running', operatorAddress: KEY, nodePda: KEY, registeredOnChain: true }];

});

describe('programOverview without a usable local Docker', () => {
  it('reads on a connected server, with an RPC that server can reach, and cleans its scratch home', async () => {
    rememberSSH(ID, { host: HOST, port: 22, username: 'root', password: 'x' });
    const out = await programOverview();
    expect(s.opened).toEqual(['remote']);
    expect(s.rpcFor).toEqual([true]);
    expect((out.status as { readOn: string }).readOn).toBe('remote');
    expect((out.image as { readOn: string }).readOn).toBe('remote');
    expect(s.removed).toEqual(['remote']);
  });

  it('refuses with the plain message naming both ways out when no server is connected', async () => {
    // A node whose server login this run never saw: no SSH credentials in memory.
    s.store.nodes = [{ ...(s.store.nodes[0] as object), id: '00000000-0000-4000-8000-000000000004' }];
    await expect(programOverview()).rejects.toThrow(/Settings → Chain-call server[\s\S]*Windows containers only/);
    expect(s.opened).toEqual([]);
  });

  it('still reads on this computer when its Docker can', async () => {
    s.localDocker = true;
    rememberSSH(ID, { host: HOST, port: 22, username: 'root', password: 'x' });
    const out = await programOverview();
    expect(s.opened).toEqual(['local']);
    expect(s.rpcFor).toEqual([false]);
    expect((out.status as { readOn: string }).readOn).toBe('local');
  });
});

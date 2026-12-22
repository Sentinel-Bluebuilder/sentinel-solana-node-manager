import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  nodes: [] as Array<{ id: string; target: string; status: string; removalStage?: string }>,
  others: [] as Array<{ id: string }>,
  store: {} as Record<string, unknown>,
  stopNode: vi.fn(async (_id: string) => undefined),
  containers: vi.fn(async () => ({ stopped: 0, failed: 0 })),
  docker: vi.fn(async () => ({ reachable: true, sentinelContainers: [{ name: 'c-a' }, { name: 'c-z' }, { name: 'c-unknown' }] })),
}));
vi.mock('electron', () => ({ app: { getPath: () => '.', getVersion: () => '0', isPackaged: false, on: () => undefined } }));
vi.mock('../../src/main/services/node-manager', () => ({ stopNode: h.stopNode }));
vi.mock('../../src/main/services/docker', () => ({ stopAllSentinelContainers: h.containers, dockerOverview: h.docker, containerName: (id: string) => `c-${id}` }));
vi.mock('../../src/main/services/wallet-scope', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/main/services/wallet-scope')>(),
  ownNodes: async () => h.nodes,
  otherNodes: async () => h.others,
}));
vi.mock('../../src/main/services/store', () => ({ readStore: async () => h.store }));

import { ownDockerOverview, stopAllSentinel } from '../../src/main/services/stop-all';

it('the Docker page lists the containers of the signed-in wallet, and none when signed out', async () => {
  const names = async (address?: string) => {
    h.store = { wallet: address ? { address } : null, nodes: [{ id: 'a' }, { id: 'z' }], nodeWallets: { a: 'A', z: 'Z' } };
    return (await ownDockerOverview()).sentinelContainers.map((c) => c.name);
  };
  expect([await names('A'), await names('Z'), await names('other'), await names()]).toEqual([['c-a'], ['c-z'], [], []]);
});

it('does not return either wallet’s containers when Docker responds after the wallet changes', async () => {
  h.store = { wallet: { address: 'A' }, nodes: [{ id: 'a' }, { id: 'z' }], nodeWallets: { a: 'A', z: 'Z' } };
  h.docker.mockImplementationOnce(async () => {
    h.store.wallet = { address: 'Z' };
    return { reachable: true, sentinelContainers: [{ name: 'c-a' }, { name: 'c-z' }] };
  });
  expect(await ownDockerOverview()).toMatchObject({ reachable: true, sentinelContainers: [] });
  expect((await ownDockerOverview()).sentinelContainers).toEqual([{ name: 'c-z' }]);
});

describe('stop all', () => {
  beforeEach(() => {
    h.stopNode.mockReset().mockResolvedValue(undefined);
    h.containers.mockReset().mockResolvedValue({ stopped: 0, failed: 0 });
  });

  it('stops the running local nodes like their own Stop button does, and nothing else', async () => {
    h.nodes = [
      { id: 'a', target: 'local', status: 'online' },
      { id: 'b', target: 'local', status: 'offline' },
      { id: 'c', target: 'remote', status: 'online' },
      { id: 'd', target: 'local', status: 'online', removalStage: 'stop' },
      { id: 'e', target: 'local', status: 'error' },
    ];
    expect(await stopAllSentinel()).toEqual({ stopped: 2, failed: 0 });
    expect(h.stopNode.mock.calls.map((c) => c[0])).toEqual(['a', 'e']);
  });

  it('leaves a node that did not stop to the container step, and counts it once', async () => {
    h.nodes = [{ id: 'a', target: 'local', status: 'online' }, { id: 'b', target: 'local', status: 'online' }];
    h.stopNode.mockRejectedValueOnce(new Error('busy'));
    h.containers.mockResolvedValue({ stopped: 1, failed: 0 });
    expect(await stopAllSentinel()).toEqual({ stopped: 2, failed: 0 });
  });

  it('leaves the nodes of another wallet running', async () => {
    h.nodes = [{ id: 'a', target: 'local', status: 'online' }];
    h.others = [{ id: 'z' }];
    await stopAllSentinel();
    h.others = [];
    expect(h.stopNode.mock.calls.map((c) => c[0])).toEqual(['a']);
    expect(h.containers.mock.calls[0]).toEqual([new Set(['c-a'])]);
  });

  it('still fails clearly when Docker is not there', async () => {
    h.nodes = [];
    h.containers.mockRejectedValue(new Error('Docker is not running'));
    await expect(stopAllSentinel()).rejects.toThrow('Docker is not running');
  });
});

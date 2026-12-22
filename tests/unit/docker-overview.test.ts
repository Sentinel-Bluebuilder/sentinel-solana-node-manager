import { beforeEach, expect, it, vi } from 'vitest';

const ping = vi.hoisted(() => vi.fn());
const version = vi.hoisted(() => vi.fn());
const listContainers = vi.hoisted(() => vi.fn());
const listImages = vi.hoisted(() => vi.fn());
const df = vi.hoisted(() => vi.fn());
const stop = vi.hoisted(() => vi.fn());
const pruneImages = vi.hoisted(() => vi.fn());
vi.mock('dockerode', () => ({
  default: class {
    ping = ping;
    version = version;
    info = async () => ({});
    listImages = listImages;
    listContainers = listContainers;
    df = df;
    pruneImages = pruneImages;
    getContainer = () => ({ stop });
  },
}));
vi.mock('../../src/main/services/settings', () => ({ getSettings: async () => ({ dockerSocket: '' }) }));
vi.mock('../../src/main/services/logger', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() } }));
vi.mock('electron', () => ({ app: { getPath: () => '/tmp/snm-test' } }));

import { dockerOverview, pruneDangling, readDockerDiskSpace, resetDockerClient, stopAllSentinelContainers } from '../../src/main/services/docker';
import { diskSpaceSummary } from '../../src/main/services/docker-disk-space';

beforeEach(() => {
  resetDockerClient();
  ping.mockReset().mockResolvedValue('OK');
  version.mockReset().mockResolvedValue({ Version: '29' });
  listContainers.mockReset().mockResolvedValue([]);
  listImages.mockReset().mockResolvedValue([]);
  df.mockReset();
});

it('counts stopped image references by ID and deduplicates published IPv4 and IPv6 ports', async () => {
  listImages.mockResolvedValue([{ Id: 'img-a', RepoTags: ['node-manager/dvpnd:test'], Size: 22 }]);
  listContainers.mockResolvedValue([
    { Id: 'first', Names: ['/sentinel-sol-test'], State: 'running', ImageID: 'img-a', Ports: [
      { PrivatePort: 22, Type: 'tcp' }, { PrivatePort: 80, PublicPort: 8080, Type: 'tcp', IP: '0.0.0.0' },
      { PrivatePort: 80, PublicPort: 8080, Type: 'tcp', IP: '::' },
    ] },
    { Id: 'second', Names: ['/another'], State: 'exited', ImageID: 'img-a' },
  ]);
  const overview = await dockerOverview();
  expect(overview.sentinelImages[0].containerCount).toBe(2);
  expect(overview.sentinelContainers[0].publishedPorts).toEqual(['8080 → 80/tcp']);
  expect(df).not.toHaveBeenCalled();
});

it('a hung engine ends Stop all and Clean up with an error instead of leaving them waiting', async () => {
  vi.useFakeTimers();
  try {
    const never = () => new Promise(() => undefined);
    listContainers.mockResolvedValue([{ Id: 'abc', Names: ['/sentinel-sol-a'] }]);
    stop.mockReset().mockImplementation(never);
    const stopping = stopAllSentinelContainers(new Set(['sentinel-sol-a']));
    await vi.advanceTimersByTimeAsync(30_000);
    await expect(stopping).resolves.toEqual({ stopped: 0, failed: 1 });

    pruneImages.mockReset().mockImplementation(never);
    const pruning = expect(pruneDangling()).rejects.toThrow(/timed out/);
    await vi.advanceTimersByTimeAsync(120_000);
    await pruning;
  } finally {
    vi.useRealTimers();
  }
});

it('reads storage once for overlapping callers and releases the request for refresh', async () => {
  df.mockResolvedValue({ ImageUsage: { TotalSize: 12 } });
  await dockerOverview();
  const [first, second] = await Promise.all([readDockerDiskSpace(), readDockerDiskSpace()]);
  expect(df).toHaveBeenCalledTimes(1);
  expect(first.images.bytes).toBe(12);
  expect(second).toEqual(first);
  await readDockerDiskSpace();
  expect(df).toHaveBeenCalledTimes(2);
});

it('reads Engine API 1.52+ category totals, including omitted zero fields', () => {
  const result = diskSpaceSummary({ ImageUsage: { TotalCount: 3, TotalSize: 480, Reclaimable: 35 }, VolumeUsage: {} });
  expect(result.images).toEqual({ count: 3, bytes: 480, reclaimable: 35 });
  expect(result.volumes).toEqual({ count: 0, bytes: 0, reclaimable: 0 });
  expect(result.containers.bytes).toBeUndefined();
});

it('uses shared layer totals and excludes shared build cache on legacy engines', () => {
  const result = diskSpaceSummary({
    LayersSize: 180, Images: [{ Containers: 0, Size: 100, SharedSize: 20 }, { Containers: 1, Size: 100, SharedSize: 20 }],
    Containers: [{ State: 'exited', SizeRw: 5 }, { State: 'paused', SizeRw: 8 }],
    BuildCache: [{ Shared: true, Size: 80, InUse: false }, { Shared: false, Size: 10, InUse: false }],
    Volumes: [{ UsageData: { RefCount: -1, Size: -1 } }],
  });
  expect(result.images).toEqual({ count: 2, bytes: 180, reclaimable: 80 });
  expect(result.containers).toEqual({ count: 2, bytes: 13, reclaimable: 5 });
  expect(result.buildCache).toEqual({ count: 2, bytes: 10, reclaimable: 10 });
  expect(result.volumes.bytes).toBeUndefined();
  expect(result.volumes.reclaimable).toBeUndefined();
});

it('reprobes after a previously working engine goes away', async () => {
  expect((await dockerOverview()).reachable).toBe(true);
  version.mockRejectedValueOnce(new Error('connect ENOENT'));
  expect(await dockerOverview()).toMatchObject({ reachable: false, error: 'connect ENOENT' });
  expect((await dockerOverview()).reachable).toBe(true);
  expect(ping).toHaveBeenCalledTimes(2);
});

it('retains the access error even if the fallback sockets are absent', async () => {
  ping.mockRejectedValueOnce(Object.assign(new Error('connect EACCES'), { code: 'EACCES' }));
  ping.mockRejectedValue(Object.assign(new Error('connect ENOENT'), { code: 'ENOENT' }));
  expect(await dockerOverview()).toMatchObject({ reachable: false, error: 'connect EACCES' });
});

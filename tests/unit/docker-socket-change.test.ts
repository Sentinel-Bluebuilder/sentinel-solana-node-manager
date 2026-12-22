import { beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ settings: { dockerSocket: '/a.sock' }, made: [] as string[] }));
vi.mock('dockerode', () => ({
  default: class {
    constructor(o: { socketPath: string }) {
      h.made.push(o.socketPath);
    }
    ping = async () => 'OK';
    version = async () => ({ Version: '29', Os: 'linux' });
  },
}));
vi.mock('../../src/main/services/settings', () => ({ getSettings: async () => h.settings }));
vi.mock('../../src/main/services/logger', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() } }));
vi.mock('electron', () => ({ app: { getPath: () => '/tmp/snm-test' } }));

import { dockerHostFor, getClient, resetDockerClient } from '../../src/main/services/docker';

beforeEach(() => {
  resetDockerClient();
  h.settings = { dockerSocket: '/a.sock' };
  h.made.length = 0;
});

it('keeps one connection while the socket setting stays the same', async () => {
  expect(await getClient()).toBe(await getClient());
  expect(h.made).toEqual(['/a.sock']);
});

it('connects to a socket changed in Settings without a restart', async () => {
  const before = await getClient();
  h.settings = { dockerSocket: '/b.sock' };
  expect(await getClient()).not.toBe(before);
  expect(h.made).toEqual(['/a.sock', '/b.sock']);
});

it('points the docker command line at the socket the app uses', () => {
  expect(dockerHostFor('/run/user/1000/docker.sock')).toBe('unix:///run/user/1000/docker.sock');
  expect(dockerHostFor('//./pipe/dockerDesktopLinuxEngine')).toBe('npipe:////./pipe/dockerDesktopLinuxEngine');
  expect(dockerHostFor('\\\\.\\pipe\\docker_engine')).toBe('npipe:////./pipe/docker_engine');
});

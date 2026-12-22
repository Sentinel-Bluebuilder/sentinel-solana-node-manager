import { beforeEach, expect, it, vi } from 'vitest';

// Docker Desktop on Windows in "Windows containers" mode answers ping, but cannot run the Linux node image:
// rc3 Windows lane 14 got the raw "docker load failed: cannot load linux image on windows". The app must
// skip such an engine, prefer a Linux one, and otherwise say what to switch.
const h = vi.hoisted(() => ({ os: {} as Record<string, string>, settings: { dockerSocket: '' } }));
vi.mock('dockerode', () => ({
  default: class {
    sock: string;
    constructor(o: { socketPath: string }) {
      this.sock = o.socketPath;
    }
    ping = async () => {
      if (!h.os[this.sock]) throw Object.assign(new Error(`connect ENOENT ${this.sock}`), { code: 'ENOENT' });
      return 'OK';
    };
    version = async () => ({ Version: '29.7.2', Os: h.os[this.sock] });
  },
}));
vi.mock('../../src/main/services/settings', () => ({ getSettings: async () => h.settings }));
vi.mock('../../src/main/services/logger', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() } }));
vi.mock('electron', () => ({ app: { getPath: () => '/tmp/snm-test' } }));

import { dockerHealth, getClient, resetDockerClient } from '../../src/main/services/docker';
import { isDockerUnavailable } from '../../src/main/services/validate';

beforeEach(() => {
  resetDockerClient();
  h.os = {};
  h.settings = { dockerSocket: '' };
});

it('refuses an engine that runs only Windows containers, with a reason and what to switch', async () => {
  h.settings = { dockerSocket: '//./pipe/dockerDesktopWindowsEngine' };
  h.os = { '//./pipe/dockerDesktopWindowsEngine': 'windows' };
  const err = (await getClient().catch((e: unknown) => e)) as Error & { reason?: string };
  expect(err).toBeInstanceOf(Error);
  expect(err.reason).toBe('windows-containers');
  expect(err.message).toMatch(/Windows containers/);
  expect(err.message).toMatch(/Switch to Linux containers/);
  expect(isDockerUnavailable(err)).toBe(true);
  const health = await dockerHealth();
  expect(health).toMatchObject({ reachable: false, reason: 'windows-containers' });
});

it('uses a Linux engine when one answers, never the Windows one', async () => {
  h.settings = { dockerSocket: '//./pipe/win' };
  h.os = { '//./pipe/win': 'windows' };
  await expect(getClient()).rejects.toMatchObject({ reason: 'windows-containers' });
  h.settings = { dockerSocket: '//./pipe/lin' };
  h.os = { '//./pipe/lin': 'linux' };
  await expect(getClient()).resolves.toBeTruthy();
  await expect(dockerHealth()).resolves.toMatchObject({ reachable: true, version: '29.7.2' });
});

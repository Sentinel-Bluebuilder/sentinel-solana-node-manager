import { beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ startError: '', removed: 0 }));
vi.mock('dockerode', () => ({
  default: class {
    ping = async () => 'OK';
    version = async () => ({ Version: '29', Os: 'linux' });
    createContainer = async () => ({
      attach: async () => ({ on: () => undefined }),
      start: async () => { throw new Error(h.startError); },
      remove: async () => void (h.removed += 1),
    });
  },
}));
vi.mock('../../src/main/services/settings', () => ({ getSettings: async () => ({ dockerSocket: '/a.sock' }) }));
vi.mock('../../src/main/services/logger', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() } }));
vi.mock('electron', () => ({ app: { getPath: () => '/tmp/snm-test' } }));

import { runOnce } from '../../src/main/services/docker';

const run = () => runOnce({ hostDataDir: '/tmp/snm-run-once', imageTag: 'x:1', cmd: ['init', '--help'], entrypoint: ['sentinel-dvpnd'] });
beforeEach(() => void (h.removed = 0));

it('answers 127 when the image does not have the program, so an older node image is recognised', async () => {
  h.startError = '(HTTP code 400) unexpected - failed to create task for container: error during container init: exec: "sentinel-dvpnd": executable file not found in $PATH ';
  expect((await run()).exitCode).toBe(127);
  expect(h.removed).toBe(1);
});

it('still fails on any other start error', async () => {
  h.startError = '(HTTP code 500) server error - no space left on device';
  await expect(run()).rejects.toThrow('no space left');
  expect(h.removed).toBe(1);
});

// ─── A Docker that does not answer is neither "image here" nor "no image" (worker A sweep 2026-12-16) ───
// hasImage() and the architecture read before the prebuilt download had no time limit: a wedged Docker Desktop held
// the deploy there for good.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const d = vi.hoisted(() => ({ inspect: vi.fn(), info: vi.fn() }));
vi.mock('dockerode', () => ({
  default: class {
    ping = async () => 'OK';
    version = async () => ({ Version: '29' });
    info = d.info;
    getImage = () => ({ inspect: d.inspect });
  },
}));
vi.mock('../../src/main/services/settings', () => ({ getSettings: async () => ({ dockerSocket: '' }) }));
vi.mock('../../src/main/services/logger', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('electron', () => ({ app: { getPath: () => '/tmp/snm-test' } }));

import { HAS_IMAGE_TIMEOUT_MS, hasImage, loadPrebuiltImage, resetDockerClient } from '../../src/main/services/docker';

beforeEach(() => {
  resetDockerClient();
  d.inspect.mockReset();
  d.info.mockReset();
});
afterEach(() => vi.useRealTimers());

it('answers as before when Docker answers', async () => {
  d.inspect.mockResolvedValueOnce({ Id: 'x' });
  expect(await hasImage('t')).toBe(true);
  d.inspect.mockRejectedValueOnce(new Error('(HTTP code 404) no such image'));
  expect(await hasImage('t')).toBe(false);
});

it('gives up on an image read that never answers, and does not call that "no image"', async () => {
  d.inspect.mockReturnValue(new Promise(() => undefined));
  vi.useFakeTimers();
  const read = hasImage('t');
  const outcome = expect(read).rejects.toThrow(/timed out/);
  await vi.advanceTimersByTimeAsync(HAS_IMAGE_TIMEOUT_MS + 1);
  await outcome;
});

it('gives up on an architecture read that never answers', async () => {
  d.info.mockReturnValue(new Promise(() => undefined));
  vi.useFakeTimers();
  const load = loadPrebuiltImage(() => undefined);
  const outcome = expect(load).rejects.toThrow(/timed out/);
  await vi.advanceTimersByTimeAsync(15_001);
  await outcome;
});

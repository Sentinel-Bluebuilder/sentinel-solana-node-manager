import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => h.dir } }));
vi.mock('../../src/main/services/logger', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const load = async () => {
  vi.resetModules(); // a new start of the app
  return import('../../src/main/services/settings');
};
const file = () => path.join(h.dir, 'settings.json');

beforeEach(async () => {
  h.dir = await fs.mkdtemp(path.join(os.tmpdir(), 'snm-settings-'));
});
afterEach(async () => fs.rm(h.dir, { recursive: true, force: true }));

it('comes back with the last saved settings when settings.json is damaged, and keeps the damaged file', async () => {
  await (await load()).updateSettings({ nodeRefreshIntervalSec: 77, seenOnboarding: true });
  await fs.writeFile(file(), (await fs.readFile(file(), 'utf8')).slice(0, 40));
  expect(await (await load()).getSettings()).toMatchObject({ nodeRefreshIntervalSec: 77, seenOnboarding: true });
  expect((await fs.readdir(h.dir)).filter((f) => f.includes('.damaged-'))).toHaveLength(1);
  expect(JSON.parse(await fs.readFile(file(), 'utf8'))).toMatchObject({ nodeRefreshIntervalSec: 77 });
});

it('starts on defaults when the copy is damaged too, and still keeps the damaged file', async () => {
  await (await load()).updateSettings({ nodeRefreshIntervalSec: 77 });
  await fs.writeFile(file(), '{"rpc');
  await fs.writeFile(`${file()}.bak`, 'null');
  expect((await (await load()).getSettings()).nodeRefreshIntervalSec).not.toBe(77);
  expect((await fs.readdir(h.dir)).some((f) => f.includes('.damaged-'))).toBe(true);
});

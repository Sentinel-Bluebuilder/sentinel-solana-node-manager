import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sentinel-os-key-'));
const file = path.join(dir, 'Local State');
vi.mock('electron', () => ({ app: { getPath: () => dir } }));
vi.mock('../../src/main/services/logger', () => ({ log: { debug: vi.fn() } }));
const { osKeySaved } = await import('../../src/main/services/os-key');
const on = (platform: string) => vi.spyOn(process, 'platform', 'get').mockReturnValue(platform as NodeJS.Platform);

afterEach(() => { vi.restoreAllMocks(); fs.rmSync(file, { force: true }); });
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('the first secret waits for the encryption key of Windows', () => {
  it('waits until the key is on disk', async () => {
    on('win32');
    let done = false;
    const wait = osKeySaved(5000).then(() => { done = true; });
    await new Promise((r) => setTimeout(r, 400));
    expect(done).toBe(false);
    fs.writeFileSync(file, '{"os_crypt":{"encrypted_key":"x"}}');
    await wait;
    expect(done).toBe(true);
  });

  it('fails clearly when the key never gets there, also when the file holds no key', async () => {
    on('win32');
    fs.writeFileSync(file, '{}');
    await expect(osKeySaved(100)).rejects.toThrow('could not save its encryption key');
  });

  it('does not wait on macOS and Linux', async () => {
    for (const platform of ['darwin', 'linux']) {
      on(platform);
      await expect(osKeySaved(0)).resolves.toBeUndefined();
    }
  });
});

// H5 (memory/TEST-LIST.md): settings.set fuzzed. For every setting and a spread of hostile values, the app either
// refuses in one line (no stack, no raw object dump) or stores a value of the setting's own type, and the settings file
// still reads back whole. The folder and socket settings touch the disk and are left to settings.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';

vi.mock('electron', () => ({
  app: {
    getPath: (k: string) =>
      k === 'home' ? (process.env['SENTINEL_TEST_HOME'] ?? '/home/test') : (process.env['SENTINEL_TEST_USERDATA'] ?? ''),
  },
}));

let tmp: string;
beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'sentinel-settings-fuzz-'));
  process.env['SENTINEL_TEST_USERDATA'] = tmp;
  vi.resetModules();
});
afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
  delete process.env['SENTINEL_TEST_USERDATA'];
});

const HOSTILE: unknown[] = [
  null, true, false, 0, -1, 1.5, 1e308, -0, Number.MAX_SAFE_INTEGER, '', ' ', 'true', '0', '1', 'x'.repeat(5000),
  '\u0000', '🙂', [], [''], ['https://api.devnet.solana.com', 5], [[]], {}, { a: 1 }, 'http://example.com',
  'https://user:pw@example.com', 'https://example.com/ path', 'javascript:alert(1)', 'file:///etc/passwd',
  ['http://8.8.8.8'], ['https://example.com\n'], ['https://ex ample.com'], 'source', 'prebuilt', 'SOURCE',
];
const DISK_KEYS = new Set(['upstreamDir', 'dockerSocket']);

describe('settings fuzz (H5)', () => {
  it('every setting x every hostile value: a one-line refusal or a value of the right type', async () => {
    const { getSettings, updateSettings } = await import('../../src/main/services/settings');
    const defaults = await getSettings();
    const keys = Object.keys(defaults).filter((k) => !DISK_KEYS.has(k));
    expect(keys.length).toBeGreaterThan(5);
    let refused = 0;
    let stored = 0;
    for (const key of keys) {
      for (const value of HOSTILE) {
        const before = await getSettings();
        try {
          const next = (await updateSettings({ [key]: value } as never)) as unknown as Record<string, unknown>;
          stored++;
          const want = typeof (defaults as unknown as Record<string, unknown>)[key];
          expect(typeof next[key], `${key} = ${JSON.stringify(value)} stored as ${JSON.stringify(next[key])}`).toBe(want);
          if (Array.isArray((defaults as unknown as Record<string, unknown>)[key])) {
            expect(Array.isArray(next[key]) && (next[key] as unknown[]).every((u) => typeof u === 'string' && u.length > 0),
              `${key} = ${JSON.stringify(value)}`).toBe(true);
          }
          if (typeof next[key] === 'number') expect(Number.isFinite(next[key]), `${key} = ${JSON.stringify(value)}`).toBe(true);
        } catch (err) {
          refused++;
          const msg = (err as Error).message;
          expect(msg, `${key} = ${JSON.stringify(value)}`).toBeTruthy();
          expect(msg.includes('\n'), `${key} = ${JSON.stringify(value)}: "${msg}"`).toBe(false);
          expect(msg, `${key}: a refusal must not echo 5,000 characters`).not.toMatch(/x{200}/);
          expect(await getSettings(), `${key} = ${JSON.stringify(value)}: a refusal changed the settings`).toEqual(before);
        }
      }
    }
    expect(refused).toBeGreaterThan(0);
    expect(stored).toBeGreaterThan(0);
    // The file on disk still parses and holds every key.
    const onDisk = JSON.parse(await fs.readFile(path.join(tmp, 'settings.json'), 'utf8'));
    for (const k of Object.keys(defaults)) expect(k in onDisk, `settings.json lost ${k}`).toBe(true);
  });

  it('refuses keys from the object prototype and nested junk as one-line errors', async () => {
    const { updateSettings } = await import('../../src/main/services/settings');
    for (const raw of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
      await expect(updateSettings(JSON.parse(`{"${raw}": {"stopNodesOnQuit": false}}`))).rejects.toThrow(/Unknown setting/);
    }
    for (const bad of [null, [], 'x', 5]) {
      await expect(updateSettings(bad as never)).rejects.toThrow(/JSON object/);
    }
  });
});

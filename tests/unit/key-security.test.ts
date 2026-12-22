import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { newMnemonic } from '../../src/main/services/keys';

const h = vi.hoisted(() => ({
  text: '',
  // A promise since Electron 44.
  read: (): Promise<string> => Promise.resolve(h.text),
  handlers: new Map<string, (...a: unknown[]) => unknown>(),
  partitions: new Map<string, object>(),
  request: undefined as undefined | ((w: unknown, p: string, cb: (ok: boolean) => void) => void),
}));
vi.mock('electron', () => ({
  app: { getPath: () => '.' },
  BrowserWindow: { getAllWindows: () => [] },
  clipboard: { readText: () => h.read(), clear: () => { h.text = ''; } },
  ipcMain: { handle: (c: string, f: (...a: unknown[]) => unknown) => { h.handlers.set(c, f); } },
  session: { fromPartition: (name: string) => h.partitions.get(name) ?? h.partitions.set(name, { name }).get(name), defaultSession: { setPermissionRequestHandler: (f: typeof h.request) => { h.request = f; }, setPermissionCheckHandler: () => undefined } },
}));
vi.mock('../../src/main/services/logger', () => ({ log: { debug: vi.fn(), warn: vi.fn(), info: vi.fn(), error: vi.fn() } }));

const { redactPhrases } = await import('../../src/main/services/redact-phrase');
const clip = await import('../../src/main/services/secret-clipboard');
const guard = await import('../../src/main/services/window-guard');
const { ipcMain, session } = await import('electron');

describe('a recovery phrase never stays in a text', () => {
  it('hides phrases and key numbers inside any message, and leaves normal text alone', () => {
    for (let i = 0; i < 50; i++) {
      const phrase = newMnemonic();
      for (const text of [phrase, `failed for "${phrase}" at once`, `the wallet ${phrase} was not found`, phrase.toUpperCase(), phrase.replaceAll(' ', '\n'), phrase.split(' ').slice(0, 12).join(', ')]) {
        const out = redactPhrases(text);
        expect(out).toContain('[redacted]');
        expect(out.toLowerCase()).not.toContain(phrase.split(' ').slice(3, 9).join(' '));
      }
      expect(redactPhrases(`zzz ${phrase} zzz`)).toBe('zzz [redacted] zzz');
    }
    expect(redactPhrases(`key ${JSON.stringify(Array.from({ length: 64 }, (_, i) => i))} bad`)).toBe('key [redacted] bad');
    const plain = 'The node could not be reached because the server did not answer within the time that was set for this test.';
    expect(redactPhrases(plain)).toBe(plain);
    expect(redactPhrases('ports [20000, 20001, 20002]')).toBe('ports [20000, 20001, 20002]');
  });
});

describe('a copied phrase leaves the clipboard', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('after a minute, but not when something else was copied since', async () => {
    h.text = 'one two';
    clip.forgetClipboardSoon('one two');
    await vi.advanceTimersByTimeAsync(59_000);
    expect(h.text).toBe('one two');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(h.text).toBe('');
    clip.forgetClipboardSoon('one two');
    h.text = 'my notes';
    await vi.advanceTimersByTimeAsync(70_000);
    expect(h.text).toBe('my notes');
  });

  it('at once when the app closes', async () => {
    h.text = 'one two';
    clip.forgetClipboardSoon('one two');
    await clip.clearSecretClipboard();
    expect(h.text).toBe('');
  });

  it('never keeps the app open when the clipboard does not answer', async () => {
    const read = h.read;
    h.read = () => new Promise<string>(() => undefined);
    clip.forgetClipboardSoon('one two');
    let done = false;
    void clip.clearSecretClipboard().then(() => { done = true; });
    await vi.advanceTimersByTimeAsync(2_100);
    h.read = read;
    expect(done).toBe(true);
  });
});

describe('only the app window may call the app', () => {
  const file = path.resolve('out/renderer/index.html');
  const own = pathToFileURL(file).href;

  it('knows its own page', () => {
    expect(guard.isAppPage(`${own}#/wallet`, { file })).toBe(true);
    for (const url of [undefined, '', 'about:blank', 'https://example.com/renderer/index.html', pathToFileURL(path.resolve('evil/renderer/index.html')).href]) {
      expect(guard.isAppPage(url, { file })).toBe(false);
    }
    const dev = { file, devUrl: 'http://localhost:5199/' };
    expect(guard.isAppPage('http://localhost:5199/#/x', dev)).toBe(true);
    expect(guard.isAppPage('http://localhost:5199.evil.com/', dev)).toBe(false);
  });

  it('refuses another page, a frame inside the page and a missing frame', () => {
    guard.guardIpc({ file });
    ipcMain.handle('x', () => 'secret');
    const call = (senderFrame: unknown, senderSession: unknown = session.defaultSession) => h.handlers.get('x')!({ senderFrame, sender: { session: senderSession } });
    expect(call({ url: own, parent: null })).toBe('secret');
    expect(() => call({ url: own, parent: null }, {})).toThrow('Window unavailable');
    for (const f of [null, { url: 'https://example.com', parent: null }, { url: own, parent: {} }]) {
      expect(() => call(f)).toThrow('Window unavailable');
    }
  });

  it('answers a live-only call from the simulation with the simulation text, and never runs it', () => {
    guard.guardIpc({ file });
    let ran = false;
    ipcMain.handle('node:remove', () => { ran = true; return 'removed'; });
    const sim = session.fromPartition('node-manager-samples');
    const call = (senderFrame: unknown) => h.handlers.get('node:remove')!({ senderFrame, sender: { session: sim } });
    expect(() => call({ url: own, parent: null })).toThrow('This action is unavailable in simulation.');
    for (const f of [null, { url: 'https://example.com', parent: null }, { url: own, parent: {} }]) expect(() => call(f)).toThrow('Window unavailable');
    expect(ran).toBe(false);
  });

  it('gives the window the clipboard and nothing else', () => {
    guard.guardPermissions();
    const ask = (p: string) => { let r: boolean | undefined; h.request!(null, p, (ok) => { r = ok; }); return r; };
    expect(ask('clipboard-sanitized-write')).toBe(true);
    for (const p of ['clipboard-read', 'media', 'geolocation', 'notifications', 'openExternal', 'fileSystem']) expect(ask(p)).toBe(false);
  });
});

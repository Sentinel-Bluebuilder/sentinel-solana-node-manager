import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  ipcMain: { handle: () => undefined },
  session: { defaultSession: { setPermissionRequestHandler: () => undefined, setPermissionCheckHandler: () => undefined } },
}));
vi.mock('../../src/main/services/logger', () => ({ log: { debug: vi.fn(), warn: vi.fn(), info: vi.fn(), error: vi.fn() } }));

const { externalLinkAllowed, inWindowNavigationAllowed } = await import('../../src/main/external-link');

describe('a link handed to the system browser', () => {
  it('opens the links the app shows', () => {
    for (const url of [
      'https://explorer.solana.com/tx/5abc?cluster=devnet',
      'https://github.com/Sentinel-Bluebuilder/sentinel-solana-node-manager/releases/latest',
      'https://search.sigstore.dev/?logIndex=123',
      'https://www.docker.com/products/docker-desktop/',
      'https://discord.gg/sentinel',
    ]) expect(externalLinkAllowed(url), url).toBe(true);
  });

  it('opens the router page on the local network, and no other plain http page', () => {
    for (const url of ['http://192.168.1.1/', 'http://10.0.0.1/', 'http://172.16.0.1/', 'http://172.31.255.254/']) {
      expect(externalLinkAllowed(url), url).toBe(true);
    }
    for (const url of ['http://8.8.8.8/', 'http://172.32.0.1/', 'http://example.com/', 'http://192.168.1.1.evil.com/', 'http://user@192.168.1.1/']) {
      expect(externalLinkAllowed(url), url).toBe(false);
    }
  });

  it('refuses a login inside the address, which hides the real host', () => {
    expect(externalLinkAllowed('https://github.com@evil.example/releases')).toBe(false);
    expect(externalLinkAllowed('https://explorer.solana.com:x@evil.example/')).toBe(false);
  });

  it('refuses look-alike international host names', () => {
    expect(externalLinkAllowed('https://gіthub.com/x')).toBe(false); // Cyrillic і
    expect(externalLinkAllowed('https://xn--gthub-n4a.com/x')).toBe(false);
  });

  it('refuses other schemes and very long addresses', () => {
    for (const url of ['file:///C:/Windows/System32/calc.exe', 'javascript:alert(1)', 'ms-settings:', 'search-ms:query=x',
      'mailto:a@b.c?attach=C:/Users/x/.ssh/id_rsa', 'data:text/html,x', 'not a url', '']) {
      expect(externalLinkAllowed(url), url).toBe(false);
    }
    expect(externalLinkAllowed(`https://explorer.solana.com/tx/${'a'.repeat(5000)}`)).toBe(false);
  });
});

describe('a page loaded inside the app window', () => {
  const file = path.resolve('out/renderer/index.html');

  it('is only the app page itself', () => {
    expect(inWindowNavigationAllowed(`${pathToFileURL(file).href}#/wallet`, { file })).toBe(true);
    expect(inWindowNavigationAllowed(pathToFileURL(path.resolve('Downloads/renderer/index.html')).href, { file })).toBe(false);
  });

  it('while developing, only the dev server itself', () => {
    const dev = { file, devUrl: 'http://localhost:5173' };
    expect(inWindowNavigationAllowed('http://localhost:5173/#/nodes', dev)).toBe(true);
    expect(inWindowNavigationAllowed('http://localhost:5173.evil.example/', dev)).toBe(false);
    expect(inWindowNavigationAllowed('http://localhost:51730/', dev)).toBe(false);
  });
});

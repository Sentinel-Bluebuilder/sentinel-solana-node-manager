// ─── The simulation worker starts wherever the app itself started (journey 12, run 50789037530) ───
// On Linux hosts without a usable Chromium sandbox (Ubuntu 24.04 limits user namespaces; AppImage has no setuid
// helper) the app only runs with --no-sandbox. The worker is a second copy of the same binary: without the same
// switch it dies at once, and Simulation never opens.
import { EventEmitter } from 'node:events';
import { beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ switches: new Set<string>(), spawned: [] as string[][] }));

vi.mock('electron', () => {
  class WebContentsView {
    webContents = {
      setWindowOpenHandler: () => undefined, on: () => undefined, once: () => undefined,
      session: { setPermissionRequestHandler: () => undefined, setPermissionCheckHandler: () => undefined,
        webRequest: { onBeforeRequest: () => undefined } },
    };
  }
  return {
    app: { getPath: () => '/tmp/snm-sim-sandbox', getAppPath: () => '/tmp/snm-sim-sandbox/app', once: () => undefined,
      removeListener: () => undefined, commandLine: { hasSwitch: (name: string) => h.switches.has(name) } },
    BrowserWindow: { fromWebContents: (sender: unknown) => ({ webContents: sender, getTitle: () => 'Node Manager', once: () => undefined }) },
    WebContentsView,
  };
});
vi.mock('node:child_process', () => ({
  spawn: (_exe: string, args: string[]) => {
    h.spawned.push(args);
    return Object.assign(new EventEmitter(), { pid: 1, exitCode: null, signalCode: null, connected: false });
  },
}));
vi.mock('../../src/main/services/logger', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const { openSimulation } = await import('../../src/main/services/open-simulation');
const sender = { getURL: () => 'file:///app/index.html', isDestroyed: () => false } as never;

beforeEach(() => { h.switches.clear(); h.spawned.length = 0; vi.resetModules(); });

it('passes --no-sandbox on to the worker when the app was started with it', () => {
  h.switches.add('no-sandbox');
  void openSimulation(sender).catch(() => undefined);
  expect(h.spawned).toHaveLength(1);
  expect(h.spawned[0]).toContain('--no-sandbox');
  expect(h.spawned[0]).toContain('--node-manager-simulation');
});

it('keeps the sandbox for the worker when the app has it', async () => {
  const fresh = await import('../../src/main/services/open-simulation');
  void fresh.openSimulation(sender).catch(() => undefined);
  expect(h.spawned).toHaveLength(1);
  expect(h.spawned[0]).not.toContain('--no-sandbox');
});

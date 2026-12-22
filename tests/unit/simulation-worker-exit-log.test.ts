// ─── A simulation worker that dies before it is ready leaves its reason in the app log (journey 12) ───
// Journey 12 saw "Simulation never opened" on Linux with nothing in the app log: the worker's stderr was
// discarded and its exit was silent. The log must name the exit code or signal and the worker's last stderr text,
// and the user gets a start-up failure, not the plain "Simulation closed" of a normal close.
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  worker: undefined as unknown as EventEmitter & { stderr: import('node:stream').PassThrough; exitCode: number | null; signalCode: string | null },
  stdio: undefined as unknown,
  warn: vi.fn(),
}));

vi.mock('electron', () => {
  class WebContentsView {
    webContents = {
      setWindowOpenHandler: () => undefined, on: () => undefined, once: () => undefined,
      isDestroyed: () => false, close: () => undefined,
      session: { setPermissionRequestHandler: () => undefined, setPermissionCheckHandler: () => undefined,
        webRequest: { onBeforeRequest: () => undefined } },
    };
  }
  const win = { getTitle: () => 'Node Manager', once: () => undefined, removeListener: () => undefined,
    isDestroyed: () => false, contentView: { children: [] }, setTitle: () => undefined };
  return {
    app: { getPath: () => '/tmp/snm-sim-exit', getAppPath: () => '/tmp/snm-sim-exit/app', once: () => undefined,
      removeListener: () => undefined, commandLine: { hasSwitch: () => false } },
    BrowserWindow: { fromWebContents: (sender: unknown) => ({ ...win, webContents: sender }) },
    WebContentsView,
  };
});
vi.mock('node:child_process', async () => {
  const { EventEmitter: Emitter } = await import('node:events');
  const { PassThrough: Pass } = await import('node:stream');
  return {
    spawn: (_exe: string, _args: string[], options: { stdio: unknown }) => {
      h.stdio = options.stdio;
      h.worker = Object.assign(new Emitter(), { pid: 1, exitCode: null, signalCode: null, connected: false, stderr: new Pass() }) as never;
      return h.worker;
    },
  };
});
vi.mock('../../src/main/services/logger', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: h.warn, error: vi.fn() } }));

const { openSimulation } = await import('../../src/main/services/open-simulation');
const sender = { getURL: () => 'file:///app/index.html', isDestroyed: () => false, focus: () => undefined } as never;

it('logs the exit code and stderr of a worker that dies at start-up and rejects with a start-up error', async () => {
  const opened = openSimulation(sender);
  expect((h.stdio as unknown[])[2]).toBe('pipe');
  h.worker.stderr.write('FATAL:setuid_sandbox_host.cc No usable sandbox!\n');
  await new Promise(resolve => setImmediate(resolve));
  h.worker.exitCode = 133;
  h.worker.emit('exit', 133, null);
  await expect(opened).rejects.toThrow(/Simulation could not start/);
  const call = h.warn.mock.calls.find(([message]) => /simulation worker/i.test(String(message)));
  expect(call).toBeDefined();
  expect(call![1]).toMatchObject({ code: 133, signal: null });
  expect(String(call![1].stderr)).toContain('No usable sandbox');
});

it('keeps only the end of a long stderr', async () => {
  h.warn.mockClear();
  const opened = openSimulation(sender);
  h.worker.stderr.write('x'.repeat(20_000) + 'LAST LINE\n');
  await new Promise(resolve => setImmediate(resolve));
  h.worker.emit('exit', null, 'SIGTRAP');
  await expect(opened).rejects.toThrow(/Simulation could not start/);
  const call = h.warn.mock.calls.find(([message]) => /simulation worker/i.test(String(message)));
  expect(String(call![1].stderr).length).toBeLessThanOrEqual(4096);
  expect(String(call![1].stderr)).toContain('LAST LINE');
  expect(call![1]).toMatchObject({ code: null, signal: 'SIGTRAP' });
});

import { EventEmitter } from 'node:events';
import type { Client } from 'ssh2';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// What the app makes of a server that disappears, stalls or refuses in the middle of a job. The real SSH runtime
// runs; only the connection is a stand-in. "No answer" must never be read as "not running" or "removed".

type Answer = { out?: string; err?: string; code?: number } | 'lost';
const s = vi.hoisted(() => ({ answer: (_cmd: string): unknown => ({}) }));

vi.mock('electron', () => ({ app: { getPath: () => '/tmp/snm-loss', isPackaged: true }, BrowserWindow: { getAllWindows: () => [] }, safeStorage: { isEncryptionAvailable: () => true } }));
vi.mock('../../src/main/services/logger', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('../../src/main/services/ssh', async (original) => ({
  ...(await original<object>()),
  connectClient: async () => ({
    end: () => undefined,
    destroy: () => undefined,
    on: () => undefined,
    exec: (cmd: string, cb: (e: null, ch: unknown) => void) => {
      const ch = Object.assign(new EventEmitter(), { stderr: new EventEmitter(), stdin: { write: () => undefined, end: () => undefined }, close: () => undefined });
      cb(null, ch);
      const a = (/^id -u$/.test(cmd) ? { out: '0' } : /\$HOME/.test(cmd) ? { out: '/root' } : s.answer(cmd)) as Answer;
      queueMicrotask(() => {
        if (a === 'lost') return ch.emit('close');
        if (a.out) ch.emit('data', Buffer.from(a.out));
        if (a.err) ch.stderr.emit('data', Buffer.from(a.err));
        ch.emit('close', a.code ?? 0);
      });
    },
  }),
}));

const { openRuntime } = await import('../../src/main/services/node-runtime');
const { uploadFile } = await import('../../src/main/services/ssh');
const { shouldRetryHostCleanup } = await import('../../src/main/services/validate');
const scheduler = await import('../../src/main/services/scheduler');

const open = () =>
  openRuntime(
    { id: '00000000-0000-4000-8000-000000000002', target: 'remote', host: '203.0.113.9', runtimeId: undefined, imageTag: 'x' },
    { host: '203.0.113.9', port: 22, username: 'root', password: 'x' },
  );
type Runtime = Awaited<ReturnType<typeof open>>;

beforeEach(() => {
  s.answer = () => ({});
});
afterEach(() => void vi.useRealTimers());

describe('the connection breaks while a command runs', () => {
  const jobs: Array<[string, (rt: Runtime) => Promise<unknown>]> = [
    ['isRunning', (rt) => rt.isRunning()],
    ['removeContainer', (rt) => rt.removeContainer()],
    ['removeHome', (rt) => rt.removeHome()],
    ['removeHomeById', (rt) => rt.removeHomeById('00000000-0000-4000-8000-000000000003')],
    ['removeFile', (rt) => rt.removeFile('ctl/keys/owner.json')],
    ['closePorts', (rt) => rt.closePorts([41000])],
    ['openPorts', (rt) => rt.openPorts([41000])],
    ['imageReady', (rt) => rt.imageReady()],
  ];
  it.each(jobs)('%s says so instead of giving an answer', async (_name, job) => {
    const rt = await open();
    s.answer = () => 'lost';
    await expect(job(rt)).rejects.toThrow(/connection to 203\.0\.113\.9 was lost/);
  });
});

describe('a clean-up step the server refuses', () => {
  it('is an error, so the node key is not reported as deleted', async () => {
    const rt = await open();
    s.answer = () => ({ err: 'rm: cannot remove: Read-only file system', code: 1 });
    // Still an error, now in plain words (sweep-P P1-3): the read-only disk is named, not the shell's text.
    await expect(rt.removeHome()).rejects.toThrow(/The disk on .* is read-only/);
    await expect(rt.removeFile('ctl/keys/owner.json')).rejects.toThrow(/The disk on .* is read-only/);
  });

  it('a container that cannot be deleted is an error', async () => {
    const rt = await open();
    s.answer = () => ({ err: 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock.', code: 1 });
    // Still an error (the container may still be there), now in words the user can act on (phase 4b-B, B1).
    await expect(rt.removeContainer()).rejects.toThrow(/Docker is not running on .*systemctl start docker/);
  });

  it.each(['sudo: docker: command not found', 'sh: 1: docker: not found', 'bash: line 1: docker: command not found'])('a server without Docker runs no container: %s', async (err) => {
    const rt = await open();
    s.answer = () => ({ err, code: 127 });
    await expect(rt.removeContainer()).resolves.toBeUndefined();
    await expect(rt.isRunning(true)).resolves.toBe(false);
  });

  it('a container that is not there is removed already', async () => {
    const rt = await open();
    s.answer = () => ({ err: 'Error response from daemon: No such container: x', code: 1 });
    await expect(rt.removeContainer()).resolves.toBeUndefined();
  });

  it('a firewall rule that cannot be deleted is an error; one that is not there is not', async () => {
    const rt = await open();
    const ufw = (a: Answer): void => {
      s.answer = (cmd) => (/ufw status/.test(cmd) ? { out: 'Status: active' } : a);
    };
    ufw({ out: 'ERROR: Could not write rules', code: 1 });
    // Still an error; the step and the server are named, ufw's own words go to the log (sweep-P P1-2).
    const refused = rt.closePorts([41000]);
    await expect(refused).rejects.toThrow(/Closing ports 41000\/tcp .* failed/);
    await expect(refused).rejects.not.toThrow(/Could not write rules/);
    ufw({ out: 'Could not delete non-existent rule', code: 1 });
    await expect(rt.closePorts([41000])).resolves.toBeUndefined();
  });
});

it.each(['no SFTP answer', 'stalls after the start'])('an upload has a limit: %s', async (how) => {
  vi.useFakeTimers();
  const stream = Object.assign(new EventEmitter(), { end: () => undefined });
  const client = Object.assign(new EventEmitter(), {
    sftp: (cb: (e: null, x: unknown) => void) => (how === 'no SFTP answer' ? undefined : cb(null, { end: () => undefined, createWriteStream: () => stream })),
  }) as unknown as Client;
  const ended = vi.fn();
  void uploadFile(client, '/tmp/x', 'content').then(() => ended('ok'), (e: Error) => ended(e.message));
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  expect(ended).toHaveBeenCalledWith(expect.stringMatching(/stopped taking the upload/));
});

it('an upload ends at once when the connection is cut', async () => {
  const client = Object.assign(new EventEmitter(), { sftp: () => undefined }) as unknown as Client;
  const upload = uploadFile(client, '/tmp/x', 'content');
  client.emit('close');
  await expect(upload).rejects.toThrow(/connection was lost while \/tmp\/x was uploaded/);
});

describe("this computer's clock is set back", () => {
  it('the server clean-up is tried again at once', () => {
    expect(shouldRetryHostCleanup({ lastAttemptAt: 10_000_000, now: 1_000_000, retryMs: 600_000 })).toBe(true);
    expect(shouldRetryHostCleanup({ lastAttemptAt: 10_000_000, now: 10_001_000, retryMs: 600_000 })).toBe(false);
  });

  it('the timed jobs go on', async () => {
    vi.useFakeTimers({ now: new Date('2026-12-14T12:00:00Z') });
    const run = vi.fn(async () => undefined);
    scheduler.registerJob('nodes', run, 1_000);
    scheduler.startScheduler();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(run).toHaveBeenCalledTimes(1);
    vi.setSystemTime(new Date('2026-12-14T07:00:00Z'));
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    scheduler.stopScheduler();
    expect(run.mock.calls.length).toBeGreaterThan(1);
  });
});

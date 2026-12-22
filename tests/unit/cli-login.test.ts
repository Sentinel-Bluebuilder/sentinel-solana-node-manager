// ─── With an app password, the command line asks for it before anything runs (audit 2026-12-16) ───
// Before, any program of this user could open the pipe and run wallet.send or nodes.revealMnemonic.
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ home: '', on: true, ran: [] as string[], signOut: [] as Array<() => void>, onRun: undefined as undefined | (() => void) }));
vi.mock('electron', () => ({ app: { getPath: () => h.home }, BrowserWindow: { getAllWindows: () => [] } }));
vi.mock('node:os', async (load) => {
  const actual = await load<typeof import('node:os')>();
  return { ...actual, default: { ...actual.default, homedir: () => h.home } };
});
vi.mock('../../src/main/services/store', () => ({ readStore: async () => ({ wallet: { address: 'wallet-a' } }) }));
vi.mock('../../src/main/services/cli-registry', () => ({
  runCommand: async (line: string) => {
    h.ran.push(line);
    h.onRun?.();
    return { ok: true, text: 'sent' };
  },
}));
vi.mock('../../src/main/services/app-password', () => ({
  passwordOn: () => h.on,
  onSignOut: (fn: () => void) => {
    h.signOut.push(fn);
    return () => undefined;
  },
  checkPassword: async (given: unknown) => {
    if (given !== 'right one') throw new Error('Wrong password.');
  },
}));
vi.mock('../../src/main/services/logger', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() } }));

const { startCliServer, stopCliServer } = await import('../../src/main/services/cli-server');
const sockets: net.Socket[] = [];

async function open(endpoint: string, allowHalfOpen = false) {
  const socket = net.createConnection({ path: endpoint, allowHalfOpen });
  sockets.push(socket);
  const messages: Array<{ type: string; error?: string; retry?: boolean; ok?: boolean }> = [];
  let closed = false;
  let buffer = '';
  socket.on('data', (chunk) => {
    buffer += chunk.toString();
    const parts = buffer.split('\n');
    buffer = parts.pop() ?? '';
    for (const item of parts) messages.push(JSON.parse(item));
  });
  socket.on('close', () => void (closed = true));
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
  });
  const send = (value: object) => socket.write(JSON.stringify(value) + '\n');
  const count = (type: string) => messages.filter((m) => m.type === type).length;
  const waitFor = (type: string, n = 1) => vi.waitFor(() => expect(count(type)).toBeGreaterThanOrEqual(n));
  return { socket, messages, send, waitFor, count, isClosed: () => closed };
}

beforeEach(async () => {
  h.home = await fs.mkdtemp(path.join(os.tmpdir(), 'snm-cli-login-'));
  h.on = true;
  h.ran = [];
  h.onRun = undefined;
});

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.destroy();
  await stopCliServer();
  await fs.rm(h.home, { recursive: true, force: true });
});

it('runs nothing for a client that did not give the app password', async () => {
  const { endpoint } = await startCliServer();
  const c = await open(endpoint!);
  c.send({ type: 'hello', client: 'agent' });
  await c.waitFor('auth-required');
  c.send({ type: 'run', line: 'wallet.send --to x --amount 1' });
  await c.waitFor('result');
  expect(c.messages.find((m) => m.type === 'result')?.ok).toBe(false);
  expect(c.count('welcome')).toBe(0);
  expect(h.ran).toEqual([]);
});

it('lets the client in with the right password', async () => {
  const { endpoint } = await startCliServer();
  const c = await open(endpoint!);
  c.send({ type: 'hello', client: 'shell', password: 'right one' });
  await c.waitFor('welcome');
  c.send({ type: 'run', line: 'wallet.get' });
  await c.waitFor('result');
  expect(h.ran).toEqual(['wallet.get']);
});

it('closes the connection after three wrong passwords', async () => {
  const { endpoint } = await startCliServer();
  const c = await open(endpoint!);
  for (let i = 1; i <= 3; i++) {
    c.send({ type: 'hello', client: 'shell', password: `guess ${i}` });
    await c.waitFor('auth-required', i);
  }
  const answers = c.messages.filter((m) => m.type === 'auth-required');
  expect(answers.map((m) => m.retry)).toEqual([true, true, false]);
  expect(answers[0].error).toBe('Wrong password.');
  await vi.waitFor(() => expect(c.isClosed()).toBe(true));
  expect(c.count('welcome')).toBe(0);
});

it('asks nothing when the app has no password (the OS keeps other users out)', async () => {
  h.on = false;
  const { endpoint } = await startCliServer();
  const c = await open(endpoint!);
  c.send({ type: 'hello', client: 'shell' });
  await c.waitFor('welcome');
});

it('signs every connection out when the app is locked or its password changes', async () => {
  const { endpoint } = await startCliServer();
  const active = await open(endpoint!);
  active.send({ type: 'hello', client: 'agent', password: 'right one' });
  await active.waitFor('welcome');
  const watcher = await open(endpoint!);
  watcher.send({ type: 'hello', client: 'shell', password: 'right one' });
  await watcher.waitFor('welcome');
  expect(h.signOut).toHaveLength(1);
  h.signOut[0]();
  await vi.waitFor(() => expect(active.isClosed() && watcher.isClosed()).toBe(true));
  expect(active.messages.at(-1)).toMatchObject({ type: 'auth-required', retry: false });
  expect(watcher.messages.at(-1)).toMatchObject({ type: 'auth-required', retry: false });
});

it('a client that keeps its side open after the sign-out runs nothing more', async () => {
  // With allowHalfOpen the client ignores the app's goodbye and can still write (audit 2026-12-19).
  const { endpoint } = await startCliServer();
  const c = await open(endpoint!, true);
  c.send({ type: 'hello', client: 'agent', password: 'right one' });
  await c.waitFor('welcome');
  c.send({ type: 'run', line: 'wallet.get' });
  await c.waitFor('result');
  h.signOut[0]();
  await c.waitFor('auth-required');
  c.socket.on('error', () => undefined); // the app may have cut the connection already
  c.send({ type: 'run', line: 'wallet.send --to x --amount 1' });
  await new Promise((r) => setTimeout(r, 200));
  expect(h.ran).toEqual(['wallet.get']);
});

it('a command line already waiting when the app is locked does not run', async () => {
  const { endpoint } = await startCliServer();
  const c = await open(endpoint!);
  c.send({ type: 'hello', client: 'agent', password: 'right one' });
  await c.waitFor('welcome');
  h.onRun = () => h.signOut[0]();
  c.send({ type: 'run', line: 'first' });
  c.send({ type: 'run', line: 'second' });
  await vi.waitFor(() => expect(c.isClosed()).toBe(true));
  await new Promise((r) => setTimeout(r, 100));
  expect(h.ran).toEqual(['first']);
});

it('the client that set the password or locked the app gets its answer before the sign-out', async () => {
  // security.setPassword over the command line closed the connection before the result was written, so the
  // client could not tell whether the password was set (live CLI lane on Actions, 2026-12-21).
  const { endpoint } = await startCliServer();
  const c = await open(endpoint!);
  c.send({ type: 'hello', client: 'agent', password: 'right one' });
  await c.waitFor('welcome');
  h.onRun = () => h.signOut[0]();
  c.send({ type: 'run', line: 'security.setPassword --password x', id: 7 });
  await vi.waitFor(() => expect(c.isClosed()).toBe(true));
  const tail = c.messages.slice(-2);
  expect(tail[0]).toMatchObject({ type: 'result', ok: true, id: 7 });
  expect(tail[1]).toMatchObject({ type: 'auth-required', retry: false });
  expect(h.ran).toEqual(['security.setPassword --password x']);
});

it('keeps a letter whose bytes arrive in two pieces', async () => {
  const { endpoint } = await startCliServer();
  const c = await open(endpoint!);
  c.send({ type: 'hello', client: 'shell', password: 'right one' });
  await c.waitFor('welcome');
  const bytes = Buffer.from(JSON.stringify({ type: 'run', line: 'deploy --moniker "Zürich"' }) + '\n');
  const cut = bytes.indexOf(0xc3) + 1; // in the middle of the ü
  c.socket.setNoDelay(true);
  c.socket.write(bytes.subarray(0, cut));
  await new Promise((r) => setTimeout(r, 100));
  c.socket.write(bytes.subarray(cut));
  await c.waitFor('result');
  expect(h.ran).toEqual(['deploy --moniker "Zürich"']);
});

// Mac lane 11 (run 50849681426): a script that said bye and connected again at once became a read-only watcher, because
// the old connection kept the right to run commands until its socket finished closing. A goodbye hands it back now.
it('a client that says bye gives up the command line before its socket has closed', async () => {
  h.on = false;
  const { endpoint } = await startCliServer();
  const first = await open(endpoint!, true); // keeps its side open, like a slow close
  first.send({ type: 'hello', client: 'agent' });
  await first.waitFor('welcome');
  first.send({ type: 'bye' });
  await first.waitFor('goodbye');
  expect(first.isClosed()).toBe(false);
  const next = await open(endpoint!);
  next.send({ type: 'hello', client: 'agent' });
  await next.waitFor('welcome');
  expect(next.count('busy')).toBe(0);
  next.send({ type: 'run', line: 'wallet.get' });
  await next.waitFor('result');
  expect(h.ran).toEqual(['wallet.get']);
});

import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({ home: '', wallet: { address: 'wallet-a' } }));
vi.mock('electron', () => ({
  app: { getPath: () => fixture.home },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('node:os', async (load) => {
  const actual = await load<typeof import('node:os')>();
  return { ...actual, default: { ...actual.default, homedir: () => fixture.home } };
});
vi.mock('../../src/main/services/store', () => ({ readStore: async () => ({ wallet: fixture.wallet }) }));
vi.mock('../../src/main/services/cli-registry', () => ({
  runCommand: async (_line: string, wallet: string) => ({ ok: true, text: `report for ${wallet}` }),
}));
vi.mock('../../src/main/services/logger', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() } }));

const { startCliServer, stopCliServer } = await import('../../src/main/services/cli-server');
const sockets: net.Socket[] = [];

async function connect(endpoint: string) {
  const socket = net.createConnection(endpoint);
  sockets.push(socket);
  const messages: Array<{ type: string; event?: { text: string } }> = [];
  let buffer = '';
  socket.on('data', (chunk) => {
    buffer += chunk.toString();
    const parts = buffer.split('\n');
    buffer = parts.pop() ?? '';
    for (const item of parts) messages.push(JSON.parse(item));
  });
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
  });
  const send = (value: object) => socket.write(JSON.stringify(value) + '\n');
  const waitFor = (type: string, count = 1) => vi.waitFor(() => {
    expect(messages.filter((message) => message.type === type).length).toBeGreaterThanOrEqual(count);
  });
  send({ type: 'hello', client: 'shell' });
  await waitFor('welcome');
  return { messages, send, waitFor };
}

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.destroy();
  await stopCliServer();
  if (fixture.home) await fs.rm(fixture.home, { recursive: true, force: true });
});

it('an attached watcher receives data only from the wallet session it joined', async () => {
  fixture.home = await fs.mkdtemp(path.join(os.tmpdir(), 'snm-cli-wallet-'));
  const { endpoint } = await startCliServer();
  const active = await connect(endpoint!);
  const first = await connect(endpoint!);
  active.send({ type: 'run', line: 'earnings.summary' });
  await first.waitFor('event', 2);
  expect(first.messages.some((message) => message.event?.text === 'report for wallet-a')).toBe(true);

  fixture.wallet = { address: 'wallet-b' };
  const second = await connect(endpoint!);
  active.send({ type: 'run', line: 'earnings.summary' });
  await second.waitFor('event', 2);
  expect(second.messages.some((message) => message.event?.text === 'report for wallet-b')).toBe(true);
  expect(first.messages.some((message) => message.event?.text === 'report for wallet-b')).toBe(false);

  fixture.wallet = { address: 'wallet-a' };
  const reconnected = await connect(endpoint!);
  active.send({ type: 'run', line: 'earnings.summary' });
  await reconnected.waitFor('event', 2);
  expect(first.messages.filter((message) => message.event?.text === 'report for wallet-a')).toHaveLength(1);
});

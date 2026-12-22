import net from 'node:net';
import { afterAll, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/main/services/logger', () => ({ log: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() } }));
const { portAnswers } = await import('../../src/main/services/host-liveness');

// ─── A server node with no SSH login is checked on its own port (deleted server read "online") ───
const server = net.createServer((s) => s.end());
await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
const openPort = (server.address() as net.AddressInfo).port;
afterAll(() => new Promise<void>((r) => server.close(() => r())));

describe('portAnswers', () => {
  it('true when the port accepts a connection', async () => {
    expect(await portAnswers('127.0.0.1', openPort, 2_000)).toBe(true);
  });
  it('false when nothing listens (refused)', async () => {
    const closed = net.createServer();
    await new Promise<void>((r) => closed.listen(0, '127.0.0.1', () => r()));
    const port = (closed.address() as net.AddressInfo).port;
    await new Promise<void>((r) => closed.close(() => r()));
    expect(await portAnswers('127.0.0.1', port, 2_000)).toBe(false);
  });
  it('false when the address never answers (time-out)', async () => {
    // 10.255.255.1 is non-routable: the connect hangs until the time-out.
    expect(await portAnswers('10.255.255.1', 41000, 300)).toBe(false);
  });
});

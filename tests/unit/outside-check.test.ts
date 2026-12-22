import net from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/main/services/logger', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
import { checkFromOutside } from '../../src/main/services/outside-check';

// "Closed" may only be doubted when no node answers: on Windows the app could listen beside Docker and hid the node.

const closed = { status: 'finished', results: [{ probe: { city: 'Tokyo', country: 'JP' }, result: { status: 'finished', stats: { rcv: 0 } } }] };
const answers = () => vi.stubGlobal('fetch', vi.fn(async (_u: string, o?: { method?: string }) => new Response(JSON.stringify(o?.method === 'POST' ? { id: 'x' } : closed))));
let node: net.Server | undefined;
afterEach(async () => {
  vi.unstubAllGlobals();
  await new Promise<void>((r) => (node ? node.close(() => r()) : r()));
  node = undefined;
});
const freePort = () => new Promise<number>((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address() as net.AddressInfo; s.close(() => r(port)); }); });

describe('nobody outside gets through', () => {
  it('a node answers here: closed', async () => {
    answers();
    const port = await freePort();
    const listen = vi.spyOn(net.Server.prototype, 'listen');
    node = net.createServer((c) => c.end());
    await new Promise<void>((r) => node!.listen(port, '127.0.0.1', r));
    listen.mockClear();
    expect((await checkFromOutside('203.0.113.9', port, true)).state).toBe('closed');
    expect(listen, 'the app must not listen next to the node').not.toHaveBeenCalled();
    listen.mockRestore();
  });

  it('no node yet: not proven', async () => {
    answers();
    const r = await checkFromOutside('203.0.113.9', await freePort(), true);
    expect([r.state, r.error]).toEqual(['unknown', expect.stringMatching(/temporary listener/)]);
  });
});

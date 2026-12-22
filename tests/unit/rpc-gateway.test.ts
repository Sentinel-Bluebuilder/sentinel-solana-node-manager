import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** The one door to the RPC servers, against servers that refuse, hang, lag and break. */

const A = 'https://a.example/?api-key=SECRET-KEY-OF-SERVER-A';
const B = 'https://b.example/v2/SECRET-KEY-OF-SERVER-B';
const GENESIS = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
const state = { urls: [A, B], perSecond: 0 };
const logged: string[] = [];
const note = (...x: unknown[]): void => void logged.push(JSON.stringify(x));
vi.mock('../../src/main/services/logger', () => ({ log: { info: note, warn: note, debug: note, error: note } }));
vi.mock('../../src/main/services/settings', () => ({ getSettings: async () => ({ rpcUrls: state.urls, rpcMaxPerSecond: state.perSecond, priorityFeeMicroLamports: 0 }) }));

interface Call { host: string; method: string; at: number }
let calls: Call[] = [];
type Reply = { status?: number; text?: string; type?: string; headers?: Record<string, string>; hang?: boolean; result?: unknown };
let answer: (c: Call) => Reply;

const ok = (method: string): unknown =>
  method === 'getGenesisHash' ? GENESIS : method === 'getSlot' || method === 'getBlockHeight' ? 5 : { context: { slot: 5 }, value: 1 };

async function fakeFetch(url: string, init: RequestInit): Promise<Response> {
  const body = JSON.parse(String(init.body)) as { id: string; method: string };
  const call = { host: new URL(url).host, method: body.method, at: Date.now() };
  calls.push(call);
  const r = answer(call);
  if (r.hang) {
    return new Promise((_res, rej) => init.signal?.addEventListener('abort', () => rej(new DOMException('aborted', 'AbortError'))));
  }
  const text = r.text ?? JSON.stringify({ jsonrpc: '2.0', id: body.id, result: r.result ?? ok(body.method) });
  return new Response(text, { status: r.status ?? 200, headers: { 'content-type': r.type ?? 'application/json', ...r.headers } });
}

const load = async () => ({ ...(await import('../../src/main/services/solana-client')), gw: await import('../../src/main/services/rpc-gateway') });
const { PublicKey } = await import('@solana/web3.js');
const KEY = new PublicKey('11111111111111111111111111111111');
type Loaded = Awaited<ReturnType<typeof load>>;
const balance = (m: Loaded, attempts?: number) => m.withRetry(async () => m.withRpcTimeout(async () => (await m.connection()).getBalance(KEY), 1_000, 'getBalance'), 'getBalance', attempts);

beforeEach(() => {
  vi.resetModules();
  calls = [];
  logged.length = 0;
  Object.assign(state, { urls: [A, B], perSecond: 0 });
  answer = () => ({});
  vi.stubGlobal('fetch', fakeFetch);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
/** Let time pass until a promise settles. */
async function settle<T>(p: Promise<T>): Promise<T> {
  let done = false;
  p.then(() => (done = true), () => (done = true));
  for (let i = 0; i < 4_000 && !done; i++) await vi.advanceTimersByTimeAsync(50);
  return p;
}
const hosts = (): string[] => calls.filter((c) => c.method === 'getBalance').map((c) => c.host);

describe('daily activity after restart', () => {
  it('keeps separate method counts for two URLs at one host, including calls made during startup', async () => {
    const { gw } = await load();
    const other = 'https://a.example/other';
    await settle(gw.serverFor(A).connection.getBalance(KEY));
    await settle(gw.inLane('background', () => gw.serverFor(other).connection.getBalance(KEY)));
    const saved = gw.usageSnapshot();
    expect(Object.keys(saved)).toHaveLength(2);
    expect(JSON.stringify(saved)).not.toContain('SECRET-KEY');
    gw.resetGatewayForTests();
    await settle(gw.serverFor(A).connection.getBalance(KEY));
    gw.restoreUsage(saved, [A, other]);
    const [first, second] = gw.rpcUsage([A, other]).servers;
    expect(first).toMatchObject({ calls: 2, methods: { getBalance: { calls: 2 } }, lanes: { user: 2 } });
    expect(second).toMatchObject({ calls: 1, methods: { getBalance: { calls: 1 } }, lanes: { background: 1 } });
    gw.resetGatewayForTests();
    gw.restoreUsage({ 'a.example': first }, [A, other]);
    expect(gw.rpcUsage([A, other]).servers.map(s => s.calls)).toEqual([2, 0]);
  });
});

describe('a server that refuses', () => {
  it('is left for the next one at once, and not asked again before the time it named', async () => {
    const m = await load();
    answer = (c) => (c.host === 'a.example' && c.method === 'getBalance' ? { status: 429, headers: { 'retry-after': '20' } } : {});
    expect(await settle(balance(m))).toBe(1);
    expect(hosts()).toEqual(['a.example', 'b.example']);
    await settle(balance(m));
    expect(hosts()).toEqual(['a.example', 'b.example', 'b.example']);
    expect(m.gw.rpcUsage([A]).servers[0]).toMatchObject({ host: 'a.example', refused: 1, resting: { kind: 'busy' } });
    answer = () => ({});
    await vi.advanceTimersByTimeAsync(24_000);
    await settle(balance(m));
    expect(hosts().at(-1)).toBe('a.example');
  });

  it('is waited for when there is no other, also without a Retry-After', async () => {
    state.urls = [A];
    const m = await load();
    let refuse = 1;
    answer = (c) => (c.method === 'getBalance' && refuse-- > 0 ? { status: 429 } : {});
    const t = Date.now();
    expect(await settle(balance(m))).toBe(1);
    expect(hosts()).toHaveLength(2);
    expect(Date.now() - t).toBeGreaterThan(1_500);
  });

  it('rests ten minutes when its plan has no calls left', async () => {
    const m = await load();
    answer = (c) => (c.host === 'a.example' && c.method === 'getBalance' ? { status: 429, text: '{"error":{"message":"max usage reached"}}' } : {});
    await settle(balance(m));
    await vi.advanceTimersByTimeAsync(9 * 60_000);
    await settle(balance(m));
    expect(hosts()).toEqual(['a.example', 'b.example', 'b.example']);
    expect(m.gw.rpcUsage([A]).servers[0].resting?.kind).toBe('credits');
  });

  it('a scan it does not offer says nothing about its other calls', async () => {
    const m = await load();
    answer = (c) => (c.method === 'getProgramAccounts' ? { status: 403, text: 'no' } : {});
    await expect(settle((async () => (await m.connection()).getProgramAccounts(KEY))())).rejects.toThrow();
    expect(await settle(balance(m))).toBe(1);
    expect(hosts()).toEqual(['a.example']);
  });
});

describe('the address given to programs in Docker', () => {
  it('is never one of this computer only, which a container cannot reach', async () => {
    const m = await load();
    state.urls = ['http://127.0.0.1:8899', 'http://localhost:8899', B];
    expect(await settle(m.pickRPC())).toBe(B);
    state.urls = ['http://127.0.0.1:8899'];
    await expect(settle(m.pickRPC())).rejects.toThrow('cannot reach 127.0.0.1');
    state.urls = ['http://10.0.0.5:8899'];
    expect(await settle(m.pickRPC())).toBe('http://10.0.0.5:8899');
  });
});

describe('an error inside a normal answer', () => {
  const said = (code: number, message: string, data?: unknown): Reply => ({ text: JSON.stringify({ jsonrpc: '2.0', id: '1', error: { code, message, data } }) });

  it.each([[429, 'x'], [-32029, 'x'], [-32000, 'Rate limit exceeded'], [-32005, 'Too many requests']])('%i "%s" is a refusal', async (code, message) => {
    const m = await load();
    answer = (c) => (c.host === 'a.example' && c.method === 'getBalance' ? said(code, message) : {});
    expect(await settle(balance(m))).toBe(1);
    expect(hosts()).toEqual(['a.example', 'b.example']);
    expect(m.gw.rpcUsage([A]).servers[0]).toMatchObject({ refused: 1, resting: { kind: 'busy' } });
  });

  it.each([-32004, -32005, -32014, -32016])('%i is a server that is a moment behind, not a broken one', async (code) => {
    const m = await load();
    answer = (c) => (c.host === 'a.example' && c.method === 'getBalance' ? said(code, 'not yet') : {});
    expect(await settle(balance(m))).toBe(1);
    expect(m.gw.rpcUsage([A]).servers[0]).toMatchObject({ refused: 0, failed: 0, resting: { kind: 'behind' } });
    answer = () => ({});
    await vi.advanceTimersByTimeAsync(3_100);
    await settle(balance(m));
    expect(hosts()).toEqual(['a.example', 'b.example', 'a.example']);
  });

  it('the only server is asked again when it was a moment behind', async () => {
    state.urls = [A];
    const m = await load();
    let late = 2;
    answer = (c) => (c.method === 'getBalance' && late-- > 0 ? said(-32016, 'Minimum context slot has not been reached') : {});
    expect(await settle(balance(m))).toBe(1);
    expect(hosts()).toHaveLength(3);
  });

  it('a failed simulation is the fault of the call, whatever its text says', async () => {
    const m = await load();
    answer = (c) => (c.method === 'getBalance' ? said(-32002, 'custom program error, rate limit 429', { logs: ['429'] }) : {});
    await expect(settle((async () => (await m.connection()).getBalance(KEY))())).rejects.toThrow(/custom program error/);
    expect(m.gw.rpcUsage([A]).servers[0].refused).toBe(0);
  });
});

describe('a server that is down', () => {
  it('costs one look, not one per call', async () => {
    const m = await load();
    answer = (c) => (c.host === 'a.example' ? { status: 503 } : {});
    for (let i = 0; i < 10; i++) expect(await settle(balance(m))).toBe(1);
    expect(calls.filter((c) => c.host === 'a.example').length).toBeLessThanOrEqual(2);
    expect(hosts()).toEqual(Array(10).fill('b.example'));
  });

  it('a request without an answer is cancelled and the next server is asked', async () => {
    const m = await load();
    await settle(balance(m));
    answer = (c) => (c.host === 'a.example' ? { hang: true } : {});
    const aborted = vi.fn();
    const real = globalThis.fetch;
    vi.stubGlobal('fetch', (u: string, i: RequestInit) => {
      i.signal?.addEventListener('abort', aborted);
      return real(u, i);
    });
    const p = balance(m);
    await settle(p);
    expect(aborted).toHaveBeenCalled();
    expect(await p).toBe(1);
  });

  it('all of them down is one clear message without a key in it', async () => {
    const m = await load();
    answer = () => ({ status: 503 });
    const err = await settle(balance(m, 2)).catch((e: Error) => e);
    expect((err as Error).message).toMatch(/Could not connect to Solana devnet.*a\.example, b\.example/);
  });

  it('a web page is not an RPC answer', async () => {
    const m = await load();
    answer = (c) => (c.host === 'a.example' ? { text: '<html>', type: 'text/html; charset=utf-8' } : {});
    expect(await settle(balance(m))).toBe(1);
    expect(hosts()).toEqual(['b.example']);
  });

  it('a server of another network is never used', async () => {
    const m = await load();
    answer = (c) => (c.host === 'a.example' && c.method === 'getGenesisHash' ? { result: KEY.toBase58() } : {});
    await settle(balance(m));
    expect(hosts()).toEqual(['b.example']);
    expect((await settle(m.healthAll())).map((h) => h.reachable)).toEqual([false, true]);
  });
});

describe('limits', () => {
  const inAnySecond = (n: number): number => Math.max(...calls.map((c) => calls.filter((d) => d.at >= c.at && d.at < c.at + n * 1000).length));

  it('a thousand calls at once stay under what the public server allows', async () => {
    state.urls = ['https://api.devnet.solana.com'];
    const m = await load();
    const conn = await settle(m.connection());
    void Promise.allSettled(Array.from({ length: 1000 }, (_, i) => (i % 2 ? conn.getBalance(KEY) : conn.getAccountInfo(KEY))));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls.length).toBeGreaterThan(120);
    expect(inAnySecond(10)).toBeLessThanOrEqual(90);
    const one = calls.filter((c) => c.method === 'getBalance');
    expect(Math.max(...one.map((c) => one.filter((d) => d.at >= c.at && d.at < c.at + 10_000).length))).toBeLessThanOrEqual(38);
  });

  /** The public server as measured: calls of a method in the last 10 s, refused ones included. */
  const publicServer = (limits: Record<string, number>, others = 0) => (c: Call): Reply => {
    const limit = limits[c.method] ?? 150;
    const left = limit - others - calls.filter((d) => d.method === c.method && d.at > c.at - 10_000).length;
    const headers = { 'x-ratelimit-method-limit': String(limit), 'x-ratelimit-method-remaining': String(left), 'x-ratelimit-rps-remaining': '200' };
    return left < 0 ? { status: 429, headers: { ...headers, 'retry-after': '10' } } : { headers };
  };

  it('takes over the limit the server names for a method: no refusal', async () => {
    state.urls = ['https://api.devnet.solana.com'];
    const m = await load();
    answer = publicServer({ getBalance: 10, getAccountInfo: 50 });
    const conn = await settle(m.connection());
    void Promise.allSettled(Array.from({ length: 400 }, (_, i) => (i % 2 ? conn.getBalance(KEY) : conn.getAccountInfo(KEY))));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(m.gw.rpcUsage(state.urls).servers[0].refused).toBe(0);
    expect(calls.filter((c) => c.method === 'getBalance').length).toBeGreaterThan(30);
    expect(calls.filter((c) => c.method === 'getAccountInfo').length).toBeGreaterThan(100);
  });

  it('leaves room for nodes that use the same internet address', async () => {
    state.urls = ['https://api.devnet.solana.com'];
    const m = await load();
    answer = publicServer({ getBalance: 10 }, 6);
    const conn = await settle(m.connection());
    void Promise.allSettled(Array.from({ length: 100 }, () => conn.getBalance(KEY)));
    await vi.advanceTimersByTimeAsync(60_000);
    const { refused, calls: made } = m.gw.rpcUsage(state.urls).servers[0];
    expect(made).toBeGreaterThan(10);
    expect(refused).toBeLessThanOrEqual(5); // the pauses are drawn at random, so not always the same number
  });

  it('a chosen speed does not run on into a method that is used up', async () => {
    state.urls = [A];
    state.perSecond = 10;
    const m = await load();
    answer = publicServer({ getBalance: 10 });
    const conn = await settle(m.connection());
    void Promise.allSettled(Array.from({ length: 200 }, () => conn.getBalance(KEY)));
    await vi.advanceTimersByTimeAsync(60_000);
    const { refused, calls: made } = m.gw.rpcUsage(state.urls).servers[0];
    expect(made).toBeGreaterThan(30);
    expect(refused / made).toBeLessThan(0.15);
  });

  it('a method that is used up stops that method only', async () => {
    state.urls = ['https://api.devnet.solana.com'];
    const m = await load();
    answer = (c) => (c.method === 'getBalance' ? { status: 429, headers: { 'retry-after': '10', 'x-ratelimit-method-limit': '10', 'x-ratelimit-method-remaining': '-1', 'x-ratelimit-rps-remaining': '200' } } : {});
    const conn = await settle(m.connection());
    await settle(conn.getBalance(KEY).catch(() => 0));
    const t = Date.now();
    await settle(conn.getSlot());
    expect(Date.now() - t).toBeLessThan(200);
    answer = () => ({});
    await settle(conn.getBalance(KEY));
    expect(Date.now() - t).toBeGreaterThan(8_000);
  });

  it('keeps the most calls a second a person chose, at once and exactly', async () => {
    state.urls = [A];
    state.perSecond = 3;
    const m = await load();
    const conn = await settle(m.connection());
    calls = [];
    void Promise.allSettled(Array.from({ length: 100 }, () => conn.getBalance(KEY)));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(inAnySecond(1)).toBeLessThanOrEqual(3);
    expect(calls.length).toBeGreaterThanOrEqual(27);
    m.gw.setMaxPerSecond(20);
    calls = [];
    await vi.advanceTimersByTimeAsync(1_500);
    expect(inAnySecond(1)).toBeGreaterThan(12);
    expect(inAnySecond(1)).toBeLessThanOrEqual(20);
  });

  it('a payment passes a full queue of background work', async () => {
    state.urls = [A];
    const m = await load();
    const conn = await settle(m.connection());
    for (let i = 0; i < 200; i++) void m.gw.inLane('background', () => conn.getBalance(KEY)).catch(() => undefined);
    await vi.advanceTimersByTimeAsync(1_000);
    const t = Date.now();
    await settle(m.gw.inLane('transaction', () => conn.getSlot()));
    expect(Date.now() - t).toBeLessThan(400);
    // Background work that waited too long gives up instead of piling up.
    const before = calls.length;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(calls.length - before).toBeLessThan(200);
  });

  it('waiting for a turn does not use up the time of a call', async () => {
    state.urls = [A];
    state.perSecond = 1;
    const m = await load();
    await settle(m.connection());
    const all = Promise.all(Array.from({ length: 6 }, () => balance(m, 1)));
    await expect(settle(all)).resolves.toHaveLength(6); // the last one waits about 5 s with a limit of 1 s
  });
});

describe('keys', () => {
  it('never reach a message or a log line, whatever goes wrong', async () => {
    const m = await load();
    const messages: string[] = [];
    for (const r of [{ status: 429 }, { status: 503 }, { status: 401 }, { status: 400, text: 'bad' }, { text: '<html>', type: 'text/html' }, { hang: true }] as Reply[]) {
      m.invalidateHealthCache();
      answer = () => r;
      messages.push(((await settle(balance(m, 2)).catch((e: Error) => e)) as Error).message);
      messages.push(JSON.stringify((await settle(m.healthAll())).map((h) => h.error)));
    }
    messages.push(JSON.stringify(m.gw.rpcUsage()));
    expect(messages.join('\n') + logged.join('\n')).not.toMatch(/SECRET/);
  });
});

describe('the one door', () => {
  it('no other file opens a connection to an RPC server', () => {
    const src = path.resolve(__dirname, '../../src');
    const files = (fs.readdirSync(src, { recursive: true }) as string[]).filter((f) => /\.tsx?$/.test(f));
    const doors = files.filter((f) => /new Connection\(|confirmTransaction\(|sendAndConfirm/.test(fs.readFileSync(path.join(src, f), 'utf8'))).map((f) => f.replace(/\\/g, '/'));
    expect(doors).toEqual(['main/services/rpc-gateway.ts']);
  });
});

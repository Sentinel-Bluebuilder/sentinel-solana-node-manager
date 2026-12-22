import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Keypair, SystemProgram, Transaction } from '@solana/web3.js';
import bs58 from 'bs58';

// Row H2 of memory/TEST-MATRIX.md: money goes out once, whatever the RPC server does. The fake chain
// below accepts a transaction the moment it is sent; only the answers on the way back are lost.

vi.mock('../../src/main/services/logger', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('../../src/main/services/settings', () => ({ getSettings: async () => ({ rpcUrls: chain.urls, priorityFeeMicroLamports: 0 }) }));

const chain = {
  urls: ['https://rpc.test'],
  /** True while the first server cannot be reached at all. */
  firstGone: (): boolean => false,
  height: 100,
  /** Signatures on chain, in order. */
  landed: [] as string[],
  onSend: (_n: number, _sig: string): 'ok' | 'never-answers' | 'connection-lost' | 'dropped' => 'ok',
  onConfirm: (_n: number): 'ok' | 'never-answers' => 'ok',
  /** What the server says about a transaction it has. */
  level: (): string => 'confirmed',
  /** True while the server cannot say whether a transaction landed. */
  statusDown: (): boolean => false,
  sends: 0,
  confirms: 0,
};

vi.mock('@solana/web3.js', async (original) => {
  const web3 = await original<typeof import('@solana/web3.js')>();
  const { DEVNET_GENESIS_HASH } = await import('../../src/main/services/chain');
  class Connection {
    constructor(private url: string) {}
    private reach = () => {
      if (this.url.includes('rpc.test') && chain.firstGone()) throw new Error('fetch failed');
    };
    getGenesisHash = async () => DEVNET_GENESIS_HASH;
    getVersion = async () => ({ 'solana-core': '2' });
    getSlot = async () => chain.height;
    getHealth = async () => 'ok';
    getBlockHeight = async () => (this.reach(), (chain.height += 60));
    getLatestBlockhash = async () => {
      chain.height += 1;
      return { blockhash: bs58.encode(Uint8Array.from({ length: 32 }, (_, i) => (i === 0 ? chain.height % 256 : 7))), lastValidBlockHeight: chain.height + 150 };
    };
    sendRawTransaction = async (raw: Uint8Array) => {
      this.reach();
      const sig = bs58.encode(Transaction.from(raw).signature!);
      const how = chain.onSend(++chain.sends, sig);
      if (how === 'dropped') return sig; // the server took it, the chain never did
      const known = chain.landed.includes(sig);
      if (!known) chain.landed.push(sig);
      if (how === 'never-answers') return new Promise<string>(() => undefined);
      if (known) throw new Error('Simulation failed. Message: Transaction simulation failed: This transaction has already been processed.');
      if (how === 'connection-lost') throw new Error('read ECONNRESET');
      return sig;
    };
    getSignatureStatus = async (sig: string) => {
      this.reach();
      if (chain.statusDown()) throw new Error('503 Service Unavailable');
      if (chain.onConfirm(++chain.confirms) === 'never-answers') return new Promise(() => undefined);
      return { context: { slot: chain.height }, value: chain.landed.includes(sig) ? { err: null, confirmationStatus: chain.level() } : null };
    };
    getTransaction = async () => ({ meta: { fee: 5000 } });
  }
  return { ...web3, Connection };
});

const signer = Keypair.generate();
const transfer = () => [SystemProgram.transfer({ fromPubkey: signer.publicKey, toPubkey: Keypair.generate().publicKey, lamports: 1 })];

async function send() {
  const { sendTx } = await import('../../src/main/services/solana-client');
  const result = sendTx(transfer(), signer, [], 'test').then((r) => ({ ok: true as const, ...r }), (err: Error) => ({ ok: false as const, error: err.message }));
  let done = false;
  void result.then(() => (done = true));
  // Up to two hours of the app's own waiting, without waiting.
  for (let i = 0; i < 7200 && !done; i++) await vi.advanceTimersByTimeAsync(1000);
  expect(done).toBe(true);
  return result;
}

beforeEach(() => {
  Object.assign(chain, { urls: ['https://rpc.test'], firstGone: () => false, height: 100, landed: [], sends: 0, confirms: 0, level: () => 'confirmed', onSend: () => 'ok', onConfirm: () => 'ok', statusDown: () => false });
  vi.resetModules();
  vi.useFakeTimers();
});
afterEach(() => vi.useRealTimers());

describe('one send is one payment', () => {
  it('when one server saw it in a block that was never confirmed: neither reported as sent nor sent again', async () => {
    chain.level = () => 'processed';
    const r = await send();
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining('may have been sent') });
    expect(chain.landed).toHaveLength(1);
  });

  it('when everything answers', async () => {
    const r = await send();
    expect(r).toMatchObject({ ok: true, signature: chain.landed[0] });
    expect(chain.landed).toHaveLength(1);
  });

  it('when the confirmation does not come for a while', async () => {
    chain.onConfirm = (n) => (n <= 5 ? 'never-answers' : 'ok');
    const r = await send();
    expect(chain.landed).toHaveLength(1);
    expect(r).toMatchObject({ ok: true, signature: chain.landed[0] });
  });

  it('when the first transaction never lands and expires: signed again, paid once', async () => {
    let first: string | undefined;
    chain.onSend = (_n, sig) => (sig === (first ??= sig) ? 'dropped' : 'ok');
    const r = await send();
    expect(chain.landed).toHaveLength(1);
    expect(chain.landed[0]).not.toBe(first);
    expect(r).toMatchObject({ ok: true, signature: chain.landed[0] });
  });

  it('when the network drops it at first: the same transaction is sent again, not a new one', async () => {
    const sent = new Set<string>();
    chain.onSend = (n, sig) => (sent.add(sig), n === 1 ? 'dropped' : 'ok');
    const r = await send();
    expect(chain.sends).toBe(2);
    expect(sent.size).toBe(1);
    expect(chain.landed).toEqual([...sent]);
    expect(r).toMatchObject({ ok: true, signature: chain.landed[0] });
  });

  // Five sends of the same transaction, all without an answer, then the server is back.
  it('when the server takes the transaction but does not answer for a minute', async () => {
    chain.onSend = (n) => (n <= 5 ? 'never-answers' : 'ok');
    const r = await send();
    expect(chain.landed).toHaveLength(1);
    expect(r).toMatchObject({ ok: true, signature: chain.landed[0] });
  });

  it('when the connection is lost right after the transaction was taken', async () => {
    chain.onSend = (n) => (n === 1 ? 'connection-lost' : 'ok');
    const r = await send();
    expect(chain.landed).toHaveLength(1);
    // Saying it failed would make the person send it again.
    expect(r).toMatchObject({ ok: true, signature: chain.landed[0] });
  });

  // "Could not ask" is not "it did not land".
  it('when the confirmation is lost and the status cannot be read for a while', async () => {
    chain.onConfirm = (n) => (n === 1 ? 'never-answers' : 'ok');
    const until = Date.now() + 10 * 60_000;
    chain.statusDown = () => Date.now() < until;
    await send();
    expect(chain.landed).toHaveLength(1);
  });

  it('when the status can never be read: one payment, and the error names it', async () => {
    chain.onConfirm = () => 'never-answers';
    chain.statusDown = () => true;
    const r = await send();
    expect(chain.landed).toHaveLength(1);
    expect(r.ok).toBe(false);
    // The person needs the signature to look it up before sending again.
    if (!r.ok) expect(r.error).toContain(chain.landed[0]);
  });

  // W43: the server passes it on, loses the answer and is gone; the second server of Settings knows.
  it('when its server is gone after the send: the second server confirms it, soon', async () => {
    chain.urls = ['https://rpc.test', 'https://second.test'];
    chain.onSend = () => 'connection-lost';
    chain.firstGone = () => chain.landed.length > 0;
    const from = Date.now();
    const r = await send();
    expect(chain.landed).toHaveLength(1);
    expect(r).toMatchObject({ ok: true, signature: chain.landed[0] });
    expect(Date.now() - from).toBeLessThan(60_000);
  });

  it('when its server is gone and the second does not know it: no second payment, no "failed"', async () => {
    chain.urls = ['https://rpc.test', 'https://second.test'];
    let sent = '';
    chain.onSend = (_n, sig) => ((sent = sig), 'dropped');
    chain.firstGone = () => !!sent;
    const r = await send();
    expect(chain.sends).toBe(1);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain(sent);
  });
});

import { expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ active: 0, most: 0, runs: 0, store: { wallet: { address: '' }, testChannels: [] } }));
vi.mock('electron', () => ({ app: { getPath: () => '/tmp/snm-test' } }));
vi.mock('../../src/main/services/logger', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('../../src/main/services/store', () => ({ readStore: async () => state.store, writeStore: vi.fn() }));
vi.mock('../../src/main/services/events', () => ({ addEvent: vi.fn() }));
vi.mock('../../src/main/services/solana-client', () => ({ pickRPC: async () => 'http://127.0.0.1:1' }));
vi.mock('../../src/main/services/wallet', async () => {
  const { Keypair } = await import('@solana/web3.js');
  const kp = Keypair.generate();
  state.store.wallet.address = kp.publicKey.toBase58();
  return { appKeypair: async () => kp, tokenAccount: () => kp.publicKey };
});
vi.mock('../../src/main/services/node-manager', () => ({
  openWalletCtl: async () => {
    state.active += 1;
    state.runs += 1;
    state.most = Math.max(state.most, state.active);
    return {
      prepare: async () => {
        await new Promise((r) => setTimeout(r, 20));
        throw new Error(`sweep ${state.runs} stopped here`);
      },
      dispose: () => undefined,
      removeHome: async () => undefined,
      close: async () => undefined,
    };
  },
}));

import { sweepTestChannels } from '../../src/main/services/test-channels';

it('runs one sweep at a time, and a failed sweep does not block the next', async () => {
  const all = [1, 2, 3].map(() =>
    sweepTestChannels().then(
      () => 'ok',
      (err: Error) => {
        state.active -= 1;
        return err.message;
      },
    ),
  );
  expect(await Promise.all(all)).toHaveLength(3);
  expect(state.runs).toBe(3);
  expect(state.most).toBe(1);
});

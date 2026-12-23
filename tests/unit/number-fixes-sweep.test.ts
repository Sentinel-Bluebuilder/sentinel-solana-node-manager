import { afterEach, expect, it, vi } from 'vitest';
import type { AppEvent } from '../../src/shared/types';

// The entry of a test channel sweep must name tDVPN, not base units: 0.4, never 400000 (2026-12-14).

const s = vi.hoisted(() => ({
  store: { testChannels: [{ channel: 'c1', node: 'n1' }], testChannelRefundPending: false } as Record<string, unknown>,
  events: [] as unknown[],
  commands: [] as string[],
  owner: '',
  balance: 400_000,
  closeStartedAt: 1,
  status: 1,
  mode: 0,
  offsetMs: 0,
  /** Channels whose account a direct read finds. */
  accounts: new Set<string>(),
}));
vi.mock('../../src/main/services/account-cache', () => ({
  readAccount: async (address: string) => ({ info: s.accounts.has(address) ? { lamports: 1 } : null }),
}));
vi.mock('electron', () => ({ app: { getPath: () => '/tmp/snm-test' } }));
vi.mock('../../src/main/services/logger', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('../../src/main/services/store', () => ({ readStore: async () => s.store, writeStore: async () => undefined }));
vi.mock('../../src/main/services/settings', () => ({ getSettings: async () => ({ priorityFeeMicroLamports: 0 }) }));
vi.mock('../../src/main/services/events', () => ({ addEvent: async (e: unknown) => void s.events.push(e) }));
vi.mock('../../src/main/services/solana-client', () => ({ pickRPC: async () => 'http://127.0.0.1:1' }));
vi.mock('../../src/main/services/wallet', async () => {
  const { Keypair } = await import('@solana/web3.js');
  const kp = Keypair.generate();
  s.owner = kp.publicKey.toBase58();
  return { appKeypair: async () => kp, tokenAccount: () => kp.publicKey, refreshWalletBalance: async () => undefined };
});
vi.mock('../../src/main/services/dvpnctl', async (original) => ({
  ...(await original<object>()),
  ctlConfigToml: () => '',
  programParams: async () => ({ channelCloseGraceSeconds: 60, vault: 'vault' }),
  ctl: async (_rt: unknown, cmd: string[]) => {
    s.commands.push(cmd[1]!);
    if (cmd[1] === 'search') return [{ address: 'c1', value: { owner: s.owner, node: 'n1', status: s.status, mode: s.mode, closeStartedAt: s.closeStartedAt, escrow: 500_000, redeemed: 100_000 } }];
    return cmd[1] === 'show' ? { value: { balance: s.commands.includes('close-channel') ? s.balance : 0 } } : {};
  },
}));
vi.mock('../../src/main/services/chain-read', async (original) => ({ ...(await original<object>()), chainClockOffset: async () => s.offsetMs }));
vi.mock('../../src/main/services/node-manager', () => ({
  openWalletCtl: async () => new Proxy({}, { get: (_t, key) => (key === 'then' ? undefined : async () => undefined) }),
}));
afterEach(() => {
  vi.useRealTimers();
});

it('names the tDVPN that came back', async () => {
  const { sweepTestChannels } = await import('../../src/main/services/test-channels');
  s.store.wallet = { address: s.owner };
  s.store.testChannels = [{ channel: 'c1', node: 'n1', wallet: s.owner }];
  // The sweep waits some seconds between two transactions.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const run = sweepTestChannels();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(await run).toMatchObject({ closed: ['c1'], withdrawnBase: 400_000, errors: [] });
  expect(s.commands).toContain('withdraw-user-balance');
  expect((s.events as AppEvent[]).map((e) => e.subtitle)).toEqual(['0 closing, 1 closed, 0.4 tDVPN back, 0 waiting']);
});

it('leaves an unmatched user balance and preserves the other wallet’s pending refund', async () => {
  const { sweepTestChannels } = await import('../../src/main/services/test-channels');
  s.store.wallet = { address: s.owner };
  s.store.testChannels = [{ channel: 'c1', node: 'n1', wallet: s.owner }];
  s.store.testChannelRefunds = { 'other-wallet': { c2: 1000 } };
  s.balance = 900_000;
  s.commands.length = 0;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const run = sweepTestChannels();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(await run).toMatchObject({ closed: ['c1'], withdrawnBase: 0, userBalanceBase: 900_000 });
  expect(s.commands).not.toContain('withdraw-user-balance');
  expect(s.store.testChannelRefunds).toEqual({ 'other-wallet': { c2: 1000 }, [s.owner]: { c1: 400_000 } });
});

it("waits for the close grace on the chain's clock, and keeps its end on this computer's (clock 3 h fast)", async () => {
  const { sweepTestChannels } = await import('../../src/main/services/test-channels');
  const H = 3 * 3_600_000;
  s.offsetMs = -H; // the chain is 3 h behind this computer
  const chainNow = Math.floor((Date.now() - H) / 1000);
  s.closeStartedAt = chainNow - 30; // 30 s of the 60 s grace are left on chain
  s.store.wallet = { address: s.owner };
  s.store.testChannels = [{ channel: 'c1', node: 'n1', wallet: s.owner }];
  s.commands.length = 0;
  const r = await sweepTestChannels();
  expect(s.commands).not.toContain('close-channel');
  expect(r?.pending).toHaveLength(1);
  const left = Date.parse(r!.pending[0]!.maturesAt) - Date.now();
  expect(left).toBeGreaterThan(20_000);
  expect(left).toBeLessThan(40_000);
  s.offsetMs = 0;
  s.closeStartedAt = 1;
});

it('keeps a channel the search does not show yet, when its account is still there (worker A sweep 2026-12-16)', async () => {
  // Right after a test the sweep runs at once; a search served by a server that is behind misses the new channel.
  // Dropped from the list, its escrow would never come back.
  const { sweepTestChannels } = await import('../../src/main/services/test-channels');
  s.store.wallet = { address: s.owner };
  s.store.testChannels = [
    { channel: 'c1', node: 'n1', wallet: s.owner },
    { channel: 'fresh', node: 'n1', wallet: s.owner },
    { channel: 'closed-long-ago', node: 'n1', wallet: s.owner },
  ];
  s.store.testChannelRefunds = {};
  s.balance = 400_000;
  s.accounts = new Set(['fresh']);
  s.commands.length = 0;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const run = sweepTestChannels();
  await vi.advanceTimersByTimeAsync(60_000);
  await run;
  const left = (s.store.testChannels as Array<{ channel: string }>).map((c) => c.channel);
  expect(left).toContain('fresh');
  expect(left).not.toContain('closed-long-ago');
});

it('closes an open stream (per-hour) test channel at once; start-close would be refused (chaos30 51137128221)', async () => {
  const { sweepTestChannels } = await import('../../src/main/services/test-channels');
  s.store.wallet = { address: s.owner };
  s.store.testChannels = [{ channel: 'c1', node: 'n1', wallet: s.owner }];
  s.store.testChannelRefunds = {};
  s.status = 0;
  s.mode = 1;
  s.closeStartedAt = 0;
  s.balance = 400_000;
  s.commands.length = 0;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const run = sweepTestChannels();
  await vi.advanceTimersByTimeAsync(60_000);
  const r = await run;
  expect(s.commands).not.toContain('start-close-channel');
  expect(s.commands).toContain('close-channel');
  expect(r).toMatchObject({ closed: ['c1'], pending: [], errors: [] });
  s.status = 1;
  s.mode = 0;
  s.closeStartedAt = 1;
});

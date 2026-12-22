import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { Keypair, PublicKey } from '@solana/web3.js';
import { PROGRAM_ID } from '../../src/main/services/chain';
import type { LeaseAccount, PlanAccount } from '../../src/main/services/chain-read';
import type { DeployedNode } from '../../src/shared/types';

/** A lease's funds run out at a chain time: this computer's clock being hours off must not change its state (round 3, S1). */

const key = (): string => Keypair.generate().publicKey.toBase58();
const [PROVIDER, PLAN_A, PLAN_B, LEASE, LEASE_2, NODE_1, NODE_2] = Array.from({ length: 7 }, key);
const OWNER = generateKeyPairSync('ed25519');
const address = (k: KeyObject): string => new PublicKey(k.export({ format: 'der', type: 'spki' }).subarray(-32)).toBase58();
const wallet = { address: address(OWNER.publicKey) };

const nodes = [
  { id: '11111111-1111-4111-8111-111111111111', moniker: 'paris-1', name: 'paris-1', nodePda: NODE_1, registeredOnChain: true, status: 'online', target: 'remote', leaseHourlyPriceDVPN: 0.05 },
  { id: '22222222-2222-4222-8222-222222222222', moniker: 'home', name: 'home', nodePda: NODE_2, registeredOnChain: true, status: 'online', target: 'local', leaseHourlyPriceDVPN: 1 },
] as unknown as DeployedNode[];

const chain = {
  down: false,
  plansDown: false,
  scans: 0,
  leases: [] as LeaseAccount[],
  plans: [] as PlanAccount[],
  subscribers: new Map<string, number>(),
  price: 50_000,
  links: new Map<string, string[]>() as Map<string, string[]> | Error,
};
vi.mock('electron', () => ({ app: { getPath: () => process.env['SENTINEL_TEST_USERDATA']! } }));
vi.mock('../../src/main/services/store', () => ({ readStore: async () => ({
  nodes, events: [], wallet,
  nodeWallets: Object.fromEntries(nodes.map((node) => [node.id, address(OWNER.publicKey)])),
}) }));
vi.mock('../../src/main/services/chain-read', async (original) => ({
  ...(await original<typeof import('../../src/main/services/chain-read')>()),
  readProgramParams: async () => ({ feeBps: 200 }),
  readLeases: async () => {
    if (chain.down) throw new Error('429');
    chain.scans++;
    return chain.leases;
  },
  readLease: async (a: string) => {
    if (chain.down) throw new Error('429');
    return chain.leases.find((l) => l.address === a);
  },
  readPlans: async () => {
    if (chain.plansDown) throw new Error('429');
    return chain.plans;
  },
  readSubscribers: async () => chain.subscribers,
  readNodeAccount: async () => ({ node: { prices: { leasePerHour: chain.price } } }),
  readProvider: async (a: string) => ({ address: a, owner: address(OWNER.publicKey), uri: 'https://203.0.113.1:7780' }),
}));
vi.mock('../../src/main/services/provider-api', async (original) => ({
  ...(await original<typeof import('../../src/main/services/provider-api')>()),
  askPlanNodes: async () => {
    if (chain.links instanceof Error) throw chain.links;
    return chain.links;
  },
}));

const seconds = (): number => Math.floor(Date.now() / 1000);
const lease = (over: Partial<LeaseAccount> = {}): LeaseAccount => ({
  address: LEASE, provider: PROVIDER, node: NODE_1, mode: 0, ratePerHour: 0, escrow: 1_200_000, redeemed: 0, openedAt: seconds() - 60, closing: false, ...over,
});
const plan = (a: string): PlanAccount => ({ address: a, provider: PROVIDER, price: 5_000_000, durationSeconds: 2_592_000, dataCapGb: 0, status: 1 });

let tmp: string;
beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'sentinel-subs-'));
  process.env['SENTINEL_TEST_USERDATA'] = tmp;
  Object.assign(chain, { down: false, plansDown: false, scans: 0, leases: [], plans: [], subscribers: new Map(), price: 50_000, links: new Map() });
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.resetModules();
});
afterEach(async () => {
  vi.useRealTimers();
  (await import('../../src/main/services/metrics')).closeMetrics();
  await fs.rm(tmp, { recursive: true, force: true });
});
/** One look after a refresh click. The next one is 31 s later: a click sooner does not scan the program again. */
const read = async () => {
  const view = await (await import('../../src/main/services/subscriptions')).readSubscriptions(true);
  vi.setSystemTime(Date.now() + 31_000);
  return view;
};

const HOUR = 3_600_000;

describe('a lease judged against a clock that is off', () => {
  // The chain's "now" is 3 h behind this computer's: the computer's clock is 3 h fast.
  const fast = async (noteOffset: boolean) => {
    const chainSec = Math.floor((Date.now() - 3 * HOUR) / 1000);
    // 0.05 tDVPN an hour and 0.1 in escrow: funded for 2 h from its opening, a minute ago by the chain's clock.
    chain.leases = [lease({ openedAt: chainSec - 60, escrow: 100_000 })];
    if (noteOffset) (await import('../../src/main/services/clock-offset')).noteChainClockOffset(-3 * HOUR);
    return (await read()).providers[0].leases[0];
  };

  it('a lease with 2 h of funds left still pays on a computer 3 h fast', async () => {
    const row = await fast(true);
    expect(row.state).toBe('paying');
    // Its end, on this computer's clock: 2 h from now, less the minute since it opened.
    expect(Math.abs(row.fundedUntil! - (Date.now() - 31_000 + 2 * HOUR - 60_000))).toBeLessThan(2_000);
  });

  it('control: without the chain clock the same lease reads unfunded', async () => {
    expect((await fast(false)).state).toBe('unfunded');
  });

  it('a lease whose funds ran out by the chain\'s clock is unfunded even on a computer 3 h slow', async () => {
    const chainSec = Math.floor((Date.now() + 3 * HOUR) / 1000);
    chain.leases = [lease({ openedAt: chainSec - 3 * 3600, escrow: 100_000 })];
    (await import('../../src/main/services/clock-offset')).noteChainClockOffset(3 * HOUR);
    expect((await read()).providers[0].leases[0].state).toBe('unfunded');
  });
});

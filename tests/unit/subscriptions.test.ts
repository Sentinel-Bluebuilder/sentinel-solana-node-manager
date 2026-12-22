import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { Keypair, PublicKey } from '@solana/web3.js';
import { PROGRAM_ID } from '../../src/main/services/chain';
import type { LeaseAccount, PlanAccount } from '../../src/main/services/chain-read';
import type { DeployedNode } from '../../src/shared/types';

/** Plans, leases and the income they mean; and a provider's server that lies, breaks or is down. */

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

describe('subscription income', () => {
  it('lists every node as free to lease when no provider pays', async () => {
    const v = await read();
    expect(v).toMatchObject({ providers: [], next30Days: 0, funded: 0, paying: 0, stale: false, reading: false });
    expect(v.unleased.map((n) => [n.moniker, n.address, n.perHour])).toEqual([['paris-1', NODE_1, 0.05], ['home', NODE_2, 1]]);
  });

  it('counts a node in two plans once, and no subscriber as income', async () => {
    chain.leases = [lease()];
    chain.plans = [plan(PLAN_A), plan(PLAN_B)];
    chain.links = new Map([[PLAN_A, [NODE_1]], [PLAN_B, [NODE_1]]]);
    const before = await read();
    expect(before.providers[0].plans).toHaveLength(2);
    // 0.05 per hour, 720 hours, less 2%.
    expect(before.next30Days).toBeCloseTo(35.28, 9);
    expect(before.providers[0].leases[0]).toMatchObject({ perHour: 0.05, state: 'paying' });
    expect(before.funded).toBeCloseTo(1.176, 9);
    expect(before.unleased.map((n) => n.moniker)).toEqual(['home']);
    chain.subscribers = new Map([[PLAN_A, 500]]);
    const after = await read();
    expect(after.providers[0].plans[0].subscribers).toBe(500);
    expect(after.next30Days).toBe(before.next30Days);
  });

  it('keeps the rate of a lease after the node changes its price', async () => {
    chain.leases = [lease()];
    await read();
    chain.price = 900_000;
    expect((await read()).providers[0].leases[0].perHour).toBe(0.05);
    chain.leases = [lease(), lease({ address: LEASE_2, node: NODE_2 })];
    const rows = (await read()).providers[0].leases;
    expect(rows.find((l) => l.address === LEASE_2)?.perHour).toBe(0.9);
  });

  it('expects nothing from a lease that closes, ran out of money, or has a node that is down', async () => {
    chain.leases = [lease({ closing: true })];
    // What is left in it goes back to the provider, so it is no income either.
    expect(await read()).toMatchObject({ funded: 0, providers: [{ leases: [{ state: 'closing', next30Days: 0, funded: 0, fundedUntil: undefined }] }] });
    chain.leases = [lease({ address: LEASE_2, escrow: 50_000, openedAt: seconds() - 7200 })];
    expect(await read()).toMatchObject({ next30Days: 0, paying: 0, providers: [{ leases: [{ state: 'unfunded' }] }] });
    (nodes[0] as { status: string }).status = 'offline';
    chain.leases = [lease()];
    expect((await read()).providers[0].leases[0]).toMatchObject({ state: 'node-stopped', next30Days: 0 });
    (nodes[0] as { status: string }).status = 'error';
    expect((await read()).providers[0].leases[0]).toMatchObject({ state: 'node-down', next30Days: 0 });
    (nodes[0] as { removalStage?: string }).removalStage = 'stop';
    expect((await read()).providers[0].leases[0]).toMatchObject({ state: 'node-removing', next30Days: 0 });
    delete (nodes[0] as { removalStage?: string }).removalStage;
    (nodes[0] as { status: string }).status = 'online';
  });

  it('keeps the income and the plans last seen when the provider or the chain cannot be asked', async () => {
    chain.leases = [lease()];
    chain.plans = [plan(PLAN_A)];
    chain.links = new Map([[PLAN_A, [NODE_1]]]);
    await read();
    await new Promise((r) => setTimeout(r, 5));
    chain.links = new Error('down');
    let v = await read();
    expect(v.providers[0]).toMatchObject({ answered: false, plans: [{ nodeIds: [nodes[0].id], current: false }] });
    expect(v.next30Days).toBeCloseTo(35.28, 9);
    chain.down = true;
    v = await read();
    expect(v.stale).toBe(true);
    expect(v.next30Days).toBeCloseTo(35.28, 9);
  });

  it('never shows the amount before the fee, not even when the first reading stops halfway', async () => {
    chain.leases = [lease()];
    chain.plansDown = true;
    const v = await read();
    expect(v.stale).toBe(true);
    expect(v.next30Days).toBeCloseTo(35.28, 9);
    expect(v.funded).toBeCloseTo(1.176, 9);
  });

  it('preserves gross funding and explicitly identifies an archive without the program fee', async () => {
    chain.leases = [lease()];
    const initial = await read();
    expect(initial.feeBps).toBe(200);
    const { earningsDb, withEarningsScope } = await import('../../src/main/services/earnings');
    const { subscriptionsView } = await import('../../src/main/services/subscriptions');
    earningsDb()!.prepare("DELETE FROM earn_meta WHERE key = 'sub_fee_bps'").run();
    const old = await withEarningsScope(() => subscriptionsView(nodes));
    expect(old.feeBps).toBeUndefined();
    expect(old.funded).toBeCloseTo(1.2, 9);
    expect(old.next30Days).toBeCloseTo(36, 9);
  });

  it('reads the leases on record between two scans, and scans again when the node names a new one', async () => {
    const subs = await import('../../src/main/services/subscriptions');
    chain.leases = [lease()];
    await subs.readSubscriptions();
    vi.setSystemTime(Date.now() + 61_000);
    chain.leases = [lease({ escrow: 2_400_000 }), lease({ address: LEASE_2, node: NODE_2 })];
    const v = await subs.readSubscriptions();
    expect(chain.scans).toBe(1);
    expect(v.providers[0].leases).toHaveLength(1);
    expect(v.funded).toBeCloseTo(2.352, 2);
    subs.noticeLeases([{ kind: 'lease', address: LEASE }]);
    expect(chain.scans).toBe(1);
    subs.noticeLeases([{ kind: 'lease', address: LEASE_2 }]);
    expect((await subs.readSubscriptions()).providers[0].leases).toHaveLength(2);
    expect(chain.scans).toBe(2);
  });

  it('waits longer after every failed reading', async () => {
    const subs = await import('../../src/main/services/subscriptions');
    chain.down = true;
    await subs.readSubscriptions();
    chain.down = false;
    await subs.readSubscriptions();
    expect(chain.scans).toBe(0);
    vi.setSystemTime(Date.now() + 61_000);
    expect((await subs.readSubscriptions()).stale).toBe(false);
    expect(chain.scans).toBe(1);
  });

  it('keeps an ended lease only if it paid', async () => {
    chain.leases = [lease()];
    await read();
    chain.leases = [];
    expect((await read()).providers).toEqual([]);
    const { earningsDb } = await import('../../src/main/services/earnings');
    const db = earningsDb()!;
    db.prepare("INSERT INTO earn_payments VALUES (?, 's', 0, ?, 'subscription', ?, 100000, 2000, 98000, 100000)").run(nodes[0].id, Date.now(), LEASE);
    db.prepare("INSERT INTO earn_nodes (node_id, country, first_ts) VALUES (?, 'FR', ?) ON CONFLICT(node_id) DO UPDATE SET country = excluded.country").run(nodes[0].id, Date.now());
    const v = await read();
    expect(v.providers[0].leases[0]).toMatchObject({ state: 'ended', country: 'FR', earned: 0.098, next30Days: 0, funded: 0 });
    expect(v.unleased).toHaveLength(2);
  });
});

describe("a provider's own server", () => {
  const provider = { address: PROVIDER, owner: address(OWNER.publicKey), uri: 'https://203.0.113.1:7780' };
  const PIN = 'ab'.repeat(32);
  const at = seconds();
  const signed = (over: Record<string, unknown> = {}, by = OWNER): string => {
    const payload = JSON.stringify({
      version: 1, provider: PROVIDER, owner: provider.owner, operator: address(by.publicKey), program_id: PROGRAM_ID, issued_at: at - 10, expires_at: at + 600,
      api: { addrs: [], tls_sha256: PIN }, plans: [PLAN_A], nodes: [], ...over,
    });
    const domain = createHash('sha256').update('sentinel-dvpn/provider-metadata/v1').digest();
    const signature = sign(null, Buffer.concat([domain, createHash('sha256').update(payload).digest()]), by.privateKey).toString('base64');
    return `{"payload":${payload},"signature":"${signature}","signer":"${address(by.publicKey)}"}`;
  };
  const api = () => vi.importActual<typeof import('../../src/main/services/provider-api')>('../../src/main/services/provider-api');
  const ask = async (metadata: string, list = `{"nodes":[{"node":"${NODE_1}","live":true},{"node":7},null]}`, fingerprint = PIN) =>
    (await api()).askPlanNodes(provider, [PLAN_A], Date.now(), async (url) => ({ body: url.pathname === '/v1/metadata' ? metadata : list, fingerprint }));

  it('reads the nodes of its plans', async () => {
    expect([...(await ask(signed()))]).toEqual([[PLAN_A, [NODE_1]]]);
  });

  it('believes a real answer of the deployed daemon', async () => {
    // From a provider on devnet, 2026-12-13: proves the signed bytes and the domain, which the tests above only repeat.
    const { checkMetadata } = await api();
    const body = '{"payload":{"api":{"tls_sha256":"7decfbe8f82b163509b16cd8b6c79d97692f375733c350e06bcde3bc940303f2","urls":["https://34.123.110.79:28050"]},"expires_at":1797174958,"issued_at":1797171358,"nodes":[],"operator":"FPV1xreGQLMraTB9Bg6RLaojxAaKL9ufpe61DQp6n1JD","owner":"FPV1xreGQLMraTB9Bg6RLaojxAaKL9ufpe61DQp6n1JD","plans":[],"program_id":"J52dyXW3a6mkatvrQct3fo6dA9vqUtcsdBt5gGqrTBXs","provider":"AvgbyeBMw2hZ7VLyUgMaGCy4Xan7mmwDGmfactH64YrG","sdk_version":"v3.0.0-rc.1","version":1},"signature":"FQuQUlNAn7EUqiuMdQ6cR2OeUhdoXimQ9XQwBtOgQDQkssPHI+Qq06Ss+l7p3cepO9B3KV0ddgFe83HylNMpBg==","signer":"FPV1xreGQLMraTB9Bg6RLaojxAaKL9ufpe61DQp6n1JD"}';
    const real = { address: 'AvgbyeBMw2hZ7VLyUgMaGCy4Xan7mmwDGmfactH64YrG', owner: 'FPV1xreGQLMraTB9Bg6RLaojxAaKL9ufpe61DQp6n1JD', uri: '' };
    await expect(checkMetadata(body, real, 1_797_171_400_000)).resolves.toMatchObject({ owner: real.owner });
    await expect(checkMetadata(body, real, 1_797_175_000_000)).rejects.toThrow(/out of date/);
  });

  it('is not believed with a wrong signature, name, date or certificate', async () => {
    await expect(ask(signed().replace(PLAN_A, PLAN_B))).rejects.toThrow(/signature/);
    await expect(ask(signed({ provider: PLAN_B }))).rejects.toThrow(/another provider/);
    await expect(ask(signed({ expires_at: at - 1 }))).rejects.toThrow(/out of date/);
    await expect(ask(signed(), undefined, 'cd'.repeat(32))).rejects.toThrow(/certificate/);
    await expect(ask('<html>')).rejects.toThrow();
  });

  it('is believed through an operator key only when the owner allowed it', async () => {
    const { checkMetadata } = await api();
    const body = signed({}, generateKeyPairSync('ed25519'));
    await expect(checkMetadata(body, provider, Date.now(), async () => false)).rejects.toThrow(/did not allow/);
    await expect(checkMetadata(body, provider, Date.now(), async () => true)).resolves.toMatchObject({ provider: PROVIDER });
  });

  it('cannot point the app at a private address', async () => {
    const { isPublicAddress, askPlanNodes } = await api();
    for (const ip of ['127.0.0.1', '10.0.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '::1', 'fe80::1', 'fd00::1', '::ffff:10.0.0.1', '2002:a00:1::']) expect(isPublicAddress(ip), ip).toBe(false);
    for (const ip of ['34.61.158.153', '2606:4700::1111']) expect(isPublicAddress(ip), ip).toBe(true);
    for (const uri of ['https://127.0.0.1', 'https://[::1]', 'http://34.61.158.153', 'https://localhost:9']) await expect(askPlanNodes({ ...provider, uri }, [PLAN_A])).rejects.toThrow(/public/);
  });
});

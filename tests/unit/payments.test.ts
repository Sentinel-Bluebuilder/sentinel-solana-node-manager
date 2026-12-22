import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { PublicKey } from '@solana/web3.js';
import { PROGRAM_ID } from '../../src/main/services/chain';
import { leaseRate, sortSlots } from '../../src/shared/payments';
import { SLOT_MS, slotOf } from '../../src/shared/earned';

/**
 * Payments by type: the events are real ones from devnet (channel: tx 4VKNJe3z…, lease: tx ubHpnfaK…).
 * Whatever is known or missing, P2P + subscriptions + not sorted yet is the ledger's total, to the base unit.
 */

const CHANNEL_EVENT = 'EOL3qobh8708EBbc7E/dXxUy03xnwkTeirsevDOEEcL4LLLgMsI+1MZy3ZrBByMa5VnIivIU5ZblED9OGrrlDeHrODsovFxF8awSAAAAAACeXwAAAAAAAPGsEgAAAAAAHWSOAAAAAACeXwAAAAAAAA==';
const LEASE_EVENT = 'lbwcKc2kkIFN/rdwaZUdHlSEBg9aSXHF7KIE6Dsh/ep2sW8qwncm5sZV8bsB3T/t/J5XkwxSmt+9lwom9dWXKf6AEwL/LoobMF/CAwAAAABYPxMAAAAAADBfwgMAAAAAxTkXqwgAAAD67R0AAAAAAA==';
const keyOf = (event: string, at: number): string => new PublicKey(Buffer.from(event, 'base64').subarray(at, at + 32)).toBase58();
const NODE = keyOf(CHANNEL_EVENT, 40);

/** A copy of a real event with another amount, paid to the node of these tests. */
function event(real: string, paid: number, fee: number, address = NODE): string {
  const b = Buffer.from(real, 'base64');
  new PublicKey(address).toBuffer().copy(b, 40);
  b.writeBigUInt64LE(BigInt(paid), 72);
  b.writeBigUInt64LE(BigInt(fee), 80);
  return b.toString('base64');
}
const logs = (...events: string[]): string[] => [`Program ${PROGRAM_ID} invoke [1]`, ...events.map((e) => `Program data: ${e}`), `Program ${PROGRAM_ID} success`];

let tmp: string;
const store = { nodes: [] as unknown[], events: [] as Array<{ kind: string; relatedNodeId: string; txHash: string }>, retiredNodeOwners: {} as Record<string, string> };
const chain = { signatures: [] as string[], logs: new Map<string, { logs: string[]; at: number }>(), reads: 0 };
vi.mock('electron', () => ({ app: { getPath: () => process.env['SENTINEL_TEST_USERDATA']! } }));
vi.mock('../../src/main/services/store', () => ({ readStore: async () => store }));
vi.mock('../../src/main/services/chain-read', async (original) => ({
  ...(await original<typeof import('../../src/main/services/chain-read')>()),
  readProgramParams: async () => ({ feeBps: 200 }),
  readSignatures: async (_a: string, until?: string) => chain.signatures.slice(until ? chain.signatures.indexOf(until) + 1 : 0),
  readTransactionLogs: async (s: string) => {
    chain.reads++;
    return chain.logs.get(s) ?? null;
  },
}));

const NOW = new Date(2026, 11, 13, 15, 20).getTime();
const node = { id: '11111111-1111-4111-8111-111111111111', moniker: 'paris-1', name: 'paris-1', country: 'fr', target: 'remote' as const, host: '203.0.113.10', nodePda: NODE };

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'sentinel-payments-'));
  process.env['SENTINEL_TEST_USERDATA'] = tmp;
  Object.assign(chain, { signatures: [], logs: new Map(), reads: 0 });
  store.events = [];
  store.retiredNodeOwners = {};
  vi.resetModules();
});
afterEach(async () => {
  (await import('../../src/main/services/metrics')).closeMetrics();
  await fs.rm(tmp, { recursive: true, force: true });
});
const load = async () => ({
  e: await import('../../src/main/services/earnings'),
  p: await import('../../src/main/services/payments'),
  c: await import('../../src/main/services/chain-read'),
});
const add = (signature: string, at: number, ...events: string[]): void => {
  chain.signatures.push(signature);
  chain.logs.set(signature, { logs: logs(...events), at });
};

describe('payment events', () => {
  it('reads real devnet events', async () => {
    const { c } = await load();
    const p2p = c.decodePaymentLogs(NODE, 'sig', NOW, logs(CHANNEL_EVENT));
    expect(p2p.payments).toMatchObject([{ type: 'p2p', paid: 1_223_921, fee: 24_478, net: 1_199_443, cumulative: 1_223_921, position: keyOf(CHANNEL_EVENT, 8) }]);
    const lease = c.decodePaymentLogs(keyOf(LEASE_EVENT, 40), 'sig', NOW, logs(LEASE_EVENT));
    expect(lease.payments).toMatchObject([{ type: 'subscription', paid: 63_070_000, fee: 1_261_400, net: 61_808_600 }]);
  });

  it('leaves out other nodes and lines another program printed', async () => {
    const { c } = await load();
    expect(c.decodePaymentLogs(keyOf(LEASE_EVENT, 40), 's', NOW, logs(CHANNEL_EVENT)).payments).toEqual([]);
    const other = 'Fake1111111111111111111111111111111111111';
    const fake = [`Program ${other} invoke [1]`, `Program data: ${CHANNEL_EVENT}`, `Program ${other} success`];
    expect(c.decodePaymentLogs(NODE, 's', NOW, fake).payments).toEqual([]);
    // Printed by a program the dvpn program calls.
    const inner = [`Program ${PROGRAM_ID} invoke [1]`, ...fake.map((l) => l.replace('[1]', '[2]')), `Program ${PROGRAM_ID} success`];
    expect(c.decodePaymentLogs(NODE, 's', NOW, inner).payments).toEqual([]);
  });

  it('refuses an event of another length', async () => {
    const { c } = await load();
    const long = Buffer.concat([Buffer.from(CHANNEL_EVENT, 'base64'), Buffer.alloc(8)]).toString('base64');
    expect(() => c.decodePaymentLogs(NODE, 's', NOW, logs(long))).toThrow(/layout/);
  });
});

describe('payments of a node', () => {
  it('splits net P2P earnings by recorded terms and leaves ambiguous vouchers unmatched', async () => {
    const { e, p } = await load();
    const { recordUsage } = await import('../../src/main/services/usage');
    const channel = keyOf(CHANNEL_EVENT, 8);
    const stream = Buffer.from(event(CHANNEL_EVENT, 100_000, 2_000), 'base64');
    createHash('sha256').update('event:ChannelStreamRedeemed').digest().copy(stream, 0, 0, 8);
    stream.fill(2, 8, 40);
    e.recordReading(node, NOW - SLOT_MS, 0);
    add('both', NOW, event(CHANNEL_EVENT, 200_000, 4_000), stream.toString('base64'));
    e.recordReading(node, NOW, 294_000);
    p.checkPayments(node);
    await p.scanPayments(node.id);
    const row = () => e.earningsByNode('24h', NOW + 1)[0];
    expect(row()).toMatchObject({ p2p: 0.294, directBilling: { gb: 0, hour: 0.098 } });
    const start = Math.floor(NOW / 1000) - 60;
    const session = { id: 'data', channel, paidBy: 'gb' as const, startedAt: start, updatedAt: start + 5,
      closed: true, rx: 50, tx: 100, seconds: 5, protocol: 'wireguard' };
    expect(recordUsage(node.id, NOW + 1, [session])).toBe(true);
    expect(row().directBilling).toEqual({ gb: 0.196, hour: 0.098 });
    expect(recordUsage(node.id, NOW + 2, [{ ...session, id: 'time', paidBy: 'hour' }])).toBe(true);
    expect(row()).toMatchObject({ p2p: 0.294, directBilling: { gb: 0, hour: 0.098 } });
  });

  it('splits the ledger by type, in every range and split, and counts a transaction once', async () => {
    const { e, p } = await load();
    e.recordReading(node, NOW - 3 * SLOT_MS, 0);
    add('a', NOW - 2 * SLOT_MS, event(CHANNEL_EVENT, 1_000_000, 20_000));
    e.recordReading(node, NOW - 2 * SLOT_MS + 1000, 980_000);
    // Both types in one quarter hour, and in one transaction.
    add('b', NOW - 1000, event(LEASE_EVENT, 500_000, 10_000), event(CHANNEL_EVENT, 100_000, 2_000));
    e.recordReading(node, NOW, 980_000 + 490_000 + 98_000);
    p.checkPayments(node);
    await p.scanPayments(node.id);
    const { reads } = chain;
    await p.scanPayments(node.id);
    expect(chain.reads).toBe(reads);
    for (const range of ['24h', '7d', '30d', '90d', 'all'] as const) {
      const s = e.earningsSummary({ range, split: 'payment' }, NOW + 1);
      expect(s.byType).toEqual({ p2p: 1.078, subscription: 0.49, unsorted: 0 });
      expect(s.receipts).toEqual({ count: 3, nodes: 1, paid: 1.6, fee: 0.032, net: 1.568, gaps: { inPeriod: 0, undated: 0 } });
      expect(s.keys).toEqual(['p2p', 'subscription']);
      const bars = s.keys.map((_, i) => s.bars.reduce((sum, b) => sum + b.values[i], 0));
      expect(bars[0]).toBeCloseTo(1.078, 9);
      expect(bars[1]).toBeCloseTo(0.49, 9);
      expect(e.earningsSummary({ range, payment: 'p2p', split: 'hosting' }, NOW + 1).earned).toBe(1.078);
      expect(e.earningsByNode(range, NOW + 1)[0]).toMatchObject({ earned: 1.568, p2p: 1.078, subscription: 0.49 });
    }
    expect(p.paymentList({ range: '24h', type: 'p2p' }, NOW + 1).rows.map((r) => [r.signature, r.net])).toEqual([['b', 0.098], ['a', 0.98]]);
    expect(p.paymentList({ range: '24h', type: 'subscription' }, NOW + 1, 0)).toMatchObject({ rows: [], leaseTotals: [{ nodeId: node.id, net: 0.49 }] });
    expect(p.paymentList({ range: '24h', type: 'subscription' }, NOW + 1)).toMatchObject({ total: 1, rows: [{ country: 'FR', paid: 0.5, fee: 0.01, net: 0.49 }] });
  });

  it('finds a node and its payments beyond the first five thousand records',async()=>{
    const {e,p}=await load();
    e.recordReading(node,NOW,0);
    const db=e.earningsDb()!;
    const put=db.prepare("INSERT INTO earn_payments(node_id,signature,idx,ts,type,position,paid,fee,net,cumulative) VALUES(?,?,0,?,'p2p','position',100,2,98,100)");
    db.transaction(()=>{
      for(let i=0;i<5001;i++) put.run(node.id,'sig'+i,NOW+i);
      put.run('archived','oldest-payment',NOW-1);
    })();
    const query={range:'all',type:'p2p'} as const;
    const answer=p.paymentList(query,NOW+6000);
    expect(answer.end).toBe(NOW+6000);
    expect(answer.total).toBe(5002);
    expect(answer.rows).toHaveLength(5000);
    expect(answer.nodes?.map(n=>n.nodeId)).toContain('archived');
    expect(p.paymentList({...query,offset:5000,limit:10},NOW+6000).rows.map(r=>r.signature)).toEqual(['sig0','oldest-payment']);
    expect(p.paymentList({...query,search:'OLDEST',nodeId:'archived'},NOW+6000)).toMatchObject({total:1,rows:[{signature:'oldest-payment'}]});
    put.run(node.id, 'arrived-after-page-one', NOW + 6001);
    expect(p.paymentList({ ...query, limit: 1 }, answer.end)).toMatchObject({ total: 5002, rows: [{ signature: 'sig5000' }] });
    expect(p.paymentList({ ...query, limit: 1 }, NOW + 6001)).toMatchObject({ total: 5002 });
    expect(p.paymentList({ ...query, limit: 1 }, NOW + 6002)).toMatchObject({ total: 5003, rows: [{ signature: 'arrived-after-page-one' }] });
  });

  it('reconciles all-time receipts at node level, even when two differences cancel across the fleet', async () => {
    const { e } = await load();
    const b = { ...node, id: '22222222-2222-4222-8222-222222222222' };
    e.recordReading(node, NOW - 4 * 86_400_000, 0);
    e.recordReading(b, NOW - SLOT_MS, 0);
    e.recordReading(node, NOW, 1_000_000);
    e.recordReading(b, NOW, 2_000_000);
    const put = e.earningsDb()!.prepare(`INSERT INTO earn_payments
      (node_id, signature, idx, ts, type, position, paid, fee, net, cumulative)
      VALUES (?, ?, 0, ?, 'p2p', 'position', ?, 0, ?, ?)`);
    put.run(node.id, 'receipt-a', NOW, 2_000_000, 2_000_000, 2_000_000);
    put.run(b.id, 'receipt-b', NOW, 1_000_000, 1_000_000, 1_000_000);
    expect(e.earningsSummary({ range: 'all' }, NOW + 1)).toMatchObject({
      earned: 3, receipts: { net: 3 }, receiptReconciliation: { matchedNodes: 0, nodes: 2 },
    });
    expect(e.earningsSummary({ range: 'all', nodeId: b.id }, NOW + 1).receiptReconciliation)
      .toEqual({ matchedNodes: 0, nodes: 1 });
    expect(e.earningsSummary({ range: '30d' }, NOW + 1).receiptReconciliation).toBeUndefined();
  });

  it('says what it cannot explain, and sorts it when the payment is found', async () => {
    const { e, p } = await load();
    e.recordReading(node, NOW - SLOT_MS, 0);
    e.recordReading(node, NOW, 980_000);
    p.checkPayments(node);
    await p.scanPayments(node.id);
    expect(e.earningsSummary({ range: '24h', split: 'payment' }, NOW + 1)).toMatchObject({ earned: 0.98, byType: { p2p: 0, subscription: 0, unsorted: 0.98 }, keys: ['p2p', 'subscription', 'unsorted'] });
    add('late', NOW - 500, event(LEASE_EVENT, 1_000_000, 20_000));
    await p.scanPayments(node.id);
    expect(e.earningsSummary({ range: '24h' }, NOW + 1).byType).toEqual({ p2p: 0, subscription: 0.98, unsorted: 0 });
  });

  it('starts again with a transaction the RPC lists and does not serve yet', async () => {
    const { e, p } = await load();
    e.recordReading(node, NOW - SLOT_MS, 0);
    e.recordReading(node, NOW, 980_000);
    chain.signatures.push('soon');
    p.checkPayments(node);
    await p.scanPayments(node.id);
    expect(e.unsortedEarned(node.id)).toBe(980_000);
    expect(e.earningsSummary({ range: '24h', nodeId: node.id }, NOW + 1).receipts?.gaps).toEqual({ inPeriod: 0, undated: 1 });
    chain.logs.set('soon', { logs: logs(event(CHANNEL_EVENT, 1_000_000, 20_000)), at: NOW - 10 });
    await p.scanPayments(node.id);
    expect(e.unsortedEarned(node.id)).toBe(0);
    expect(e.earningsSummary({ range: '24h', nodeId: node.id }, NOW + 1).receipts?.gaps).toEqual({ inPeriod: 0, undated: 0 });
  });

  it('recovers a skipped older receipt without moving the scan checkpoint backward', async () => {
    const { e, p } = await load();
    e.recordReading(node, NOW - SLOT_MS, 0);
    e.recordReading(node, NOW, 980_000);
    chain.signatures.push('missing-history');
    for (const suffix of ['one', 'two', 'three']) add(suffix, NOW - 5);
    p.checkPayments(node);
    const checkpoint = e.earningsDb()!.prepare('SELECT last_signature AS signature FROM earn_scan WHERE node_id = ?');
    await vi.waitFor(() => expect(checkpoint.get(node.id)).toEqual({ signature: 'three' }));
    expect(e.unsortedEarned(node.id)).toBe(980_000);

    chain.logs.set('missing-history', { logs: logs(event(CHANNEL_EVENT, 1_000_000, 20_000)), at: NOW - 10 });
    await p.scanPayments(node.id);
    const summary = e.earningsSummary({ range: '24h', nodeId: node.id }, NOW + 1);
    expect(summary.receipts).toMatchObject({ count: 1, net: 0.98, gaps: { inPeriod: 0, undated: 0 } });
    expect(e.unsortedEarned(node.id)).toBe(0);
    expect(checkpoint.get(node.id)).toEqual({ signature: 'three' });
  });

  it('recovers a legacy archive only through its verified close, even when another node is paid in the same transaction', async () => {
    const { e, p } = await load();
    e.recordReading(node, NOW - SLOT_MS, 0);
    e.recordReading(node, NOW, 980_000);
    const owner = new PublicKey(NODE);
    const seed = Buffer.alloc(32, 4);
    const [account] = PublicKey.findProgramAddressSync([Buffer.from('node'), owner.toBuffer(), seed], new PublicKey(PROGRAM_ID));
    const closeEvent = Buffer.alloc(168);
    createHash('sha256').update('event:NodeClosed').digest().copy(closeEvent, 0, 0, 8);
    account.toBuffer().copy(closeEvent, 8);
    seed.copy(closeEvent, 40);
    owner.toBuffer().copy(closeEvent, 72);
    add('old', NOW - 500, event(CHANNEL_EVENT, 1_000_000, 20_000, account.toBase58()), event(CHANNEL_EVENT, 2_000_000, 40_000));
    store.retiredNodeOwners = { [node.id]: owner.toBase58() };
    await p.resumePayments();
    await p.scanPayments(node.id);
    expect(e.unsortedEarned(node.id)).toBe(980_000);

    store.events = [{ kind: 'node-closed', relatedNodeId: node.id, txHash: 'closed' }];
    chain.logs.set('closed', { logs: [...logs(closeEvent.toString('base64')), 'Log truncated'], at: NOW - 100 });
    await p.scanPayments(node.id);
    expect(e.unsortedEarned(node.id)).toBe(980_000);

    add('closed', NOW - 100, closeEvent.toString('base64'));
    await p.scanPayments(node.id);
    expect(e.unsortedEarned(node.id)).toBe(0);
    expect(p.paymentList({ range: 'all', type: 'p2p' }, NOW + 1)).toMatchObject({
      total: 1, rows: [{ signature: 'old', net: 0.98 }],
    });
    expect(e.earningsDb()!.prepare('SELECT address FROM earn_scan WHERE node_id = ?').get(node.id))
      .toEqual({ address: account.toBase58() });
  });

  it('refuses a type it does not know', async () => {
    const { e, p } = await load();
    expect(() => p.paymentsQuery({ type: 'x', range: '24h' })).toThrow(/payment type/);
    expect(() => e.earningsQuery({ range: '24h', payment: "p2p' OR 1" })).toThrow(/payment type/);
  });
});

describe('sorting', () => {
  it('never gives the types more than was earned', () => {
    let seed = 7;
    const random = (n: number): number => (seed = (seed * 48_271) % 2_147_483_647) % n;
    for (let round = 0; round < 300; round++) {
      const slots = Array.from({ length: 1 + random(8) }, (_, i) => ({ slot: slotOf(NOW) + i * SLOT_MS, earned: random(1000) })).filter((s) => s.earned > 0);
      const payments = Array.from({ length: random(12) }, () => ({ at: slotOf(NOW) + random(8 * SLOT_MS), net: random(900), type: random(2) ? ('p2p' as const) : ('subscription' as const) }));
      const sorted = new Map(sortSlots(slots, payments, SLOT_MS).map((s) => [s.slot, s]));
      for (const s of slots) {
        const got = sorted.get(s.slot) ?? { p2p: 0, subscription: 0 };
        expect(got.p2p + got.subscription).toBeLessThanOrEqual(s.earned);
        expect(Math.min(got.p2p, got.subscription)).toBeGreaterThanOrEqual(0);
      }
    }
  });

  it('keeps the rate a lease opened with', () => {
    expect(leaseRate({ stored: 0, nodePrice: 50_000, redeemed: 0, openedAt: 1_700_000_000 }).rate).toBe(50_000);
    expect(leaseRate({ stored: 70_000, nodePrice: 50_000, redeemed: 0, openedAt: 1_700_000_000 }).rate).toBe(70_000);
  });
});

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChainPayment } from '../../src/shared/payments';
import { IPC, type ReceiptFeeReport, type WalletState } from '../../src/shared/types';

const WALLET = '9enW4xCJrmytnEC6VsJYPbcT2ng3QTUwUkAHSrKR9Xrj';
const OTHER = 'DY9g3WFiaof3tgvWQH1RE2VbNajunrBHjb5jde3D584k';
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const ARCHIVE = '33333333-3333-4333-8333-333333333333';
const NOW = Date.UTC(2026, 11, 14, 12);
const DAY = 86_400_000;
const readSignatureHistory = vi.fn();
const readTransactionLogs = vi.fn();
const found = new Map<string, ChainPayment[]>();
const handlers = new Map<string, (...parameters: unknown[]) => unknown>();

let tmp: string;
const store = {
  wallet: null as WalletState | null,
  nodes: [] as Array<{ id: string; moniker: string; nodePda: string; target: string; country: string }>,
  events: [] as Array<{ kind: string; relatedNodeId: string; txHash: string }>,
  nodeWallets: {} as Record<string, string>,
  verifiedNodeWallets: {} as Record<string, string>,
  retiredNodeOwners: {} as Record<string, string>,
};

vi.mock('electron', () => ({
  app: { getPath: () => tmp, on: () => undefined, getVersion: () => '0.0.0', isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
  safeStorage: { isEncryptionAvailable: () => false },
  ipcMain: { handle: (channel: string, handler: (...parameters: unknown[]) => unknown) => handlers.set(channel, handler) },
}));
vi.mock('../../src/main/services/logger', () => ({ log: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() } }));
vi.mock('../../src/main/services/store', () => ({ readStore: async () => store }));
vi.mock('../../src/main/services/chain-read', () => ({
  chainClockOffset: async () => 0,
  chainSecondsAsLocal: (sec: number, offsetMs: number) => new Date(sec * 1000 - offsetMs).toISOString(),
  readSignatureHistory, readTransactionLogs,
  decodePaymentLogs: (_account: string, signature: string, _time: number, logs: string[]) =>
    ({ payments: found.get(signature) ?? [], opened: [], cut: logs.includes('truncated') }),
  hasNodeOpening: (account: string, logs: string[]) => logs.includes(`open:${account}`),
  closedNodeAddress: (owner: string, logs: string[]) => logs.includes(`close:${owner}`) ? 'archived-account' : undefined,
  readProgramParams: async () => ({ feeBps: 200 }),
}));

const receipt = (signature: string, at = NOW - 1000): ChainPayment =>
  ({ signature, index: 0, at, type: 'p2p', node: 'account-a', position: 'position', paid: 1000, fee: 20, net: 980, cumulative: 1000 });
const tx = (signature: string, at: number, log: string) => ({ signature, at, logs: [log] });

async function ledger() {
  const e = await import('../../src/main/services/earnings');
  await e.prepareEarnings();
  const db = e.earningsDb()!;
  for (const node of store.nodes) e.recordReading(node as never, NOW - DAY, 0);
  const insert = db.prepare(`INSERT INTO earn_payments (node_id, signature, idx, ts, type, position, paid, fee, net, cumulative)
    VALUES (@id, @signature, @index, @at, @type, @position, @paid, @fee, @net, @cumulative)`);
  return { db, save: (id: string, p: ChainPayment) => insert.run({ id, ...p }) };
}

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'sentinel-receipt-check-'));
  vi.resetModules();
  store.wallet = { address: WALLET } as WalletState;
  store.nodes = [
    { id: A, moniker: 'alpha', nodePda: 'account-a', target: 'local', country: 'IN' },
    { id: B, moniker: 'beta', nodePda: 'account-b', target: 'local', country: 'IN' },
  ];
  store.events = [];
  store.nodeWallets = { [A]: WALLET, [B]: OTHER };
  store.verifiedNodeWallets = {};
  store.retiredNodeOwners = {};
  readSignatureHistory.mockReset().mockResolvedValue([]);
  readTransactionLogs.mockReset().mockResolvedValue(null);
  found.clear();
  handlers.clear();
});
afterEach(async () => {
  (await import('../../src/main/services/metrics')).closeMetrics();
  await fs.rm(tmp, { recursive: true, force: true });
});

describe('receipt history verification', () => {
  it('groups recorded fees from the IPC snapshot and excludes another wallet and the exclusive cutoff', async () => {
    const { db, save } = await ledger();
    const earnings = await import('../../src/main/services/earnings');
    store.verifiedNodeWallets[ARCHIVE] = WALLET;
    earnings.recordReading({ id: ARCHIVE, moniker: 'archived', name: 'archived', target: 'local' }, NOW - DAY, 0);
    earnings.markRemoved(ARCHIVE, NOW - 500);
    save(A, receipt('first', NOW - DAY));
    save(A, { ...receipt('provider'), type: 'subscription', paid: 2000, fee: 100, net: 1900 });
    save(ARCHIVE, { ...receipt('legacy'), type: 'legacy' as ChainPayment['type'], fee: 7, net: 993 });
    save(A, receipt('outside', NOW - DAY - 1));
    save(A, receipt('exclusive', NOW));
    save(B, receipt('other-wallet'));
    const gaps = db.prepare('INSERT INTO earn_receipt_gaps (node_id, signature, ts, reason) VALUES (?, ?, ?, ?)');
    gaps.run(A, 'dated', NOW - 1, 'logs');
    gaps.run(ARCHIVE, 'undated', null, 'logs');
    gaps.run(B, 'hidden', NOW - 1, 'logs');

    (await import('../../src/main/ipc')).registerIpcHandlers();
    const read = handlers.get(IPC.EARNINGS_FEES)!;
    const data = await read({}, { range: '24h' }, NOW) as ReceiptFeeReport;
    expect(data.receipts).toEqual({ paid: 0.004, fee: 0.000127, net: 0.003873, count: 3, nodes: 2, gaps: { inPeriod: 1, undated: 1 } });
    expect(data.keys).toEqual(['p2p', 'subscription', 'unknown']);
    expect(data.directFeesByBilling).toEqual({ gb: 0, hour: 0, unknown: 0.00002 });
    expect(data.byPayment).toEqual(expect.arrayContaining([
      { type: 'p2p', paid: 0.001, fee: 0.00002, net: 0.00098, count: 1 },
      { type: 'subscription', paid: 0.002, fee: 0.0001, net: 0.0019, count: 1 },
      { type: 'unknown', paid: 0.001, fee: 0.000007, net: 0.000993, count: 1 },
    ]));
    expect(data.byNode).toMatchObject([
      { nodeId: A, fee: 0.00012, sources: expect.arrayContaining([
        { method: 'p2p', count: 1, fee: 0.00002 }, { method: 'subscription', count: 1, fee: 0.0001 },
      ]) },
      { nodeId: ARCHIVE, moniker: 'archived', removedAt: NOW - 500, sources: [{ method: 'unknown', count: 1, fee: 0.000007 }] },
    ]);
    expect(data.bars.reduce((sum, bar) => sum + bar.values.reduce((total, value) => total + Math.round(value * 1_000_000), 0), 0)).toBe(127);
    expect((await read({}, { range: '24h', nodeId: A }, NOW) as ReceiptFeeReport).receipts.fee).toBe(0.00012);
    // Every part of the page adds up to the same totals, in base units, whatever the period.
    for (const range of ['24h', '7d', '30d', '90d', 'all']) {
      const report = await read({}, { range }, NOW) as ReceiptFeeReport;
      expect(report.amounts).toHaveLength(report.bars.length);
      for (const part of ['paid', 'fee', 'net', 'count'] as const) {
        const sum = (rows: ReadonlyArray<Record<typeof part, number>>) => rows.reduce((all, row) => all + Math.round(row[part] * 1_000_000), 0);
        const total = Math.round(report.receipts[part] * 1_000_000);
        expect([range, part, sum(report.amounts), sum(report.byPayment), sum(report.byNode)]).toEqual([range, part, total, total, total]);
      }
    }
    expect((await read({}, { range: '24h', nodeId: B }, NOW) as ReceiptFeeReport).receipts.count).toBe(0);
    expect(readSignatureHistory).not.toHaveBeenCalled();
  }, 15_000);

  it('splits direct receipt fees using channel terms and hourly streams at the report cutoff', async () => {
    const { db, save } = await ledger();
    const { recordUsage } = await import('../../src/main/services/usage');
    const now = NOW / 1000;
    const session = (id: string, channel: string, paidBy: 'gb' | 'hour') => ({
      id, channel, paidBy, protocol: 'wireguard' as const, startedAt: now - 60, updatedAt: now,
      seconds: 60, rx: 500, tx: 500, closed: true,
    });
    expect(recordUsage(A, NOW, [
      session('gb', 'data', 'gb'),
      session('hour', 'time', 'hour'),
      session('mixed-a', 'mixed', 'gb'),
      session('mixed-b', 'mixed', 'hour'),
    ], { complete: true })).toBe(true);
    const payments = [
      { ...receipt('gb'), position: 'data', fee: 100, net: 900 },
      { ...receipt('hour'), position: 'time', fee: 40, net: 960 },
      { ...receipt('stream'), position: 'data', fee: 60, net: 940 },
      { ...receipt('mixed'), position: 'mixed', fee: 20, net: 980 },
      { ...receipt('before-first-session', NOW - 120_000), position: 'data', fee: 10, net: 990 },
      { ...receipt('provider'), type: 'subscription' as const, position: 'data' },
      { ...receipt('cutoff', NOW), position: 'data' },
    ];
    for (const payment of payments) save(A, payment);
    save(B, { ...receipt('other-node'), position: 'data' });
    db.prepare('INSERT INTO earn_stream_receipts (node_id, signature, idx) VALUES (?, ?, ?)').run(A, 'stream', 0);

    (await import('../../src/main/ipc')).registerIpcHandlers();
    const read = handlers.get(IPC.EARNINGS_FEES)!;
    for (const nodeId of [undefined, A]) {
      const data = await read({}, { range: '24h', nodeId }, NOW) as ReceiptFeeReport;
      expect(data.directFeesByBilling).toEqual({ gb: 0.0001, hour: 0.0001, unknown: 0.00003 });
      expect(data.directAmountsByBilling).toEqual({
        gb: { count: 1, paid: 0.001, fee: 0.0001, net: 0.0009 },
        hour: { count: 2, paid: 0.002, fee: 0.0001, net: 0.0019 },
        unknown: { count: 2, paid: 0.002, fee: 0.00003, net: 0.00197 },
      });
      expect(data.byNode[0]?.sources).toEqual(expect.arrayContaining([
        { method: 'gb', count: 1, fee: 0.0001 },
        { method: 'hour', count: 2, fee: 0.0001 },
        { method: 'p2p', count: 2, fee: 0.00003 },
        { method: 'subscription', count: 1, fee: 0.00002 },
      ]));
      expect(data.byPayment.find(row => row.type === 'p2p')?.fee).toBe(0.00023);
      expect(data.receipts.fee).toBe(0.00025);
    }
  }, 15_000);

  it('includes every receipt in the trend, even beyond the payment list limit', async () => {
    const { db, save } = await ledger();
    db.transaction(() => {
      for (let i = 0; i < 5001; i++) save(A, receipt(`receipt-${i}`, NOW - 1 - i * 60_000));
    })();
    (await import('../../src/main/ipc')).registerIpcHandlers();
    const data = await handlers.get(IPC.EARNINGS_FEES)!({}, { range: '7d' }, NOW) as ReceiptFeeReport;
    expect(data.receipts).toMatchObject({ count: 5001, fee: 0.10002 });
    expect(data.byPayment[0]).toMatchObject({ count: 5001, fee: 0.10002 });
    expect(data.bars.reduce((sum, bar) => sum + Math.round(bar.values[0] * 1_000_000), 0)).toBe(100_020);
  }, 15_000);

  it('checks only the connected wallet, uses the report cutoff, and leaves stored receipts intact', async () => {
    const { db, save } = await ledger();
    save(A, receipt('matched'));
    save(A, receipt('stored-only'));
    save(A, receipt('different'));
    save(B, receipt('other-wallet'));
    const rows = ['matched', 'new', 'different', 'incomplete'].map((sig) => tx(sig, NOW - 1000, sig));
    rows.push(tx('before', NOW - 2 * DAY, 'old'), tx('edge', NOW, 'cutoff'));
    readSignatureHistory.mockResolvedValue(rows);
    readTransactionLogs.mockImplementation(async (signature: string) =>
      signature === 'incomplete' ? null : rows.find((r) => r.signature === signature));
    found.set('matched', [receipt('matched')]);
    found.set('new', [receipt('new')]);
    found.set('different', [{ ...receipt('different'), fee: 30, net: 970 }]);

    const { verifyReceipts } = await import('../../src/main/services/receipt-verification');
    const progress = vi.fn();
    expect(await verifyReceipts({ range: '24h' }, NOW, undefined, progress)).toEqual({
      from: NOW - DAY, through: NOW,
      nodes: [{ nodeId: A, name: 'alpha', history: 'logs-missing', unreadable: 1, matched: 1, chainOnly: 1, recordOnly: 1, different: 1, fees: 70 }],
    });
    expect(readSignatureHistory.mock.calls.map(([address]) => address)).toEqual(['account-a']);
    expect(readTransactionLogs).not.toHaveBeenCalledWith('edge');
    expect(readTransactionLogs).not.toHaveBeenCalledWith('before');
    expect(progress.mock.calls).toEqual([
      [{ checked: 0, total: 1 }],
      [{ checked: 0, total: 1, transactions: { read: 0, total: 4 } }],
      [{ checked: 0, total: 1, transactions: { read: 4, total: 4 } }],
      [{ checked: 1, total: 1 }],
    ]);
    expect(db.prepare('SELECT COUNT(*) count FROM earn_payments').get()).toEqual({ count: 4 });
    await expect(verifyReceipts({ range: '24h', nodeId: B }, NOW)).rejects.toThrow('Node not found');
  });

  it('verifies an archived account through its close, and treats an unanchored history as incomplete', async () => {
    const { db, save } = await ledger();
    store.verifiedNodeWallets[ARCHIVE] = WALLET;
    store.retiredNodeOwners[ARCHIVE] = WALLET;
    store.events = [{ kind: 'node-closed', relatedNodeId: ARCHIVE, txHash: 'archived-close' }];
    save(ARCHIVE, receipt('archived-payment'));
    readSignatureHistory.mockResolvedValue([tx('archived-payment', NOW - 1000, 'payment')]);
    readTransactionLogs.mockImplementation(async (sig: string) =>
      sig === 'archived-close' ? tx(sig, NOW - 500, `close:${WALLET}`) : tx(sig, NOW - 1000, 'payment'));
    found.set('archived-payment', [receipt('archived-payment')]);
    const { verifyReceipts } = await import('../../src/main/services/receipt-verification');
    expect((await verifyReceipts({ range: 'all', nodeId: ARCHIVE }, NOW)).nodes).toMatchObject([
      { nodeId: ARCHIVE, history: 'opening-missing', matched: 1 },
    ]);
    expect(readSignatureHistory.mock.calls[0][0]).toBe('archived-account');
    readTransactionLogs.mockImplementation(async (sig: string) => sig === 'archived-close'
      ? tx(sig, NOW - 500, `close:${WALLET}`) : tx(sig, NOW - 1000, 'open:archived-account'));
    expect((await verifyReceipts({ range: 'all', nodeId: ARCHIVE }, NOW)).nodes).toMatchObject([
      { nodeId: ARCHIVE, history: 'checked', matched: 1 },
    ]);
    expect(db.prepare('SELECT COUNT(*) count FROM earn_scan').get()).toEqual({ count: 0 });
  });

  it('stops before further RPC reads if the wallet changes in flight', async () => {
    await ledger();
    readSignatureHistory.mockImplementation(async () => {
      store.wallet = { address: OTHER } as WalletState;
      return [tx('late', NOW - 1000, 'payment')];
    });
    const { verifyReceipts } = await import('../../src/main/services/receipt-verification');
    await expect(verifyReceipts({ range: 'all' }, NOW)).rejects.toThrow('wallet changed');
    expect(readTransactionLogs).not.toHaveBeenCalled();
  });

  it('stops after the in-flight request when the check is cancelled', async () => {
    await ledger();
    const stop = new AbortController();
    readSignatureHistory.mockResolvedValue(Array.from({ length: 6 }, (_, i) => tx(`tx-${i}`, NOW - 2000 + i, 'log')));
    readTransactionLogs.mockImplementation(async () => {
      stop.abort();
      return null;
    });
    const { verifyReceipts } = await import('../../src/main/services/receipt-verification');
    await expect(verifyReceipts({ range: 'all' }, NOW, stop.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(readTransactionLogs).toHaveBeenCalledTimes(4);
  });

  it('logs why a receipt could not be decoded and why the history fell back to unavailable', async () => {
    await ledger();
    readSignatureHistory.mockResolvedValue([tx('garbled', NOW - 1000, 'payment')]);
    readTransactionLogs.mockResolvedValue(tx('garbled', NOW - 1000, 'payment'));
    found.set('garbled', {} as never);
    const { verifyReceipts } = await import('../../src/main/services/receipt-verification');
    const { log } = await import('../../src/main/services/logger');
    const first = await verifyReceipts({ range: '24h', nodeId: A }, NOW);
    expect(first.nodes[0]).toMatchObject({ history: 'logs-missing', unreadable: 1 });
    expect(log.debug).toHaveBeenCalledWith('receipt: payment logs could not be decoded',
      expect.objectContaining({ nodeId: A, signature: 'garbled', err: expect.stringContaining('iterable') }));

    readSignatureHistory.mockRejectedValue(new Error('rpc answered 503'));
    const second = await verifyReceipts({ range: '24h', nodeId: A }, NOW);
    expect(second.nodes[0]).toMatchObject({ history: 'rpc-unavailable' });
    expect(log.warn).toHaveBeenCalledWith('receipt history could not be checked',
      expect.objectContaining({ nodeId: A, err: 'rpc answered 503' }));
  });

  it('routes the actual Electron handlers to the scoped verifier and cancels only the requesting window’s check', async () => {
    await ledger();
    const { registerIpcHandlers } = await import('../../src/main/ipc');
    registerIpcHandlers();
    const verify = handlers.get(IPC.EARNINGS_VERIFY_RECEIPTS)!;
    const cancel = handlers.get(IPC.EARNINGS_CANCEL_RECEIPT_CHECK)!;
    const sender = Object.assign(new EventEmitter(), { id: 1, isDestroyed: () => false, send: vi.fn() });
    const otherWindow = Object.assign(new EventEmitter(), { id: 2, isDestroyed: () => false, send: vi.fn() });
    const request = '11111111-1111-4111-8111-000000000001';
    const query = { range: '24h', nodeId: A };
    expect(await verify({ sender }, query, NOW, request, OTHER)).toBeNull();
    expect(readSignatureHistory).not.toHaveBeenCalled();

    readSignatureHistory.mockResolvedValue([tx('earlier', NOW - 2 * DAY, 'earlier')]);
    const result = await verify({ sender }, query, NOW, request, WALLET);
    expect(result).toMatchObject({ from: NOW - DAY, through: NOW, nodes: [{ nodeId: A, history: 'checked' }] });
    expect(sender.send).toHaveBeenCalledWith(IPC.EARNINGS_RECEIPT_CHECK_PROGRESS, { id: request, checked: 1, total: 1 });
    expect(otherWindow.send).not.toHaveBeenCalled();

    const finish: Array<(log: ReturnType<typeof tx>) => void> = [];
    readSignatureHistory.mockResolvedValue([tx('first', NOW - 1000, 'a')]);
    readTransactionLogs.mockImplementation(() => new Promise((resolve) => { finish.push(resolve); }));
    const pending = verify({ sender }, query, NOW, request, WALLET);
    await vi.waitFor(() => expect(readTransactionLogs).toHaveBeenCalledTimes(1));
    await cancel({ sender: otherWindow }, request);
    finish[0](tx('first', NOW - 1000, 'a'));
    expect(await pending).toMatchObject({ nodes: [{ nodeId: A }] });

    const replaced = verify({ sender }, query, NOW, request, WALLET);
    await vi.waitFor(() => expect(readTransactionLogs).toHaveBeenCalledTimes(2));
    const stopped = verify({ sender }, query, NOW, request, WALLET);
    await vi.waitFor(() => expect(readTransactionLogs).toHaveBeenCalledTimes(3));
    finish[1](tx('first', NOW - 1000, 'a'));
    expect(await replaced).toBeNull();
    await cancel({ sender }, request);
    finish[2](tx('first', NOW - 1000, 'a'));
    expect(await stopped).toBeNull();
    expect(sender.listenerCount('destroyed')).toBe(0);
  });
});

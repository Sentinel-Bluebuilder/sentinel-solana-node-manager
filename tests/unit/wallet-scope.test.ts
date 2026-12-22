import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';

// Two wallets used one after the other on one computer: each sees its own nodes, activity, earnings, usage
// and test deposits, the other's are kept, and money goes back to the wallet that paid.

const A = '9enW4xCJrmytnEC6VsJYPbcT2ng3QTUwUkAHSrKR9Xrj';
const B = 'DY9g3WFiaof3tgvWQH1RE2VbNajunrBHjb5jde3D584k';
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-6)}`;

vi.mock('electron', () => ({
  app: { getPath: () => process.env['SENTINEL_TEST_USERDATA'] ?? os.tmpdir() },
  BrowserWindow: { getAllWindows: () => [] },
}));
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let store: Record<string, any>;
vi.mock('../../src/main/services/logger', () => ({ log: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() } }));
vi.mock('../../src/main/services/store', () => ({ readStore: async () => store, writeStore: async (s: typeof store) => void (store = s) }));
vi.mock('../../src/main/services/chain-read', () => ({ readProgramParams: async () => ({ feeBps: 200 }) }));

const signIn = (address: string | null) => void (store.wallet = address ? { address } : null);
const at = (iso: string) => `2026-12-${iso}:00.000Z`;

beforeEach(() => {
  store = { wallet: null, nodes: [], events: [], nodeWallets: {}, retiredNodeOwners: {}, testChannels: [] };
  vi.resetModules();
});

describe('which wallet a node belongs to', () => {
  const load = () => import('../../src/main/services/wallet-scope');

  it('window reads return empty while signed out and discard answers from a previous wallet', async () => {
    const { walletRead } = await load();
    const read = vi.fn(async (address: string) => [address]);
    expect(await walletRead(read, () => [])).toEqual([]);
    expect(read).not.toHaveBeenCalled();
    signIn(A);
    expect(await walletRead(read, () => [])).toEqual([A]);
    expect(await walletRead((address) => {
      signIn(B);
      return [address];
    }, () => [])).toEqual([]);
    expect(await walletRead(read, () => [])).toEqual([B]);
  });

  it('discards a private error after logout and reconnect with the same address', async () => {
    const { walletRead } = await load();
    signIn(A);
    await expect(walletRead(() => {
      signIn(null);
      signIn(A);
      throw new Error('private node information');
    }, () => [])).resolves.toEqual([]);
  });

  it('invalidates an in-flight read if ownership is corrected behind it', async () => {
    const { walletRead, assertWalletScope } = await load();
    signIn(A);
    store.nodes = [{ id: 'a' }];
    store.nodeWallets = { a: A };
    await expect(walletRead(async () => {
      store.nodeWallets.a = B;
      await assertWalletScope();
      return ['a'];
    }, () => [])).resolves.toEqual([]);
  });

  // cli-os.yml 12-21: every export on a profile without a wallet answered "The connected wallet changed".
  it('with no wallet at all, says so, and keeps "changed" for a wallet that did change', async () => {
    const { withWalletScope, assertWalletScope } = await load();
    await expect(withWalletScope(() => assertWalletScope(), null)).rejects.toThrow('No wallet yet.');
    signIn(A);
    const a = store.wallet;
    await expect(withWalletScope(async () => {
      signIn(B);
      await assertWalletScope();
    }, a)).rejects.toThrow('The connected wallet changed');
    await expect(withWalletScope(() => assertWalletScope(), store.wallet)).resolves.toBeUndefined();
  });

  it('returns only positively owned nodes and keeps unassigned nodes outside the view', async () => {
    const m = await load();
    store.nodes = [{ id: 'a' }, { id: 'a2' }, { id: 'b' }, { id: 'x' }];
    store.nodeWallets = { a: A, a2: short(A), b: B };
    const ids = async () => (await m.ownNodes()).map((n) => n.id);
    signIn(A);
    expect(await ids()).toEqual(['a']);
    expect((await m.otherNodes()).map((n) => n.id)).toEqual(['a2', 'b', 'x']);
    await expect(m.requireWalletNode('b')).rejects.toThrow('Node not found');
    await expect(m.requireWalletNode('a')).resolves.toBe('a');
    signIn(B);
    expect(await ids()).toEqual(['b']);
    signIn(null);
    expect(await ids()).toEqual([]);
    expect((await m.otherNodes()).map((n) => n.id)).toEqual(['a', 'a2', 'b', 'x']);
  });

  it('money goes back to the payer only when its whole address is known', async () => {
    const m = await load();
    store.nodes = [{ id: 'a' }, { id: 's' }];
    store.nodeWallets = { a: A, s: short(A) };
    expect([await m.payoutAddress('a'), await m.payoutAddress('s'), await m.payoutAddress('x')]).toEqual([A, undefined, undefined]);
  });

  it('uses the verified owner for both ledger reads and direct node access when legacy metadata disagrees', async () => {
    const m = await load();
    store.nodes = [{ id: 'a' }];
    store.nodeWallets = { a: B };
    store.verifiedNodeWallets = { a: A };
    signIn(B);
    expect(await m.ownNodes()).toEqual([]);
    await expect(m.requireWalletNode('a')).rejects.toThrow('Node not found');
    signIn(A);
    expect(await m.ownNodes()).toEqual([{ id: 'a' }]);
    await expect(m.requireWalletNode('a')).resolves.toBe('a');
    expect(await m.payoutAddress('a')).toBe(A);
  });

  const history = () => {
    store.events = [
      { kind: 'wallet-logout', title: '', subtitle: '', timestamp: at('14T09:05') },
      { kind: 'deploy-started', relatedNodeId: 'b', title: '', subtitle: '', timestamp: at('14T09:02') },
      { kind: 'wallet-restored', title: '', subtitle: short(B), timestamp: at('14T09:00') },
      { kind: 'wallet-logout', title: '', subtitle: '', timestamp: at('13T12:00') },
      { kind: 'node-online', relatedNodeId: 'gone', title: '', subtitle: '', timestamp: at('13T10:30') },
      { kind: 'deploy-started', relatedNodeId: 'a', title: '', subtitle: '', timestamp: at('13T10:10') },
      { kind: 'wallet-restored', title: '', subtitle: short(A), timestamp: at('13T10:00') },
    ];
    store.nodes = [
      { id: 'a', operatorAddress: 'ka', createdAt: at('13T10:10') },
      { id: 'b', operatorAddress: 'kb', createdAt: at('14T09:02') },
      { id: 'old', operatorAddress: 'ko', createdAt: at('01T00:00') },
      { id: 'p', operatorAddress: 'kp', createdAt: at('01T00:00'), keySource: { kind: 'wallet', wallet: B, index: 0 } },
    ];
  };

  it('names earlier nodes from the activity log at once, then with the whole address from Solana', async () => {
    const m = await load();
    history();
    store.testChannels = [{ channel: 'c', node: 'n', openedAt: at('13T11:00') }];
    await m.nameWallets([{ id: 'ledger', at: Date.parse(at('14T09:01')) }], async () => undefined);
    expect(store.nodeWallets).toEqual({ a: short(A), b: short(B), p: B, gone: short(A), ledger: short(B) });
    expect(store.testChannels[0].wallet).toBe(short(A));
    const payer = vi.fn(async (k: string) => ({ ka: A, kb: B, ko: A })[k]);
    await m.nameWallets([], payer);
    expect(store.nodeWallets).toMatchObject({ a: A, b: B, old: A, p: B, gone: short(A) });
    payer.mockClear();
    expect(await m.nameWallets([], payer)).toBe(0);
    expect(payer).not.toHaveBeenCalled();
  });

  it('the payment on Solana decides over the log, and a failed question changes nothing and is asked again', async () => {
    const m = await load();
    history();
    await m.nameWallets([], async (k) => {
      if (k === 'ko') throw new Error('429');
      return k === 'ka' ? B : undefined;
    });
    expect(store.nodeWallets).toMatchObject({ a: B, b: short(B) });
    expect(store.nodeWallets.old).toBeUndefined();
    await m.nameWallets([], async () => A);
    expect(store.nodeWallets.old).toBe(A);
    expect(store.nodeWallets.a).toBe(B);
  });

  it('keeps a short address private even when only one known wallet matches', async () => {
    const m = await load();
    const twin = `${A.slice(0, 6)}${B.slice(6, -6)}${A.slice(-6)}`;
    store.nodes = [{ id: 'listed', operatorAddress: 'k' }];
    store.nodeWallets = { gone: short(A), listed: short(A), none: short(B) };
    signIn(A);
    await m.nameWallets([], async () => undefined);
    expect(store.nodeWallets).toEqual({ gone: short(A), listed: short(A), none: short(B) });
    store.nodeWallets = { gone: short(A), other: twin };
    await m.nameWallets([], async () => undefined);
    expect(store.nodeWallets.gone).toBe(short(A));
  });

  it('grants archived history from directly attributed deployment rather than the wallet active at the time', async () => {
    const m = await load();
    store.events = [
      { kind: 'wallet-restored', wallet: A, subtitle: '', timestamp: at('13T10:00') },
      { kind: 'deploy-started', relatedNodeId: 'proved', wallet: B, timestamp: at('13T10:10') },
      { kind: 'node-online', relatedNodeId: 'hint', timestamp: at('13T10:10') },
    ];
    await m.nameWallets([], async () => undefined);
    expect(store.nodeWallets).toEqual({ proved: B, hint: short(A) });
    expect(m.knownNodeWallets(store)).toEqual({ proved: B });
  });

  it('hides an old full archived assignment until the original funding verifies its wallet', async () => {
    const m = await load();
    store.nodeWallets = { retired: A, untraceable: A };
    store.retiredNodeOwners = { retired: 'operator-retired' };
    expect(m.knownNodeWallets(store)).toEqual({});
    await m.nameWallets([], async () => B);
    expect(m.knownNodeWallets(store)).toEqual({ retired: B });
    expect(store.nodeWallets.untraceable).toBe(A);
  });

  it('keeps wallet events aligned with derived keys and can verify an archived record', async () => {
    const m = await load();
    store.nodes = [{ id: 'derived', keySource: { wallet: A } }];
    store.nodeWallets = { derived: B, retired: short(A) };
    store.retiredNodeOwners = { retired: 'operator-retired' };
    const event = { kind: 'node-online', relatedNodeId: 'derived', timestamp: at('14T09:02') };
    expect(m.eventsOf(A, [event] as never, m.knownNodeWallets(store))).toHaveLength(1);
    expect(m.eventsOf(B, [event] as never, m.knownNodeWallets(store))).toHaveLength(0);
    await m.nameWallets([], async (operator) => operator === 'operator-retired' ? A : undefined);
    expect(store.nodeWallets).toEqual({ derived: A, retired: A });
  });

  it('a wallet sees its own activity, also what its nodes did while another was signed in', async () => {
    const m = await load();
    history();
    store.events.unshift({ kind: 'node-stopped', relatedNodeId: 'a', wallet: B, title: 'late', subtitle: '', timestamp: at('14T09:03') });
    store.events.unshift({ kind: 'withdraw-sent', title: 'unattributed during a session', subtitle: '', timestamp: at('14T09:04') });
    store.events.push({ kind: 'withdraw-sent', title: 'before any sign-in', subtitle: '', timestamp: at('01T00:00') });
    store.events = store.events.map((e: { kind: string; subtitle: string; wallet?: string }) =>
      e.kind === 'wallet-restored' ? { ...e, wallet: e.subtitle === short(A) ? A : B } : e);
    const marks = { a: A, b: B, gone: A };
    const kinds = (w: string) => m.eventsOf(w, store.events, marks).map((e) => `${e.kind}${e.relatedNodeId ?? ''}`);
    expect(kinds(A)).toEqual(['node-stoppeda', 'node-onlinegone', 'deploy-starteda', 'wallet-restored']);
    expect(kinds(B)).toEqual(['deploy-startedb', 'wallet-restored']);
  });
});

// ─── The ledgers ───

function sqliteLoads(): boolean {
  try {
    const Database = createRequire(import.meta.url)('better-sqlite3');
    new Database(':memory:').close();
    return true;
  } catch (err) {
    console.warn(`[wallet-scope.test] ledger part skipped: ${(err as Error).message.split('\n')[0]}`);
    return false;
  }
}

describe.skipIf(!sqliteLoads())('the ledgers', () => {
  let tmp: string;
  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'sentinel-scope-'));
    process.env['SENTINEL_TEST_USERDATA'] = tmp;
  });
  afterEach(async () => {
    const { getDB } = await import('../../src/main/services/metrics');
    const { walletView } = await import('../../src/main/services/wallet-db');
    const { withWalletScope } = await import('../../src/main/services/wallet-scope');
    const db = getDB();
    if (db) await withWalletScope(() => walletView(db).close());
    db?.close();
    await fs.rm(tmp, { recursive: true, force: true });
    delete process.env['SENTINEL_TEST_USERDATA'];
  });

  const node = (id: string, target: 'local' | 'remote') => ({ id, name: id, moniker: id, target, country: 'FR', operatorAddress: id, createdAt: at('01T00:00') });
  const DAY = 86_400_000;

  it('isolates earnings, usage, history, payments and exports across wallets, including unassigned rows', async () => {
    const e = await import('../../src/main/services/earnings');
    const u = await import('../../src/main/services/usage');
    const { readReportHistory } = await import('../../src/main/services/report-history');
    const { readPayments, paymentsCsv } = await import('../../src/main/services/payments');
    const now = Date.now();
    const ids = { a: '00000000-0000-4000-8000-00000000000a', b: '00000000-0000-4000-8000-00000000000b', unknown: '00000000-0000-4000-8000-00000000000c' };
    const nodes = { a: node(ids.a, 'local'), b: node(ids.b, 'remote'), unknown: node(ids.unknown, 'local') };
    store.nodes = Object.values(nodes);
    await e.prepareEarnings();
    // Readings over 12 days, so the totals per day and per hour are used as well as the quarter hours.
    for (const [k, step] of [['a', 1_000], ['b', 7], ['unknown', 50_000]] as const) {
      for (let i = 0; i <= 24; i++) e.recordReading(nodes[k] as never, now - 12 * DAY + i * (DAY / 2), i * step);
      for (let i = 0; i <= 3; i++) {
        u.recordUsage(ids[k], now - (10 - i) * DAY, [
          { id: `${k}1`, paidBy: 'gb', protocol: 'wireguard', startedAt: Math.floor((now - 10 * DAY) / 1000), rx: i * step * 1000, tx: 0, user: k === 'a' ? A : B } as never,
        ], { complete: true });
      }
      e.recordPayout({ id: `pay-${k}`, node: nodes[k] as never, at: now - DAY, amountDVPN: step / 1e6, kind: 'withdraw' });
      e.earningsDb()?.prepare(`INSERT INTO earn_payments (node_id, signature, idx, ts, type, position, paid, fee, net, cumulative)
        VALUES (?, ?, 0, ?, 'p2p', ?, ?, 1, ?, ?)`).run(ids[k], `receipt-${k}`, now - DAY, `channel-${k}`, step + 1, step, step);
    }
    store.nodeWallets = { [ids.a]: A, [ids.b]: B };

    const all = { range: '30d' } as const;
    const uq = u.usageQuery({ range: '30d' });
    const read = async () => {
      const s = await e.readEarnings({ range: '30d' });
      const us = await u.readUsageSummary(uq);
      return {
        receiptReconciliation: (await e.readEarnings({ range: 'all' })).receiptReconciliation,
        earned: Math.round(s.earned * 1e6),
        lifetime: Math.round(s.lifetime * 1e6),
        hours: Math.round(s.hours.reduce((x, y) => x + y, 0) * 1e6),
        paid: Math.round(s.paid * 1e6),
        served: us.rx + us.tx,
        servedHours: us.hours.reduce((x, y) => x + y, 0),
        nodes: (await e.readEarningsNodes(all.range)).map((r) => r.nodeId).sort(),
        payouts: (await e.readPayouts(all.range)).map((p) => p.id).sort(),
        months: Math.round((await e.readEarningsMonths()).reduce((x, m) => x + m.earned, 0) * 1e6),
        usageNodes: (await u.readUsageNodes(uq)).map((r) => r.nodeId).sort(),
        users: (await u.readUsageUsers(uq)).rows.map((r) => r.user).sort(),
        sessions: (await u.readUsageSessions(uq)).total,
        usageMonths: (await u.readUsageMonths(uq)).length > 0,
        csv: await e.exportCsv('earnings', '30d'),
        paymentCsv: await paymentsCsv('p2p', '30d'),
        paymentNodes: (await readPayments({ range: '30d', type: 'p2p' })).rows.map((p) => p.nodeId),
        earningHistory: (await readReportHistory({ report: 'earnings', interval: 'month', range: '30d' })).rows,
        usageHistory: (await readReportHistory({ report: 'usage', interval: 'day', range: '30d' })).rows,
      };
    };
    const got: Record<string, Awaited<ReturnType<typeof read>>> = {};
    for (const [k, w] of [['a', A], ['b', B], ['out', null], ['a2', A]] as const) {
      signIn(w);
      got[k] = await read();
    }
    expect(got.a).toMatchObject({ earned: 24_000, lifetime: 24_000, hours: 24_000, months: 24_000, paid: 1_000, nodes: [ids.a], payouts: ['pay-a'], usageNodes: [ids.a], users: [A], sessions: 1 });
    expect(got.b).toMatchObject({ earned: 168, lifetime: 168, hours: 168, months: 168, paid: 7, nodes: [ids.b], payouts: ['pay-b'], usageNodes: [ids.b], users: [B], sessions: 1 });
    expect(got.a.served).toBeGreaterThan(0);
    expect(got.out).toMatchObject({ earned: 0, paid: 0, served: 0, nodes: [], payouts: [], usageNodes: [], users: [], sessions: 0 });
    expect(got.a.csv).toContain(ids.a);
    expect(got.a.csv).not.toContain(ids.b);
    expect(got.a.csv).not.toContain(ids.unknown);
    expect(got.a.paymentNodes).toEqual([ids.a]);
    expect(got.b.paymentNodes).toEqual([ids.b]);
    const end = Date.now();
    const own = await e.readEarningsNodes('30d', end);
    expect(await e.readEarningsNodes('30d', end, ids.a)).toEqual(own);
    expect(await e.readEarningsNodes('30d', end, ids.b)).toEqual([]);
    expect(got.a.receiptReconciliation).toEqual({ matchedNodes: 0, nodes: 1 });
    expect(got.b.receiptReconciliation).toEqual({ matchedNodes: 0, nodes: 1 });
    expect(got.out.receiptReconciliation).toEqual({ matchedNodes: 0, nodes: 0 });
    expect(got.a.paymentCsv).toContain('receipt-a');
    expect(got.a.paymentCsv).not.toMatch(/receipt-(b|unknown)/);
    expect(got.b.paymentCsv).not.toMatch(/receipt-(a|unknown)/);
    expect(got.out).toMatchObject({ paymentNodes: [], earningHistory: [], usageHistory: [] });
    expect(got.a.earningHistory).not.toEqual(got.b.earningHistory);
    expect(got.a.usageHistory).not.toEqual(got.b.usageHistory);
    expect(got.a2).toEqual(got.a);

    // Interleave asynchronous work in A's scope with a complete read for B.
    const { withWalletScope } = await import('../../src/main/services/wallet-scope');
    signIn(A);
    let resumeA!: () => void;
    let enteredA!: () => void;
    const resume = new Promise<void>((resolve) => { resumeA = resolve; });
    const entered = new Promise<void>((resolve) => { enteredA = resolve; });
    const readA = withWalletScope(async () => {
      enteredA();
      await resume;
      return (await e.readEarningsNodes('30d')).map((r) => r.nodeId);
    });
    await entered;
    signIn(B);
    expect((await e.readEarningsNodes('30d')).map((r) => r.nodeId)).toEqual([ids.b]);
    resumeA();
    await expect(readA).rejects.toThrow('connected wallet changed');

    // A third wallet, never used here before.
    signIn('AeqCdGYZaof3tgvWQH1RE2VbNajunrBHjb5jde3D58');
    expect(await read()).toMatchObject({ earned: 0, lifetime: 0, hours: 0, paid: 0, served: 0, servedHours: 0, months: 0, nodes: [], payouts: [], usageNodes: [], users: [], sessions: 0 });

    // Recording goes on for the node of the wallet that is not signed in, and its owner sees it.
    e.recordReading(nodes.a as never, Date.now(), 25_000);
    signIn(A);
    expect((await read()).lifetime).toBe(25_000);
  });

  it('every table that names a node is covered', async () => {
    const e = await import('../../src/main/services/earnings');
    await e.prepareEarnings();
    (await import('../../src/main/services/usage')).usageByNode({ range: '24h', measure: 'data', filter: {} } as never);
    signIn(B);
    store.nodeWallets = { n: A };
    const db = await e.withEarningsScope(() => e.readDb())!;
    if (!db) throw new Error('Missing scoped ledger');
    const tables = (db.prepare("SELECT name FROM main.sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((r) => r.name)
      .filter((t) => (db.pragma(`main.table_info("${t}")`) as Array<{ name: string }>).some((c) => c.name === 'node_id'));
    const views = new Set((db.prepare("SELECT name FROM temp.sqlite_master WHERE type = 'view'").all() as Array<{ name: string }>).map((r) => r.name));
    expect(tables.length).toBeGreaterThan(5);
    expect(tables.filter((t) => !views.has(t))).toEqual([]);
  });
});

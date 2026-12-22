import type Database from 'better-sqlite3';
import { log } from './logger';
import { readStore } from './store';
import { LayoutError, closedNodeAddress, decodePaymentLogs, readSignatures, readTransactionLogs, type OpenedPosition } from './chain-read';
import { cell, earningsDb, earningsRange, prepareEarnings, readDb, sortEarnings, unsortedEarned, withEarningsScope } from './earnings';
import { rangeWindow } from '../../shared/earnings-range';
import { PAYMENT_TYPES, type ChainPayment, type PaymentRow, type PaymentType } from '../../shared/payments';
import type { DeployedNode, EarningsRange, PaymentsAnswer, PaymentsQuery } from '../../shared/types';

/**
 * The payments behind the earnings ledger. The ledger knows how much a node earned; the node's own
 * transactions say who paid: users directly (P2P) or the provider of a subscription plan. They are read
 * when the ledger holds an amount no known payment explains, so a node that earns nothing costs no
 * request, and payments made while the app was closed are found afterwards, with their true times.
 *
 * Display only: nothing here signs or decides a transaction.
 */

const BASE = 1_000_000;
/** The window gets the newest rows; the export has all of them. */
const ROWS_MAX = 5000;
/** A payment can reach the ledger a moment before the RPC lists its transaction. After this many reads without a change, wait for the next amount. */
const TRIES = 5;
const HISTORICAL_RETRIES = 5;

type ScannedNode = Pick<DeployedNode, 'id' | 'nodePda'>;

// ─── Reading a node's transactions ───

const tries = new Map<string, { unsorted: number; count: number }>();
const retriedGaps = new Map<string, Set<string>>();
const queued = new Set<string>();
let queue: Promise<void> = Promise.resolve();

/** Call after every reading of a node's revenue. Reads its transactions only when there is something to sort. */
export function checkPayments(node: ScannedNode): void {
  if (node.nodePda) check(node.id, node.nodePda);
}

/** `address` is the node's account, or `owner:` and the key that signed for a node whose account is no longer known. */
function check(nodeId: string, address: string): void {
  const handle = earningsDb();
  if (!handle) return;
  try {
    const changed = handle
      .prepare(`INSERT INTO earn_scan (node_id, address) VALUES (?, ?) ON CONFLICT(node_id) DO UPDATE
        SET address = excluded.address, last_signature = NULL, scanned_at = 0 WHERE address <> excluded.address`)
      .run(nodeId, address).changes;
    if (changed) tries.delete(nodeId);
    const unsorted = unsortedEarned(nodeId);
    const tried = tries.get(nodeId);
    if (!(unsorted > 0) || queued.has(nodeId) || (tried?.unsorted === unsorted && tried.count >= TRIES)) return;
    void scanPayments(nodeId);
  } catch (err) {
    log.warn('payments not checked', { id: nodeId, err: (err as Error).message });
  }
}

/** Every node with amounts to sort, also those that are stopped, in removal or gone. Called once at the start. */
export async function resumePayments(): Promise<void> {
  await prepareEarnings();
  const handle = earningsDb();
  if (!handle) return;
  const { nodes, retiredNodeOwners = {} } = await readStore();
  const address = new Map(Object.entries(retiredNodeOwners).map(([id, owner]) => [id, `owner:${owner}`]));
  for (const r of handle.prepare('SELECT node_id id, address FROM earn_scan').all() as Array<{ id: string; address: string }>) address.set(r.id, r.address);
  for (const n of nodes) if (n.nodePda) address.set(n.id, n.nodePda);
  for (const r of handle.prepare('SELECT node_id id FROM earn_nodes').all() as Array<{ id: string }>) {
    const at = address.get(r.id);
    if (at) check(r.id, at);
  }
}

/** Read the node's new transactions now. One node at a time: the public RPC allows few requests. */
export function scanPayments(nodeId: string): Promise<void> {
  queued.add(nodeId);
  const run = queue.then(async () => {
    queued.delete(nodeId);
    try {
      await scan(nodeId);
    } catch (err) {
      log.warn('payments not read', { id: nodeId, err: (err as Error).message });
    }
    const unsorted = unsortedEarned(nodeId);
    const before = tries.get(nodeId);
    tries.set(nodeId, { unsorted, count: before?.unsorted === unsorted ? before.count + 1 : 1 });
  });
  queue = run;
  return run;
}

async function scan(nodeId: string): Promise<void> {
  const handle = earningsDb();
  const at = handle?.prepare('SELECT address, last_signature last FROM earn_scan WHERE node_id = ?').get(nodeId) as { address: string; last: string | null } | undefined;
  if (!handle || !at) return;
  const gap = handle.prepare(`INSERT INTO earn_receipt_gaps (node_id, signature, ts, reason) VALUES (?, ?, ?, ?)
    ON CONFLICT(node_id, signature) DO UPDATE SET ts = COALESCE(excluded.ts, earn_receipt_gaps.ts), reason = excluded.reason`);
  let { address, last } = at;
  if (address.startsWith('owner:')) {
    const { events } = await readStore();
    const close = events.find((event) => event.kind === 'node-closed' && event.relatedNodeId === nodeId && event.txHash);
    const tx = close?.txHash ? await readTransactionLogs(close.txHash) : null;
    const account = tx && closedNodeAddress(address.slice(6), tx.logs);
    if (!account) return;
    const changed = handle.prepare('UPDATE earn_scan SET address = ?, last_signature = NULL, scanned_at = 0 WHERE node_id = ? AND address = ?')
      .run(account, nodeId, address).changes;
    if (!changed) return;
    address = account;
    last = null;
  }
  const signatures = await readSignatures(address, last ?? undefined);
  const newSignatures = new Set(signatures);
  const retried = retriedGaps.get(nodeId) ?? new Set<string>();
  const historical: string[] = [];
  const unresolved = handle.prepare('SELECT signature FROM earn_receipt_gaps WHERE node_id = ? ORDER BY signature');
  for (const { signature } of unresolved.iterate(nodeId) as Iterable<{ signature: string }>) {
    if (!newSignatures.has(signature) && !retried.has(signature)) historical.push(signature);
    if (historical.length >= HISTORICAL_RETRIES) break;
  }
  if (historical.length) retriedGaps.set(nodeId, retried);
  let found = 0;
  try {
    for (const [i, signature] of [...signatures, ...historical].entries()) {
      const advance = i < signatures.length;
      if (!advance) retried.add(signature);
      const tx = await readTransactionLogs(signature);
      if (!tx) {
        gap.run(nodeId, signature, null, 'unavailable');
        // A new signature may be listed before its transaction is available.
        if (advance && i >= signatures.length - 3) break;
        log.debug('payment transaction no longer available', { id: nodeId, signature });
        continue;
      }
      let decoded: ReturnType<typeof decodePaymentLogs>;
      try {
        decoded = decodePaymentLogs(address, signature, tx.at, tx.logs);
      } catch (err) {
        if (err instanceof LayoutError) {
          gap.run(nodeId, signature, tx.at, 'unknown_layout');
          if (!advance) continue;
        }
        throw err;
      }
      const { payments, opened, cut } = decoded;
      if (cut) log.warn('transaction log was cut; some of its payments stay unsorted', { id: nodeId, signature });
      save(handle, nodeId, signature, payments, opened, tx.at, cut, advance ? address : undefined);
      found += payments.length;
    }
  } catch (err) {
    // An unknown layout stays where it is: the amounts show as not sorted until the app is updated.
    if (err instanceof LayoutError) log.error('payments cannot be read', { id: nodeId, err: err.message });
    else throw err;
  } finally {
    sortEarnings(nodeId);
  }
  if (found) log.info('payments read', { id: nodeId, transactions: signatures.length, payments: found });
}

/** One transaction's payments, and the mark that it was read, together. Reading it twice adds nothing. */
function save(handle: Database.Database, nodeId: string, signature: string, payments: readonly ChainPayment[], opened: readonly OpenedPosition[], at: number, cut: boolean, address?: string): void {
  handle.transaction(() => {
    const add = handle.prepare(
      'INSERT OR IGNORE INTO earn_payments (node_id, signature, idx, ts, type, position, paid, fee, net, cumulative) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );
    for (const p of payments) {
      add.run(nodeId, p.signature, p.index, p.at, p.type, p.position, p.paid, p.fee, p.net, p.cumulative);
      if (p.hourlyStream) handle.prepare('INSERT OR IGNORE INTO earn_stream_receipts (node_id, signature, idx) VALUES (?, ?, ?)').run(nodeId, p.signature, p.index);
    }
    for (const o of opened) savePayer(handle, o);
    if (cut) handle.prepare("INSERT OR REPLACE INTO earn_receipt_gaps (node_id, signature, ts, reason) VALUES (?, ?, ?, 'truncated')").run(nodeId, signature, at);
    else handle.prepare('DELETE FROM earn_receipt_gaps WHERE node_id = ? AND signature = ?').run(nodeId, signature);
    if (address) handle.prepare('UPDATE earn_scan SET last_signature = ?, scanned_at = ? WHERE node_id = ? AND address = ?')
      .run(signature, Date.now(), nodeId, address);
  })();
}

/** Who is behind a channel or lease. Kept, because the account is gone once it closes. */
export function savePayer(handle: Database.Database, o: OpenedPosition): void {
  handle.prepare('INSERT OR REPLACE INTO earn_positions (position, type, payer) VALUES (?, ?, ?)').run(o.position, o.type, o.payer);
}

// ─── What the window and the CLI ask ───

export function paymentsQuery(v: unknown): PaymentsQuery {
  const q = (v ?? {}) as Record<string, unknown>;
  if (!PAYMENT_TYPES.includes(q.type as PaymentType)) throw new Error(`The payment type must be one of ${PAYMENT_TYPES.join(' | ')}.`);
  if (q.nodeId !== undefined && (typeof q.nodeId !== 'string' || !/^[0-9a-f-]{36}$/i.test(q.nodeId))) throw new Error('Invalid node id.');
  for (const key of ['offset','limit'] as const) {
    if(q[key]!==undefined&&(!Number.isSafeInteger(q[key])||Number(q[key])<(key==='limit'?1:0)))throw new Error('Invalid payment page.');
  }
  if(q.search!==undefined&&typeof q.search!=='string')throw new Error('Invalid payment search.');
  return { ...(q.limit===undefined?{}:{limit:Math.min(5000,Number(q.limit))}), ...(q.offset===undefined?{}:{offset:Number(q.offset)}), ...(q.search?{search:String(q.search).trim()}:{}), range: earningsRange(q.range), type: q.type as PaymentType, nodeId: q.nodeId as string | undefined };
}

/** Payments collected in a range, newest first. */
export function paymentList(q: PaymentsQuery, now = Date.now(), most = ROWS_MAX): PaymentsAnswer {
  const handle = readDb();
  if (!handle) return { rows: [], total: 0 };
  const window = rangeWindow(q.range, now, 0);
  const joins='FROM earn_payments p LEFT JOIN earn_nodes n ON n.node_id=p.node_id LEFT JOIN earn_positions o ON o.position=p.position';
  const search=q.search?.trim().toLowerCase();
  const searchWhere=search?" AND (instr(lower(n.moniker),?) OR instr(lower(o.payer),?) OR instr(lower(p.signature),?) OR instr(lower(p.position),?))":"";
  const where = `p.type = ? AND p.ts >= ? AND p.ts < ?${q.nodeId ? ' AND p.node_id = ?' : ''}${searchWhere}`;
  const args = [q.type, window.start, window.end, ...(q.nodeId ? [q.nodeId] : []),...(search?[search,search,search,search]:[])];
  const total = (handle.prepare(`SELECT COUNT(*) c ${search?joins:"FROM earn_payments p"} WHERE ${where}`).get(...args) as { c: number }).c;
  const rows = handle
    .prepare(
      `SELECT p.node_id nodeId, p.signature, p.idx, p.ts at, p.position, p.paid, p.fee, p.net, COALESCE(n.moniker, '') moniker, n.country, o.payer
       ${joins}
       WHERE ${where} ORDER BY p.ts DESC, p.signature, p.idx, p.node_id LIMIT ? OFFSET ?`,
    )
    .all(...args, q.limit??most,q.offset??0) as Array<{ nodeId: string; signature: string; idx: number; at: number; position: string; paid: number; fee: number; net: number; moniker: string; country: string | null; payer: string | null }>;
  const nodes=total>rows.length && q.offset===undefined && !q.nodeId
    ? handle.prepare(`SELECT DISTINCT p.node_id nodeId, COALESCE(NULLIF(n.moniker,''),substr(p.node_id,1,8)) moniker ${joins} WHERE ${where}`).all(...args) as Array<{nodeId:string;moniker:string}>
    : undefined;
  return {
    ...(q.type === 'subscription' && total > rows.length && q.offset === undefined && q.limit === undefined && !search
      ? { leaseTotals: handle.prepare(
        `SELECT p.position, p.node_id nodeId, o.payer, CAST(SUM(p.net) AS REAL) / ? net ${joins} WHERE ${where} GROUP BY p.position, p.node_id, o.payer`,
      ).all(BASE, ...args) as PaymentsAnswer['leaseTotals'] } : {}),
    ...(nodes ? {nodes} : {}),
    end: window.end,
    total,
    rows: rows.map((r): PaymentRow => ({
      id: `${r.nodeId}:${r.signature}:${r.idx}`,
      eventIndex: r.idx,
      signature: r.signature,
      type: q.type,
      at: r.at,
      nodeId: r.nodeId,
      moniker: r.moniker || r.nodeId.slice(0, 8),
      country: r.country ?? undefined,
      position: r.position,
      payer: r.payer ?? undefined,
      paid: r.paid / BASE,
      fee: r.fee / BASE,
      net: r.net / BASE,
    })),
  };
}

export async function readPayments(q: PaymentsQuery, endAt?: number): Promise<PaymentsAnswer> {
  return withEarningsScope(() => paymentList(q, endAt));
}

/** Every payment of one type in a range, as CSV. */
export async function paymentsCsv(type: PaymentType, range: EarningsRange, nodeId?: string, search?: string, endAt?: number): Promise<string> {
  const payments = await withEarningsScope(() => paymentList({ range, type, nodeId, search }, endAt, -1).rows);
  const lines = [['time', 'node', type === 'p2p' ? 'user' : 'provider', type === 'p2p' ? 'channel' : 'lease', 'paid_tdvpn', 'fee_tdvpn', 'received_tdvpn', 'transaction', 'node_id', 'event_index'].join(',')];
  for (const p of payments) {
    lines.push([new Date(p.at).toISOString(), cell(p.moniker), p.payer ?? '', p.position, p.paid.toFixed(6), p.fee.toFixed(6), p.net.toFixed(6), p.signature, cell(p.nodeId), p.eventIndex ?? ''].join(','));
  }
  return `${lines.join('\n')}\n`;
}

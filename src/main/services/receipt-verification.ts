import { rangeWindow } from '../../shared/earnings-range';
import type { ChainPayment } from '../../shared/payments';
import type { EarningsQuery, ReceiptCheckProgress, ReceiptVerification, ReceiptVerificationNode } from '../../shared/types';
import { closedNodeAddress, decodePaymentLogs, hasNodeOpening, readSignatureHistory, readTransactionLogs } from './chain-read';
import { readDb, withEarningsScope } from './earnings';
import { log } from './logger';
import { readStore } from './store';
import { assertWalletScope, scopedNodeIds } from './wallet-scope';

const CONCURRENT_LOG_READS = 4;

type RecordedReceipt = {
  id: string;
  signature: string;
  idx: number;
  ts: number;
  type: string;
  position: string;
  paid: number;
  fee: number;
  net: number;
  cumulative: number;
};

type ReadNode = {
  id: string;
  name: string;
  account?: string;
  owner?: string;
  close?: string;
};

function agrees(expected: RecordedReceipt, actual: ChainPayment): boolean {
  return expected.ts === actual.at && expected.type === actual.type && expected.position === actual.position
    && expected.paid === actual.paid && expected.fee === actual.fee && expected.net === actual.net && expected.cumulative === actual.cumulative;
}

async function checkNode(
  node: ReadNode,
  recorded: Map<string, RecordedReceipt>,
  window: { start: number; end: number },
  check: () => Promise<void>,
  progress: (read: number, total: number) => void,
): Promise<ReceiptVerificationNode> {
  const result: ReceiptVerificationNode = {
    nodeId: node.id, name: node.name, history: 'unlinked', unreadable: 0,
    matched: 0, chainOnly: 0, different: 0, recordOnly: recorded.size, fees: 0,
  };
  let account = node.account;
  try {
    if (!account && node.owner && node.close) {
      await check();
      const closed = await readTransactionLogs(node.close);
      if (closed) account = closedNodeAddress(node.owner, closed.logs);
    }
    if (!account) return result;
    const history = await readSignatureHistory(account, undefined, check);
    // A dated index entry before the period anchors a bounded report. All-time needs the node's opening log.
    let anchored = window.start > 0 && history.some(({ at }) => at !== undefined && at < window.start);
    const signatures = [...new Map(history.map((entry) => [entry.signature, entry])).values()]
      .filter(({ at }) => at === undefined || at >= window.start);
    const total = signatures.filter(({ at }) => !anchored || at === undefined || at < window.end).length;
    let read = 0;
    if (total) progress(read, total);
    for (let i = 0; i < signatures.length; i += CONCURRENT_LOG_READS) {
      const batch = signatures.slice(i, i + CONCURRENT_LOG_READS)
        .filter(({ at }) => !anchored || at === undefined || at < window.end);
      if (!batch.length) continue;
      await check();
      const reads = await Promise.all(batch.map(async ({ signature }) => ({
        signature, tx: await readTransactionLogs(signature).catch(() => null),
      })));
      await check();
      read += reads.length;
      progress(read, total);
      for (const { signature, tx } of reads) {
        if (!tx) {
          result.unreadable++;
          continue;
        }
        if (tx.at < window.start) {
          anchored = true;
          continue;
        }
        const cut = tx.logs.includes('Log truncated');
        if (!cut && hasNodeOpening(account, tx.logs)) anchored = true;
        if (tx.at >= window.end) continue;
        try {
          const { payments } = decodePaymentLogs(account, signature, tx.at, tx.logs);
          if (cut) result.unreadable++;
          for (const receipt of payments) {
            result.fees += receipt.fee;
            const key = `${signature}:${receipt.index}`;
            const local = recorded.get(key);
            if (!local) result.chainOnly++;
            else {
              recorded.delete(key);
              if (agrees(local, receipt)) result.matched++;
              else result.different++;
            }
          }
        } catch (err) {
          result.unreadable++;
          log.debug('receipt: payment logs could not be decoded', { nodeId: node.id, signature, err: (err as Error)?.message ?? String(err) });
        }
      }
    }
    result.history = result.unreadable ? 'logs-missing' : anchored ? 'checked' : 'opening-missing';
  } catch (err) {
    await check();
    log.warn('receipt history could not be checked', { nodeId: node.id, err: (err as Error)?.message ?? String(err) });
    result.history = 'rpc-unavailable';
  }
  result.recordOnly = recorded.size;
  return result;
}

/** Compare a wallet-scoped ledger snapshot with returned devnet history. Verification never files receipts. */
export function verifyReceipts(
  query: Pick<EarningsQuery, 'range' | 'nodeId'>,
  end = Date.now(),
  signal?: AbortSignal,
  progress?: (progress: ReceiptCheckProgress) => void,
): Promise<ReceiptVerification> {
  return withEarningsScope(async () => {
    const check = async () => {
      signal?.throwIfAborted();
      await assertWalletScope();
    };
    await check();
    const allowed = scopedNodeIds();
    if (query.nodeId && !allowed?.has(query.nodeId)) throw new Error('Node not found in the connected wallet.');
    const store = await readStore();
    await check();
    const db = readDb();
    if (!db) throw new Error('The earnings record could not be opened.');
    const window = rangeWindow(query.range, end, 0);
    const found = db.prepare(`SELECT ids.node_id id, n.moniker name, s.address
      FROM (SELECT node_id FROM earn_nodes UNION SELECT node_id FROM earn_payments) ids
      LEFT JOIN earn_scan s ON s.node_id = ids.node_id LEFT JOIN earn_nodes n ON n.node_id = ids.node_id`)
      .all() as Array<{ id: string; name: string | null; address: string | null }>;
    const scan = new Map(found.map((node) => [node.id, node]));
    const managed = new Map(store.nodes.map((node) => [node.id, node]));
    const ids = query.nodeId ? [query.nodeId] : [...new Set([...scan.keys(), ...managed.keys()].filter((id) => allowed?.has(id)))];
    const closes = new Map<string, string>();
    for (const event of store.events) {
      if (event.kind === 'node-closed' && event.relatedNodeId && event.txHash && !closes.has(event.relatedNodeId)) closes.set(event.relatedNodeId, event.txHash);
    }
    const receipts = db.prepare(`SELECT node_id id, signature, idx, ts, type, position, paid, fee, net, cumulative
      FROM earn_payments WHERE ts >= ? AND ts < ?${query.nodeId ? ' AND node_id = ?' : ''}`)
      .all(window.start, window.end, ...(query.nodeId ? [query.nodeId] : [])) as RecordedReceipt[];
    const byNode = new Map<string, Map<string, RecordedReceipt>>();
    for (const receipt of receipts) {
      const group = byNode.get(receipt.id) ?? new Map<string, RecordedReceipt>();
      group.set(`${receipt.signature}:${receipt.idx}`, receipt);
      byNode.set(receipt.id, group);
    }
    // The scoped SQL connection can be reused by other requests during network reads. Keep only the snapshot above.
    const nodes: ReceiptVerificationNode[] = [];
    progress?.({ checked: 0, total: ids.length });
    for (const id of ids) {
      await check();
      const saved = scan.get(id);
      const live = managed.get(id);
      const archive = saved?.address?.startsWith('owner:');
      const node = {
        id, name: live?.moniker || saved?.name || id.slice(0, 8),
        account: live?.nodePda ?? (archive ? undefined : saved?.address ?? undefined),
        owner: archive ? saved?.address?.slice(6) : store.retiredNodeOwners?.[id],
        close: closes.get(id),
      };
      nodes.push(await checkNode(node, byNode.get(id) ?? new Map(), window, check, (read, total) =>
        progress?.({ checked: nodes.length, total: ids.length, transactions: { read, total } })));
      await check();
      progress?.({ checked: nodes.length, total: ids.length });
    }
    return { from: window.start, through: window.end, nodes };
  });
}

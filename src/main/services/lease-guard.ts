import { earningsDb } from './earnings';
import { log } from './logger';

// ─── Leases a restart can end ───
// A config change restarts the node, and a provider on a version before 0.3.10 closes its lease when the node
// restarts: the operator loses that income without a word from the app (round 3, W9). The leases on record that
// have not ended are counted here, so the node page can say so before a change.

/** Provider leases on this node that are open on record; 0 when the record cannot be read. */
export function openLeaseCount(nodeId: string): number {
  const handle = earningsDb();
  if (!handle) return 0;
  try {
    const row = handle.prepare('SELECT COUNT(*) AS n FROM sub_leases WHERE node_id = ? AND ended_at IS NULL AND closing = 0').get(nodeId) as { n: number } | undefined;
    return row?.n ?? 0;
  } catch (err) {
    // No lease was ever read on this computer: the table is made with the first read.
    if (!/no such table/i.test((err as Error).message)) log.debug('open leases not counted', { nodeId, err: (err as Error).message });
    return 0;
  }
}

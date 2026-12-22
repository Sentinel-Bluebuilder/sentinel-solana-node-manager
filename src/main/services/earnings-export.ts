import { exportCsv } from './earnings';
import { paymentsCsv } from './payments';
import { leasesCsv } from './subscriptions';
import type { EarningsExport, EarningsRange } from '../../shared/types';

/** The CSV of any table of the Earnings page. */
export function exportEarningsTable(what: EarningsExport, range: EarningsRange, nodeId?: string, search?: string, endAt?: number): Promise<string> {
  if (what === 'p2p' || what === 'subscription') return paymentsCsv(what, range, nodeId, search, endAt);
  return what === 'leases' ? leasesCsv(nodeId, search) : exportCsv(what, range, nodeId, endAt);
}

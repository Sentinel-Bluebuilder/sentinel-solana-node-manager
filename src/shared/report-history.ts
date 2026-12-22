import type { EarningsRange } from './types';
import { PAID_BY, type UsageFilter } from './usage';

export type HistoryInterval = 'hour' | 'day' | 'week' | 'month';
export interface HistoryView {
  interval?: HistoryInterval;
  dates?: { from: string; through: string };
  breakdown?: boolean;
  search?: string;
  sort?: { col: number; desc: boolean };
}

export interface HistoryQuery {
  report: 'usage' | 'earnings';
  range: EarningsRange;
  interval: HistoryInterval;
  from?: string;
  through?: string;
  nodeId?: string;
  filter?: UsageFilter;
}
export interface HistoryTable {
  columns: string[];
  rows: Array<Array<string | number>>;
}

export function historyColumns(report: HistoryQuery['report'], interval: HistoryInterval): string[] {
  if (report === 'usage') return [
    interval,
    'data_bytes',
    'downloaded_bytes',
    'uploaded_bytes',
    'unknown_direction_bytes',
    'connected_seconds',
    'sessions_started',
    'nodes_used',
    'identified_users',
    ...PAID_BY.flatMap((k) => [k + '_bytes', k + '_seconds']),
    'includes_backfill',
  ];
  return [
    interval,
    'opening_tdvpn',
    'earned_tdvpn',
    'withdrawn_tdvpn',
    'closing_tdvpn',
    'data_bytes',
    'earning_nodes',
    'withdrawals',
    'p2p_tdvpn',
    'subscription_tdvpn',
    'unsorted_tdvpn',
    'includes_backfill',
  ];
}

export interface HistorySelection {
  search: string;
  col: number;
  desc: boolean;
}
export function selectedHistoryRows(data: HistoryTable, selection: HistorySelection) {
  const col = Number.isInteger(selection.col) && selection.col >= 0 && selection.col < data.columns.length ? selection.col : 0;
  return data.rows
    .filter((row) => String(row[0]).includes(selection.search.trim()))
    .sort((a, b) => {
      const x = a[col],
        y = b[col];
      const order = typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y));
      return selection.desc ? -order : order;
    });
}

import type Database from 'better-sqlite3';
import { rangeWindow } from '../../shared/earnings-range';
import { historyColumns, type HistoryInterval, type HistoryQuery, type HistoryTable } from '../../shared/report-history';
import { PAID_BY } from '../../shared/usage';
import { earningsQuery, readDb } from './earnings';
import { usageQuery, usageScopeSql, withUsageScope } from './usage';

const formats = { hour: '%Y-%m-%dT%H:00Z', day: '%Y-%m-%d', week: '%Y-%m-%d', month: '%Y-%m' };
function dateBoundary(value: unknown): number {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Error('Invalid report date.');
  const stamp = Date.parse(value);
  if (!Number.isFinite(stamp) || new Date(stamp).toISOString().slice(0, 10) !== value) throw new Error('Invalid report date.');
  return stamp;
}

export async function readReportHistory(input: HistoryQuery, now = Date.now()): Promise<HistoryTable> {
  if (!input || !['usage', 'earnings'].includes(input.report) || !Object.prototype.hasOwnProperty.call(formats, input.interval))
    throw new Error('Invalid report history.');
  const { nodeId, range } = earningsQuery(input);
  const filter = usageQuery({ range, filter: input.filter }).filter;
  if (nodeId) filter.nodeId = [nodeId];
  const window = rangeWindow(range, now, 0);
  if (input.from !== undefined || input.through !== undefined) {
    window.start = dateBoundary(input.from);
    window.end = dateBoundary(input.through) + 86400000;
    if (window.start >= window.end) throw new Error('The end date precedes the start date.');
  }
  const bucket = (stamp: string) =>
    `strftime('${formats[input.interval]}', ${stamp} / 1000, 'unixepoch'${input.interval === 'week' ? ", '-6 days', 'weekday 1'" : ''})`;
  return withUsageScope(() => {
    const db = readDb();
    if (!db) throw new Error('The report record could not be opened.');
    const bounds = [window.start, window.end];
    if (input.report === 'earnings') return earningsHistory(db, input.interval, bucket, bounds, nodeId);
    const a = usageScopeSql(db, filter);
    const mix = PAID_BY.flatMap((type) => [
      `SUM(CASE WHEN paid_by='${type}' THEN rx+tx+mixed ELSE 0 END)`,
      `SUM(CASE WHEN paid_by='${type}' THEN seconds ELSE 0 END)`,
    ]);
    const columns = historyColumns('usage', input.interval);
    const values = db
      .prepare(
        `SELECT ${bucket('slot_ts')} period, SUM(rx+tx+mixed), SUM(tx), SUM(rx), SUM(mixed), SUM(seconds), SUM(sessions), COUNT(DISTINCT CASE WHEN rx+tx+mixed+seconds+sessions>0 THEN node_id END), ${mix.join(',')}, MAX(gap)
      FROM use_slots WHERE slot_ts >= ? AND slot_ts < ?${a.sql} GROUP BY period ORDER BY period DESC`
      )
      .raw()
      .all(...bounds, ...a.args) as Array<Array<string | number>>;
    // Count a wallet once in each recorded period its sessions overlapped, including sessions
    // already open at the start of the range. Merge its overlaps without expanding them into hours.
    const periods = values.map((row) => String(row[0])).reverse();
    const changes = new Array<number>(periods.length + 1).fill(0);
    function boundary(value: string, inclusiveEnd: boolean) {
      let lo = 0,
        hi = periods.length;
      while (lo < hi) {
        const mid = Math.floor((lo + hi) / 2);
        if (periods[mid] < value || (inclusiveEnd && periods[mid] === value)) lo = mid + 1;
        else hi = mid;
      }
      return lo;
    }
    const sessions = db
      .prepare(
        `SELECT user, ${bucket('started * 1000')} first,
      ${bucket('MAX(started * 1000,time_to * 1000-1)')} last FROM use_sessions
      WHERE user IS NOT NULL AND started<? AND (time_to>? OR started>=?)${a.sql}
      ORDER BY user,started`
      )
      .iterate(Math.ceil(window.end / 1000), Math.floor(window.start / 1000), Math.ceil(window.start / 1000), ...a.args) as Iterable<{
      user: string;
      first: string;
      last: string;
    }>;
    let previous: string | undefined,
      end = 0;
    for (const span of sessions) {
      if (span.user !== previous) {
        previous = span.user;
        end = 0;
      }
      const from = Math.max(end, boundary(span.first, false)),
        until = boundary(span.last, true);
      if (until > from) {
        changes[from]++;
        changes[until]--;
        end = until;
      }
    }
    let active = 0;
    const counts = changes.map((delta) => (active += delta));
    return { columns, rows: values.map((row, i) => [...row.slice(0, 8), counts[periods.length - i - 1], ...row.slice(8)]) };
  });
}

function earningsHistory(
  db: Database.Database,
  interval: HistoryInterval,
  bucket: (stamp: string) => string,
  bounds: number[],
  nodeId?: string
): HistoryTable {
  const restriction = nodeId ? ' AND node_id=?' : '';
  const ids = nodeId ? [nodeId] : [];
  const periods = new Map<
    string,
    { earned: number; paid: number; bytes: number; nodes: number; payouts: number; p2p: number; subscription: number; revenueGap:number; trafficGap:number }
  >();
  for (const [table, stamp, sums] of [
    ['earn_slots', 'slot_ts', 'MAX(gap) revenueGap, SUM(earned) earned, COUNT(DISTINCT CASE WHEN earned>0 THEN node_id END) nodes'],
    ['earn_sorted', 'slot_ts', 'SUM(p2p) p2p, SUM(subscription) subscription'],
    ['use_slots', 'slot_ts', 'SUM(rx+tx+mixed) bytes, MAX(gap) trafficGap'],
    ['earn_payouts', 'ts', 'SUM(amount) paid, COUNT(*) payouts'],
  ]) {
    const found = db
      .prepare(`SELECT ${bucket(stamp)} period, ${sums} FROM ${table} WHERE ${stamp}>=? AND ${stamp}<?${restriction} GROUP BY period`)
      .all(...bounds, ...ids) as Array<{ period: string }>;
    for (const { period, ...fields } of found) {
      const row = periods.get(period) ?? { earned: 0, paid: 0, bytes: 0, nodes: 0, payouts: 0, p2p: 0, subscription: 0, revenueGap:0, trafficGap:0 };
      periods.set(period, Object.assign(row, fields));
    }
  }
  const prior = db
    .prepare(
      `SELECT (SELECT COALESCE(SUM(earned),0) FROM earn_slots WHERE slot_ts<?${restriction})-(SELECT COALESCE(SUM(amount),0) FROM earn_payouts WHERE ts<?${restriction}) balance`
    )
    .get(bounds[0], ...ids, bounds[0], ...ids) as { balance: number };
  let balance = prior.balance;
  const rows = [...periods.keys()]
    .sort()
    .map((period) => {
      const r = periods.get(period)!;
      const opening = balance;
      balance += r.earned - r.paid;
      return [
        period,
        opening / 1e6,
        r.earned / 1e6,
        r.paid / 1e6,
        balance / 1e6,
        r.bytes,
        r.nodes,
        r.payouts,
        r.p2p / 1e6,
        r.subscription / 1e6,
        (r.earned - r.p2p - r.subscription) / 1e6,
        Math.max(r.revenueGap,r.trafficGap),
      ];
    })
    .reverse();
  return {
    columns: historyColumns('earnings', interval),
    rows,
  };
}

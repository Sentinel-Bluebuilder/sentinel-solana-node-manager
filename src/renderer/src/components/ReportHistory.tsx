import { historyColumns, selectedHistoryRows } from '../../../shared/report-history';
import { ReportExport } from './ReportExport';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { keepAnswer, keptAnswer } from '../lib/kept-answers';
import type { HistoryInterval, HistoryQuery, HistoryTable, HistoryView } from '../../../shared/report-history';
import { fmtBytes, figure } from '../lib/format';
import { type Msg, msg, t } from '../i18n';
import { TablePager, usePager } from './TablePager';
import { DataViewport } from './DataViewport';

const intervals = { hour: msg('Hour'), day: msg('Day'), week: msg('Week'), month: msg('Month') };
const titles: Record<string, Msg> = {
  data_bytes: msg('Data served'),
  downloaded_bytes: msg('Downloaded'),
  uploaded_bytes: msg('Uploaded'),
  unknown_direction_bytes: msg('Unknown direction'),
  connected_seconds: msg('Connected time'),
  sessions_started: msg('Sessions started'),
  nodes_used: msg('Nodes'),
  identified_users: msg('Identified users'),
  opening_tdvpn: msg('Opening balance'),
  earned_tdvpn: msg('Earned'),
  withdrawn_tdvpn: msg('Withdrawn'),
  closing_tdvpn: msg('Closing balance'),
  earning_nodes: msg('Earning nodes'),
  withdrawals: msg('Withdrawals'),
  p2p_tdvpn: msg('Direct payments'),
  subscription_tdvpn: msg('Subscriptions'),
  unsorted_tdvpn: msg('Payment type unavailable'),
};
const payments: Record<string, Msg> = {
  subscription: msg('Subscription'),
  gb: msg('Data plan'),
  hour: msg('Hourly plan'),
  unknown: msg('Unknown'),
};
function label(key: string) {
  if (titles[key]) return t(titles[key]);
  if (key === 'week') return t('Week starting');
  if (key in intervals) return t(intervals[key as HistoryInterval]);
  const [type, unit] = key.split('_');
  return t(payments[type]) + ' / ' + t(unit === 'bytes' ? 'Data' : 'Connected time');
}
const number = figure;
const format = (key: string, v: string | number) =>
  typeof v === 'string'
    ? v
    : key.endsWith('_bytes')
      ? fmtBytes(v)
      : key.endsWith('_seconds')
        ? number.format(v / 3600) + ' h'
        : number.format(v);
const isoDay = (at: number) => new Date(at).toISOString().slice(0, 10);

export function ReportHistory({
  report,
  range,
  nodeId,
  filter,
  refresh,
  view,
  onChange,
  exportMonthly,
  context,
}: Omit<HistoryQuery, 'interval'> & {
  context?: ReactNode;
  exportMonthly?:()=>void;
  /** Goes up when the page's figures were read again. null: the page is still reading its first answer for
   * this view; the table waits for it and then reads once, instead of reading now and again right after. */
  refresh: number | null;
  view: HistoryView;
  onChange: (next: HistoryView) => void;
}) {
  const { interval, dates, breakdown = false, search = '', sort = { col: 0, desc: true } } = view;
  const setDates = (dates: HistoryView['dates']) => onChange({ ...view, dates });
  const setSort = (sort: NonNullable<HistoryView['sort']>) => onChange({ ...view, sort });
  const title = report === 'usage' ? t('Usage history') : t('Earnings history');
  const [retry, setRetry] = useState(0);
  const days = dates
    ? (Date.parse(dates.through) - Date.parse(dates.from)) / 86400000 + 1
    : { '24h': 1, '7d': 7, '30d': 30, '90d': 90, all: Infinity }[range];
  const group = interval ?? (days <= 1 ? 'hour' : days <= 14 ? 'day' : days <= 90 ? 'week' : 'month');
  const request = useMemo(
    () => ({ report, range, nodeId, filter, interval: group, ...dates }),
    [report, range, nodeId, filter, group, dates]
  );
  // The last table of this query shows at once after a remount or a window reload, and is read again underneath.
  const [result, setResult] = useState<{ request: HistoryQuery; data?: HistoryTable; failed?: boolean } | undefined>(() => {
    const kept = keptAnswer<HistoryTable>('history:' + JSON.stringify(request));
    return kept ? { request, data: kept } : undefined;
  });
  useEffect(() => {
    if (refresh === null) return;
    let active = true;
    Promise.resolve()
      .then(() => window.api.history(request))
      .then(
        (data) => {
          keepAnswer('history:' + JSON.stringify(request), data);
          if (active) setResult({ request, data });
        },
        (err: unknown) => {
          console.warn('[history] not read', err);
          if (active) setResult((old) => ({ request, failed: true, data: old?.request === request ? old.data : undefined }));
        }
      );
    return () => {
      active = false;
    };
  }, [request, refresh, retry]);
  const current = result?.request === request ? result : undefined;
  const data = current?.data;
  const rows = useMemo(() => (data ? selectedHistoryRows(data, { ...sort, search }) : []), [data, sort, search]);
  const pager = usePager(rows.length, report + '.history.pageSize');
  const basic = report === 'usage' ? 9 : 8;
  const schema = data?.columns.length ? data.columns : historyColumns(report, group);
  const columns = schema.slice(0, breakdown ? undefined : basic).filter(k=>k!=='includes_backfill');
  const backfill=data?.columns.indexOf('includes_backfill')??-1;
  return (
    <section className="card er-card report-history data-panel" aria-label={title}>
      <header className="card-header er-card-h">
        <h2 className="card-title">{title}</h2>
        <input
          type="search"
          aria-label={t('Search dates')}
          placeholder={t('Search dates')}
          value={search}
          onChange={(e) => {
            onChange({ ...view, search: e.target.value });
            pager.setPage(0);
          }}
        />
        <ReportExport
          disabled={!rows.length}
          name={[report, nodeId ?? 'fleet', group, dates?.from ?? range, dates?.through].filter(Boolean).join('-')}
          table={() => ({ columns: data!.columns, rows })}
        />
      </header>
      {context}
      <div className="report-tools">
        <div className="report-interval" role="group" aria-label={t('Group by')}>
          {Object.entries(intervals).map(([key, text]) => (
            <button
              key={key}
              aria-pressed={group === key}
              onClick={() => {
                onChange({ ...view, interval: key as HistoryInterval });
                pager.setPage(0);
              }}
            >
              {t(text)}
            </button>
          ))}
        </div>
        <label>
          <input
            type="checkbox"
            checked={breakdown}
            onChange={(e) => {
              onChange({
                ...view,
                breakdown: e.target.checked,
                sort: !e.target.checked && sort.col >= basic ? { col: 0, desc: true } : sort,
              });
            }}
          />{' '}
          {t('Payment breakdown')}
        </label>
        <details>
          <summary>{dates ? dates.from + ' – ' + dates.through : t('Custom dates')} (UTC)</summary>
          <form
            key={dates?.from + ' ' + dates?.through}
            onSubmit={(e) => {
              e.preventDefault();
              const f = new FormData(e.currentTarget);
              const from = String(f.get('from')),
                through = String(f.get('through'));
              setDates({ from, through });
              pager.setPage(0);
              e.currentTarget.closest('details')!.open = false;
            }}
          >
            <label>
              {t('From')}{' '}
              <input
                type="date"
                required
                name="from"
                max={isoDay(Date.now())}
                defaultValue={dates?.from}
                onChange={(e) => {
                  (e.target.form!.elements.namedItem('through') as HTMLInputElement).min = e.target.value;
                }}
              />
            </label>
            <label>
              {t('Through')}{' '}
              <input
                type="date"
                required
                name="through"
                min={dates?.from}
                max={isoDay(Date.now())}
                defaultValue={dates?.through ?? isoDay(Date.now())}
              />
            </label>
            <button className="btn btn-secondary btn-sm">{t('Apply')}</button>
          </form>
        </details>
        {dates && (
          <button className="er-link" onClick={() => setDates(undefined)}>
            {t('Reset dates')}
          </button>
        )}
        {exportMonthly && <button className="er-link" onClick={exportMonthly}>{t('Monthly CSV (local time)')}</button>}
        {report === 'earnings' && <small>tDVPN</small>}
      </div>
      {current?.failed && (
        <p className="er-stale" role="status">
          {t('Could not refresh history.')} <button onClick={() => setRetry((n) => n + 1)}>{t('Retry')}</button>
        </p>
      )}
      <DataViewport className="report-scroll" empty={rows.length === 0} fullPage={pager.fullPage} key={`${pager.page}:${pager.pageSize}`}>
        <table className="tbl er-table" style={{ minWidth: `${columns.length * 7}rem` }}>
          <thead>
            <tr>
              {columns.map((key, i) => (
                <th key={key} scope="col" aria-sort={sort.col === i ? (sort.desc ? 'descending' : 'ascending') : undefined}>
                  <button
                    onClick={() => {
                      setSort({ col: i, desc: i === sort.col ? !sort.desc : false });
                      pager.setPage(0);
                    }}
                  >
                    {label(key)}
                  </button>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.slice(pager.rowStart, pager.rowEnd).map((r) => (
              <tr key={r[0]}>
                {columns.map((key, i) => {
                  const value = format(key, r[i]);
                  const isBackfilled = i === 0 && backfill >= 0 && !!r[backfill];
                  return (
                    <td key={key}>
                      <span className="row-text" title={value}>
                        {value}{isBackfilled && <span className="report-gap" role="img" title={t('Includes data from before this time.')} aria-label={t('Includes data from before this time.')}> ≈</span>}
                      </span>
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
        {rows.length === 0 && (current?.failed
          ? <p className="er-none data-state" role="status">{t('Not available')}</p>
          : data ? <p className="er-none data-state" role="status">{t('No records for these dates and filters.')}</p>
            : <p className="loading-state data-state" role="status">{t('Loading')}</p>)}
      </DataViewport>
      <TablePager pager={pager} status={rows.length ? undefined : current?.failed ? 'unavailable' : !data ? 'loading' : undefined} />
    </section>
  );
}

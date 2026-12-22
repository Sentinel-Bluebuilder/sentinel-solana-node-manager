import { DataViewport } from '../../components/DataViewport';
import { useCallback, useMemo, useState } from 'react';
import type { EarningsExport, ReceiptAmounts, ReceiptFeeReport, ReceiptFeeSource } from '../../../../shared/types';
import type { PaymentType } from '../../../../shared/payments';
import { MIcon } from '../../components/MIcon';
import { NodeReportLink } from '../../components/NodeReportLink';
import { ReportExport } from '../../components/ReportExport';
import { TablePager, useInventoryScroll, usePager } from '../../components/TablePager';
import { msg, numberFormat, t } from '../../i18n';
import { countryName } from '../../lib/country-name';
import { fmtDVPNExact, fmtTokenDetail } from '../../lib/format';
import { useApp, type Route } from '../../store/app';
import { feeRate, tableName, totalsColumns, totalsValues, type FeeScope } from './FeeBreakdown';
import { place, type NodePlace } from './node-groups';
import { ReadFailed, Segmented, Skeleton, StaleLine, useRead } from './parts';
import { PaymentsCard, paymentsTitle } from './PaymentsCard';

const count = numberFormat({});
/** A large fleet splits the fees into shares under one percent: whole percents would read the same on every row. */
const share = numberFormat({ style: 'percent', maximumSignificantDigits: 2 });
/** Short like the other tables; the exact amount shows on hover. */
const Amount = ({ value }: { value: number }) => <span className="tbl-line" title={fmtTokenDetail(value) + ' tDVPN'}>{fmtDVPNExact(value)}</span>;
const SOURCES = [
  { method: 'subscription', label: msg('Subscriptions'), column: 'subscription' },
  { method: 'gb', label: msg('Per GB'), column: 'direct_per_gb' },
  { method: 'hour', label: msg('Per hour'), column: 'direct_hourly' },
  { method: 'p2p', label: msg('Direct payments'), column: 'direct_unclassified' },
  { method: 'unknown', label: msg('Unknown'), column: 'unknown_type' },
] as const;
const sourceColumns = SOURCES.flatMap(({ column }) => [`${column}_fee_tdvpn`, `${column}_payments`]);

function FeeSources({ sources }: { sources?: readonly ReceiptFeeSource[] }) {
  const entries = SOURCES.filter(({ method }) => sources?.some(source => source.method === method))
    .map(({ method, label }) => {
      const name = t(label);
      return { name, detail: method === 'p2p' ? `${name} (${t('Not reported')})` : name };
    });
  const label = entries.map(entry => entry.name).join('/');
  const title = entries.map(entry => entry.detail).join(' / ');
  return <span className="row-text er-fee-sources" title={title || t('Not available')}>{label || '—'}</span>;
}

type View = 'nodes' | PaymentType;
type OnExport = (what: EarningsExport, node?: string, search?: string, endAt?: number) => void;

/** The records behind the totals: node by node, or payment by payment with its transaction. */
export function FeeDetails({ report, scope, nodes, refresh, onExport }: {
  report?: ReceiptFeeReport;
  scope: FeeScope;
  nodes: readonly NodePlace[];
  refresh: number;
  onExport: OnExport;
}) {
  const [chosen, setChosen] = useState<View>();
  const first: PaymentType = report?.keys.includes('subscription') && !report.keys.includes('p2p') ? 'subscription' : 'p2p';
  const view = chosen ?? (scope.nodeId ? first : 'nodes');
  const title = view === 'nodes' ? t('Fees by node') : paymentsTitle(view);
  return (
    <section className="card er-card er-report-details data-panel" aria-label={title}>
      <div className="er-report-view-menu">
        <Segmented<View> label={t('Fee details')} value={view} onChange={setChosen} options={[
          ...(scope.nodeId ? [] : [['nodes', t('Nodes')] as const]),
          ['p2p', t('Direct payments')],
          ['subscription', t('Subscription payments')],
        ]} />
      </div>
      {view === 'nodes'
        ? <FeesByNode report={report} scope={scope} nodes={nodes} />
        : report
          ? <FeePayments key={view} type={view} scope={scope} refresh={refresh} onExport={onExport} />
          : <PaymentsCard key={view} type={view} range={scope.range} scopeId={scope.nodeId} embedded
              onExport={(node, search, endAt) => onExport(view, node, search, endAt)} />}
    </section>
  );
}

function FeePayments({ type, scope: { range, nodeId, end }, refresh, onExport }: { type: PaymentType; scope: FeeScope; refresh: number; onExport: OnExport }) {
  // eslint-disable-next-line react-hooks/exhaustive-deps -- a Refresh click must read again
  const payments = useRead(useCallback(async () => {
    const answer = await window.api.earnings.payments({ range, type, ...(nodeId ? { nodeId } : {}) }, end);
    return { ...answer, end: answer.end ?? end };
  }, [range, type, nodeId, end, refresh]));
  const answer = payments.data?.end === end ? payments.data : null;
  if (!answer) return (
    <>
      <header className="card-header er-card-h"><h2 className="card-title">{paymentsTitle(type)}</h2></header>
      {payments.failed ? <ReadFailed onRetry={payments.reload} error={payments.error} embedded /> : <Skeleton height={320} />}
    </>
  );
  return (
    <>
      {payments.failed && <StaleLine text={t('The fees could not be read again. These figures may be old.')} onRetry={payments.reload} error={payments.error} />}
      <PaymentsCard type={type} range={range} scopeId={nodeId} answer={answer} embedded onExport={(node, search, endAt) => onExport(type, node, search, endAt)} />
    </>
  );
}

// ─── Fees by node ───

interface Row extends ReceiptAmounts {
  nodeId: string;
  moniker: string;
  country?: string;
  where: string;
  removedAt?: number;
  sources?: ReceiptFeeSource[];
  rate: number;
}
type Sort = NonNullable<NonNullable<Extract<Route, { name: 'earnings' }>['feeNodes']>['sort']>;
type SortKey = Sort['key'];

function FeesByNode({ report, scope, nodes }: { report?: ReceiptFeeReport; scope: FeeScope; nodes: readonly NodePlace[] }) {
  const navigate = useApp(state => state.navigate);
  const initial = useApp(({ route }) => route.name === 'earnings' && !route.nodeId ? route.feeNodes : undefined);
  const [search, setSearch] = useState(initial?.search ?? '');
  const [sort, setSort] = useState<Sort>(initial?.sort ?? { key: 'fee', down: true });
  const total = report?.receipts.fee ?? 0;
  const rows = useMemo(() => {
    const places = new Map(nodes.map(node => [node.nodeId, node]));
    return (report?.byNode ?? []).map((row): Row => {
      const at = places.get(row.nodeId);
      return {
        ...row,
        // The inventory is the newest word on a managed node; a removed one keeps its ledger name.
        moniker: at?.moniker || row.moniker,
        removedAt: at ? at.removedAt : row.removedAt,
        country: at?.country,
        where: [at?.country ? countryName(at.country) : '', at ? place(at) : ''].filter(Boolean).join(', '),
        rate: row.paid > 0 ? row.fee / row.paid : -1,
      };
    });
  }, [report, nodes]);
  const shown = useMemo(() => {
    const needle = search.trim().toLocaleLowerCase();
    return rows
      .filter(row => [row.moniker, row.nodeId, row.where].some(text => text.toLocaleLowerCase().includes(needle)))
      .sort((a, b) => {
        const order = sort.key === 'moniker' ? a.moniker.localeCompare(b.moniker) : a[sort.key] - b[sort.key];
        return (sort.down ? -order : order) || a.moniker.localeCompare(b.moniker);
      });
  }, [rows, search, sort]);
  const pager = usePager(shown.length, 'earnings.fees.pageSize', initial?.page);
  const tableScroll = useInventoryScroll(pager, initial);
  function openReport(row: Row) {
    const { route } = useApp.getState();
    const viewport = tableScroll.current;
    if (route.name === 'earnings' && !route.nodeId) {
      useApp.setState({ route: {
        ...route, tab: 'fees', range: scope.range,
        feeNodes: { search, sort, page: pager.page, scroll: viewport?.scrollTop ?? 0, pageScroll: viewport?.closest('main')?.scrollTop ?? 0 },
      } });
    }
    navigate({ name: 'earnings', nodeId: row.nodeId, moniker: row.moniker, range: scope.range, tab: 'fees' });
  }
  const find = (text: string) => { setSearch(text); pager.setPage(0); };
  const head = (key: SortKey, label: string, className = 'er-r') => (
    <th scope="col" className={className} aria-sort={sort.key === key ? (sort.down ? 'descending' : 'ascending') : 'none'}>
      <button type="button" className="er-sort" onClick={() => {
        setSort(last => ({ key, down: last.key === key ? !last.down : key !== 'moniker' }));
        pager.setPage(0);
      }}>
        <span>{label}</span>
        <MIcon name={sort.key === key ? (sort.down ? 'arrow_downward' : 'arrow_upward') : 'unfold_more'} size={13} />
      </button>
    </th>
  );
  const title = t('Fees by node');
  return (
    <>
      <header className="card-header er-card-h">
        <h2 className="card-title">{title} <span className="er-unit">(tDVPN)</span></h2>
        <div className="er-tools">
          <div className="act-search er-search">
            <span className="act-search-ic" aria-hidden><MIcon name="search" size={16} /></span>
            <input className="field-input" type="search" value={search} placeholder={t('Search nodes')} aria-label={t('Search nodes')}
              onChange={event => find(event.target.value)} />
            {search && (
              <button type="button" className="act-clear" onClick={() => find('')} title={t('Clear search')} aria-label={t('Clear search')}>
                <MIcon name="close" size={14} />
              </button>
            )}
          </div>
          <ReportExport name={tableName('nodes', scope)} disabled={!shown.length} table={() => ({
            columns: ['node_id', 'node', ...totalsColumns, 'removed_at_utc', ...sourceColumns],
            rows: shown.map(row => [row.nodeId, row.moniker, ...totalsValues(row, total),
              row.removedAt === undefined ? '' : new Date(row.removedAt).toISOString(),
              ...SOURCES.flatMap<string | number>(({ method }) => {
                if (row.sources === undefined) return ['', ''];
                const part = row.sources.find(source => source.method === method);
                return [part?.fee ?? 0, part?.count ?? 0];
              }),
            ]),
          })} />
        </div>
      </header>
      <DataViewport className="report-scroll er-fee-scroll" empty={shown.length === 0} fullPage={pager.fullPage} viewportRef={tableScroll}>
        <table className="tbl er-table er-fee-table" aria-label={title}>
          <colgroup>
            <col className="er-fee-node-col" />
            <col className="er-fee-source-col" />
            <col span={6} />
          </colgroup>
          <thead>
            <tr>
              {head('moniker', t('Node'), 'er-fee-node-col node-flag-head')}
              <th scope="col" className="er-fee-source-col">{t('Payment type')}</th>
              {head('paid', t('Paid'))}
              {head('fee', t('Fee'))}
              {head('net', t('Received'))}
              {head('count', t('Payments'))}
              {head('rate', t('Fee rate'))}
              <th scope="col" className="er-r" title={t('Share of fees')} aria-label={t('Share of fees')}>{t('Share')}</th>
            </tr>
          </thead>
          <tbody>
            {shown.length === 0 && <tr><td colSpan={8} className="er-none">
              {rows.length ? t('No nodes match.') : report ? t('No fees were recorded in this period.') : t('Payment receipts are unavailable.')}
            </td></tr>}
            {shown.slice(pager.rowStart, pager.rowEnd).map(row => {
              const open = () => openReport(row);
              return (
                <tr key={row.nodeId} className="er-open" onClick={open}>
                  <th scope="row" className="er-fee-node-col er-node">
                    <NodeReportLink name={row.moniker} label={t('Fees for {name}', { name: row.moniker })} onOpen={open}
                      country={row.country} detail={[row.removedAt !== undefined && t('Removed'), row.where].filter(Boolean).join(', ')} />
                  </th>
                  <td className="er-fee-source-col"><FeeSources sources={row.sources} /></td>
                  <td className="er-r"><Amount value={row.paid} /></td>
                  <td className="er-r er-amount"><Amount value={row.fee} /></td>
                  <td className="er-r"><Amount value={row.net} /></td>
                  <td className="er-r">{count.format(row.count)}</td>
                  <td className="er-r">{feeRate(row)}</td>
                  <td className="er-r">{total > 0 ? share.format(row.fee / total) : '—'}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </DataViewport>
      <TablePager pager={pager} status={report ? undefined : 'unavailable'} />
    </>
  );
}

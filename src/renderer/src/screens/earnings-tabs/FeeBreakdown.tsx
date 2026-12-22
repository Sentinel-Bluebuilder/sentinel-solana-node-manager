import { useId, useMemo, useState, type ReactNode } from 'react';
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import type { EarningsRange, EarningsSummary, ReceiptAmounts, ReceiptFeeReport } from '../../../../shared/types';
import { CountryFlag } from '../../components/CountryFlag';
import { barLabel, peakPeriodLabel, seriesColor } from '../../components/EarningsChart';
import { ReportShareBar, ReportShareRow } from '../../components/ReportShareBar';
import { ReportChartLegend } from '../../components/ReportChartLegend';
import { ReportExport } from '../../components/ReportExport';
import { dateFormat, msg, numberFormat, t } from '../../i18n';
import { fmtChartTick, fmtChartValue, fmtDVPNExact, fmtShare, fmtTokenDetail, relativeTime } from '../../lib/format';
import { averageDays } from '../../lib/on-record';
import { PAID_BY_COLOR, PAID_BY_SHORT } from '../../lib/usage-view';
import { shares, type NodePlace, type Share } from './node-groups';
import { Segmented } from './parts';

export type FeeScope = { range: EarningsRange; nodeId?: string; end: number };
type Payment = ReceiptFeeReport['keys'][number];

const count = numberFormat({});
const feeShare = numberFormat({ style: 'percent', maximumSignificantDigits: 3 });
const clock = dateFormat({ hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const day = dateFormat({ day: 'numeric', month: 'short' });
export const feePercent = numberFormat({ style: 'percent', maximumSignificantDigits: 4 });
/** The fee as a part of what was paid; a dash when nothing was. */
export const feeRate = ({ paid, fee }: Pick<ReceiptAmounts, 'paid' | 'fee'>): string => (paid > 0 ? feePercent.format(fee / paid) : '—');

const paymentName = (type: Payment): string =>
  type === 'p2p' ? t('Direct payments') : type === 'subscription' ? t('Subscriptions') : t('Unknown');

export const totalsColumns = ['paid_tdvpn', 'fee_tdvpn', 'net_tdvpn', 'receipts', 'effective_fee_rate_pct', 'share_of_fees_pct'];
export const totalsValues = (row: ReceiptAmounts, total: number): Array<string | number> =>
  [row.paid, row.fee, row.net, row.count, row.paid > 0 ? (row.fee / row.paid) * 100 : '', total > 0 ? (row.fee / total) * 100 : ''];

export const tableName = (name: string, { range, nodeId, end }: FeeScope): string =>
  `recorded-fees-${name}-${nodeId ?? 'fleet'}-${range}-${end}`;

// ─── Fees over time ───

export function FeeTrend({ report, scope, summary }: { report?: ReceiptFeeReport; scope: FeeScope; summary: EarningsSummary }) {
  const { bars = [], amounts = [], keys = [], bucket, byPayment = [], receipts } = report ?? {};
  const title = t('Fees over time');
  const axisTime = bucket === 'hour' ? clock : day;
  const data = useMemo(() => bars.map((bar, i) => ({
    ...bar, total: amounts[i], ...Object.fromEntries(keys.map((type, k) => [type, bar.values[k]])),
  })), [bars, amounts, keys]);
  const best = data.reduce<(typeof data)[number] | undefined>((top, bar) => (bar.total.fee > (top?.total.fee ?? 0) ? bar : top), undefined);
  const days = averageDays(summary);
  return (
    <section className="card er-card" aria-label={title}>
      <header className="card-header er-card-h">
        <h2 className="card-title">{title}</h2>
        <ReportExport name={tableName('trend', scope)} disabled={!bars.length} table={() => ({
          columns: ['bucket_start_utc', 'bucket_end_utc', 'fee_tdvpn', ...keys.map(key => `${key}_fee_tdvpn`), 'paid_tdvpn', 'net_tdvpn', 'receipts'],
          rows: bars.map((bar, i) => [new Date(bar.start).toISOString(), new Date(Math.min(bar.end, scope.end)).toISOString(),
            amounts[i].fee, ...bar.values, amounts[i].paid, amounts[i].net, amounts[i].count]),
        })} />
      </header>
      <div className="er-card-b">
        {receipts && bucket && receipts.fee > 0 ? (
          <div className="er-chart">
            <ReportChartLegend
              entries={[
                ...(keys.length > 1 ? keys.map((type, i) => ({
                  id: type, label: paymentName(type), color: seriesColor(i, type),
                  value: fmtChartValue(byPayment.find(row => row.type === type)?.fee ?? 0),
                })) : []),
                { id: 'average', label: t('Average per day'), value: days === undefined ? '—' : fmtChartValue(receipts.fee / days) },
                { id: 'payment', label: t('Average per payment'), shortLabel: t('Avg / payment'), value: fmtChartValue(receipts.fee / receipts.count) },
              ]}
              peak={best && {
                id: 'peak', label: peakPeriodLabel(bucket),
                value: fmtChartValue(best.total.fee), detail: barLabel(best, bucket),
              }}
            />
            <div className="er-fee-plot" role="img" aria-label={t('Fees over time, in tDVPN')}>
              <ResponsiveContainer>
                <BarChart data={data} margin={{ top: 8, right: 8, left: 0, bottom: 0 }} barCategoryGap="18%">
                  <CartesianGrid vertical={false} stroke="var(--border)" strokeDasharray="3 5" />
                  <XAxis dataKey="start" tickFormatter={(value: number) => axisTime.format(value)} minTickGap={28} tickMargin={6}
                    tick={{ fontSize: 11, fill: 'var(--text-dim)' }} tickLine={false} axisLine={{ stroke: 'var(--border)' }} />
                  <YAxis width={52} tickFormatter={fmtChartTick}
                    tick={{ fontSize: 11, fill: 'var(--text-dim)' }} tickLine={false} axisLine={false} />
                  <Tooltip isAnimationActive={false} cursor={{ fill: 'var(--bg-card-hover)' }} content={({ active, payload }) => {
                    const bar = payload?.[0]?.payload as (typeof data)[number] | undefined;
                    if (!active || !bar) return null;
                    return (
                      <div className="node-history-tooltip">
                        <strong>{fmtTokenDetail(bar.total.fee)} tDVPN</strong>
                        <span>{barLabel(bar, bucket)}</span>
                        {keys.length > 1 && keys.map((type, i) => (bar.values[i] > 0 ? <span key={type}>{paymentName(type)}: {fmtTokenDetail(bar.values[i])}</span> : null))}
                        <span>{t('Paid')}: {fmtTokenDetail(bar.total.paid)}</span>
                        <span>{t('Received')}: {fmtTokenDetail(bar.total.net)}</span>
                        <span>{t('Payments')}: {count.format(bar.total.count)}</span>
                        <span>{t('Fee rate')}: {feeRate(bar.total)}</span>
                      </div>
                    );
                  }} />
                  {keys.map((type, i) => (
                    <Bar key={type} stackId="fees" dataKey={type} fill={seriesColor(i, type)} isAnimationActive={false} maxBarSize={36}
                      radius={i === keys.length - 1 ? [3, 3, 0, 0] : undefined} />
                  ))}
                </BarChart>
              </ResponsiveContainer>
            </div>
            <p className="er-chart-caption">
              {bucket === 'hour' ? t('tDVPN in fees per hour') : bucket === 'day' ? t('tDVPN in fees per day') : t('tDVPN in fees per week')}
              {summary.updatedAt && <span className="er-chart-note">{t('Updated {when}', { when: relativeTime(new Date(summary.updatedAt).toISOString()) })}</span>}
            </p>
          </div>
        ) : <div className="er-chart-empty er-fee-plot">{report ? t('No fees were recorded in this period.') : t('Payment receipts are unavailable.')}</div>}
      </div>
    </section>
  );
}

// ─── What the fees were paid on ───

type OpenPayment = (type: 'p2p' | 'subscriptions') => void;

function FeeShareCell({ amount, total, color, value }: { amount: number; total: number; color: string; value: string }) {
  return (
    <td className="er-share-percent">
      <span>{value}</span>
      {total > 0 && <ReportShareBar amount={amount} total={total} color={color} />}
    </td>
  );
}

const feeLayoutLabels = {
  Overview: msg('Overview'),
  Compact: msg('Compact'),
  Classic: msg('Classic'),
  Share: msg('Share'),
  Fee: msg('Fee'),
  Underline: msg('Underline'),
  Segmented: msg('Segmented'),
  'Accent rail': msg('Accent rail'),
  Centered: msg('Centered'),
  Details: msg('Details'),
};
type FeeLayout = keyof typeof feeLayoutLabels;
const feeLayouts = Object.keys(feeLayoutLabels) as FeeLayout[];

function PaymentFeeRow({ name, fee, total, color, share, method, layout, detail }: {
  name: ReactNode; fee: number; total: number; color: string; share: string; method?: boolean; layout: FeeLayout; detail?: ReactNode;
}) {
  const className = method ? 'er-fee-method' : 'er-fee-parent';
  const inline = layout === 'Classic' || layout === 'Share' || layout === 'Underline';
  const cells = <>
    <th scope="row">{name}{layout !== 'Overview' && detail}</th>
    <td className="er-share-amount">{fmtTokenDetail(fee)}
      {layout === 'Underline' && <ReportShareBar amount={fee} total={total} color={color} />}
    </td>
    {inline && layout !== 'Underline'
      ? <FeeShareCell amount={fee} total={total} color={color} value={share} />
      : <td className="er-share-percent">{share}</td>}
  </>;
  return inline ? <tr className={className}>{cells}</tr>
    : <ReportShareRow className={className} amount={fee} total={total} color={color}
        detail={layout === 'Overview' ? detail : undefined}>{cells}</ReportShareRow>;
}

function PaymentFeeTable({ report, onPayment, layout, titleId }: {
  report?: ReceiptFeeReport; onPayment: OpenPayment; layout: FeeLayout; titleId: string;
}) {
  const { directAmountsByBilling, directFeesByBilling } = report ?? {};
  const total = report?.receipts.fee ?? 0;
  const segments = report?.keys.flatMap((key, index) => {
    const row = report.byPayment.find(item => item.type === key);
    return row ? [{ key, row, label: paymentName(key), color: seriesColor(index, key) }] : [];
  }) ?? [];
  const share = (fee: number) => total > 0 ? feeShare.format(fee / total) : '—';
  return (
    <>
    <table className={`er-shares er-payment-breakdown er-fee-payments${layout === 'Overview' ? '' : ' er-fee-breakdown-table'}`}
      data-layout={layout} aria-labelledby={titleId}>
      <thead><tr>
        <th scope="col">{t('Payment')}</th>
        <th scope="col">{t('Fee')} <span className="er-unit">(tDVPN)</span></th>
        <th scope="col">{t(layout === 'Overview' ? 'Share' : 'Share of fees')}</th>
      </tr></thead>
      {segments.map(({ key, row, label, color }) => (
        <tbody key={key} aria-label={label}>
          <PaymentFeeRow layout={layout} fee={row.fee} total={total} color={color} share={share(row.fee)}
            name={
              <span className="er-share-name">
                <i className="us-dot" aria-hidden="true" style={{ background: color }} />
                {key === 'unknown' ? label : (
                  <button type="button" className="er-link" onClick={() => onPayment(key === 'p2p' ? 'p2p' : 'subscriptions')}>{label}</button>
                )}
              </span>
            } detail={
              <span className="er-fee-facts">
                <span>{t('{rate} of {paid} tDVPN', { rate: feeRate(row), paid: fmtTokenDetail(row.paid) })}</span>
                <span>{row.count === 1 ? t('{count} payment', { count: 1 }) : t('{count} payments', { count: count.format(row.count) })}</span>
              </span>
            } />
          {key === 'p2p' && (directAmountsByBilling || directFeesByBilling) && (['gb', 'hour', 'unknown'] as const).map(kind => {
            const amounts = directAmountsByBilling?.[kind];
            const fee = amounts?.fee ?? directFeesByBilling?.[kind] ?? 0;
            if (kind === 'unknown' && !(amounts?.count || fee)) return null;
            return (
              <PaymentFeeRow key={kind} layout={layout} method fee={fee} total={total}
                color={PAID_BY_COLOR[kind]} share={share(fee)}
                name={<span className="er-share-name"><i className="us-dot" aria-hidden="true" style={{ background: PAID_BY_COLOR[kind] }} />{t(PAID_BY_SHORT[kind])}</span>} />
            );
          })}
        </tbody>
      ))}
      {!segments.length && <tbody><tr><td colSpan={3} className="er-none">{report ? t('No fees were recorded in this period.') : t('Payment receipts are unavailable.')}</td></tr></tbody>}
    </table>
    {layout === 'Overview' && segments.length > 0 && (
      <footer className="er-fee-total">
        <span>{t('Total')}</span>
        <strong><bdi>{fmtTokenDetail(total)}</bdi> <small>tDVPN</small></strong>
      </footer>
    )}
    </>
  );
}

type GroupBy = 'payment' | 'hosting' | 'country';
const GROUP_TITLE = { payment: msg('Fees by payment type'), hosting: msg('Fees by hosting type'), country: msg('Fees by country') };
const GROUP_LABEL = { payment: msg('Payment'), hosting: msg('Hosting'), country: msg('Country') };

export function FeeBreakdown({ report, scope, nodes, onPayment }: {
  report?: ReceiptFeeReport;
  scope: FeeScope;
  nodes: readonly NodePlace[];
  onPayment: OpenPayment;
}) {
  const [layout, setLayout] = useState<FeeLayout>('Overview');
  const [chosen, setChosen] = useState<GroupBy>('payment');
  const titleId = useId();
  // One node has one place: only its payment types can differ.
  const by = scope.nodeId ? 'payment' : chosen;
  const total = report?.receipts.fee ?? 0;
  const list = useMemo<Share[]>(() => {
    if (!report || by === 'payment') return [];
    const places = new Map(nodes.map(node => [node.nodeId, node]));
    return shares(report.byNode.map(row => ({ ...places.get(row.nodeId), earned: row.fee })), by);
  }, [report, nodes, by]);
  const title = t(GROUP_TITLE[by]);
  return (
    <section className="card er-card er-fee-breakdown" aria-labelledby={titleId}>
      <header className="card-header er-card-h">
        <h2 className="card-title" id={titleId}>{title}</h2>
        <div className="er-fee-view-controls">
          {!scope.nodeId && <Segmented label={t('Group fees by')} value={by} onChange={setChosen}
            options={[['payment', t('Payment')], ['hosting', t('Hosting')], ['country', t('Country')]]} />}
          {by === 'payment' && <select className="field-input er-fee-layout" aria-label={t('Appearance')}
            value={layout} onChange={event => setLayout(event.target.value as FeeLayout)}>
            {feeLayouts.map(option => <option key={option} value={option}>{t(feeLayoutLabels[option])}</option>)}
          </select>}
        </div>
      </header>
      <div className="er-card-b">
        {by === 'payment' ? <PaymentFeeTable report={report} onPayment={onPayment} layout={layout} titleId={titleId} /> : (
          <table className="er-shares" aria-labelledby={titleId}>
            <thead>
              <tr>
                <th scope="col" className={by === 'country' ? 'node-flag-head' : undefined}>{t(GROUP_LABEL[by])}</th>
                <th scope="col">{t('Fee')} <span className="er-unit">(tDVPN)</span></th>
                <th scope="col">{t('Share')}</th>
              </tr>
            </thead>
            <tbody>
              {list.map((share, i) => (
                <ReportShareRow key={share.key} amount={share.amount} total={total} color={seriesColor(i, share.key)}>
                  <th scope="row">
                    <span className="er-share-name" title={share.label}>
                      {share.flag !== undefined ? <CountryFlag code={share.flag} />
                        : <i className="us-dot" aria-hidden="true" style={{ background: seriesColor(i, share.key) }} />}
                      <span className="row-text">{share.label}</span>
                    </span>
                  </th>
                  <td className="er-share-amount">{fmtDVPNExact(share.amount)}</td>
                  <td className="er-share-percent">{fmtShare(share.amount, total)}</td>
                </ReportShareRow>
              ))}
            </tbody>
            {!list.length && <tbody><tr><td colSpan={3} className="er-none">{report ? t('No fees were recorded in this period.') : t('Payment receipts are unavailable.')}</td></tr></tbody>}
          </table>
        )}
      </div>
    </section>
  );
}

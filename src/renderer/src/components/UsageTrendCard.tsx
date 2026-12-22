import { useState, type CSSProperties, type ReactNode } from 'react';
import type { EarningsBar } from '../../../shared/types';
import { usageBytes, type UsageMeasure, type UsageSplit, type UsageSummary } from '../../../shared/usage';
import { averageDays } from '../lib/on-record';
import { count, fmtShare, relativeTime } from '../lib/format';
import { duration, TRAFFIC_DIRECTION_LABELS, unitFor, withUnit } from '../lib/usage-view';
import { ReportCard } from '../screens/earnings-tabs/parts';
import { barLabel, peakPeriodLabel } from './EarningsChart';
import { HoursStrip } from './HoursStrip';
import { UsageChart } from './UsageChart';
import { type Msg, dateFormat, msg, t } from '../i18n';
import '../screens/usage.css';

// ─── Traffic over time: the whole card ───
// The Usage page, a node's Usage tab and the node's Overview all show this one card.

const clock = dateFormat({ hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const hourLabel = (hour: number): string => clock.format(new Date(2024, 0, 1, hour % 24));
const SPLITS: ReadonlyArray<readonly [UsageSplit, Msg]> = [
  ['payment', msg('Payment')], ['protocol', msg('Protocol')], ['node', msg('Node')], ['hosting', msg('Hosting')], ['country', msg('Country')], ['direction', msg('Direction')],
];

/** Every byte of a row, with those whose direction was not recorded. */
export const served = (u: { rx: number; tx: number; mixed: number }): number => usageBytes(u) + u.mixed;

function FactGroup({ label, heading, children }: { label: string; heading: boolean; children: ReactNode }) {
  if (!heading) return <>{children}</>;
  return <div className="us-history-group">
    <h3 className="card-title">{label}</h3>
    <dl className="er-chart-summary" aria-label={label}>{children}</dl>
  </div>;
}

export function UsageChartFacts({ summary, unfilteredLeases, underChart = false }: { summary: UsageSummary; unfilteredLeases: boolean; underChart?: boolean }) {
  const bytes = served(summary);
  const total = summary.measure === 'data' ? bytes : summary.seconds;
  const unit = unitFor(summary.measure, total);
  const dataUnit = unitFor('data', bytes);
  const days = averageDays(summary);
  const barTotal = (b: EarningsBar): number => b.values.reduce((s, v) => s + v, 0);
  const best = summary.bars.reduce<EarningsBar | undefined>((top, b) => (barTotal(b) > (top ? barTotal(top) : 0) ? b : top), undefined);

  const Container = underChart ? 'dl' : 'div';
  return (
    <Container className={underChart ? 'us-chart-facts us-facts-row' : 'us-chart-facts'}>
        <FactGroup label={t('Traffic')} heading={!underChart}>
          {!underChart && <div className="us-traffic-total"><dt>{t('Total')}</dt><dd>{withUnit(bytes, dataUnit)}</dd></div>}
          <div><dt>{t(TRAFFIC_DIRECTION_LABELS.tx)}</dt><dd>{withUnit(summary.tx, dataUnit)}</dd></div>
          <div><dt>{t(TRAFFIC_DIRECTION_LABELS.rx)}</dt><dd>{withUnit(summary.rx, dataUnit)}</dd></div>
          {!underChart && summary.mixed > 0 && <div><dt>{t(TRAFFIC_DIRECTION_LABELS.mixed)}</dt><dd>{withUnit(summary.mixed, dataUnit)}</dd></div>}
        </FactGroup>
      <FactGroup label={t('Trend')} heading={!underChart}>
        {/* Under the chart the legend already says the average, so the session count takes its place there. */}
        {!underChart && <div><dt>{t('Average per day')}</dt><dd>{days === undefined ? '—' : withUnit(total / days, unit)}</dd></div>}
        <div><dt>{t('Previous period')}</dt><dd>{summary.previous === undefined ? '—' : withUnit(summary.previous, unit)}</dd></div>
        {best && !underChart && (
          <div>
            <dt>{peakPeriodLabel(summary.bucket)}</dt>
            <dd title={withUnit(barTotal(best), unit)}>{barLabel(best, summary.bucket)}</dd>
          </div>
        )}
        {/* Over 30 days this would repeat the total. */}
        {!underChart && days !== undefined && summary.coversRange && summary.range !== '24h' && summary.range !== '30d' && bytes > 0 && (
          <div><dt>{t('Estimate for 30 days, at the rate of this range')}</dt><dd>{withUnit((bytes / days) * 30, dataUnit)}</dd></div>
        )}
      </FactGroup>
      <FactGroup label={t('Activity')} heading={!underChart}>
        <div><dt>{t('Sessions')}</dt><dd>{count.format(summary.sessions)}</dd></div>
        <div><dt>{t('Average per session')}</dt><dd>{summary.sessions > 0 ? duration(summary.seconds / summary.sessions) : '—'}</dd></div>
        <div>
          <dt>{t('Provider leases')}</dt>
          <dd>{summary.leaseProviders === 0 ? t('No provider leases') : summary.leaseProviders === 1 ? t('{count} leasing provider', { count: 1 }) : t('{count} leasing providers', { count: count.format(summary.leaseProviders) })}
            {unfilteredLeases && <small className="er-detail-note">{t('All payment types and protocols')}</small>}
          </dd>
        </div>
      </FactGroup>
    </Container>
  );
}

/** By local hour of day, 24 cells, midnight first. */
function BusiestHours({ hours, measure }: { hours: readonly number[]; measure: UsageMeasure }) {
  const [selected, setSelected] = useState<number | null>(null);
  const top = Math.max(...hours);
  if (!(top > 0)) return null;
  const best = hours.indexOf(top);
  const hour = selected ?? best;
  const sum = hours.reduce((total, value) => total + value, 0);
  const unit = unitFor(measure, top);
  const reading = {
    from: hourLabel(hour), to: hourLabel(hour + 1),
    amount: withUnit(hours[hour], unit), share: fmtShare(hours[hour], sum),
  };
  return (
    <HoursStrip title={t('Busiest hours')} axis={[0, 6, 12, 18].map(hourLabel)} note={hour === best
      ? t('Peak usage was {from}–{to} ({amount}, {share} of total).', reading)
      : t('From {from} to {to}, usage was {amount} ({share} of total).', reading)}>
      <div className="er-hours-cells us-hour-cells" role="group" aria-label={t('Usage by hour of the day')}>
        {hours.map((value, h) => {
          const label = `${hourLabel(h)} – ${hourLabel(h + 1)}: ${withUnit(value, unit)}`;
          return <button type="button" key={h} onClick={() => setSelected(h)} aria-pressed={hour === h}
            aria-label={label} title={label} style={{ '--hour-intensity': value > 0 ? 0.18 + 0.82 * (value / top) : 0.06 } as CSSProperties} />;
        })}
      </div>
    </HoursStrip>
  );
}

/** The facts of one node's usage, in one strip under its cards. */
export function UsageFactsStrip({ summary, unfilteredLeases }: { summary: UsageSummary; unfilteredLeases: boolean }) {
  return (
    <div className="card us-facts-strip">
      <UsageChartFacts summary={summary} unfilteredLeases={unfilteredLeases} underChart />
      {summary.mixed > 0 && (summary.split !== 'direction' || summary.measure !== 'data') && <small className="sy-caption">
        {t(TRAFFIC_DIRECTION_LABELS.mixed)}: {withUnit(summary.mixed, unitFor('data', served(summary)))}
      </small>}
    </div>
  );
}

export function UsageTrendCard({ summary, measure, nodeName, split, onSplit, toolbar, pending }: {
  /** Null while there is nothing to show: `pending` then takes the place of the chart. */
  summary: UsageSummary | null;
  /** The measure the controls stand on; the figures of the one before can still be on screen. */
  measure: UsageMeasure;
  nodeName: (id: string) => string;
  split: UsageSplit;
  onSplit: (split: UsageSplit) => void;
  toolbar?: ReactNode;
  pending?: ReactNode;
}) {
  const splits = SPLITS.filter(([key]) => key !== 'direction' || measure === 'data').map(([key, label]) => [key, t(label)] as const);
  return (
    <ReportCard title={t((summary?.measure ?? measure) === 'data' ? 'Traffic recorded over time' : 'Connected time over time')} toolbar={toolbar}
      headerClass="us-chart-header" controls={<>
        <div className="nd-hosting" role="group" aria-label={t('Split the chart by')}>
          {splits.map(([key, label]) => <button type="button" key={key} aria-pressed={split === key} onClick={() => onSplit(key)}>{label}</button>)}
        </div>
        <select className="field-input er-select us-chart-select" aria-label={t('Split the chart by')} value={split}
          onChange={event => onSplit(event.target.value as UsageSplit)}>
          {splits.map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        </select>
      </>} footer={summary && <BusiestHours hours={summary.hours} measure={summary.measure} />}>
      {pending}
      {summary && <>
        <UsageChart summary={summary} nodeName={nodeName}
          note={summary.updatedAt ? t('Updated {when}', { when: relativeTime(new Date(summary.updatedAt).toISOString()) }) : undefined} />
      </>}
    </ReportCard>
  );
}

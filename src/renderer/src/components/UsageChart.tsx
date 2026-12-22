import { useMemo } from 'react';
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import type { EarningsBar } from '../../../shared/types';
import type { UsageSummary } from '../../../shared/usage';
import { fmtChartTick } from '../lib/format';
import { averageDays } from '../lib/on-record';
import { inUnit, seriesColor, seriesName, unitFor, withUnit } from '../lib/usage-view';
import { barLabel, peakPeriodLabel } from './EarningsChart';
import { ReportChartLegend } from './ReportChartLegend';
import { dateFormat, t } from '../i18n';

// ─── Usage over time ───
// Stacked bars, one per hour, day or week, in bytes or connected time. The figures above the plot
// carry the reading, so the chart is understood without hovering (design standard, "Chart").

const clock = dateFormat({ hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const dayShort = dateFormat({ day: 'numeric', month: 'short' });

const sum = (values: readonly number[]): number => values.reduce((a, b) => a + b, 0);

interface Props {
  summary: UsageSummary;
  /** The display name of a node id, for the split by node. */
  nodeName: (id: string) => string;
  height?: number;
  note?: string;
}

export function UsageChart({ summary, nodeName, height = 220, note }: Props) {
  const { bars, keys, bucket, split, measure } = summary;
  const totals = useMemo(() => keys.map((_, i) => sum(bars.map((b) => b.values[i]))), [bars, keys]);
  const total = sum(totals);
  const best = useMemo(() => bars.reduce<EarningsBar | undefined>((top, b) => (sum(b.values) > (top ? sum(top.values) : 0) ? b : top), undefined), [bars]);
  const days = averageDays(summary);
  const unit = unitFor(measure, total);
  const plot = unitFor(measure, best ? sum(best.values) : 0);
  const data = useMemo(() => bars.map((b) => ({ ...b, ...Object.fromEntries(keys.map((_, i) => [`v${i}`, b.values[i] / plot.size])) })), [bars, keys, plot.size]);
  const firstAt = summary.firstAt;
  const axisTime = bucket === 'hour' ? clock : dayShort;
  const color = (i: number): string => seriesColor(split, keys[i], i);
  const name = (key: string): string => seriesName(split, key, nodeName);

  if (!(total > 0)) {
    return (
      <div className="er-chart-empty" style={{ height: `var(--usage-empty-height, ${height + 56}px)` }}>
        {measure === 'data' ? t('No data was served in this range.') : t('Nobody was connected in this range.')}
      </div>
    );
  }

  const per = bucket === 'hour' ? t('{unit} per hour', { unit: plot.name }) : bucket === 'day' ? t('{unit} per day', { unit: plot.name }) : t('{unit} per week', { unit: plot.name });
  return (
    <div className="er-chart">
      <ReportChartLegend
        entries={keys.map((key, i) => ({
          id: key, label: name(key), color: color(i), value: inUnit(totals[i], unit), unit: unit.name,
        }))}
        average={{ id: 'average', label: t('Average per day'), value: days === undefined ? '—' : inUnit(total / days, unit), unit: days === undefined ? undefined : unit.name }}
        peak={best && {
          id: 'peak', label: peakPeriodLabel(bucket),
          value: inUnit(sum(best.values), unit), unit: unit.name, detail: barLabel(best, bucket),
        }}
      />
      <div style={{ width: '100%', height: `var(--usage-plot-height, ${height}px)` }} role="img" aria-label={measure === 'data' ? t('Traffic recorded over time') : t('Connected time over time')}>
        <ResponsiveContainer>
          <BarChart data={data} margin={{ top: 8, right: 8, left: 0, bottom: 0 }} barCategoryGap="18%">
            <CartesianGrid vertical={false} stroke="var(--border)" strokeDasharray="3 5" />
            <XAxis dataKey="start" tickFormatter={(v: number) => axisTime.format(v)} minTickGap={28} tickMargin={6}
              tick={{ fontSize: 11, fill: 'var(--text-dim)' }} tickLine={false} axisLine={{ stroke: 'var(--border)' }} />
            <YAxis width={52} allowDecimals tickFormatter={fmtChartTick}
              tick={{ fontSize: 11, fill: 'var(--text-dim)' }} tickLine={false} axisLine={false} />
            <Tooltip cursor={{ fill: 'var(--bg-card-hover)' }} isAnimationActive={false} content={({ active, payload }) => {
              const bar = payload?.[0]?.payload as EarningsBar | undefined;
              if (!active || !bar) return null;
              if (firstAt !== undefined && bar.end <= firstAt && sum(bar.values) === 0) {
                return <div className="node-history-tooltip"><strong>{barLabel(bar, bucket)}</strong>
                  <span>{t('Tracked since {date}', { date: dayShort.format(firstAt) })}</span></div>;
              }
              return (
                <div className="node-history-tooltip">
                  <strong>{withUnit(sum(bar.values), plot)}</strong>
                  <span>{barLabel(bar, bucket)}</span>
                  {keys.length > 1 && keys.map((k, i) => (bar.values[i] > 0 ? <span key={k}>{name(k)}: {withUnit(bar.values[i], plot)}</span> : null))}
                </div>
              );
            }} />
            {keys.map((k, i) => (
              <Bar key={k} stackId="used" dataKey={`v${i}`} fill={color(i)} isAnimationActive={false} maxBarSize={36}
                radius={i === keys.length - 1 ? [3, 3, 0, 0] : undefined} />
            ))}
          </BarChart>
        </ResponsiveContainer>
      </div>
      <p className="er-chart-caption">
        {per}
        {note && <span className="er-chart-note">{note}</span>}
      </p>
    </div>
  );
}

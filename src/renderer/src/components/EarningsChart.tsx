import { useMemo } from 'react';
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import type { EarningsBar, EarningsSummary } from '../../../shared/types';
import { OTHER_KEY } from '../../../shared/earnings-range';
import { averageDays } from '../lib/on-record';
import { countryName } from '../lib/country-name';
import { fmtChartTick, fmtChartValue, fmtDVPNExact } from '../lib/format';
import { dateFormat, t } from '../i18n';
import { ReportChartLegend } from './ReportChartLegend';

// ─── Earnings over time ───
// Stacked bars, one per hour, day or week. The figures above the plot carry the reading, so the
// chart is understood without hovering (design standard, section F "Chart").

/** Series colours in the standard's order: three steps of the brand blue; grey for Other. */
const SERIES = ['var(--series-1)', 'var(--series-2)', 'var(--series-3)'] as const;

const clock = dateFormat({ hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const dayShort = dateFormat({ day: 'numeric', month: 'short' });
const dayLong = dateFormat({ weekday: 'short', day: 'numeric', month: 'short' });

/** The name of a chart series: a payment type, hosting, a country, or everything together. */
export function seriesName(key: string): string {
  if (key === 'p2p') return t('P2P payments');
  if (key === 'subscription') return t('Subscriptions');
  if (key === 'unsorted') return t('Payment type unavailable');
  if (key === 'cloud') return t('Cloud');
  if (key === 'local') return t('Local');
  if (key === 'all') return t('All nodes');
  if (key === OTHER_KEY) return t('Other');
  return /^[A-Z]{2}$/.test(key) ? countryName(key) : t('Unknown');
}

/** A payment type keeps its colour wherever it is shown, also alone; other series take theirs by position. */
const KEY_COLOR: Record<string, string> = { subscription: SERIES[0], p2p: SERIES[1], unsorted: 'var(--series-other)', [OTHER_KEY]: 'var(--series-other)' };
export const seriesColor = (index: number, key = ''): string => KEY_COLOR[key] ?? SERIES[index % SERIES.length];

/** "14:00 – 15:00", "Sat 12 Dec" or "7 Dec – 13 Dec". */
export function barLabel(bar: Pick<EarningsBar, 'start' | 'end'>, bucket: EarningsSummary['bucket']): string {
  if (bucket === 'hour') return `${dayShort.format(bar.start)}, ${clock.format(bar.start)} – ${clock.format(bar.end)}`;
  if (bucket === 'day') return dayLong.format(bar.start);
  return `${dayShort.format(bar.start)} – ${dayShort.format(bar.end - 1)}`;
}

export function peakPeriodLabel(bucket: EarningsSummary['bucket']): string {
  return bucket === 'hour' ? t('Peak hour') : bucket === 'day' ? t('Peak day') : t('Peak week');
}

const sum = (values: readonly number[]): number => values.reduce((a, b) => a + b, 0);

interface Props {
  summary: EarningsSummary;
  height?: number;
  /** A short line at the end of the caption, such as when the figures were last read. */
  note?: string;
}

export function EarningsChart({ summary, height = 220, note }: Props) {
  const { bars, keys, bucket } = summary;
  const data = useMemo(() => bars.map((b) => ({ ...b, ...Object.fromEntries(keys.map((k, i) => [`v${i}`, b.values[i]])) })), [bars, keys]);
  const totals = useMemo(() => keys.map((_, i) => sum(bars.map((b) => b.values[i]))), [bars, keys]);
  const best = useMemo(() => bars.reduce<EarningsBar | undefined>((top, b) => (sum(b.values) > (top ? sum(top.values) : 0) ? b : top), undefined), [bars]);
  const days = averageDays(summary);
  const axisTime = bucket === 'hour' ? clock : dayShort;

  if (!(summary.earned > 0)) {
    return (
      <div className="er-chart-empty" style={{ height: height + 56 }}>
        {t('Nothing was earned in this range.')}
      </div>
    );
  }

  return (
    <div className="er-chart">
      <ReportChartLegend
        entries={keys.map((key, i) => ({
          id: key, label: key === 'all' ? t('Total') : seriesName(key), color: seriesColor(i, key), value: fmtChartValue(totals[i]),
        }))}
        average={{ id: 'average', label: t('Average per day'), value: days === undefined ? '—' : fmtChartValue(summary.earned / days) }}
        peak={best && {
          id: 'peak', label: peakPeriodLabel(bucket),
          value: fmtChartValue(sum(best.values)), detail: barLabel(best, bucket),
        }}
      />
      <div style={{ width: '100%', height }} role="img" aria-label={t('Earnings over time, in tDVPN')}>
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
              return (
                <div className="node-history-tooltip">
                  <strong>{fmtDVPNExact(sum(bar.values))} tDVPN</strong>
                  <span>{barLabel(bar, bucket)}</span>
                  {keys.length > 1 && keys.map((k, i) => (bar.values[i] > 0 ? <span key={k}>{seriesName(k)}: {fmtDVPNExact(bar.values[i])}</span> : null))}
                  {bar.gap && sum(bar.values) > 0 && <span>{t('Includes earnings from before this time.')}</span>}
                </div>
              );
            }} />
            {keys.map((k, i) => (
              <Bar key={k} stackId="earned" dataKey={`v${i}`} fill={seriesColor(i, k)} isAnimationActive={false} maxBarSize={36}
                radius={i === keys.length - 1 ? [3, 3, 0, 0] : undefined} />
            ))}
          </BarChart>
        </ResponsiveContainer>
      </div>
      <p className="er-chart-caption">
        {bucket === 'hour' ? t('tDVPN recorded per hour') : bucket === 'day' ? t('tDVPN recorded per day') : t('tDVPN recorded per week')}
        {note && <span className="er-chart-note">{note}</span>}
      </p>
    </div>
  );
}

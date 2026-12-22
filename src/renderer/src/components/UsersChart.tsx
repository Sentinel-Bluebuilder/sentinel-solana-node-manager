import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import type { EarningsBar, EarningsBucket } from '../../../shared/types';
import type { UsagePeople } from '../../../shared/usage';
import { barLabel } from './EarningsChart';
import { ReportChartLegend } from './ReportChartLegend';
import { fmtChartTick, count as countFormat } from '../lib/format';
import { dateFormat, numberFormat, t } from '../i18n';

// ─── Users over time ───
// People per hour, day or week, returning and new ones stacked: the only split of users that adds up,
// because one person can use two payment types, protocols or nodes. One user is one wallet.

const clock = dateFormat({ hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const dayShort = dateFormat({ day: 'numeric', month: 'short' });
const whole = countFormat;

const averageUsers = numberFormat({ maximumFractionDigits: 1 });
const fractionalUsers = numberFormat({ maximumSignificantDigits: 2 });
export const averageUsersText = (mean: number): string => (mean < 1 ? fractionalUsers : averageUsers).format(mean);
export const mostUsersLabel = (bucket: EarningsBucket): string =>
  bucket === 'hour' ? t('Most users in an hour') : bucket === 'day' ? t('Most users in a day') : t('Most users in a week');
const usersOf = (bar: EarningsBar): number => bar.values[0] + bar.values[1];

const RETURNING = 'var(--series-1)';
const FRESH = 'var(--series-2)';

export function UsersChart({ people, bucket, height = 180, showLegend = false, showCaption = true, note }: {
  people: UsagePeople;
  bucket: EarningsBucket;
  height?: number;
  showLegend?: boolean;
  showCaption?: boolean;
  /** A short line at the end of the caption, such as who is connected now. */
  note?: string;
}) {
  const { bars } = people;
  if (people.users === 0) {
    const empty = <div className="er-chart-empty" style={{ height: height + (showCaption ? 24 : 0) }}>{people.unnamed > 0 ? t('The nodes did not report who the users are.') : t('Nobody was connected in this range.')}</div>;
    // Somebody can be connected now who is not named, so the line about now stays.
    return note ? <div className="er-chart">{empty}<p className="er-chart-caption"><span className="er-chart-note">{note}</span></p></div> : empty;
  }
  const axisTime = bucket === 'hour' ? clock : dayShort;
  const best = bars.reduce<EarningsBar | undefined>((top, b) => (usersOf(b) > (top ? usersOf(top) : 0) ? b : top), undefined);
  const mean = bars.length ? bars.reduce((sum, b) => sum + usersOf(b), 0) / bars.length : 0;
  const data = bars.map((b) => ({ ...b, returning: b.values[0], fresh: b.values[1] }));
  return (
    <div className="er-chart">
      {showLegend && <ReportChartLegend
        entries={[
          { id: 'returning', label: t('Returning'), color: RETURNING, value: whole.format(people.returning) },
          { id: 'new', label: t('New'), color: FRESH, value: whole.format(people.fresh) },
        ]}
        average={{
          id: 'average', label: bucket === 'hour' ? t('Average hourly users') : bucket === 'day' ? t('Average daily users') : t('Average weekly users'),
          value: averageUsersText(mean),
        }}
        peak={best && {
          id: 'peak', label: mostUsersLabel(bucket),
          value: whole.format(usersOf(best)), detail: barLabel(best, bucket),
        }}
      />}
      <div style={{ width: '100%', height }} role="img" aria-label={t('Users over time')}>
        <ResponsiveContainer>
          <BarChart data={data} margin={{ top: 8, right: 8, left: 0, bottom: 0 }} barCategoryGap="18%">
            <CartesianGrid vertical={false} stroke="var(--border)" strokeDasharray="3 5" />
            <XAxis dataKey="start" tickFormatter={(v: number) => axisTime.format(v)} minTickGap={28} tickMargin={6}
              tick={{ fontSize: 11, fill: 'var(--text-dim)' }} tickLine={false} axisLine={{ stroke: 'var(--border)' }} />
            {/* People are counted in whole numbers. */}
            <YAxis width={52} allowDecimals={false} tickFormatter={fmtChartTick}
              tick={{ fontSize: 11, fill: 'var(--text-dim)' }} tickLine={false} axisLine={false} />
            <Tooltip cursor={{ fill: 'var(--bg-card-hover)' }} isAnimationActive={false} content={({ active, payload }) => {
              const bar = payload?.[0]?.payload as EarningsBar | undefined;
              if (!active || !bar) return null;
              const [returning, fresh] = bar.values;
              return (
                <div className="node-history-tooltip">
                  <strong>{returning + fresh === 1 ? t('{count} user', { count: 1 }) : t('{count} users', { count: whole.format(returning + fresh) })}</strong>
                  <span>{barLabel(bar, bucket)}</span>
                  {fresh > 0 && <span>{t('New')}: {whole.format(fresh)}</span>}
                  {returning > 0 && <span>{t('Returning')}: {whole.format(returning)}</span>}
                </div>
              );
            }} />
            <Bar stackId="users" dataKey="returning" fill={RETURNING} isAnimationActive={false} maxBarSize={36} />
            <Bar stackId="users" dataKey="fresh" fill={FRESH} isAnimationActive={false} maxBarSize={36} radius={[3, 3, 0, 0]} />
          </BarChart>
        </ResponsiveContainer>
      </div>
      {showCaption && <p className="er-chart-caption">{bucket === 'hour' ? t('Users per hour') : bucket === 'day' ? t('Users per day') : t('Users per week')}{note && <span className="er-chart-note">{note}</span>}</p>}
    </div>
  );
}

import { useId, useMemo, type ReactNode } from 'react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { dateFormat, t } from '../i18n';
import { sessionsText } from '../lib/users';
import { MIcon } from './MIcon';

export interface PeerSample {
  ts: number;
  peers: number;
}

interface Props {
  /** Time-ordered samples (ascending by ts). Empty-safe. */
  samples: PeerSample[];
  /**
   * Time window the caller wants rendered. Controls the X-axis domain so
   * a sparse history still shows a proper time range instead of only
   * spanning the bars it actually has.
   */
  windowMs: number;
  /** Inclusive upper edge of the x-axis (defaults to now). */
  endMs?: number;
  /**
   * Lower bound of meaningful data — typically the node's startedAt. When
   * provided and later than `endMs - windowMs`, the X-axis starts here
   * instead of stretching back into a period where no node existed.
   * Without this clamp a fresh node renders one bar floating in 24 h of
   * empty axis, which the user sees as a distorted chart.
   */
  minStartMs?: number;
  height?: number;
  /**
   * Minimum Y-axis headroom for recorded samples.
   */
  minScale?: number;
  emptyLabel?: ReactNode;
}

const minute = 60_000;
const day = 24 * 60 * minute;
const clockTime = dateFormat({ hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const calendarDay = dateFormat({ month: 'short', day: 'numeric' });
const hoverTime = dateFormat({
  month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});

function timeTicks(start: number, end: number) {
  const span = end - start;
  const midnight = new Date(start);
  midnight.setHours(0, 0, 0, 0);
  const ticks: number[] = [];
  if (span > 2 * day) {
    for (const date = midnight; date.getTime() <= end; date.setDate(date.getDate() + 1)) {
      if (date.getTime() >= start) ticks.push(date.getTime());
    }
  } else {
    const stepMinutes = [1, 2, 5, 10, 15, 30, 60, 120, 180, 240, 360, 720].find(m => span <= 6 * m * minute) ?? 720;
    const step = stepMinutes * minute;
    const first = midnight.getTime() + Math.ceil((start - midnight.getTime()) / step) * step;
    for (let ts = first; ts <= end; ts += step) ticks.push(ts);
  }
  return ticks;
}

export function PeerHistoryChart({
  samples,
  windowMs,
  endMs,
  minStartMs,
  height = 160,
  minScale = 10,
  emptyLabel = t('No session readings in this range.'),
}: Props) {
  const end = endMs ?? Date.now();
  const start = Math.max(end - windowMs, Math.min(minStartMs ?? -Infinity, end));
  const data = useMemo(() => samples.filter(s => s.ts >= start && s.ts <= end), [samples, start, end]);
  const gradient = useId().replace(/:/g, '');
  if (!data.length) {
    return <div className="peer-history-empty">
      <MIcon name="timeline" size={23} />
      <div role="status">{emptyLabel}</div>
    </div>;
  }
  const domainStart = Math.min(start, end - minute);
  const ticks = timeTicks(domainStart, end);
  const axisTime = end - domainStart > 2 * day ? calendarDay : clockTime;
  const peak = data.reduce((max, s) => Math.max(max, s.peers), minScale);
  const magnitude = 10 ** Math.floor(Math.log10(Math.max(1, peak / 4)));
  const step = magnitude * ([1, 2, 5, 10].find(n => n * magnitude >= peak / 4) ?? 10);
  const yTicks = Array.from({ length: Math.ceil(peak / step) + 1 }, (_, i) => i * step);
  const ceiling = yTicks[yTicks.length - 1];

  return (
    <div className="peer-history-frame" style={{ height }}>
      <ResponsiveContainer className="peer-history-plot">
        <BarChart data={data} margin={{ top: 10, right: 14, left: 0, bottom: 1 }}>
          <defs>
            <linearGradient id={gradient} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="var(--series-2)" stopOpacity={0.95} />
              <stop offset="100%" stopColor="var(--series-2)" stopOpacity={0.25} />
            </linearGradient>
          </defs>
          <CartesianGrid stroke="var(--border)" strokeDasharray="2 3" vertical={false} />
          <XAxis dataKey="ts" type="number" scale="time" domain={[domainStart, end]} ticks={ticks}
            tickFormatter={ts => axisTime.format(ts)} minTickGap={18} tickMargin={8}
            tick={{ fill: 'var(--text-dim)', fontSize: 11 }} tickLine={false} axisLine={{ stroke: 'var(--border)' }} />
          <YAxis domain={[0, ceiling]} ticks={yTicks} allowDecimals={false} interval={0}
            width={Math.max(28, String(ceiling).length * 8 + 12)} tickMargin={6}
            tick={{ fill: 'var(--text-dim)', fontSize: 11 }} tickLine={false} axisLine={false} />
          <Tooltip cursor={{ fill: 'var(--accent)', fillOpacity: 0.08 }}
            isAnimationActive={false} content={({ active, payload }) => {
              const point: PeerSample | undefined = payload?.[0]?.payload;
              if (!active || !point) return null;
              return <div className="node-history-tooltip">
                <strong>{sessionsText(point.peers)}</strong>
                <span>{hoverTime.format(point.ts)}</span>
              </div>;
            }} />
          <Bar dataKey="peers" fill={`url(#${gradient})`} radius={[3, 3, 0, 0]}
            maxBarSize={18} isAnimationActive={false} />
        </BarChart>
      </ResponsiveContainer>
      {data.every(point => point.peers === 0) && <div className="peer-history-zero" role="status">{sessionsText(0)}</div>}
    </div>
  );
}

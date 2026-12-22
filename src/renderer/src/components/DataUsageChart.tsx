import { useMemo } from 'react';
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import type { MetricsSample } from '../../../shared/types';
import { fmtBytes } from '../lib/format';
import { dateFormat, t } from '../i18n';

type UsageSample = Pick<MetricsSample, 'ts' | 'transfer'>;
const hour = 3_600_000;
const clock = dateFormat({ hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const dated = dateFormat({ month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

export function DataUsageChart({ samples, windowMs, end }: { samples: UsageSample[]; windowMs: number; end: number }) {
  const interval = windowMs <= hour ? 2 * 60_000 : windowMs <= 24 * hour ? hour : 6 * hour;
  const { buckets, received, sent, count } = useMemo(() => {
    const start = end - windowMs;
    const midnight = new Date(start);
    midnight.setHours(0, 0, 0, 0);
    const first = midnight.getTime() + Math.floor((start - midnight.getTime()) / interval) * interval;
    const buckets = Array.from({ length: Math.ceil((end - first) / interval) }, (_, i) => ({
      start: first + i * interval, received: 0, sent: 0, readings: 0,
    }));
    let received = 0, sent = 0, count = 0;
    for (const { ts, transfer } of samples) {
      if (!transfer || ts <= start || ts > end) continue;
      const bucket = buckets[Math.ceil((ts - first) / interval) - 1];
      bucket.received += transfer.received;
      bucket.sent += transfer.sent;
      bucket.readings++;
      received += transfer.received;
      sent += transfer.sent;
      count++;
    }
    return { buckets, received, sent, count };
  }, [samples, end, interval, windowMs]);
  const axisTime = windowMs >= 24 * hour ? dated : clock;
  const intervalLabel = interval < hour ? t('2 min') : interval === hour ? t('1 hour') : t('6 hours');
  return (
    <div className="node-usage" aria-label={t('Observed VPN data transfer')}>
      <div className="node-usage-summary">
        <div><small>{t('Observed transfer')}</small><strong>{count ? fmtBytes(received + sent) : '—'}</strong></div>
        <div><small><i className="usage-in" />{t('Received')}</small><b>{count ? fmtBytes(received) : '—'}</b></div>
        <div><small><i className="usage-out" />{t('Sent')}</small><b>{count ? fmtBytes(sent) : '—'}</b></div>
      </div>
      {count ? (
        <div className="node-usage-plot">
          <ResponsiveContainer>
            <BarChart data={buckets} margin={{ top: 6, right: 6, left: 0, bottom: 0 }} barCategoryGap="16%">
              <CartesianGrid vertical={false} stroke="var(--border)" strokeDasharray="3 5" />
              <XAxis dataKey="start" tickFormatter={v => axisTime.format(v)} minTickGap={25}
                tick={{ fontSize: 10, fill: 'var(--text-dim)' }} tickLine={false} axisLine={false} />
              <YAxis width={50} domain={[0, (max: number) => Math.max(1, max)]} allowDecimals={false}
                tickFormatter={v => fmtBytes(v)} tick={{ fontSize: 10, fill: 'var(--text-dim)' }} tickLine={false} axisLine={false} />
              <Tooltip cursor={{ fill: 'var(--bg-card-hover)' }} isAnimationActive={false} content={({ active, payload }) => {
                const bucket: typeof buckets[number] | undefined = payload?.[0]?.payload;
                if (!active || !bucket) return null;
                return <div className="node-history-tooltip">
                  <strong>{dated.format(Math.max(end - windowMs, bucket.start))} – {clock.format(Math.min(end, bucket.start + interval))}</strong>
                  {bucket.readings ? <><span>{t('Received: {received}', { received: fmtBytes(bucket.received) })}</span><span>{t('Sent: {sent}', { sent: fmtBytes(bucket.sent) })}</span></> : <span>{t('No readings')}</span>}
                </div>;
              }} />
              <Bar stackId="usage" dataKey="received" fill="var(--usage-in)" isAnimationActive={false} />
              <Bar stackId="usage" dataKey="sent" fill="var(--usage-out)" isAnimationActive={false} />
            </BarChart>
          </ResponsiveContainer>
        </div>
      ) : <div className="node-usage-empty">{t('No transfer readings in this range. Recording starts after two successful session polls.')}</div>}
      {count > 0 && <small className="node-usage-caption">{t('Observed bytes per {intervalLabel}', { intervalLabel })}</small>}
    </div>
  );
}

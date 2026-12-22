import '../../components/report-pair.css';
import { HoursStrip } from '../../components/HoursStrip';
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import type { EarningsRange, EarningsSplit, EarningsSummary } from '../../../../shared/types';
import type { PaymentType } from '../../../../shared/payments';
import { MIcon } from '../../components/MIcon';
import { EarningsChart } from '../../components/EarningsChart';
import { fmtDVPNExact, relativeTime, shortAddr } from '../../lib/format';
import { dateFormat, t } from '../../i18n';
import { useApp } from '../../store/app';

// ─── Parts shared by the tabs of the Earnings page ───

export function Segmented<T extends string>({ label, value, options, onChange }: { label: string; value: T|undefined; options: ReadonlyArray<readonly [T, string, number?]>; onChange: (v: T) => void }) {
  return (
    <div className="nd-hosting" role="group" aria-label={label}>
      {options.map(([key, text, count]) => (
        <button type="button" key={key} aria-pressed={value === key} onClick={() => onChange(key)}>
          {text}
          {count !== undefined && <span>{count}</span>}
        </button>
      ))}
    </div>
  );
}

export function Figure({ label, value, hint, unit = 'tDVPN' }: { label: string; value: string; hint?: string; unit?: string | null }) {
  return (
    <div className="er-kpi">
      <div className="er-label">
        {label}{unit && <> <span className="er-unit">({unit})</span></>}
      </div>
      <div className="er-figure" title={hint}>{value}</div>
    </div>
  );
}

export function Skeleton({ height }: { height: number }) {
  // One plain line without a card around it: empty boxes read as a broken page (owner, 2026-12-19).
  return (
    <div className="er-skeleton loading-region" data-skeleton style={{ height }} role="status" aria-busy="true">
      <span className="er-skeleton-label"><span className="boot-pending-ring" aria-hidden="true" />{t('Loading')}</span>
    </div>
  );
}

/** Stands where a chart will be, at the chart's size, so the card does not move when the figures arrive. */
export const ChartLoading = () => (
  <div className="er-chart-loading loading-region" role="status" aria-busy="true">
    <span className="er-skeleton-label"><span className="boot-pending-ring" aria-hidden="true" />{t('Loading')}</span>
  </div>
);

/** The fee report while it is read: one line, never empty report boxes. */
export function PaymentReportSkeleton() {
  return <Skeleton height={320} />;
}

/** Copies an address or a signature; the tick shows for a moment. */
export function CopyButton({ text, title, label }: { text: string; title: string; label: string }): JSX.Element {
  const [copied, setCopied] = useState(false);
  const copy = (): void => {
    navigator.clipboard.writeText(text).then(
      () => {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1500);
      },
      (err: unknown) => {
        // A refused copy said nothing at all (screen audit 2026-12-16).
        console.warn('earnings: copy failed', err);
        useApp.getState().pushToast({ tone: 'error', title: t('Could not copy'), body: t('Select the text to copy it manually.') });
      },
    );
  };
  return (
    <button type="button" className="er-copy" onClick={copy} title={copied ? t('Copied') : title} aria-label={label}>
      <MIcon name={copied ? 'check' : 'content_copy'} size={13} />
    </button>
  );
}

/** A transaction: opens the explorer, and can be copied. */
export function TxLink({ hash }: { hash: string }) {
  const short = shortAddr(hash, 5, 4);
  return (
    <span className="er-tx-cell">
      <a className="er-tx" title={hash} href={`https://explorer.solana.com/tx/${encodeURIComponent(hash)}?cluster=devnet`} target="_blank" rel="noreferrer"
        aria-label={t('View transaction {hash} on Solana Explorer', { hash: short })}>
        <span>{short}</span><MIcon name="open_in_new" size={13} />
      </a>
      <CopyButton text={hash} title={t('Copy the transaction signature')} label={t('Copy transaction signature {hash}', { hash: short })} />
    </span>
  );
}

/** An account on chain: opens the explorer, and can be copied. */
export function Address({ address, copy = true }: { address: string; copy?: boolean }) {
  const short = shortAddr(address, 4, 4);
  return (
    <span className="er-tx-cell">
      <a className="er-tx" title={address} href={`https://explorer.solana.com/address/${encodeURIComponent(address)}?cluster=devnet`} target="_blank" rel="noreferrer"
        aria-label={t('View {address} on Solana Explorer', { address: short })}>
        <span>{short}</span>
      </a>
      {copy && <CopyButton text={address} title={t('Copy the address')} label={t('Copy address {address}', { address: short })} />}
    </span>
  );
}

// ─── Reading ───

export interface Read<T> {
  data: T | null;
  failed: boolean;
  error?: string;
  reload: () => void;
}

export { forgetKeptAnswers, keepAnswer, keptAnswer } from '../../lib/kept-answers';
import { every } from '../../lib/every';
import { keepAnswer, keptAnswer } from '../../lib/kept-answers';

/**
 * Reads now, once a minute (at the away pace while nobody looks, lib/every.ts), and after changes. The last answer stays on screen while the next one loads. `read` must
 * be stable. With `cacheKey` (every input of the read in it), a remount starts from the last answer of that key.
 */
export function useRead<T>(read: () => Promise<T>, cacheKey?: string): Read<T> {
  const [state, setState] = useState<Omit<Read<T>, 'reload'>>(() => {
    const kept = cacheKey === undefined ? undefined : keptAnswer<T>(cacheKey);
    return { data: (kept as T | undefined) ?? null, failed: false };
  });
  const request = useRef(0);
  const keyRef = useRef(cacheKey);
  keyRef.current = cacheKey;
  const reload = useCallback(() => {
    const mine = ++request.current;
    Promise.resolve()
      .then(read)
      .then(
        (data) => {
          if (mine !== request.current) return;
          if (keyRef.current !== undefined) keepAnswer(keyRef.current, data);
          setState({ data, failed: false });
        },
        (err: unknown) => {
          console.warn('earnings: read failed', err);
          if (mine === request.current) setState((s) => ({ ...s, failed: true, error: err instanceof Error ? err.message : undefined }));
        },
      );
  }, [read]);
  useEffect(() => {
    reload();
    const loop = every(reload, 60_000);
    let soon: number | undefined;
    const off = window.api.events.onChanged(() => {
      window.clearTimeout(soon);
      soon = window.setTimeout(reload, 600);
    });
    return () => {
      request.current++;
      loop.stop();
      window.clearTimeout(soon);
      off();
    };
  }, [reload]);
  return { ...state, reload };
}

/** The ledger's answer for one payment type. `refresh` counts the page's Refresh clicks. */
export function useTypeSummary(type: PaymentType, range: EarningsRange, refresh: number, nodeId?:string, split: EarningsSplit = 'payment'): Read<EarningsSummary> {
  // eslint-disable-next-line react-hooks/exhaustive-deps -- a Refresh click must read again
  return useRead(useCallback(() => window.api.earnings.summary({ range, split, payment: type, ...(nodeId?{nodeId}:{}) }), [type, range, refresh, nodeId, split]),
    `summary:${type}:${range}:${nodeId ?? ''}:${split}`);
}

export function ReadFailed({ onRetry, error, embedded = false }: { onRetry: () => void; error?: string; embedded?: boolean }) {
  return (
    <div className={embedded ? 'er-card-b' : 'card'}>
      <div className="empty-state" role="alert">
        <MIcon name="error" size={24} />
        <div className="empty-state-title">{t('The earnings could not be read')}</div>
        {error && <div className="empty-state-body">{t(error)}</div>}
        <button type="button" className="btn btn-secondary" onClick={onRetry}>{t('Retry')}</button>
      </div>
    </div>
  );
}

export function StaleLine({ text, onRetry, error }: { text: string; onRetry: () => void; error?: string }) {
  return (
    <p className="er-stale" role="status">
      <MIcon name="error" size={15} />
      <span>{text}{error && <span> {t(error)}</span>}</span>
      <button type="button" className="er-link" onClick={onRetry}>{t('Retry')}</button>
    </p>
  );
}

const clock = dateFormat({ hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
/** A local hour of the day as a clock time; the date is irrelevant. */
const hourLabel = (hour: number): string => clock.format(new Date(2024, 0, 1, hour % 24));
/** Earnings by local hour of day, 24 cells: when users pay. Read without hovering from the line under it. */
function BusiestHours({ hours }: { hours: readonly number[] }) {
  const top = Math.max(...hours);
  if (!(top > 0)) return null;
  const best = hours.indexOf(top);
  return (
    <HoursStrip title={t('Earnings by hour')} axis={[0, 6, 12, 18].map(hourLabel)}
      note={t('Most is earned between {from} and {to}.', { from: hourLabel(best), to: hourLabel(best + 1) })}>
      <div className="er-hours-cells" role="img" aria-label={t('Earnings by hour of the day')}>
        {hours.map((v, h) => (
          <i key={h} style={{ opacity: v > 0 ? 0.18 + 0.82 * (v / top) : 0.06 }} title={`${hourLabel(h)} – ${hourLabel(h + 1)}: ${fmtDVPNExact(v)} tDVPN`} />
        ))}
      </div>
    </HoursStrip>
  );
}

/** Older day buckets can keep a payment type's total without its hours: the hours are shown only when they add up to it. */
export const hoursComplete = (s: EarningsSummary): boolean =>
  Math.round(s.hours.reduce((sum, value) => sum + value, 0) * 1e6) === Math.round(s.earned * 1e6);

/** The grid of a chart card and the box beside it. One node's pages all use the one fixed frame (report-pair.css). */
export const reportGrid = (nodeId: string | undefined, fleet: string): string => (nodeId ? 'report-pair' : fleet);

/** One report card: title with its controls, an optional row of page controls, the chart, and what stands under it. */
export function ReportCard({ title, controls, toolbar, headerClass, footer, children }: {
  title: string; controls?: ReactNode; toolbar?: ReactNode; headerClass?: string; footer?: ReactNode; children: ReactNode;
}) {
  return (
    <section className="card er-card" aria-label={title}>
      <header className={`card-header er-card-h${headerClass ? ` ${headerClass}` : ''}`}><h2 className="card-title">{title}</h2>{controls}</header>
      {toolbar && <div className="workspace-chart-toolbar">{toolbar}</div>}
      <div className="er-card-b">{children}</div>
      {footer}
    </section>
  );
}

export function ChartCard({ title, summary, controls, showHours = false, toolbar, pending }: {
  title: string;
  /** Null while there is nothing to show: `pending` then takes the place of the chart. */
  summary: EarningsSummary | null;
  controls?: ReactNode;
  showHours?: boolean;
  toolbar?: ReactNode;
  pending?: ReactNode;
}) {
  return (
    <ReportCard title={title} controls={controls} toolbar={toolbar} footer={summary && showHours && <BusiestHours hours={summary.hours} />}>
      {pending}
      {summary && <EarningsChart summary={summary} height={showHours ? 220 : 180} note={summary.updatedAt ? t('Updated {when}', { when: relativeTime(new Date(summary.updatedAt).toISOString()) }) : undefined} />}
    </ReportCard>
  );
}

/** Earnings over time: the Earnings page, a node's Earnings tab and the node's Overview all show this one card. */
export function EarningsTrendCard({ split, onSplit, ...card }: {
  summary: EarningsSummary | null; split: EarningsSplit; onSplit: (split: EarningsSplit) => void; toolbar?: ReactNode; pending?: ReactNode;
}) {
  return (
    <ChartCard title={t('Earnings over time')} showHours {...card} controls={
      <Segmented label={t('Split the chart by')} value={split} onChange={onSplit}
        options={[['payment', t('Payment')], ['hosting', t('Hosting')], ['country', t('Country')], ['none', t('Total')]]} />
    } />
  );
}

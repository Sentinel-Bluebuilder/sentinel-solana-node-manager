import type { ReactNode } from 'react';
import type { EarningsRange, EarningsSplit, EarningsSummary } from '../../../shared/types';
import { fmtBytes, figure } from '../lib/format';
import { t } from '../i18n';
import { useEarningsData } from '../lib/report-data';
import { ChartLoading, EarningsTrendCard, StaleLine } from '../screens/earnings-tabs/parts';
import { useApp } from '../store/app';
import '../screens/earnings.css';

const amount = figure;
const tokens = (value?: number) => value === undefined ? '—' : `${amount.format(value)} tDVPN`;

// ─── One node's earnings over time (the node's Overview) ───
// The same card and the same read as the node's Earnings tab.

export function NodeEarnings({ nodeId, range, split, onSplit, toolbar }: {
  nodeId: string; range: EarningsRange; split: EarningsSplit; onSplit: (split: EarningsSplit) => void; toolbar: ReactNode;
}) {
  const { summary, state, reload, error } = useEarningsData(range, split, nodeId);
  return (
    <EarningsTrendCard summary={summary} split={split} onSplit={onSplit} toolbar={toolbar} pending={
      state === 'error' ? <StaleLine onRetry={reload} error={error} text={summary
        ? t('The earnings could not be read again. These figures may be old.')
        : t('The earnings could not be read')} />
        : !summary && <ChartLoading />} />
  );
}

/** Live balances are still available when the earnings ledger cannot be read. */
export function NodeEarningsFacts({ nodeId, summary }: { nodeId: string; summary?: EarningsSummary }) {
  const status = useApp(state => state.liveStatuses[nodeId]);
  const uncollected = status?.uncollectedDVPN;
  const leasePayments = status?.uncollectedLeaseDVPN;
  return (
    <dl className="er-nodeplans">
      <div><dt>{t('Earned')}</dt><dd>{tokens(summary?.earned)}</dd></div>
      <div><dt>{t('Withdrawn')}</dt><dd>{tokens(summary?.paid)}</dd></div>
      <div><dt>{t('Data sold')}</dt><dd>{summary?.bytes === undefined ? '—' : fmtBytes(summary.bytes)}</dd></div>
      <div><dt>{t('Earned in total')}</dt><dd>{tokens(summary?.lifetime ?? status?.earnedDVPN)}</dd></div>
      <div>
        <dt>{t('Not collected yet')} ({t('Before fees')})</dt>
        <dd>{tokens(uncollected)}</dd>
        {uncollected !== undefined && leasePayments !== undefined && (
          <dd className="tbl-sub">P2P {tokens(Math.max(0, uncollected - leasePayments))}, {t('Subscriptions')} {tokens(leasePayments)}</dd>
        )}
      </div>
      <div><dt>{t('Users with an open payment channel')}</dt><dd>{status?.payers === undefined ? '—' : new Set(status.payers).size}</dd></div>
    </dl>
  );
}

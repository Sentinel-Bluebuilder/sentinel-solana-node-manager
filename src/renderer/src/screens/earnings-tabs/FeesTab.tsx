import { useEffect, useState } from 'react';
import type { EarningsExport, EarningsSummary, ReceiptFeeReport, ReceiptTotals } from '../../../../shared/types';
import { ReportExport } from '../../components/ReportExport';
import { TablePagerPlaceholder } from '../../components/TablePager';
import { numberFormat, t } from '../../i18n';
import { fmtDVPNExact } from '../../lib/format';
import { useApp } from '../../store/app';
import { FeeBreakdown, FeeTrend, feePercent, feeRate, type FeeScope } from './FeeBreakdown';
import { FeeDetails } from './FeeDetails';
import type { NodePlace } from './node-groups';
import { Figure, keepAnswer, keptAnswer, PaymentReportSkeleton, reportGrid, StaleLine } from './parts';
import { ReceiptHistoryCheck } from './ReceiptHistoryCheck';

const count = numberFormat({});

interface FeeReply {
  key: string;
  /** Wallet, period and node: an older answer may stand in for a newer one only within these. */
  view: string;
  data?: ReceiptFeeReport;
  /** The cutoff `data` was read at. */
  end: number;
  failed: boolean;
  error?: string;
}

/** Only read detail for an open Fees tab, at the same cutoff as the Earnings snapshot. The last answer stays while the next one loads. */
export function useReceiptFeeReport(summary: EarningsSummary | null, nodeId?: string) {
  const walletEpoch = useApp(state => state.walletEpoch);
  const range = summary?.range;
  const end = summary?.end;
  const [retry, setRetry] = useState(0);
  const read = window.api.earnings.fees;
  const view = JSON.stringify([walletEpoch, range, nodeId]);
  // The last report of this view shows at once after a remount or a window reload (screen audit 2026-12-16).
  const [reply, setReply] = useState<FeeReply | undefined>(() => keptAnswer<FeeReply>(`fees:${JSON.stringify([range, nodeId])}`));
  const key = typeof read === 'function' && summary?.receipts ? JSON.stringify([view, end, retry]) : undefined;

  useEffect(() => {
    if (!key || range === undefined || end === undefined) return;
    let active = true;
    const fail = (error?: string) => {
      if (active) setReply(last => ({ ...(last?.view === view ? last : { end }), key, view, failed: true, error }));
    };
    void Promise.resolve().then(() => read({ range, nodeId }, end)).then(
      data => {
        if (!data) fail();
        // Regression (2026-12-15): a window reloaded after an update, with the older app still running behind it, crashed here.
        else if (data.amounts?.length !== data.bars.length) fail(t('The app was updated while it was open. Quit it and open it again.'));
        else if (active) {
          const next = { key, view, data, end, failed: false };
          keepAnswer(`fees:${JSON.stringify([range, nodeId])}`, next);
          setReply(next);
        }
      },
      (error: unknown) => {
        console.warn('receipt fee report could not be read', error);
        fail(error instanceof Error ? error.message : undefined);
      },
    );
    return () => { active = false; };
  }, [key, view, range, end, nodeId, read]);

  const shown = key && reply?.view === view ? reply : undefined;
  return {
    data: shown?.data,
    end: shown?.end,
    /** `data` was read at the cutoff of the summary on screen. */
    current: !!shown?.data && shown.key === key && !shown.failed,
    failed: !!shown?.failed,
    error: shown?.error,
    loading: !!key && !shown,
    retry: () => setRetry(value => value + 1),
  };
}

type FeeRead = ReturnType<typeof useReceiptFeeReport>;

export function FeesExport({ summary, nodeId, totals }: { summary: EarningsSummary | null; nodeId?: string; totals?: ReceiptTotals }) {
  const wallet = useApp((state) => state.wallet?.address);
  const receipts = totals ?? summary?.receipts;

  return (
    <ReportExport
      name={`recorded-fees-${nodeId ?? 'fleet'}-${summary?.range ?? ''}-${summary?.end ?? ''}`}
      disabled={!wallet || !receipts}
      compact={false}
      title={t('Export recorded fees')}
      table={() => {
        if (!summary || !receipts) return { columns: [], rows: [] };
        const reconciliation = summary.receiptReconciliation;
        return {
          columns: ['node_id', 'range', 'from_utc', 'through_exclusive_utc', 'paid_tdvpn', 'fee_tdvpn', 'net_tdvpn',
            'receipts', 'nodes_with_receipts', 'incomplete_logs_in_period', 'unavailable_undated_logs',
            'nodes_with_matching_recorded_totals', 'nodes_compared', 'effective_fee_rate_pct', 'current_protocol_fee_pct'],
          rows: [[
            nodeId ?? '', summary.range, summary.range === 'all' ? '' : new Date(summary.start).toISOString(),
            new Date(summary.end).toISOString(), receipts.paid, receipts.fee, receipts.net, receipts.count,
            receipts.nodes, receipts.gaps.inPeriod, receipts.gaps.undated, reconciliation?.matchedNodes ?? '',
            reconciliation?.nodes ?? '', receipts.paid > 0 ? (receipts.fee / receipts.paid) * 100 : '',
            summary.feeBps === undefined ? '' : summary.feeBps / 100,
          ]],
        };
      }}
    />
  );
}

/** What the protocol kept from every payment: how much, when, from what, on which nodes and payments. */
export function FeesTab({ summary, nodeId, nodes, report, refresh, checkId, checkOpen, onCloseCheck, onPayment, onExport }: {
  checkId: string;
  checkOpen: boolean;
  onCloseCheck: () => void;
  summary: EarningsSummary;
  nodeId?: string;
  nodes: readonly NodePlace[];
  report: FeeRead;
  refresh: number;
  onPayment: (type: 'p2p' | 'subscriptions') => void;
  onExport: (what: EarningsExport, node?: string, search?: string, endAt?: number) => void;
}) {
  const walletEpoch = useApp((state) => state.walletEpoch);
  const { data } = report;
  const receipts = data?.receipts ?? summary.receipts;
  const scope: FeeScope = { range: summary.range, nodeId, end: (data && report.end) ?? summary.end };
  const amount = (value: number | undefined) => (receipts?.count && value !== undefined ? fmtDVPNExact(value) : '—');
  const protocolFee = summary.feeBps === undefined ? undefined : t('Protocol fee now: {rate}', { rate: feePercent.format(summary.feeBps / 10_000) });

  return (
    <>
      {report.failed && <StaleLine onRetry={report.retry} error={report.error}
        text={data ? t('The fees could not be read again. These figures may be old.') : t('The fee details could not be loaded.')} />}
      <section className="er-strip report-summary er-payment-report-summary" aria-label={t('Fees summary')}>
        <Figure label={t('Paid')} value={amount(receipts?.paid)} hint={t('Paid by users and providers, before the fee')} />
        <Figure label={t('Protocol fees')} value={amount(receipts?.fee)} hint={t('Kept by the Sentinel protocol from each payment')} />
        <Figure label={t('Received')} value={amount(receipts?.net)} hint={t('What your nodes received, after the fee')} />
        <Figure label={t('Average fee rate')} unit={null} value={receipts ? feeRate(receipts) : '—'} hint={protocolFee} />
      </section>
      <ReceiptHistoryCheck key={`${walletEpoch}:${nodeId ?? ''}:${summary.range}`} id={checkId} open={checkOpen} onClose={onCloseCheck}
        range={summary.range} end={scope.end} nodeId={nodeId} available={!!receipts}>
        {receipts ? <RecordFacts receipts={receipts} reconciliation={summary.receiptReconciliation} />
          : <p className="er-none">{t('Payment receipts are unavailable.')}</p>}
      </ReceiptHistoryCheck>
      {report.loading ? (
        <div className="card data-panel">
          <PaymentReportSkeleton />
          <TablePagerPlaceholder storageKey={nodeId ? 'earnings.p2p.pageSize' : 'earnings.fees.pageSize'} status="loading" />
        </div>
      ) : (
        <>
          <div className={reportGrid(nodeId, 'er-grid er-fee-grid')}>
            <FeeTrend report={data} scope={scope} summary={summary} />
            <FeeBreakdown report={data} scope={scope} nodes={nodes} onPayment={onPayment} />
          </div>
          <FeeDetails key={`${summary.range}:${nodeId ?? ''}`} report={data} scope={scope} nodes={nodes} refresh={refresh} onExport={onExport} />
        </>
      )}
    </>
  );
}

/** How complete the records are that every figure on the page comes from. */
function RecordFacts({ receipts, reconciliation }: { receipts: ReceiptTotals; reconciliation: EarningsSummary['receiptReconciliation'] }) {
  return (
    <dl className="report-facts">
      <div><dt>{t('Payment receipts')}</dt><dd>{count.format(receipts.count)}</dd></div>
      <div><dt>{t('Nodes with receipts')}</dt><dd>{count.format(receipts.nodes)}</dd></div>
      {!!reconciliation?.nodes && (
        <div title={t('The receipts of these nodes add up to exactly what the app recorded as earned, over all time.')}>
          <dt>{t('Nodes whose totals match')}</dt>
          <dd>{count.format(reconciliation.matchedNodes)} / {count.format(reconciliation.nodes)}</dd>
        </div>
      )}
      {!!receipts.gaps.inPeriod && (
        <div className="er-fee-gap"><dt>{t('Incomplete transaction logs in period')}</dt><dd>{count.format(receipts.gaps.inPeriod)}</dd></div>
      )}
      {!!receipts.gaps.undated && (
        <div className="er-fee-gap"><dt>{t('Unavailable transaction logs without dates')}</dt><dd>{count.format(receipts.gaps.undated)}</dd></div>
      )}
    </dl>
  );
}

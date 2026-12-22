import { DataViewport } from '../components/DataViewport';
import { useEffect, useState, type ReactNode } from 'react';
import { useKeptState } from '../lib/kept-answers';
import { MIcon } from '../components/MIcon';
import { TablePager, usePager } from '../components/TablePager';
import { fmtDVPN, fmtSol, shortAddr, figure } from '../lib/format';
import type { AppEvent } from '../../../shared/types';
import './nodes.css';
import { dateFormat, t } from '../i18n';

const WALLET_EVENTS = new Set(['withdraw-sent', 'withdraw-failed', 'withdraw-unsure', 'wallet-created', 'wallet-restored', 'funds-swept', 'bond-withdrawn']);
const nodeAmount = figure;
const PAGE_SIZE_KEY = 'wallet.activity.pageSize';
const dayFormat = dateFormat({ day: 'numeric', month: 'short', year: 'numeric' });
const timeFormat = dateFormat({ hour: '2-digit', minute: '2-digit' });

export function WalletHistory({ nodeId, unavailable = false }: { nodeId?: string; unavailable?: boolean }) {
  // The last list shows at once after a reload or a return here, and is read again underneath (screen audit 2026-12-16).
  const [history, setHistory] = useKeptState<AppEvent[] | null>('wallet:history', null);
  const [error, setError] = useState(false);
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    if (unavailable) return;
    let active = true;
    let latest = 0;
    async function load() {
      const request = ++latest;
      try {
        const all = await window.api.events.list(5000);
        if (!active || request !== latest) return;
        setHistory(all.filter((event) => WALLET_EVENTS.has(event.kind)));
        setError(false);
      } catch (err) {
        console.warn('[wallet] activity read failed', (err as Error)?.message ?? String(err));
        if (active && request === latest) setError(true);
      }
    }
    const unsubscribe = window.api.events.onChanged(() => void load());
    void load();
    return () => { active = false; unsubscribe(); };
  }, [retry, unavailable]);

  const events = unavailable ? undefined : nodeId ? history?.filter((event) => event.relatedNodeId === nodeId) : history;
  const problem = !unavailable && error && <div className="wl-history-error" role="status">
    {t('Couldn’t refresh wallet activity.')}
    <button className="btn btn-secondary btn-sm" onClick={() => setRetry((n) => n + 1)}>{t('Retry')}</button>
  </div>;
  return (
    <section className="card wl-activity data-panel" aria-labelledby="wl-history-title">
      <header className="wl-panel-head">
        <h2 id="wl-history-title">{t('Wallet activity')}</h2>
        {events && <span>{events.length} {events.length === 1 ? t('event') : t('events')}</span>}
      </header>
      {!!events?.length && problem}
      <HistoryTable
        key={nodeId ?? 'app'}
        events={events ?? []}
        nodeView={!!nodeId}
        emptyMessage={unavailable ? t('No wallet yet') : error ? problem : events ? t('No wallet activity recorded yet.') : t('Loading activity')}
        status={events?.length ? undefined : unavailable || error ? 'unavailable' : !events ? 'loading' : undefined}
      />
    </section>
  );
}

function HistoryTable({ events, nodeView, emptyMessage, status }: {
  events: AppEvent[];
  nodeView: boolean;
  emptyMessage: ReactNode;
  status?: 'unavailable' | 'loading';
}) {
  const showAmount = !nodeView || events.length === 0 || events.some(event => event.amountDVPN !== undefined || event.nodeOutflowDVPN !== undefined);
  const pager = usePager(events.length, PAGE_SIZE_KEY);

  return (
    <>
      <DataViewport className="overflow-auto" empty={events.length === 0} fullPage={pager.fullPage} key={pager.page + ":" + pager.pageSize}>
      <table className="tbl tbl-tall wl-ledger" aria-labelledby="wl-history-title">
        <colgroup>
          <col />
          <col className="wl-date-col" />
          {showAmount && <col className="wl-amount-col" />}
          <col className="wl-transaction-col" />
        </colgroup>
        <thead><tr>
          <th scope="col">{t('Activity')}</th><th scope="col">{t('Date & time')}</th>
          {showAmount && <th scope="col" className="wl-money">{t('Amount')}</th>}
          <th scope="col">{t('Transaction')}</th>
        </tr></thead>
        <tbody>
          {events.length === 0 && emptyMessage && (
            <tr className="wl-history-status">
              <td colSpan={showAmount ? 4 : 3}><div role={typeof emptyMessage === 'string' ? 'status' : undefined}>{emptyMessage}</div></td>
            </tr>
          )}
          {events.slice(pager.rowStart, pager.rowEnd).map((event) => {
            const failed = event.kind === 'withdraw-failed';
            const amount = nodeView ? event.nodeOutflowDVPN ?? event.amountDVPN : event.amountDVPN;
            const sol = showAmount && !failed ? event.amountSOL : undefined;
            const hasAmount = showAmount && !failed && typeof amount === 'number' && amount !== 0;
            // Event signs describe the app wallet. Node history shows the magnitude of the recorded movement.
            const credit = !nodeView && hasAmount && amount > 0;
            const date = new Date(event.timestamp);
            return (
              <tr key={event.id}>
                <td className="wl-event-copy">
                  <h3 className="tbl-line" title={t(event.title)}>{t(event.title)}</h3>
                  {event.destination && nodeView && <p title={event.destination}>{t('Destination')}: {shortAddr(event.destination, 8, 6)}</p>}
                  {event.subtitle && <p className="tbl-sub" title={t(event.subtitle)}>{t(event.subtitle)}</p>}
                </td>
                <td><time dateTime={event.timestamp}>
                  <span className="tbl-line">{dayFormat.format(date)}</span>
                  <small className="tbl-sub">{timeFormat.format(date)}</small>
                </time></td>
                {showAmount && <td className="wl-money">
                  {hasAmount ? <span className={credit ? 'tbl-line wl-credit' : 'tbl-line'}><bdi dir="ltr">{credit ? '+' : ''}{nodeView ? nodeAmount.format(Math.abs(amount)) : fmtDVPN(amount, Math.abs(amount) < 0.01 ? 6 : 2)}</bdi> <small>tDVPN</small></span> : sol ? null : '—'}
                  {sol ? <span className="tbl-line"><bdi dir="ltr">{fmtSol(sol)}</bdi> <small>SOL</small></span> : null}
                </td>}
                <td>{event.txHash ?
                  <a className="wl-tx-link" title={event.txHash} aria-label={t('View {title} on Solana Explorer', { title: t(event.title) })}
                    href={`https://explorer.solana.com/tx/${encodeURIComponent(event.txHash)}?cluster=devnet`} target="_blank" rel="noreferrer">
                    <span>{shortAddr(event.txHash, 5, 4)}</span><MIcon name="open_in_new" size={13} />
                  </a> : <span className={failed ? 'wl-failed' : undefined}>{failed ? t('Failed') : '—'}</span>}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      </DataViewport>
      <nav aria-label={t('Wallet activity pages')}><TablePager pager={pager} status={status} /></nav>
    </>
  );
}

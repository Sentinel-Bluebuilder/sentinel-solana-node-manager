import { useCallback, useState } from 'react';
import { useKeptState } from '../lib/kept-answers';
import { MIcon } from './MIcon';
import { InfoTip } from './InfoTip';
import { useApp } from '../store/app';
import { fmtDayTime, fmtDVPNExact } from '../lib/format';
import { intlLocale, msg, t } from '../i18n';
import { useEvery } from '../lib/every';

type Status = Awaited<ReturnType<typeof window.api.nodes.testEscrow>>;

const HELP =
  msg('Test node locks a small amount from your wallet. After the test, the node has 2 hours to collect what it earned, then the rest returns. This happens automatically; the button does it now.');

/** Wallet → Test escrow (fix B, 0.3.1). Hidden when no test escrow is out. */
export function TestEscrowCard() {
  const { pushToast } = useApp();
  // The last answer shows at once after a reload: the card appeared ~2 s late and pushed Wallet activity down
  // (screen audit 2026-12-16).
  const [st, setSt] = useKeptState<Status | null>('wallet:testEscrow', null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    void window.api.nodes.testEscrow().then(setSt, (err: unknown) => console.warn('test escrow status failed', err));
  }, []);

  useEvery(load, 30_000);

  if (!st || (st.channels === 0 && !st.refundPending && !st.lastError)) return null;

  const reclaim = async () => {
    setBusy(true);
    try {
      const r = await window.api.nodes.reclaimTestEscrow();
      if (!r) pushToast({ title: t('Nothing to do yet'), body: t('The closing channels are still in their 2-hour grace period.'), tone: 'info' });
      else if (r.errors.length) pushToast({ title: t('Reclaim partly failed'), body: r.errors[0].slice(0, 200), tone: 'error' });
      else pushToast({ title: t('Test escrow'), body: t('{startedClose} closing, {closed} closed, {amount} tDVPN back', { startedClose: r.startedClose.length, closed: r.closed.length, amount: fmtDVPNExact(r.withdrawnBase / 1e6) }), tone: 'success' });
    } catch (e) {
      pushToast({ title: t('Reclaim failed'), body: (e as Error).message, tone: 'error' });
    } finally {
      setBusy(false);
      load();
    }
  };

  const waitText = st.nextMaturesAt
    ? Date.parse(st.nextMaturesAt) > Date.now()
      ? t('next return after {value}', { value: new Date(st.nextMaturesAt).toLocaleTimeString(intlLocale()) })
      : t('ready to return')
    : st.open
      ? t('closing starts now')
      : '';

  return (
    <div className="card">
      <div className="card-header">
        <div className="card-title flex items-center gap-2">
          <MIcon name="savings" size={14} />{' '}{t('Test escrow')}{' '}<InfoTip text={t(HELP)} label={t('What is test escrow?')} />
        </div>
        <button className="btn btn-secondary btn-sm" disabled={busy} onClick={() => void reclaim()}>
          {busy ? t('Working') : t('Reclaim test escrow')}
        </button>
      </div>
      <div className="card-body text-xs flex flex-col gap-1">
        <div>
          {st.channels === 1 ? (st.refundPending ? t('{channels} test channel out{value}, refund to this wallet pending', { channels: st.channels, value: waitText ? `, ${waitText}` : '' }) : t('{channels} test channel out{value}', { channels: st.channels, value: waitText ? `, ${waitText}` : '' })) : (st.refundPending ? t('{channels} test channels out{value}, refund to this wallet pending', { channels: st.channels, value: waitText ? `, ${waitText}` : '' }) : t('{channels} test channels out{value}', { channels: st.channels, value: waitText ? `, ${waitText}` : '' }))}
        </div>
        {st.lastError && (
          <div role="alert" style={{ color: 'var(--red)' }}>
            {t('Last try ({value}) failed: {lastError}', { value: fmtDayTime(st.lastError.at), lastError: t(st.lastError.message) })}
          </div>
        )}
      </div>
    </div>
  );
}

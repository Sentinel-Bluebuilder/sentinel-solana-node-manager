import { useRef, useState, type FormEvent } from 'react';
import { MIcon } from '../components/MIcon';
import { useApp } from '../store/app';
import { fmtDVPN, fmtSol, fmtSpendable } from '../lib/format';
import { ATA_RENT_LAMPORTS, LAMPORTS_PER_SOL, maxSendableSol, solReserveLamports } from '../../../shared/sol-reserve';
import type { SendTxResult, WalletState } from '../../../shared/types';
import { intlLocale, msg, t } from '../i18n';
import { MEMO_MAX_BYTES, memoBytes } from '../../../shared/memo';

interface Props {
  wallet: WalletState;
  onBusy: (busy: boolean) => void;
  onTitle: (title: string) => void;
  onDone: () => void;
}

const SOLANA_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export function WalletTransfer({ wallet, onBusy, onTitle, onDone }: Props) {
  const { refreshWallet, refreshNodes, refreshEvents } = useApp();
  const [reviewing, setReviewing] = useState(false);
  const [to, setTo] = useState('');
  const [token, setToken] = useState('');
  const [sol, setSol] = useState('');
  const [memo, setMemo] = useState('');
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const [result, setResult] = useState<SendTxResult | null>(null);
  const recipient = to.trim();
  const tokenValue = Number(token);
  const solValue = Number(sol);
  const availableSol = wallet.balanceSOL ?? 0;
  const read = wallet.balanceReadAt !== undefined;
  const feeEstimate = `${fmtSol(5_000 / LAMPORTS_PER_SOL)} SOL`;
  const maxSol = maxSendableSol(availableSol, tokenValue > 0);
  const reserve = solReserveLamports(tokenValue > 0) / LAMPORTS_PER_SOL;
  const recipientError = !recipient ? '' : recipient.startsWith('sent1') ? t('Enter a Solana address. This is a Cosmos address.')
    : !SOLANA_ADDRESS.test(recipient) ? t('Enter a valid Solana address.')
    : recipient === wallet.address ? t('Choose a different receiving address.') : '';
  const tokenError = token && !/^(?:\d+(?:\.\d{0,6})?|\.\d{1,6})$/.test(token) ? t('Enter a positive amount with up to 6 decimal places.')
    : tokenValue > wallet.balanceDVPN ? t('Amount exceeds your tDVPN balance.') : '';
  const solError = sol && !/^(?:\d+(?:\.\d{0,9})?|\.\d{1,9})$/.test(sol) ? t('Enter a positive amount with up to 9 decimal places.')
    : solValue > maxSol ? t('Available after fees and rent: {maxSol} SOL.', { maxSol: fmtSol(maxSol) }) : '';
  const memoSize = memoBytes(memo);
  const memoError = memoSize > MEMO_MAX_BYTES ? t('Memo is too long: {bytes} of {max} bytes.', { bytes: memoSize, max: MEMO_MAX_BYTES }) : '';
  const hasAmount = tokenValue > 0 || solValue > 0;
  const reserveError = hasAmount && availableSol < reserve ? t('Keep at least {reserve} SOL for network fees and rent.', { reserve: fmtSol(reserve) }) : '';
  const valid = !!recipient && hasAmount && !recipientError && !tokenError && !solError && !reserveError && !memoError;
  const sent = result?.ok === true;
  /** It may have arrived: a second press here could pay twice, so the window only offers to look. */
  const unsure = result?.errorCode === 'unconfirmed';
  const amountText = [tokenValue > 0 && `${token} tDVPN`, solValue > 0 && `${sol} SOL`].filter(Boolean).join(' + ');

  function review(event: FormEvent) {
    event.preventDefault();
    if (!valid) return;
    setResult(null);
    setReviewing(true);
    onTitle(t('Review transfer'));
  }

  async function broadcast() {
    if (!valid || !reviewing || sent || pending.current) return;
    pending.current = true;
    onBusy(true);
    setBusy(true);
    setResult(null);
    try {
      const response = await window.api.wallet.send({
        from: wallet.address ?? undefined,
        to: recipient, amountDVPN: tokenValue, amountSOL: solValue || undefined, memo: memo || undefined,
      });
      setResult(response);
      if (response.ok) {
        onTitle(t('Transfer confirmed'));
      } else if (response.errorCode === 'unconfirmed') {
        onTitle(t('Transfer not confirmed'));
      }
      if (response.ok || response.errorCode === 'unconfirmed') void Promise.all([refreshWallet(), refreshNodes(), refreshEvents()]);
    } catch (err) {
      setResult({ ok: false, error: (err as Error).message || t('Could not submit the transfer.') });
    } finally {
      onBusy(false);
      setBusy(false);
      pending.current = false;
    }
  }

  if (reviewing) {
    const error = result?.error || (!sent && (tokenError || solError || reserveError));
    return (
      <>
        <div className="wl-dialog-body">
          <div className={`wl-summary-amount ${sent ? 'is-sent' : ''}`}>
            <span className="wl-transfer-symbol"><MIcon name={sent ? 'check' : 'north_east'} size={22} /></span>
            <span>{amountText}</span>
          </div>
          <dl className="wl-review">
            <div><dt>{t('From')}</dt><dd>{t('App wallet')}</dd></div>
            <div><dt>{t('Recipient')}</dt><dd className="wl-full-address">{recipient}</dd></div>
            <div><dt>{t('Network')}</dt><dd>Solana devnet</dd></div>
            {memo && <div><dt>{t('Memo')}</dt><dd>{memo}</dd></div>}
            <div><dt>{sent && result.gasUsed !== undefined ? t('Network fee') : t('Estimated network fee')}</dt>
              <dd>{sent && result.gasUsed !== undefined ? `${fmtSol(result.gasUsed / LAMPORTS_PER_SOL)} SOL` : feeEstimate}</dd></div>
            {sent ? !!result.accountRent && <div><dt>{t('New tDVPN account')}</dt><dd>{`${fmtSol(result.accountRent / LAMPORTS_PER_SOL)} SOL`}</dd></div>
              : tokenValue > 0 && <div><dt>{t('New tDVPN account')}</dt>
                <dd>{t('Up to {sol} SOL, only if this address never held tDVPN', { sol: fmtSol(ATA_RENT_LAMPORTS / LAMPORTS_PER_SOL) })}</dd></div>}
            {sent && result.height !== undefined && <div><dt>{t('Confirmed in slot')}</dt><dd>{result.height.toLocaleString(intlLocale())}</dd></div>}
          </dl>
          {error && <p className="wl-error" role="alert">{t(error)}</p>}
        </div>
        <footer className="wl-dialog-foot">
          {sent || unsure ? <>
            {result?.txHash && <a className="btn btn-secondary" href={`https://explorer.solana.com/tx/${encodeURIComponent(result.txHash)}?cluster=devnet`} target="_blank" rel="noreferrer">
              {t('View transaction')}{' '}<MIcon name="open_in_new" size={14} />
            </a>}
            <button className="btn btn-primary" onClick={onDone}>{t('Done')}</button>
          </> : <>
            <button className="btn btn-secondary" disabled={busy} onClick={() => { setReviewing(false); setResult(null); onTitle(t('Send funds')); }}>{t('Back')}</button>
            <button className="btn btn-primary" disabled={!valid || busy} onClick={broadcast}>
              {busy ? t('Sending') : t('Confirm and send')} <MIcon name="north_east" size={15} />
            </button>
          </>}
        </footer>
      </>
    );
  }

  return (
    <form onSubmit={review} noValidate>
      <div className="wl-dialog-body wl-form">
        <label>
          <span>{t('Recipient address')}</span>
          <input autoFocus autoComplete="off" spellCheck={false} value={to} onChange={(e) => setTo(e.target.value)}
            className="field-input mono-inline" placeholder={t('Solana wallet address')} aria-invalid={!!recipientError} />
          {recipientError && <small className="wl-error">{recipientError}</small>}
        </label>
        <div className="wl-amount-fields">
          <div className="wl-amount-card">
            <div className="wl-field-head"><label htmlFor="wl-token"><img alt="" src="./brand/sentinel-shield-transparent.png" />{t('tDVPN amount')}</label>
              <button type="button" aria-label={t('Maximum tDVPN amount')} onClick={() => setToken(wallet.balanceDVPN.toFixed(6).replace(/\.?0+$/, '') || '0')}>{t('Max')}</button></div>
            <input id="wl-token" inputMode="decimal" value={token} onChange={(e) => setToken(e.target.value)}
              placeholder="0.00" className="field-input" aria-invalid={!!tokenError} />
            <small>{t('{balanceDVPN} tDVPN available', { balanceDVPN: read ? fmtSpendable(wallet.balanceDVPN) : '—' })}</small>
            {tokenError && <small className="wl-error">{tokenError}</small>}
          </div>
          <div className="wl-amount-card">
            <div className="wl-field-head"><label htmlFor="wl-sol"><img alt="" src="./brand/solana-mark.svg" />{t('SOL amount')}</label>
              <button type="button" aria-label={t('Maximum SOL amount')} onClick={() => setSol(String(maxSol))}>{t('Max')}</button></div>
            <input id="wl-sol" inputMode="decimal" value={sol} onChange={(e) => setSol(e.target.value)}
              placeholder="0.00" className="field-input" aria-invalid={!!solError} />
            <small>{t('{maxSol} SOL after reserve', { maxSol: read ? fmtSol(maxSol) : '—' })}</small>
            {solError && <small className="wl-error">{solError}</small>}
          </div>
        </div>
        <label><span>{t('Memo')}{' '}<small>{t('(optional)')}</small></span><input className="field-input" value={memo} onChange={(e) => setMemo(e.target.value)} placeholder={t('Add a memo')} aria-invalid={!!memoError} />
          {memoError && <small className="wl-error">{memoError}</small>}</label>
        {reserveError && <p className="wl-error" role="alert">{reserveError}</p>}
      </div>
      <footer className="wl-dialog-foot">
        <div className="wl-fee"><span>{t('Estimated network fee')}</span><strong>{feeEstimate}</strong></div>
        <button className="btn btn-primary" type="submit" disabled={!valid}>{t('Review transfer')}{' '}<MIcon name="arrow_forward" size={15} /></button>
      </footer>
    </form>
  );
}

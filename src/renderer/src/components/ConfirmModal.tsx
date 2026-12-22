import { useEffect, useRef, useState } from 'react';
import { useApp } from '../store/app';
import { WithdrawIcon } from './WithdrawIcon';
import { MIcon } from './MIcon';
import { rich, t } from '../i18n';
import './confirm.css';

/**
 * Single global confirm-modal. The app's Zustand store holds at most one
 * `confirmPrompt` at a time; any component can call `confirm({...})` and
 * await the user's answer. Supports:
 *   • yes/no mode
 *   • "type MONIKER to confirm" gate (for destructive actions on nodes)
 */
export function ConfirmModal() {
  const { confirmPrompt, resolveConfirm } = useApp();
  const [typed, setTyped] = useState('');
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  const confirmRef = useRef<HTMLButtonElement | null>(null);
  const asked = Boolean(confirmPrompt);
  const typing = Boolean(confirmPrompt?.requireType);
  const danger = confirmPrompt?.tone === 'danger';

  // The dialog takes the focus when it opens, so the keyboard acts on it and not on the button
  // behind it. A destructive question lands on Cancel; any other lands on its confirm button, so
  // Enter still answers yes as before. A prompt with a word to type focuses its field.
  useEffect(() => {
    if (asked && !typing) (danger ? cancelRef : confirmRef).current?.focus();
  }, [asked, typing, danger]);

  useEffect(() => {
    setTyped('');
    const onKey = (e: KeyboardEvent) => {
      if (!confirmPrompt) return;
      if (e.key === 'Escape') {
        // This question only, not the window it was asked from.
        e.stopImmediatePropagation();
        resolveConfirm(false);
        return;
      }
      // Enter confirms only harmless prompts: a destructive action needs a deliberate click (or the typed phrase).
      // Enter on a focused button is that button's own click (Cancel must cancel), so it is left alone here.
      if (e.target instanceof HTMLButtonElement) return;
      if (e.key === 'Enter' && !confirmPrompt.requireType && confirmPrompt.tone !== 'danger') resolveConfirm(true);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [confirmPrompt, resolveConfirm]);

  if (!confirmPrompt) return null;
  const walletLogout = confirmPrompt.variant === 'wallet-logout';
  const requireMatch = confirmPrompt.requireType?.trim();
  const canConfirm = !requireMatch || typed.trim() === requireMatch;

  // A red tile stands beside the title of a destructive prompt only. The main button is solid, never Cancel's look.
  const tileIcon = walletLogout ? 'logout' : confirmPrompt.icon ?? (danger ? 'delete' : undefined);
  const confirmBtnClass = danger ? 'btn btn-danger' : 'btn btn-primary';
  // The log-out prompt arrives translated and in paragraphs: the first is the lead, the rest follow it.
  const title = walletLogout ? confirmPrompt.title : t(confirmPrompt.title);
  const paragraphs = walletLogout ? confirmPrompt.body?.split('\n\n') ?? [] : confirmPrompt.body ? [t(confirmPrompt.body)] : [];

  return (
    <div
      className="fixed inset-0 z-[60] grid place-items-center no-drag"
      style={{ background: 'rgba(0,0,0,0.6)', backdropFilter: 'blur(4px)' }}
      onClick={(e) => e.target === e.currentTarget && resolveConfirm(false)}
    >
      <div
        role="alertdialog"
        aria-modal="true"
        aria-label={title}
        aria-describedby={walletLogout ? 'wallet-logout-details' : undefined}
        data-confirm-variant={confirmPrompt.variant}
        data-tone={confirmPrompt.tone ?? 'info'}
        className="confirm"
      >
        {confirmPrompt.withdrawalAmount ? (
          <div className="confirm-custom">
          <div className="flex items-center gap-2.5 font-medium">
            <span className="grid h-8 w-8 shrink-0 place-items-center rounded-lg" style={{ color: 'var(--accent-bright)', background: 'var(--accent-dim)' }}>
              <WithdrawIcon size={19} />
            </span>
            <h2 className="text-base">{t(confirmPrompt.title)}</h2>
          </div>
          <div className="mt-4 rounded-lg border px-4 py-3" style={{ borderColor: 'var(--border)', background: 'var(--bg-input)' }}>
            <div className="flex items-center gap-3">
              <img alt="" className="h-7 w-7 object-contain" src="./brand/sentinel-shield-transparent.png" />
              <div className="min-w-0">
                <div className="text-xs" style={{ color: 'var(--text-dim)' }}>{t('Ready to withdraw')}</div>
                <div className="mt-0.5 text-2xl font-medium leading-tight tabular-nums">
                  <bdi>{confirmPrompt.withdrawalAmount}</bdi>{' '}
                  <span className="text-sm" style={{ color: 'var(--text-dim)' }}>tDVPN</span>
                </div>
              </div>
            </div>
            <dl className="mt-3 flex items-baseline justify-between gap-3 border-t pt-2.5 text-xs" style={{ borderColor: 'var(--border)' }}>
              <dt style={{ color: 'var(--text-dim)' }}>{t('Destination')}</dt>
              <dd className="font-medium">{t('App wallet')}</dd>
            </dl>
          </div>
          <p className="mt-3 text-xs leading-relaxed" style={{ color: 'var(--text-dim)' }}>{confirmPrompt.body}</p>
          </div>
        ) : (
          <>
            <header className="confirm-head">
              {tileIcon && <span className="confirm-tile"><MIcon name={tileIcon} size={21} /></span>}
              <h2 className="confirm-title">{title}</h2>
            </header>
            <div className="confirm-body" id={walletLogout ? 'wallet-logout-details' : undefined}>
              {confirmPrompt.names && <p className="confirm-names">{confirmPrompt.names}</p>}
              {paragraphs.map((paragraph) => <p className="confirm-lead" key={paragraph}>{paragraph}</p>)}
              {confirmPrompt.facts && confirmPrompt.facts.length > 0 && (
                <dl className="confirm-facts">
                  {confirmPrompt.facts.map(([label, value, mono]) => (
                    <div key={label}>
                      <dt>{label}</dt>
                      <dd data-mono={mono ? '' : undefined}>{mono ? <bdi>{value}</bdi> : value}</dd>
                    </div>
                  ))}
                </dl>
              )}
              {confirmPrompt.warn && (
                <p className="confirm-warn"><MIcon name="warning" size={18} /><span>{confirmPrompt.warn}</span></p>
              )}
            </div>
          </>
        )}

        {requireMatch && (
          <div className="confirm-field">
            <div className="field-label" id="confirm-type-label">
              {rich('Type <0/> to confirm', undefined, [<span className="font-mono [overflow-wrap:anywhere]" style={{ color: 'var(--text)' }}>
                {requireMatch}
              </span>])}
            </div>
            <input
              autoFocus
              aria-labelledby="confirm-type-label"
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              className="field-input font-mono"
            />
          </div>
        )}

        <div className="confirm-actions">
          <button ref={cancelRef} className="btn btn-secondary" onClick={() => resolveConfirm(false)}>
            {confirmPrompt.cancelLabel ?? t('Cancel')}
          </button>
          <button
            ref={confirmRef}
            className={confirmBtnClass}
            disabled={!canConfirm}
            onClick={() => resolveConfirm(true)}
          >
            {confirmPrompt.confirmLabel ?? t('Confirm')}
          </button>
        </div>
      </div>
    </div>
  );
}

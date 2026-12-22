import { useEffect, useRef, useState, type FormEvent } from 'react';
import { pickCheckPositions } from '../../../shared/phrase-check';
import { useApp } from '../store/app';
import { copySecret } from '../lib/copy-secret';
import { t } from '../i18n';
import { MIcon } from './MIcon';
import { PhraseCheck, PhraseWords } from './PhraseCheck';
import '../screens/wallet-setup.css';

/** The app wallet's phrase again, and the word check for a wallet whose copy was never checked. Body of a dialog. */
export function WalletPhrase({ onDone }: { onDone: () => void }) {
  const pushToast = useApp((s) => s.pushToast);
  const setWallet = useApp((s) => s.setWallet);
  const checked = useApp((s) => s.wallet?.phraseChecked === true);
  const [needsPassword, setNeedsPassword] = useState<boolean | null>(null);
  const [password, setPassword] = useState('');
  const [phrase, setPhrase] = useState<string | null>(null);
  const [positions, setPositions] = useState<number[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const open = useRef(true);
  useEffect(() => {
    open.current = true;
    window.api.security.status().then(
      (s) => { if (open.current) setNeedsPassword(s.on); },
      (err: unknown) => { if (open.current) setError((err as Error).message); },
    );
    return () => { open.current = false; };
  }, []);

  const run = async (step: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await step();
    } catch (err) {
      if (open.current) setError((err as Error).message);
    } finally {
      if (open.current) setBusy(false);
    }
  };

  const show = (e: FormEvent) => {
    e.preventDefault();
    if (busy || needsPassword === null || (needsPassword && !password)) return;
    void run(async () => {
      const given = password;
      setPassword('');
      const words = await window.api.wallet.revealPhrase(given || undefined);
      if (open.current) setPhrase(words);
    });
  };

  const confirmCopy = () => void run(async () => {
    const address = useApp.getState().wallet?.address;
    if (!address) return;
    const saved = await window.api.wallet.phraseChecked(address);
    if (useApp.getState().wallet?.address === saved.address) setWallet(saved);
    pushToast({ title: t('Your copy is correct'), tone: 'success' });
    onDone();
  });

  if (phrase && positions) {
    return (
      <PhraseCheck mnemonic={phrase} positions={positions} busy={busy} error={error}
        onShowAgain={() => setPositions(null)} onRight={confirmCopy} />
    );
  }

  if (phrase) {
    return (
      <div className="ws-phrase-body">
        <PhraseWords mnemonic={phrase} />
        {error && <div className="callout callout-danger text-xs" role="alert">{t(error)}</div>}
        <div className="ws-phrase-footer">
          <button type="button" className="btn btn-secondary" onClick={() => void run(async () => {
            await copySecret(phrase);
            pushToast({ title: t('Recovery phrase copied'), tone: 'success' });
          })}>
            <MIcon name="content_copy" size={14} />{t('Copy phrase')}
          </button>
          {checked
            ? <button type="button" className="btn btn-primary" onClick={onDone}>{t('Done')}</button>
            : <button type="button" className="btn btn-primary"
                onClick={() => setPositions(pickCheckPositions(phrase.split(' ').length))}>{t('Check my copy')}</button>}
        </div>
      </div>
    );
  }

  return (
    <form className="ws-phrase-body" onSubmit={show}>
      <p className="ws-phrase-help">{t('Anyone with these words can spend your funds. Show them only on a screen you trust.')}</p>
      {needsPassword && (
        <div>
          <label className="field-label" htmlFor="wallet-phrase-password">{t('App password')}</label>
          <input id="wallet-phrase-password" type="password" className="field-input w-full" autoFocus autoComplete="off"
            value={password} onChange={(e) => { setPassword(e.target.value); setError(null); }} />
        </div>
      )}
      {error && <div className="callout callout-danger text-xs" role="alert">{t(error)}</div>}
      <div className="ws-phrase-footer">
        <button type="button" className="btn btn-secondary" onClick={onDone}>{t('Cancel')}</button>
        <button type="submit" className="btn btn-primary" disabled={busy || needsPassword === null || (needsPassword && !password)}>
          <MIcon name="visibility" size={14} />{busy ? t('Working') : t('Show recovery phrase')}
        </button>
      </div>
    </form>
  );
}

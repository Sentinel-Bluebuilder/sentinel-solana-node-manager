import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import type { AppLockStatus } from '../../../shared/types';
import { t, useLocale } from '../i18n';
import { MIcon } from './MIcon';
import { PasswordField } from './PasswordField';
import { BootPending } from './BootPending';
import './app-password.css';

/** Shows the lock screen instead of the app while the app password is needed. Without a password it is not there. */
export function LockGate({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<AppLockStatus | null>(null);
  const open = useRef(false);

  useEffect(() => {
    const apply = (next: AppLockStatus) => {
      // A fresh page: nothing the app showed stays in the memory of a locked window.
      if (next.locked && open.current) return window.location.reload();
      open.current = !next.locked;
      setStatus(next);
    };
    const off = window.api.security.onChanged(apply);
    window.api.security.status().then(apply, (err: unknown) => {
      console.warn('lock state not read', err); // the app itself says what is wrong
      apply({ on: false, locked: false });
    });
    return off;
  }, []);

  if (!status) return <BootPending />;
  return status.locked ? <LockScreen /> : <>{children}</>;
}

export function LockScreen() {
  useLocale();
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [forgot, setForgot] = useState(false);

  const run = async (step: () => Promise<unknown>) => {
    setBusy(true);
    setError('');
    try {
      await step(); // the push from the main process opens the app
    } catch (err) {
      setError((err as Error).message);
      setPassword('');
    } finally {
      setBusy(false);
    }
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (password && !busy) void run(() => window.api.security.unlock(password));
  };

  return (
    <main className="ap-lock" aria-labelledby="ap-lock-title">
      <div className="card ap-lock-card">
        {forgot ? (
          <div className="ap-form">
            <div className="ap-lock-warning"><MIcon name="warning" size={26} /></div>
            <h1 id="ap-lock-title" className="ap-lock-title">{t('Start again without the password?')}</h1>
            <p className="ap-text">{t('Nobody can reset a forgotten password. You can open your wallet again with its recovery phrase or key file.')}</p>
            <ul className="ap-list">
              <li>{t('You are signed out, and saved server logins must be entered again.')}</li>
              <li>{t('Nodes keep running. A node with its own key needs its own recovery phrase or its server.')}</li>
              <li>{t('Nothing is deleted. The locked data moves to a folder next to the app data.')}</li>
            </ul>
            {error && <div className="ap-error" role="alert">{t(error)}</div>}
            <div className="ap-actions">
              <button type="button" className="btn btn-secondary" disabled={busy} onClick={() => { setForgot(false); setError(''); }}>{t('Back')}</button>
              <button type="button" className="btn btn-danger" disabled={busy} onClick={() => void run(() => window.api.security.forgetPassword())}>{t('Start again')}</button>
            </div>
          </div>
        ) : (
          <form className="ap-form" onSubmit={submit}>
            <img className="ap-lock-logo" src="./brand/sentinel-shield-transparent.png" alt="Sentinel" width={52} height={52} />
            <h1 id="ap-lock-title" className="ap-lock-title">{t('The app is locked')}</h1>
            <p className="ap-text">{t('Your nodes keep running.')}</p>
            <p className="ap-text">{t('Node removals, bond withdrawals and payouts wait until you unlock: they need your keys.')}</p>
            <PasswordField label={t('App password')} value={password} onChange={setPassword} autoFocus disabled={busy} />
            <div className="ap-error ap-slot" role="alert">{error && t(error)}</div>
            <button type="submit" className="btn btn-primary w-full" disabled={!password || busy}>{busy ? t('Unlocking') : t('Unlock')}</button>
            <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() => { setForgot(true); setError(''); }}>{t('Forgot password?')}</button>
          </form>
        )}
      </div>
    </main>
  );
}

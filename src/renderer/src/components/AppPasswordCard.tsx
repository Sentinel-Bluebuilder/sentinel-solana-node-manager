import { useEffect, useState, type FormEvent } from 'react';
import type { AppLockStatus } from '../../../shared/types';
import { t } from '../i18n';
import { useApp } from '../store/app';
import { MIcon } from './MIcon';
import { ModalLayer } from './ModalLayer';
import { PasswordField } from './PasswordField';
import { Switch } from './Switch';
import './app-password.css';

const MIN = 8;
type Task = 'set' | 'change' | 'remove';

/** Settings: the optional app password. */
export function AppPasswordCard() {
  const { pushToast } = useApp();
  const [status, setStatus] = useState<AppLockStatus | null>(null);
  const [task, setTask] = useState<Task | null>(null);

  useEffect(() => {
    window.api.security.status().then(setStatus, (err: unknown) => console.warn('app password state not read', err));
    return window.api.security.onChanged(setStatus);
  }, []);

  const lock = () => window.api.security.lock().catch((err: unknown) =>
    pushToast({ tone: 'error', title: t('The app was not locked'), body: t((err as Error).message) }));

  return (
    <section className="card sy-card">
      <div className="card-header sy-head">
        <div className="sy-head-main">
          <MIcon name="lock" size={16} />
          <h2 className="card-title">{t('App password')}</h2>
        </div>
      </div>
      <div className="sy-set">
        <div className="sy-set-main">
          <div className="sy-row-title">{t('Ask for a password at start')}</div>
          <div className="sy-caption">{t('Optional. Protects your wallet, node keys and server logins on this computer.')}</div>
        </div>
        <Switch checked={!!status?.on} disabled={!status} label="" title={t('Ask for a password at start')} onChange={(on) => setTask(on ? 'set' : 'remove')} />
      </div>
      {status?.on && (
        <div className="sy-set">
          <div className="sy-set-main">
            <div className="sy-row-title">{t('While the app is locked')}</div>
            <div className="sy-caption">{t('Nodes keep running. Earnings and bonds wait until you unlock it.')}</div>
          </div>
          <div className="sy-set-ctl">
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => setTask('change')}>{t('Change password')}</button>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => void lock()}><MIcon name="lock" size={14} />{t('Lock now')}</button>
          </div>
        </div>
      )}
      {task && <PasswordDialog task={task} onClose={() => setTask(null)} />}
    </section>
  );
}

function PasswordDialog({ task, onClose }: { task: Task; onClose: () => void }) {
  const { pushToast } = useApp();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [again, setAgain] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const title = { set: t('Set an app password'), change: t('Change the app password'), remove: t('Remove the app password') }[task];
  const choosing = task !== 'remove';
  const short = next.length > 0 && [...next].length < MIN;
  const differs = again.length > 0 && again !== next;
  const ready = (task === 'set' || current !== '') && (!choosing || ([...next].length >= MIN && again === next));

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!ready || busy) return;
    setBusy(true);
    setError('');
    try {
      if (choosing) await window.api.security.setPassword(next, task === 'change' ? current : undefined);
      else await window.api.security.removePassword(current);
      pushToast({ tone: 'success', title: { set: t('App password set'), change: t('App password changed'), remove: t('App password removed') }[task] });
      onClose();
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  };

  return (
    <ModalLayer label={title} onClose={() => !busy && onClose()}>
      <form className="card ap-dialog" onSubmit={(e) => void submit(e)}>
        <div className="ap-dialog-body">
          <h2 className="ap-dialog-title">{title}</h2>
          {task === 'set' && (
            <div className="ap-note">
              <MIcon name="warning" size={18} />
              <span>{t('Save your wallet\'s recovery phrase or key file first. A forgotten password cannot be reset.')}</span>
            </div>
          )}
          {task !== 'set' && <PasswordField label={t('Present password')} value={current} onChange={setCurrent} disabled={busy} />}
          {choosing && (
            <>
              <PasswordField fresh label={t('New password')} value={next} onChange={setNext} disabled={busy} />
              <div className="ap-hint" data-bad={short || undefined}>{t('At least 8 characters. Several words are strong and easy to remember.')}</div>
              <PasswordField fresh label={t('Repeat the new password')} value={again} onChange={setAgain} disabled={busy} />
            </>
          )}
          <div className="ap-error ap-slot" role="alert" data-mild={(!error && differs) || undefined}>{error ? t(error) : differs ? t('The two passwords differ.') : ''}</div>
        </div>
        <div className="ap-actions">
          <button type="button" className="btn btn-secondary" disabled={busy} onClick={onClose}>{t('Cancel')}</button>
          <button type="submit" className={task === 'remove' ? 'btn btn-danger' : 'btn btn-primary'} disabled={!ready || busy}>
            {busy ? t('Please wait') : task === 'remove' ? t('Remove') : t('Save')}
          </button>
        </div>
      </form>
    </ModalLayer>
  );
}

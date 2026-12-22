import { useEffect, useState } from 'react';
import { MIcon } from './MIcon';
import { InfoTip } from './InfoTip';
import { useApp } from '../store/app';
import { msg, t } from '../i18n';

const HELP =
  msg('Withdrawing a bond, removing a node and getting test escrow back are signed by a small helper that normally runs in Docker on this computer. If this computer has no Docker (or it is stopped), any Linux server you can SSH into can run it instead. The app copies the node key there only for the one command and deletes it right after. The connection is kept in memory only, until the app closes.');

/** Settings → Chain-call server (fix A, 0.3.1). */
export function ChainHostCard() {
  const { pushToast } = useApp();
  const [label, setLabel] = useState<string | null>(null);
  const [host, setHost] = useState('');
  const [port, setPort] = useState('22');
  const [user, setUser] = useState('root');
  const [mode, setMode] = useState<'key' | 'password'>('key');
  const [key, setKey] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void window.api.nodes.chainHost().then(setLabel, (e: unknown) => setError((e instanceof Error ? e.message : String(e))));
  }, []);

  const connect = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await window.api.nodes.setChainHost({
        host: host.trim(),
        port: Number(port) || 22,
        username: user.trim() || 'root',
        privateKey: mode === 'key' ? key : undefined,
        password: mode === 'password' ? password : undefined,
      });
      if (!r.ok) throw new Error(r.error ?? t('The server could not be used.'));
      setLabel(r.label);
      setKey('');
      setPassword('');
      pushToast({ title: t('Chain-call server connected'), body: t('{label}. Waiting removals continue now.', { label: t(r.label) }), tone: 'success' });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const forget = async () => {
    try {
      const r = await window.api.nodes.setChainHost(null);
      setLabel(r.label);
    } catch (e) {
      setError((e instanceof Error ? e.message : String(e)));
    }
  };

  const ready = host.trim().length > 0 && (mode === 'key' ? key.trim().length > 0 : password.length > 0);

  return (
    <section className="card sy-card" id="chain-call-server">
      <div className="card-header sy-head">
        <div className="sy-head-main">
          <MIcon name="terminal" size={16} />
          <h2 className="card-title">{t('Chain-call server')}</h2>
          <InfoTip text={t(HELP)} label={t('What is the chain-call server?')} align="left" />
        </div>
        <span className={`sy-tag sy-tone-${label ? 'green' : 'off'}`}>{label ? t('Connected') : t('Not set')}</span>
      </div>
      {label ? (
        <div className="card-body settings-chain-connection">
          <span className="sy-caption">{t('Server address')}</span>
          <bdi className="sy-mono">{label}</bdi>
        </div>
      ) : (
        <form id="chain-host-form" className="card-body settings-server-form" onSubmit={(event) => {
          event.preventDefault();
          if (ready && !busy) void connect();
        }}>
          <div className="settings-host-fields">
            <label>{t('Server address')}
              <input className="field-input mono-inline" placeholder={t('Host or IP address')} value={host} onChange={(e) => setHost(e.target.value)} />
            </label>
            <div className="settings-host-login">
              <label>{t('SSH user')}
                <input className="field-input mono-inline" placeholder="root" value={user} onChange={(e) => setUser(e.target.value)} />
              </label>
              <label>{t('SSH port')}
                <input className="field-input mono-inline" type="number" min={1} max={65535} placeholder="22" value={port} onChange={(e) => setPort(e.target.value)} />
              </label>
            </div>
          </div>
          <div className="settings-auth-fields">
            <div className="settings-auth">
              <span>{t('Authentication')}</span>
              <div className="sy-seg" role="group" aria-label={t('How to sign in')}>
                <button type="button" className={mode === 'key' ? 'is-on' : ''} aria-pressed={mode === 'key'} onClick={() => setMode('key')}>
                  <MIcon name="key" size={14} />{' '}{t('Key')}
                </button>
                <button type="button" className={mode === 'password' ? 'is-on' : ''} aria-pressed={mode === 'password'} onClick={() => setMode('password')}>
                  <MIcon name="password" size={14} />{' '}{t('Password')}
                </button>
              </div>
            </div>
            {mode === 'key' ? (
              <label>{t('SSH private key')}
                <textarea className="field-input mono-inline" dir="ltr" spellCheck={false} rows={2} placeholder={t('Paste the private key')} value={key} onChange={(e) => setKey(e.target.value)} />
              </label>
            ) : (
              <label>{t('SSH password')}
                <input className="field-input" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
              </label>
            )}
          </div>
        </form>
      )}
      <footer className="settings-chain-footer">
        {error && (
          <div role="alert" className="sy-caption sy-err">
            {t(error)}
          </div>
        )}
        <p className="sy-caption">{t('Use a Linux server over SSH for chain operations when local Docker is unavailable.')}</p>
        {label ? (
          <button className="btn btn-secondary btn-sm" onClick={() => void forget()}>{t('Forget')}</button>
        ) : (
          <button type="submit" form="chain-host-form" className="btn btn-primary btn-sm" disabled={!ready || busy}>
            {busy ? t('Checking the server') : t('Connect')}
          </button>
        )}
      </footer>
    </section>
  );
}

import { useEffect, useId, useState } from 'react';
import { MIcon } from './MIcon';
import { TablePager, usePager } from './TablePager';
import { useApp } from '../store/app';
import { intlLocale, t } from '../i18n';

type SavedLogin = Awaited<ReturnType<typeof window.api.nodes.savedLogins>>[number];
const LOGIN_PAGE_SIZES = [12, 24, 48, 96] as const;

/**
 * NM032 Settings → "Saved server logins": logins kept by the "Remember logins" tick box in the
 * Reconnect window, encrypted by the OS keychain. Shows host, user and method only, never the secret.
 */
export function SavedLoginsCard() {
  const { pushToast } = useApp();
  const titleId = useId();
  const [logins, setLogins] = useState<SavedLogin[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [unread, setUnread] = useState(false);
  const pager = usePager(logins?.length ?? 0, { storageKey: 'settings.savedLogins.pageSize', pageSizes: LOGIN_PAGE_SIZES });

  const load = async () => {
    try {
      setLogins(await window.api.nodes.savedLogins());
      setUnread(false);
    } catch (err) {
      // Not "No saved logins": the list was not read, and saying it is empty would be wrong.
      console.warn('saved logins unavailable', err);
      setUnread(true);
    }
  };
  useEffect(() => {
    void load();
  }, []);

  const forget = async (l: SavedLogin) => {
    const k = `${l.host}:${l.port}`;
    setBusy(k);
    try {
      await window.api.nodes.forgetLogin(l.host, l.port);
      pushToast({ tone: 'success', title: t('Login for {host} forgotten', { host: l.host }), body: t('It is not saved any more. This session keeps using it until the app restarts; after that, reconnect the server to control its nodes.') });
      await load();
    } catch (err) {
      pushToast({ tone: 'error', title: t('Could not forget the login'), body: (err as Error).message });
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className="card sy-card saved-logins-card data-panel" aria-labelledby={titleId}>
      <header className="card-header sy-head saved-logins-header">
        <div className="sy-head-main">
          <MIcon name="lock" size={16} />
          <h2 className="card-title" id={titleId}>
            <span>{t('Saved server logins')}</span>
            {logins && !unread && <span className="title-count" aria-hidden="true">{logins.length.toLocaleString(intlLocale())}</span>}
          </h2>
        </div>
        <p className="sy-caption">{t('Encrypted on this device.')}</p>
      </header>
      <div className="card-body data-viewport" data-empty={pager.total === 0 || undefined} data-full-page={pager.fullPage && !unread || undefined}>
        {unread && !!logins?.length && <div className="saved-logins-status" role="status">
          <MIcon name="error" size={16} />
          <p>{t('The saved logins could not be read.')}</p>
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => void load()}>{t('Retry')}</button>
        </div>}
        {logins && logins.length > 0 ? (
          <ul className="saved-logins-list" role="list">
            {logins.slice(pager.rowStart, pager.rowEnd).map((login, index) => {
              const key = `${login.host}:${login.port}`;
              const customPort = login.port !== 22;
              const host = customPort && login.host.includes(':') && !login.host.startsWith('[') ? `[${login.host}]` : login.host;
              const endpoint = customPort ? `${host}:${login.port}` : host;
              const address = `${login.username}@${endpoint}`;
              const addressId = `${titleId}-login-${pager.rowStart + index}`;
              return (
                <li key={key}>
                  <div className="saved-login-identity">
                    <span className="saved-login-icon"><MIcon name={login.method === 'key' ? 'key' : 'password'} size={17} /></span>
                    <div className="saved-login-details">
                      <bdi id={addressId} className="row-text sy-mono saved-login-address" dir="ltr" title={address} tabIndex={0}>
                        {address}
                      </bdi>
                      <span className="sy-caption">{login.method === 'key' ? t('SSH key') : t('Password')}</span>
                    </div>
                  </div>
                  <button type="button" className="btn btn-secondary btn-sm saved-login-forget" aria-describedby={addressId}
                    disabled={busy === key} onClick={() => void forget(login)}>
                    {t('Forget')}
                  </button>
                </li>
              );
            })}
          </ul>
        ) : (
          <div className="saved-logins-status" role={unread ? 'alert' : 'status'}>
            <MIcon name={unread ? 'error' : 'info'} size={16} />
            <div>
              <p>{unread ? t('The saved logins could not be read.') : logins ? t('No saved logins.') : t('Loading')}</p>
              {unread && <button type="button" className="btn btn-secondary btn-sm" onClick={() => void load()}>{t('Retry')}</button>}
              {logins && !unread && <p className="sy-caption">{t('Select Remember login on this computer to reconnect automatically after you restart the app.')}</p>}
            </div>
          </div>
        )}
      </div>
      <TablePager pager={pager} compact status={pager.total ? undefined : unread ? 'unavailable' : !logins ? 'loading' : undefined} />
    </section>
  );
}

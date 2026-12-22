import { useEffect, useState } from 'react';
import { MIcon } from './MIcon';
import { ModalLayer } from './ModalLayer';
import { emptySecret, secretEntered, secretFields, SshSecret } from './SshSecret';
import { TrustServerKey, serverKeyChanged } from './TrustServerKey';
import { useApp } from '../store/app';
import { RELAY_WG_PORT, rangeText, type PortRange, type RelayLogin, type RelayServerCheck, type RelaySetupResult, type RelayState } from '../../../shared/network';
import { msg, t } from '../i18n';

type Step = 'server' | 'login' | 'setup' | 'nodes';
const STEPS: { id: Step; label: ReturnType<typeof msg> }[] = [
  { id: 'server', label: msg('Server') },
  { id: 'login', label: msg('Login') },
  { id: 'setup', label: msg('Set up') },
  { id: 'nodes', label: msg('Nodes') },
];
const DEFAULT_RANGES: PortRange[] = [{ first: 20000, last: 20100 }];

type SavedLogin = Awaited<ReturnType<typeof window.api.nodes.savedLogins>>[number];

/** On a small window a new message can be below the visible part. */
const showIt = (el: HTMLElement | null): void => el?.scrollIntoView?.({ block: 'nearest' });

/**
 * The guided relay: get a server, log in, set it up, move nodes onto it. With `relay` given it repairs that one:
 * the server is known, so it starts at the login.
 */
export function RelaySetup({ relay: given, onClose, onChanged }: { relay?: RelayState | null; onClose: () => void; onChanged: () => void }) {
  const { nodes, navigate } = useApp();
  // As it was when the window opened: a first setup must not turn into a repair halfway.
  const [relay] = useState(given);
  const [step, setStep] = useState<Step>(relay ? 'login' : 'server');
  const [host, setHost] = useState(relay?.host ?? '');
  const [port, setPort] = useState(String(relay?.sshPort ?? 22));
  const [user, setUser] = useState(relay?.username ?? 'root');
  const [useSaved, setUseSaved] = useState(false);
  const [secret, setSecret] = useState(emptySecret);
  const [remember, setRemember] = useState(true);
  const [saved, setSaved] = useState<SavedLogin[]>([]);
  const [busy, setBusy] = useState(false);
  const [doing, setDoing] = useState('');
  const [check, setCheck] = useState<RelayServerCheck | null>(null);
  const [result, setResult] = useState<RelaySetupResult | null>(null);
  const [error, setError] = useState('');
  const [moving, setMoving] = useState<string | null>(null);
  const [moved, setMoved] = useState<Record<string, string>>({});

  const locals = nodes.filter((n) => n.target === 'local' && !n.removalStage);
  const ranges: PortRange[] = relay?.ranges ?? [
    ...DEFAULT_RANGES,
    ...locals.map((n) => ({ first: n.port, last: n.port + (n.portCount ?? 5) - 1 })).filter((r) => r.first < 20000 || r.last > 20100),
  ];

  useEffect(() => {
    window.api.nodes.savedLogins().then((list) => {
      setSaved(list);
      if (relay ? list.some((l) => l.host === relay.host && l.port === relay.sshPort) : false) setUseSaved(true);
    }, (err: unknown) => console.warn('saved logins unavailable', err));
    return window.api.relay.onProgress((p) => setDoing(p.label));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const portNum = Number(port);
  const portOk = /^\d{1,5}$/.test(port.trim()) && portNum >= 1 && portNum <= 65535;
  const loginReady = portOk && host.trim() !== '' && (useSaved || (user.trim() !== '' && secretEntered(secret)));
  const login = (): RelayLogin => ({
    host: host.trim(),
    port: portNum,
    ...(useSaved ? {} : { username: user.trim(), ...secretFields(secret) }),
  });

  const run = async (what: () => Promise<void>) => {
    setBusy(true);
    setError('');
    setDoing('');
    try {
      await what();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
      onChanged();
    }
  };

  const checkServer = () => run(async () => {
    setDoing('Checking the server');
    const r = await window.api.relay.checkServer(login(), relay ? [] : ranges);
    if (r.error) throw new Error(r.error);
    setCheck(r);
    setResult(null);
    setStep('setup');
  });

  const setUp = () => run(async () => {
    const r = relay
      ? await window.api.relay.repair(login(), { replace: check?.otherRelay })
      : await window.api.relay.setup(login(), { ranges, remember, replace: check?.otherRelay });
    setResult(r);
    if (r.ok) setStep('nodes');
  });

  const again = () => run(async () => {
    const r = await window.api.relay.recheck(login());
    setResult(r);
    if (r.ok) setStep('nodes');
  });

  const relayIp = result?.relay?.publicIp ?? relay?.publicIp;
  const move = async (id: string) => {
    setMoving(id);
    try {
      const r = await window.api.relay.useFor(id);
      setMoved((m) => ({ ...m, [id]: r.ok ? 'ok' : (r.error ?? 'Failed') }));
    } catch (err) {
      setMoved((m) => ({ ...m, [id]: (err as Error).message }));
    } finally {
      setMoving(null);
      onChanged();
    }
  };

  const at = STEPS.findIndex((s) => s.id === step);
  const locked = busy || moving !== null;
  // Blocked by the provider's firewall: the relay stays, the person opens the ports and checks again.
  // Only when a port really is: a relay that fails for another reason says that reason instead.
  const shut = result && !result.ok && result.relay ? result.ports : undefined;
  const blocked = shut && (!shut.tunnel || shut.tcpBlocked.length > 0 || shut.udpBlocked.length > 0) ? shut : undefined;

  return (
    <ModalLayer label={t('Set up a relay')} onClose={() => !locked && onClose()}>
      <div className="nw-modal card">
        <header className="nw-modal-head">
          <h2 className="card-title">{relay ? t('Repair the relay') : t('Set up a relay')}</h2>
          <ol className="nw-steps" aria-label={t('Steps')}>
            {STEPS.map((s, i) => (
              <li key={s.id} className={i === at ? 'is-now' : i < at ? 'is-done' : ''} aria-current={i === at ? 'step' : undefined}>
                <span>{i < at ? <MIcon name="check" size={13} /> : i + 1}</span>{t(s.label)}
              </li>
            ))}
          </ol>
          <button type="button" className="btn btn-ghost btn-sm" onClick={onClose} disabled={locked} aria-label={t('Close')}><MIcon name="close" size={16} /></button>
        </header>

        <div className="nw-modal-body">
          {step === 'server' && (
            <>
              <p className="sy-text">{t('A relay is a small server of yours with a public address. Users connect to it, and it passes their traffic to your node through a tunnel. Your node keeps running on this computer.')}</p>
              <ol className="nw-list">
                <li><strong>{t('Rent a Linux server')}</strong><span>{t('Any provider, the smallest size, Debian or Ubuntu, with a public IPv4 address. Pick a place close to you. All traffic of the node passes through it, so check its traffic limit.')}</span></li>
                <li><strong>{t('Open its firewall at the provider')}</strong>
                  <span>{t('Some providers call it a security group. Allow these from anywhere:')}</span>
                  <span className="nw-rules"><code>UDP {RELAY_WG_PORT}</code><code>TCP {rangeText(ranges)}</code><code>UDP {rangeText(ranges)}</code></span>
                </li>
                <li><strong>{t('Have its login ready')}</strong><span>{t('The address, and the password or private key of root or of a user with passwordless sudo.')}</span></li>
              </ol>
              <p className="sy-caption">{t('The server sees who connects and how much, not what is inside: VPN traffic stays encrypted on the way.')}</p>
            </>
          )}

          {step === 'login' && (
            <fieldset className="nw-form" disabled={busy}>
              {saved.length > 0 && !relay && (
                <label className="nw-wide"><span className="field-label">{t('Saved login')}</span>
                  <select className="field-input name-select" title={useSaved ? `${user}@${host}` : t('Enter a new login')} value={useSaved ? `${host}:${port}` : ''} onChange={(e) => {
                    const l = saved.find((x) => `${x.host}:${x.port}` === e.target.value);
                    if (!l) return setUseSaved(false);
                    setHost(l.host); setPort(String(l.port)); setUser(l.username); setUseSaved(true);
                  }}>
                    <option value="">{t('Enter a new login')}</option>
                    {saved.map((l) => <option key={`${l.host}:${l.port}`} value={`${l.host}:${l.port}`}>{l.username}@{l.host}</option>)}
                  </select>
                </label>
              )}
              <label><span className="field-label">{t('Server address')}</span>
                <input className="field-input mono-inline" value={host} disabled={useSaved} placeholder={t('IP address or hostname')} onChange={(e) => setHost(e.target.value)} />
              </label>
              <label><span className="field-label">{t('SSH port')}</span>
                <input className="field-input" inputMode="numeric" value={port} disabled={useSaved} aria-invalid={!portOk} onChange={(e) => setPort(e.target.value)} />
              </label>
              {relay && !useSaved && <p className="nw-wide sy-caption">{t('If the server has a new address, enter it here. Your nodes on the relay get it too and restart.')}</p>}
              {useSaved ? (
                <p className="nw-wide sy-caption">{t('The saved login of {host} is used.', { host })}{' '}
                  <button type="button" className="sy-link" onClick={() => setUseSaved(false)}>{t('Enter another')}</button></p>
              ) : (
                <>
                  <label className="nw-wide"><span className="field-label">{t('Username')}</span>
                    <input className="field-input mono-inline" value={user} onChange={(e) => setUser(e.target.value)} />
                  </label>
                  <SshSecret value={secret} onChange={setSecret} />
                  {!relay && (
                    <label className="nw-wide nw-check"><input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
                      <span>{t('Remember this login')}<small>{t('Encrypted by your operating system. Needed to repair or remove the relay later.')}</small></span>
                    </label>
                  )}
                </>
              )}
            </fieldset>
          )}

          {step === 'setup' && check && (
            <>
              <ul className="nw-checks">
                {check.checks.map((c) => (
                  <li key={c.id}>
                    <MIcon name={c.ok ? 'check_circle' : 'cancel'} size={18} style={{ color: c.ok ? 'var(--green)' : 'var(--red)' }} />
                    <span>{t(c.title)}</span>
                    {c.detail && <span className="sy-caption mono-inline">{c.detail}</span>}
                  </li>
                ))}
              </ul>
              {!check.ok && <p className="nw-note nw-bad">{t('This server cannot be used as a relay. Use another one, or fix the line marked red.')}</p>}
              {check.ok && check.otherRelay && <p className="nw-note nw-warn">{t('This server already relays for another computer. Setting it up here cuts that computer off.')}</p>}
              {check.ok && !result && !busy && <p className="sy-text">{t('The setup installs WireGuard on the server and starts a small helper in Docker here. It takes about a minute.')}</p>}
              {blocked && (
                <div ref={showIt} className="nw-note nw-warn">
                  <p>{blocked.tunnel ? t('The tunnel works. The firewall of your server provider still blocks:') : t('The server is set up, but the firewall of your server provider blocks the tunnel. It must allow:')}</p>
                  <span className="nw-rules">
                    {blocked.tunnel ? (
                      <>
                        {blocked.tcpBlocked.length > 0 && <code>TCP {rangeText(result!.relay!.ranges)}</code>}
                        {blocked.udpBlocked.length > 0 && <code>UDP {rangeText(result!.relay!.ranges)}</code>}
                      </>
                    ) : <><code>UDP {RELAY_WG_PORT}</code><code>TCP {rangeText(result!.relay!.ranges)}</code><code>UDP {rangeText(result!.relay!.ranges)}</code></>}
                  </span>
                  <p>{t('Allow this from anywhere on the provider’s website, then check again.')}</p>
                </div>
              )}
            </>
          )}

          {step === 'nodes' && (
            <>
              <p className="nw-note nw-good">{t('The relay works. Its address is {ip}.', { ip: relayIp ?? '' })}</p>
              {locals.length === 0 ? (
                <p className="sy-text">{t('You have no node on this computer yet. Deploy locally uses the relay for the next one.')}</p>
              ) : (
                <>
                  <p className="sy-text">{t('Give your nodes the address of the relay. Each one restarts, which takes about a minute.')}</p>
                  <ul className="nw-checks">
                    {locals.map((n) => {
                      const done = n.remoteUrl === relayIp || moved[n.id] === 'ok';
                      return (
                        <li key={n.id}>
                          <MIcon name="dns" size={18} style={{ color: 'var(--text-dim)' }} />
                          <span className="node-name-label" dir="auto">{n.moniker}</span>
                          {done ? <span className="sy-tag sy-tone-green">{t('Uses the relay')}</span> : (
                            <button type="button" className="btn btn-secondary btn-sm" disabled={locked} onClick={() => void move(n.id)}>
                              {moving === n.id ? t('Moving') : t('Use the relay')}
                            </button>
                          )}
                          {moved[n.id] && moved[n.id] !== 'ok' && <span className="nw-row-error">{t(moved[n.id])}</span>}
                        </li>
                      );
                    })}
                  </ul>
                </>
              )}
            </>
          )}

          {busy && <p className="nw-doing" role="status"><span className="sy-spin" aria-hidden />{t(doing || 'Working')}</p>}
          {error && <p ref={showIt} className="nw-note nw-bad" role="alert">{t(error)}</p>}
          {!busy && result && !result.ok && !blocked && result.error && <p ref={showIt} className="nw-note nw-bad" role="alert">{t(result.error)}</p>}
        </div>

        <footer className="nw-modal-foot">
          {step !== 'server' && step !== 'nodes' && !relay && <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => { setError(''); setStep(step === 'setup' ? 'login' : 'server'); }}>{t('Back')}</button>}
          <span className="flex-1" />
          {step === 'login' && serverKeyChanged(error) && !busy && <TrustServerKey host={host.trim()} port={portNum} onTrusted={() => void checkServer()} />}
          {step === 'server' && <button type="button" className="btn btn-primary" onClick={() => setStep('login')}>{t('I have a server')}<MIcon name="arrow_forward" size={14} /></button>}
          {step === 'login' && <button type="button" className="btn btn-primary" disabled={!loginReady || busy} onClick={() => void checkServer()}>{busy ? t('Checking') : t('Check the server')}</button>}
          {step === 'setup' && blocked && <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void again()}>{busy ? t('Checking') : t('Check again')}</button>}
          {step === 'setup' && !blocked && <button type="button" className="btn btn-primary" disabled={busy || !check?.ok} onClick={() => void setUp()}>{busy ? t('Setting up') : result?.relay || (relay && !result) ? t('Repair') : result ? t('Try again') : t('Set up')}</button>}
          {step === 'nodes' && locals.length === 0 && <button type="button" className="btn btn-secondary" onClick={() => navigate({ name: 'deploy-local' })}>{t('Deploy locally')}</button>}
          {step === 'nodes' && <button type="button" className="btn btn-primary" disabled={locked} onClick={onClose}>{t('Done')}</button>}
        </footer>
      </div>
    </ModalLayer>
  );
}

import { pricesError, type PricingUnit } from '../lib/price';
import { useCallback, useEffect, useState } from 'react';
import { useKeptState } from '../lib/kept-answers';
import { DeploymentSidebar } from '../components/DeploymentSidebar';
import { NodeKeyChoice, nodeKeyField, type NodeKeyKind } from '../components/NodeKeyChoice';
import { PageHeader } from '../components/PageHeader';
import { HnsDeploySwitch } from '../components/HnsResolverControl';
import { MIcon } from '../components/MIcon';
import { useNodeWay } from '../components/ConnectLine';
import { RelaySetup } from '../components/RelaySetup';
import './system.css';
import { readNetwork, readRelay, useNetwork } from '../store/network';
import { useApp } from '../store/app';
import { ALL_PROTOCOLS, CheckRow, DeploymentCapacity, DeploymentPricing, DeploymentProtocolPicker, DEPLOY_MIN_DVPN, DEPLOY_MIN_SOL, PROTOCOL_OPTIONS, deployProtocols, nodePortCount, useCompactDeployLayout, useDeployCapabilities } from '../components/DeploymentForm';
import type { DockerOverview, LocalSystemReport, VpnServiceType } from '../../../shared/types';
import { fixed, rich, t } from '../i18n';
export { PROTOCOL_OPTIONS } from '../components/DeploymentForm';


export function DeployLocal() {
  const compact = useCompactDeployLayout();
  const { navigate, nodes, pushToast, wallet, settings, saveSettings, refreshSettings } =
    useApp();
  // The box snaps back to the saved value on its own; say why.
  const settingNotSaved = (e: unknown) => {
    console.warn('[deploy-local] setting not saved', e);
    pushToast({ title: t('Setting not saved'), body: e instanceof Error ? t(e.message) : undefined, tone: 'error' });
  };
  // The same report as System: the last one shows at once and is checked again underneath ("Detecting processor"
  // showed for ~1.4 s after a reload, screen audit 2026-12-16).
  const [report, setReport] = useKeptState<LocalSystemReport | null>('system:report', null);
  const [docker, setDocker] = useState<DockerOverview | null>(null);
  const [checking, setChecking] = useState(true);
  const [reportFailed, setReportFailed] = useState(false);
  const [starting, setStarting] = useState(false);
  const [dockerStarting, setDockerStarting] = useState(false);
  const [moniker, setMoniker] = useState(defaultMoniker());
  const [nodeKey, setNodeKey] = useState<NodeKeyKind>('separate');
  const [service, setService] = useState<VpnServiceType>('wireguard');
  // Every protocol on by default, WireGuard the main one (owner 12-21).
  const [services, setServices] = useState<VpnServiceType[]>(ALL_PROTOCOLS);
  const { multiProtocol, pending: checkingProtocols } = useDeployCapabilities();
  // Keep the protocol picker in place while the desktop confirms which image it can deploy.
  const showMultipleProtocols = multiProtocol || (checkingProtocols && settings?.nodeImageSource !== 'source');
  const [pricingUnit, setPricingUnit] = useState<PricingUnit>('tDVPN');
  const [gigabytePrice, setGigabytePrice] = useState('0.002');
  const [hourlyPrice, setHourlyPrice] = useState('0.001');
  const [leasePrice, setLeasePrice] = useState('0.001');
  const [publicHost, setPublicHost] = useState('');
  const [country, setCountry] = useState('');
  const [handshakeDns, setHandshakeDns] = useState(false);
  // A private address or localhost would be paid for and never reachable: clients refuse it.
  const privateHost = (h: string): boolean =>
    /^localhost$/i.test(h) || /^(10\.|127\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(h);
  const publicHostValid = publicHost.trim() === '' || (/^[A-Za-z0-9.\-]{1,253}$/.test(publicHost.trim()) && !privateHost(publicHost.trim()));
  const countryValid = country.trim() === '' || /^[A-Za-z]{2}$/.test(country.trim());

  const MAX_LOCAL_NODES = 3;
  // Nodes past the removal 'stop' stage no longer hold a container or ports.
  const localNodes = nodes.filter(
    (n) => n.target === 'local' && (!n.removalStage || n.removalStage === 'redeem' || n.removalStage === 'stop'),
  );
  // Nodes of another wallet are not in this list, but they hold ports and slots of this computer too.
  const others = useApp((s) => s.otherLocal).filter((n) => !n.removalStage || n.removalStage === 'redeem' || n.removalStage === 'stop');
  // The block grows with the protocols chosen; other nodes keep their own block size (5 by default).
  const PORT_BLOCK = nodePortCount(showMultipleProtocols ? services : [service]);
  const overlaps = (p: number) => [...localNodes, ...others].some((n) => p < n.port + (n.portCount ?? 5) && n.port < p + PORT_BLOCK);
  const suggestedPort = [20000, 20010, 20020, 20030, 20040, 20050].find((p) => !overlaps(p)) ?? 20100;
  // Derive the untouched port from the current range so changing protocols cannot show a transient overlap.
  const [typedPort, setTypedPort] = useState<number | null>(null);
  const port = typedPort ?? suggestedPort;
  const used = localNodes.length + others.length;
  const atCap = used >= MAX_LOCAL_NODES;
  const nearCap = used >= MAX_LOCAL_NODES - 1 && !atCap;

  const portInUse = overlaps(port);
  const portValid =
    Number.isInteger(port) && port >= 1024 && port + PORT_BLOCK - 1 <= 65535 && !portInUse;
  const portError = !Number.isInteger(port)
    ? t('Port must be a whole number.')
    : port < 1024 || port + PORT_BLOCK - 1 > 65535
      ? t('Port must be between 1024 and {value}.', { value: 65535 - PORT_BLOCK + 1 })
      : portInUse
        ? t('Ports {port}–{port2} overlap another local node.', { port, port2: port + PORT_BLOCK - 1 })
        : null;

  const priceError = pricesError([gigabytePrice, hourlyPrice, Number(leasePrice) === 0 ? hourlyPrice : leasePrice], pricingUnit);
  const pricesValid = !priceError;
  // The price warning only appears once the user has pressed Deploy with a zero price.
  const [priceWarned, setPriceWarned] = useState(false);

  const checkComputer = useCallback(async () => {
    setChecking(true);
    setReportFailed(false);
    try {
      setReport(await window.api.system.report());
    } catch (err) {
      console.warn('[deploy] computer check failed', (err as Error)?.message ?? String(err));
      setReport(null);
      setReportFailed(true);
    } finally {
      setChecking(false);
    }
  }, []);

  useEffect(() => { void checkComputer(); }, [checkComputer]);

  // Can users reach a node here? Known before anything is paid; a blocked network stops the deploy unless the user insists.
  // The app already asked at its start, so the answer is usually there. A failed read does not lock the button:
  // the deploy asks again before it pays.
  const [networkAsked, setNetworkAsked] = useState(false);
  const [relaySetup, setRelaySetup] = useState(false);
  const checkNetwork = useCallback(async (fresh = false) => {
    try {
      await Promise.all([readNetwork(fresh), readRelay()]);
    } catch (err) {
      console.warn('network check failed', err);
    } finally {
      setNetworkAsked(true);
    }
  }, []);
  useEffect(() => { void checkNetwork(); }, [checkNetwork]);
  const { status: network, relay } = useNetwork();
  const { way, title: wayTitle } = useNodeWay(publicHost);
  const relayIp = relay?.state === 'working' ? relay.relay?.publicIp : undefined;

  useEffect(() => {
    let current = true;
    setDocker(null);
    if (report?.dockerReachable) {
      void window.api.docker.overview().then((snapshot) => {
        if (current && snapshot.reachable) setDocker(snapshot);
      }, (error: unknown) => console.warn('Docker capacity unavailable', error));
    }
    return () => { current = false; };
  }, [report]);

  useEffect(() => {
    if (!settings) void refreshSettings();
  }, [settings, refreshSettings]);

  const startDocker = async () => {
    setDockerStarting(true);
    try {
      const res = await window.api.docker.start();
      if (!res.started) {
        pushToast({
          title: t('Could not start Docker Desktop'),
          body: res.error ?? t('Launcher did not spawn.'),
          tone: 'error',
        });
        setDockerStarting(false);
        return;
      }
      const deadline = Date.now() + 60_000;
      let attempts = 0;
      while (Date.now() < deadline && attempts < 30) {
        attempts += 1;
        await new Promise((r) => setTimeout(r, 2000));
        try {
          const next = await window.api.system.report();
          setReport(next);
          if (next.dockerReachable) break;
        } catch (err) {
          // transient IPC failure while the daemon is still coming up — keep polling
          console.warn('[startDocker] report failed, retrying', (err as Error).message);
        }
      }
      const finalReport = await window.api.system.report();
      setReport(finalReport);
      if (!finalReport.dockerReachable) {
        pushToast({
          title: t('Docker did not come up'),
          body: t('The daemon is still not reachable after 60 seconds. Check Docker Desktop.'),
          tone: 'warn',
        });
      }
    } catch (error) {
      pushToast({ title: t('Could not check Docker Desktop'), body: (error as Error).message, tone: 'error' });
      await checkComputer();
    } finally {
      setDockerStarting(false);
    }
  };

  const startLocal = async (anyway = false) => {
    if (!pricesValid) {
      setPriceWarned(true);
      return;
    }
    setPriceWarned(false);
    setStarting(true);
    try {
      const { jobId } = await window.api.deploy.start({
        target: 'local',
        walletAddress: wallet?.address ?? undefined,
        ...nodeKeyField(nodeKey),
        moniker: moniker.trim(),
        ...deployProtocols(multiProtocol, service, services),
        gigabytePriceDVPN: Number(gigabytePrice) || 0,
        hourlyPriceDVPN: Number(hourlyPrice) || 0,
        leaseHourlyPriceDVPN: Number(leasePrice) || Number(hourlyPrice) || 0,
        port,
        remoteUrl: publicHost.trim() || undefined,
        country: country.trim() ? country.trim().toUpperCase() : undefined,
        handshakeDns,
        skipPortCheck: anyway,
      });
      navigate({ name: 'progress', jobId, moniker: moniker.trim(), origin: 'local' });
    } catch (e) {
      pushToast({ title: t('Could not start deploy'), body: (e as Error).message, tone: 'error' });
    } finally {
      setStarting(false);
    }
  };

  const walletBalance = wallet?.balanceDVPN ?? 0;
  const walletSol = wallet?.balanceSOL ?? 0;
  // A balance that was never read does not stop a deploy: the deploy reads it again before it sends anything.
  const fundsOk = Boolean(wallet) && (wallet?.balanceReadAt === undefined || (walletBalance >= DEPLOY_MIN_DVPN && walletSol >= DEPLOY_MIN_SOL));

  const fieldsOk = moniker.trim().length >= 3 && portValid && publicHostValid && countryValid;
  const dockerRequired = report?.dockerReachable === false;
  const showDockerStart = dockerRequired && report?.dockerReason === 'desktop-not-running' && report.dockerDesktop?.startable;
  const blocker = checking || checkingProtocols ? t('Checking this computer')
    : reportFailed ? t('Retry the computer check')
    : !report?.osCompatible || !report.memoryOk ? t('Check computer requirements')
    : atCap ? t('Local node limit reached')
    : !fundsOk ? t('Check wallet funding')
    : !fieldsOk ? t('Review the highlighted fields')
    : null;
  const blocked = way === 'blocked' || way === 'relay-down';
  const readingNetwork = !network && !networkAsked;
  const networkPass = way === 'relay' || way === 'direct' ? true : way === 'unknown' || way === 'other' ? undefined : false;
  const ports = `${port}-${port + PORT_BLOCK - 1}`;
  const ready = way === 'relay' ? t('Ready to deploy. Users connect through your relay.')
    : way === 'direct' ? t('Ready to deploy. Users connect directly.')
    : way === 'ports' ? t('Ready to deploy. Open ports {ports} on your router so users can connect.', { ports })
    : t('Ready to deploy');
  const status = blocker ?? priceError ?? (readingNetwork ? t('Checking whether users can connect')
    : !dockerRequired && !blocked ? ready : null);
  const statusPending = checking || checkingProtocols || (!blocker && !priceError && readingNetwork);

  return (
    <div className="dl-workspace dl-local-workspace">
      <PageHeader title={t('Deploy locally')} right={
        <HnsDeploySwitch checked={handshakeDns} onChange={setHandshakeDns} />
      } />

      <div className="dl-work-columns">
        <div className="card dl-card dl-work-form">
          <div className="dl-body">
            <DeploymentProtocolPicker compact={compact} disabled={checkingProtocols} value={service} onChange={setService}
              {...(showMultipleProtocols ? { values: services, onChangeValues: setServices } : {})} />
            <hr className="dl-form-divider" />
            <DeploymentCapacity pending={checking} dockerReachable={report?.dockerReachable} modelClassName="row-text dl-local-cpu-model" capacity={{
              cpuModel: report?.cpuModel,
              hostCores: report?.cpuCores,
              hostMemoryMb: report?.memoryMb,
              dockerCores: report?.dockerReachable ? docker?.ncpu : undefined,
              dockerMemoryMb: report?.dockerReachable ? docker?.totalMemoryMb : undefined,
            }} />
            <hr className="dl-form-divider" />
            <div className="dl-fields">
              <label>
                <span className="field-label">{t('Node name')}</span>
                <input
                  value={moniker}
                  onChange={(e) => setMoniker(e.target.value)}
                  className="field-input mono-inline"
                  placeholder="my-dvpn-node"
                  aria-invalid={moniker.trim().length < 3}
                />
              </label>
              <label>
                <span className="field-label">{rich('First port <0/>', undefined, [<span className="dl-hint">({port}–{port + PORT_BLOCK - 1})</span>])}</span>
                <input
                  type="number"
                  value={port || ''}
                  onChange={(e) => setTypedPort(Number(e.target.value))}
                  className="field-input"
                  aria-invalid={!portValid}
                />
              </label>
              {moniker.trim().length < 3 && <p className="col-span-full dl-field-error">{t('Use at least three characters for the node name.')}</p>}
              {portError && (
                <div
                  className="col-span-full text-xs"
                  style={{ color: 'var(--red)' }}
                >
                  {portError}
                </div>
              )}
            </div>

            <hr className="dl-form-divider" />
            <div className="dl-pricing-group">
              <DeploymentPricing unit={pricingUnit} onUnitChange={setPricingUnit} rates={[
                { label: t('Per GB'), value: gigabytePrice, onChange: setGigabytePrice },
                { label: t('Per hour'), value: hourlyPrice, onChange: setHourlyPrice },
                { label: t('Lease per hour'), value: leasePrice, onChange: setLeasePrice, fallback: hourlyPrice },
              ]} />
              {priceWarned && !pricesValid && (
                <div className="callout callout-warn text-xs flex items-start gap-2 py-1.5" role="alert">
                  <MIcon name="warning" size={14} />
                  <span>{priceError}</span>
                </div>
              )}
            </div>

            <hr className="dl-form-divider" />
            <NodeKeyChoice value={nodeKey} onChange={setNodeKey} disabled={starting} />

            <hr className="dl-form-divider" />
            <details className="dl-more" open>
              <summary>
                <MIcon name="tune" size={18} aria-hidden />
                <span>{t('More settings')}</span>
                {publicHostValid && countryValid ? (
                  <span className="dl-more-hint">{t('Network and app behavior')}</span>
                ) : (
                  <span className="dl-field-error">{t('Check network settings')}</span>
                )}
                <MIcon name="expand_more" size={18} className="dl-chevron" aria-hidden />
              </summary>
              <div className="dl-more-body">
                <div className="dl-fields">
                  <label>
                    <span className="field-label">{t('Public host or IP')}</span>
                    <input value={publicHost} onChange={(e) => setPublicHost(e.target.value)} placeholder={t('Detect public IP automatically')} className="field-input" aria-invalid={!publicHostValid} />
                  </label>
                  <label>
                    <span className="field-label">{t('Country code')}</span>
                    <input value={country} onChange={(e) => setCountry(e.target.value)} placeholder={t('Auto (GeoIP)')} className="field-input" maxLength={2} aria-invalid={!countryValid} />
                  </label>
                </div>
                {(!publicHostValid || !countryValid) && (
                  <p className="dl-field-error">
                    {!publicHostValid ? t('Enter a public host name or IP address.') : t('Use a two-letter country code.')}
                  </p>
                )}
                <fieldset className="dl-preferences" disabled={!settings}>
                  <label>
                    <input type="checkbox" checked={settings?.minimizeToTrayOnClose ?? false} onChange={(e) => void saveSettings({ minimizeToTrayOnClose: e.target.checked }).catch(settingNotSaved)} />
                    <span>{t('Close to tray and keep monitoring.')}</span>
                  </label>
                  <label>
                    <input type="checkbox" checked={settings?.stopNodesOnQuit ?? false} onChange={(e) => void saveSettings({ stopNodesOnQuit: e.target.checked }).catch(settingNotSaved)} />
                    <span>{t('Stop nodes in Docker when quitting.')}</span>
                  </label>
                </fieldset>
              </div>
            </details>
          </div>
          <footer className={blocked ? 'dl-launch dl-launch-blocked' : 'dl-launch'}>
            {/* Everything that stops this deploy, in one place: the computer or the form first, then the network. */}
            <div className="dl-reasons" role={blocked ? undefined : 'status'}>
              {status && (!blocked || !statusPending) && (
                <div className="dl-runtime" role={blocked ? 'status' : undefined}>
                  <span className={`dl-runtime-dot${statusPending ? '' : blocker || priceError ? ' offline' : ' ready'}`} aria-hidden />
                  <span>{status}{blocker && !statusPending && atCap && <>{' '}<button type="button" className="dl-text-action" onClick={() => navigate({ name: 'nodes' })}>{t('Manage nodes')}</button></>}</span>
                </div>
              )}
              {blocked && (
                <div className="dl-connectivity-notice">
                  <span className="dl-connectivity-icon"><MIcon name="warning" size={16} aria-hidden /></span>
                  <div className="dl-connectivity-body">
                    <p role="status">
                      {way === 'relay-down' ? t('Your relay is not connected, so users cannot reach a node here.')
                        : network?.verdict.code === 'carrier' ? t('Your provider blocks incoming connections.')
                        : t('The public port test could not connect. Open the node’s ports or set up a relay before deploying.')}
                    </p>
                    <div className="dl-connectivity-actions">
                      <button type="button" className="dl-text-action" onClick={() => setRelaySetup(true)}>
                        {way === 'relay-down' ? t('Repair the relay') : t('Set up a relay')}
                      </button>
                      {way === 'blocked' && (
                        <button type="button" className="dl-text-action" onClick={() => navigate({ name: 'deploy-ssh' })}>
                          {t('Deploy on a server instead')}
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              )}
            </div>
            <div className="dl-launch-actions">
              {way === 'blocked' && !dockerRequired && !blocker && <button type="button" className="btn btn-ghost" disabled={starting} onClick={() => void startLocal(true)}>{t('Deploy anyway')}</button>}
              <button
                onClick={() => void startLocal()}
                disabled={dockerRequired || Boolean(blocker) || blocked || readingNetwork || starting}
                className="btn btn-primary dl-submit"
              >
                {starting ? t('Starting') : t('Deploy local node')}
                <MIcon name="arrow_forward" size={14} />
              </button>
            </div>
          </footer>
        </div>

        <DeploymentSidebar mode="local" showChecksFirst={!report || dockerRequired}
          attention={reportFailed || atCap || networkPass === false || !!report && !(report.osCompatible && report.memoryOk && report.dockerReachable)}
          portRange={portValid ? `${port}–${port + PORT_BLOCK - 1}` : null}
          publicHost={publicHost.trim()}>
          <section className="card dl-panel">
            <header className="dl-panel-head">
              <h2>{t('Deployment checks')}</h2>
              <button type="button" className="dl-panel-action" onClick={() => { void checkComputer(); void checkNetwork(true); }} disabled={checking || dockerStarting} aria-label={t('Refresh computer and Docker checks')} title={t('Refresh computer and Docker checks')}>
                <MIcon name="refresh" size={17} aria-hidden />
              </button>
            </header>
            <ul className="dl-checks">
              <CheckRow icon="desktop_windows" label={t('This computer')} pass={report ? report.osCompatible && report.memoryOk : undefined}>
                {report ? (!report.osCompatible ? t('Requires Windows, macOS or Linux.') : !report.memoryOk ? t('At least 2 GiB of RAM required.') : t('{osLabel}, {memoryMb} GiB RAM', { osLabel: report.osLabel, memoryMb: fixed(report.memoryMb / 1024, 2) })) : reportFailed ? t('Check failed. Refresh to retry.') : t('Reading system details')}
              </CheckRow>
              <CheckRow
                icon="deployed_code"
                label={dockerRequired ? t('Docker is required') : 'Docker'}
                pass={report?.dockerReachable}
                actions={showDockerStart && (
                  <button type="button" className="dl-text-action" disabled={dockerStarting || checking} onClick={startDocker}>
                    {dockerStarting ? t('Starting') : t('Start Docker Desktop')}
                  </button>
                )}
              >
                {!report ? (reportFailed ? t('Status unavailable') : t('Checking engine')) : report.dockerReachable ? t('Engine running') : report.dockerReason === 'desktop-not-running' ? (
                  <>{t('Desktop is stopped.')}{!showDockerStart && <> {t('Open Docker Desktop, then refresh.')}</>}</>
                ) : report.dockerReason === 'windows-containers' ? (
                  <>{t('Nodes run in a Linux container. Right-click the Docker Desktop icon in the taskbar, choose Switch to Linux containers, then refresh.')}</>
                ) : report.dockerReason === 'engine-not-running' ? (
                  <>{rich('Start the engine with <0/>, then refresh.', undefined, [<code>sudo systemctl start docker</code>])}</>
                ) : (
                  <>{rich('Install <0>Docker Desktop</0> or Docker Engine, then refresh.', undefined, [<a className="dl-text-action" href="https://www.docker.com/products/docker-desktop/" target="_blank" rel="noreferrer" />])}</>
                )}
              </CheckRow>
              <CheckRow
                icon="lan"
                label={t('Network')}
                pass={networkPass}
                actions={network && way !== 'relay' && (
                  <>
                    {relayIp && (
                      <button type="button" className="dl-text-action" onClick={() => setPublicHost(relayIp)}>{t('Use the relay')}</button>
                    )}
                    <button type="button" className="dl-text-action" onClick={() => navigate({ name: 'network' })}>{t('Details')}</button>
                  </>
                )}
              >
                {way === 'unknown' && network ? t(network.verdict.title) : wayTitle}
              </CheckRow>
              <CheckRow icon="dns" label={t('Local capacity')} pass={!atCap}>
                {t('{localNodes} of {MAX_LOCAL_NODES} slots used. Local nodes share this computer’s CPU, disk and bandwidth.', { localNodes: used, MAX_LOCAL_NODES })}
                {others.length > 0 && ` ${t('{others} of them used by another wallet on this computer.', { others: others.length })}`}
                {atCap && <> <button className="dl-text-action" type="button" onClick={() => navigate({ name: 'nodes' })}>{t('Manage nodes')}</button></>}
                {nearCap && ` ${t('One slot left.')}`}
              </CheckRow>
            </ul>
          </section>

        </DeploymentSidebar>
      </div>
      {relaySetup && <RelaySetup relay={relay?.relay} onClose={() => setRelaySetup(false)} onChanged={() => void checkNetwork()} />}
    </div>
  );
}

function defaultMoniker(): string {
  const suffix = Math.random().toString(36).slice(2, 6);
  return `dvpn-${suffix}`;
}

export function ProtocolTiles({
  value,
  onChange,
}: {
  value: VpnServiceType;
  onChange: (next: VpnServiceType) => void;
}) {
  return (
    <div className="dl-protos grid grid-cols-3 gap-2">
      {PROTOCOL_OPTIONS.map((opt) => {
        const active = value === opt.id;
        return (
          <button
            key={opt.id}
            type="button"
            onClick={() => onChange(opt.id)}
            title={t(opt.blurb)}
            className={`dl-proto${active ? ' is-on' : ''} p-2.5 text-start transition-colors relative`}
            style={{
              background: active ? 'color-mix(in srgb, var(--accent) 12%, transparent)' : 'var(--bg-input)',
              border: `1px solid ${active ? 'color-mix(in srgb, var(--accent) 55%, transparent)' : 'var(--border)'}`,
              borderRadius: 'var(--radius-md)',
              color: 'var(--text)',
              cursor: 'pointer',
            }}
          >
            <div className="flex items-center gap-2">
              <div
                className="dl-proto-logo h-8 w-8 rounded grid place-items-center flex-shrink-0 overflow-hidden"
                style={{ background: opt.logo ? '#ffffff' : 'var(--bg-elev)', border: '1px solid var(--border)' }}
              >
                {opt.logo ? (
                  <img src={opt.logo} alt={t('{label} logo', { label: t(opt.label) })} style={{ width: '22px', height: '22px', objectFit: 'contain' }} draggable={false} />
                ) : (
                  <MIcon name={opt.icon ?? 'shield'} size={18} style={{ color: 'var(--accent)' }} />
                )}
              </div>
              <div className="min-w-0 flex-1">
                <div className="text-sm font-medium flex items-center gap-1.5">
                  {t(opt.label)}
                  {active && <MIcon name="check_circle" size={14} style={{ color: 'var(--accent)' }} />}
                </div>
              </div>
            </div>
          </button>
        );
      })}
    </div>
  );
}

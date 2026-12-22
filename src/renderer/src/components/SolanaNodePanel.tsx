import { useEffect, useState } from 'react';
import { MIcon } from './MIcon';
import { WithdrawIcon } from './WithdrawIcon';
import { ReconnectServersModal } from './ReconnectServersModal';
import { InfoTip } from './InfoTip';
import { DeploymentProtocolPicker, PROTOCOL_OPTIONS, useDeployCapabilities } from './DeploymentForm';
import { imageRunsMultiProtocol, prebuiltImageVersion } from '../../../shared/node-image';
import { fmtBytes, fmtDayTime, relativeTime, shortAddr, figure } from '../lib/format';
import { useApp } from '../store/app';
import { listingState } from '../../../shared/node-health';
import { removalLabel, removalProgress } from '../lib/removal';
import type { DeployedNode, NodeLiveStatus, NodeTestResult, VpnServiceType } from '../../../shared/types';
import { fixed, type Msg, intlLocale, numberFormat, msg, rich, t } from '../i18n';

const solAmount = figure;
const tokenAmount = figure;
const explorerAddr = (a: string) => `https://explorer.solana.com/address/${a}?cluster=devnet`;

export function providerLeaseRestartNotice(openLeases = 0) {
  if (openLeases <= 0) return undefined;
  const activeLeases = openLeases === 1
    ? t('This node has one active provider lease.')
    : t('This node has {count} active provider leases.', { count: openLeases });
  return activeLeases + ' ' + t('Providers on versions earlier than 0.3.10 end their leases when this node restarts.');
}

/**
 * Solana-specific node controls: chain state, protocol switch, paid self-test,
 * redeem / re-list / inspect, and the removal stage machine.
 */
function genericCleanupReason(reason: string): boolean {
  return ['Server down', 'Server off', 'SSH login required', 'Could not be read just now'].includes(reason);
}

export function SolanaNodePanel({ node, status, view }: { node: DeployedNode; status: NodeLiveStatus | null; view: 'overview' | 'protocols' | 'general' }) {
  const { pushToast, refreshNodes, refreshStatus, confirm, navigate } = useApp();
  const compact = view === 'overview';
  const sample = window.api.simulation?.active === true;
  const [busy, setBusy] = useState<'' | 'test' | 'protocol' | 'redeem' | 'relist' | 'inspect' | 'bond' | 'specs'>('');
  const [confirmingProtocols, setConfirmingProtocols] = useState(false);
  const [protocol, setProtocol] = useState<VpnServiceType>(node.serviceType);
  const [test, setTest] = useState<NodeTestResult | null>(null);
  const [inspect, setInspect] = useState<Awaited<ReturnType<typeof window.api.nodes.inspect>> | null>(null);
  const [now, setNow] = useState(Date.now());

  useEffect(() => setProtocol(node.serviceType), [node.serviceType]);
  // Several protocols at once (multi-protocol node image): the full set, main first.
  const caps = useDeployCapabilities();
  // Several protocols: a node on a prebuilt image (an older one is updated by the change), or one
  // already serving several. A source-built image cannot be judged, so it keeps single-select.
  const multiProtocol = caps.multiProtocol && (prebuiltImageVersion(node.imageTag) !== null || (node.serviceTypes?.length ?? 0) > 1);
  const nodeSet = (node.serviceTypes?.length ? node.serviceTypes : [node.serviceType]).join(',');
  const [protocols, setProtocols] = useState<VpnServiceType[]>(nodeSet.split(',') as VpnServiceType[]);
  useEffect(() => setProtocols(nodeSet.split(',') as VpnServiceType[]), [nodeSet]);
  const [sshOk, setSshOk] = useState(!status?.sshDisconnected);
  const [connectOpen, setConnectOpen] = useState(false);
  const [connectionCheck, setConnectionCheck] = useState(0);
  const [sshUser, setSshUser] = useState(node.sshUser ?? 'root');
  const [sshPort, setSshPort] = useState(String(node.sshPort ?? 22));
  const [sshKey, setSshKey] = useState('');
  const [sshPassword, setSshPassword] = useState('');
  useEffect(() => {
    if (node.target !== 'remote') return;
    let current = true;
    void window.api.nodes.sshConnected(node.id).then(ok => { if (current) setSshOk(ok); }, () => { if (current) setSshOk(false); });
    return () => { current = false; };
  }, [node.id, node.target, node.simulationState, status?.sshDisconnected, busy, connectionCheck]);
  const onlyCleanupLeft = node.removalStage === 'sweep' && Boolean(node.pendingHostCleanup);
  const port = node.sshPort ?? 22;
  const connectModal = connectOpen && <ReconnectServersModal open initialHost={node.host ?? ''} initialPort={port}
    servers={[{ host: node.host ?? '', port, pendingRemoval: Boolean(node.removalStage), listedWaiting: 1, discovered: 0, connected: false }]}
    onClose={() => setConnectOpen(false)} onFinished={async results => {
      await refreshNodes();
      if (useApp.getState().nodes.some(n => n.id === node.id)) setConnectionCheck(value => value + 1);
      else if (sample && onlyCleanupLeft && results.some(result => result.outcome === 'reconnected')) {
        pushToast({ title: t('Node removed'), body: t('Server cleanup finished.'), tone: 'success' });
      }
    }} />;
  const forgetServer = async () => {
    const ok = await confirm({
      title: onlyCleanupLeft ? t('Skip server cleanup?') : t('Continue removal without the server?'),
      body: onlyCleanupLeft
        ? t('Only continue if {host} has been permanently taken out of service. This removes the node from Node Manager. Any remaining node files and firewall rules stay on the server.', { host: node.host ?? t('the server') })
        : t('Only continue if {host} has been permanently taken out of service. Removal continues on Solana, and the bond and remaining funds return to your wallet. Uncollected payments are lost.', { host: node.host ?? t('the server') }),
      tone: 'danger',
      confirmLabel: onlyCleanupLeft ? t('Skip server cleanup') : t('Continue without the server'),
    });
    if (!ok) return;
    const r = await window.api.nodes.forgetServer(node.id).catch((e: unknown) => ({ ok: false as const, error: (e instanceof Error ? e.message : String(e)) }));
    if (r.ok) {
      pushToast('continues' in r && r.continues
        ? { title: t('Continuing removal without the server'), body: t('The bond and funds return to your wallet automatically.'), tone: 'success' }
        : { title: t('Node removed'), body: t('Server cleanup was skipped.'), tone: 'success' });
      void refreshNodes();
    } else pushToast({
      title: onlyCleanupLeft ? t('Could not skip server cleanup') : t('Could not continue removal'),
      body: r.error ? t(r.error) : undefined,
      tone: 'error',
    });
  };
  const [retrying, setRetrying] = useState(false);
  const retryRemoval = async () => {
    setRetrying(true);
    try {
      const r = await window.api.nodes.retryRemoval(node.id).catch((e: unknown) => ({ ok: false as const, error: (e instanceof Error ? e.message : String(e)) }));
      pushToast(r.ok
        ? { title: onlyCleanupLeft ? t('Server cleanup complete') : t('Removal step completed'), tone: 'success' }
        : {
            title: onlyCleanupLeft ? t('Could not finish server cleanup') : t('Could not continue removal'),
            body: r.error && (!onlyCleanupLeft || !genericCleanupReason(r.error)) ? t(r.error) : undefined,
            tone: 'error',
          });
      void refreshNodes();
    } finally {
      setRetrying(false);
    }
  };
  // A closed node waits for its bond without its server: a login would only be asked for nothing.
  const loginHelps = node.removalStage !== 'done' && !node.serverGone && (!['close', 'unbonding', 'withdraw-bond'].includes(node.removalStage ?? '') || Boolean(node.removalError));
  const needsReconnect = node.target === 'remote' && !sshOk && loginHelps;
  const reconnectCard =
    !compact && needsReconnect ? (
      <div className="node-access">
        <details open={node.removalStage && !status?.serverDown && !node.pendingHostCleanup?.serverDown ? true : undefined}>
          <summary>
            <MIcon name="key" size={16} />
            <strong>{status?.serverDown || node.pendingHostCleanup?.serverDown ? t('Log in when the server is on') : t('SSH login required')}</strong>
            <span>{node.host}</span>
            <span className="node-access-toggle">{t('Connection settings')}{' '}<MIcon name="expand_more" size={14} /></span>
          </summary>
          {sample ? <div className="node-access-fields">
            <button type="button" className="btn btn-primary btn-sm" onClick={() => setConnectOpen(true)}>{t('Connect server')}</button>
          </div> : <div className="node-access-fields">
            <label>{t('SSH user')}<input className="field-input" value={sshUser} onChange={(e) => setSshUser(e.target.value)} /></label>
            <label>{t('Port')}<input className="field-input" value={sshPort} onChange={(e) => setSshPort(e.target.value)} /></label>
            <label>{t('SSH private key')}<textarea className="field-input mono-inline" rows={2} value={sshKey} onChange={(e) => setSshKey(e.target.value)} placeholder={t('Paste private key')} /></label>
            <label>{t('Password')}<input className="field-input" type="password" value={sshPassword} onChange={(e) => setSshPassword(e.target.value)} placeholder={t('If no key')} /></label>
            <button
              className="btn btn-primary btn-sm"
              disabled={!sshKey.trim() && !sshPassword}
              onClick={async () => {
                const r = await window.api.nodes
                  .reconnect({
                    host: node.host ?? '',
                    port: Number(sshPort) || 22,
                    username: sshUser,
                    privateKey: sshKey.trim() || undefined,
                    password: sshPassword || undefined,
                  })
                  // A call that breaks off is a failed reconnect with its reason, not silence.
                  .catch((e: unknown) => ({ ok: false as const, error: (e instanceof Error ? e.message : String(e)), nodes: [] as string[] }));
                if (r.ok) {
                  setSshOk(true);
                  setSshKey('');
                  setSshPassword('');
                  pushToast({ title: t('Reconnected'), body: t('{nodes} node(s) on {host}', { nodes: r.nodes.length, host: node.host }), tone: 'success' });
                } else pushToast({ title: t('Reconnect failed'), body: r.error, tone: 'error' });
              }}
            >
              {t('Reconnect')}
            </button>
          </div>}
        </details>
      </div>
    ) : null;
  useEffect(() => {
    if (node.removalStage !== 'unbonding' && node.removalStage !== 'withdraw-bond') return;
    setNow(Date.now());
    const iv = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(iv);
  }, [node.removalStage]);
  const run = async <T,>(kind: typeof busy, fn: () => Promise<T>): Promise<T | undefined> => {
    setBusy(kind);
    try {
      return await fn();
    } catch (e) {
      pushToast({ title: t('Action failed'), body: (e as Error).message, tone: 'error' });
      return undefined;
    } finally {
      const refreshing = refreshNodes();
      void refreshStatus(node.id).catch(() => undefined);
      // Keep Apply disabled until the saved protocols have been read back.
      try {
        if (kind === 'protocol') await refreshing;
      } finally {
        setBusy('');
      }
    }
  };

  // ── removal in progress ──
  if (node.removalStage) {
    const due = node.unbondsAt ? Date.parse(node.unbondsAt) : NaN;
    const left = Math.max(0, due - now);
    const mm = Math.floor(left / 60_000);
    const ss = Math.floor((left % 60_000) / 1000);
    const cleanup = onlyCleanupLeft ? node.pendingHostCleanup : undefined;
    if (cleanup) {
      const down = Boolean(cleanup.serverDown || status?.serverDown);
      const needsLogin = node.target === 'remote' && !sshOk;
      const cleanupStatus = down
        ? t('The server is not responding.')
        : needsLogin ? t('Reconnect to finish cleanup.') : t('The last cleanup attempt failed.');
      const details = [...new Set([cleanup.reason, node.removalError?.message])]
        .filter((reason): reason is string => typeof reason === 'string' && reason.length > 0 && !genericCleanupReason(reason));
      const wasOpened = Boolean(node.registeredOnChain || node.openTx);
      const attempt = new Date(cleanup.at);
      const validAttempt = typeof cleanup.at === 'number' && Number.isFinite(attempt.getTime());
      return (
        <section className="card node-removal node-cleanup">
          <header className="card-header">
            <h3 className="card-title"><MIcon name="dns" size={16} /> {t('Server cleanup')}</h3>
            {wasOpened && <span className="chip chip-muted">{t('Node closed')}</span>}
            {compact && details.length > 0 && <InfoTip label={t('Error details')} text={details.map(reason => t(reason)).join('\n')} />}
          </header>
          <div className="node-cleanup-body" tabIndex={compact ? undefined : 0}>
            <p className="node-cleanup-funds"><MIcon name="check_circle" size={17} />
              {wasOpened ? t('Funds returned to your wallet') : t('No funds to return')}
            </p>
            <dl className="node-cleanup-facts">
              <div><dt>{t('Server')}</dt><dd><bdi>{node.host ?? t('Local Docker')}</bdi></dd></div>
              <div><dt>{t('Last cleanup attempt')}</dt><dd>{validAttempt
                ? <time dateTime={attempt.toISOString()}>{attempt.toLocaleString(intlLocale(), { dateStyle: 'medium', timeStyle: 'short' })}</time>
                : t('Unknown')}</dd></div>
            </dl>
            <p className="node-cleanup-reason" role="status"><MIcon name="info" size={15} />
              <span>{cleanupStatus}</span>
            </p>
            {!compact && details.length > 0 && (
              <details className="node-cleanup-details">
                <summary>{t('Error details')}</summary>
                {details.map(reason => <p key={reason}>{t(reason)}</p>)}
              </details>
            )}
          </div>
          <footer className="node-cleanup-actions">
            {needsLogin && !down ? <button type="button" className="btn btn-primary btn-sm" onClick={() => setConnectOpen(true)}>
              <MIcon name="link" size={14} />{t('Reconnect to server')}
            </button> : <button type="button" className="btn btn-primary btn-sm" disabled={retrying} onClick={() => void retryRemoval()}>
              <MIcon name="refresh" size={14} />{retrying ? t('Retrying cleanup') : t('Retry cleanup')}
            </button>}
            {node.target === 'remote' && <button type="button" className="btn btn-ghost btn-sm" onClick={() => void forgetServer()}>{t('Skip server cleanup')}</button>}
          </footer>
          {connectModal}
        </section>
      );
    }
    const progress = removalProgress(node.removalStage);
    const bondStage = node.removalStage === 'unbonding' || node.removalStage === 'withdraw-bond';
    const bondUnlocked = bondStage && left === 0;
    const done = node.removalStage === 'done';
    const failure = node.removalError;
    const failureAt = failure?.at == null ? NaN : new Date(failure.at).getTime();
    const dockerRecovery = failure && /docker|chain-call server/i.test(failure.message);
    const retryNote = Number.isFinite(failureAt)
      ? t('Last attempt at {time}. Automatic retries continue after a restart.', { time: fmtDayTime(failureAt) })
      : t('Removing the node. This continues after an app restart.');
    const removal = (
      <section className="card node-removal node-removal-progress" data-removed={done || undefined}>
        {!done && <header className="card-header">
          <h3 className="card-title">{t('Removing node')}</h3>
          <div className="node-removal-meta">
            {progress && <span className="node-removal-count">{progress.label}</span>}
            {bondStage && <span className="node-removal-count">{t('Node closed')}</span>}
            {compact && failure && <InfoTip label={t('Error details')} text={`${t(failure.message)}\n${retryNote}`} />}
          </div>
        </header>}
        <div className="node-removal-body" tabIndex={done || compact ? undefined : 0}>
          {done ? <div className="node-removed-summary" role="status">
            <span className="node-removed-mark">
              {compact ? <MIcon name="check" size={21} weight={500} /> : <MIcon name="check_circle" size={17} />}
            </span>
            <div>
              <h3>{removalLabel(node.removalStage)}</h3>
              <p>{t('This node no longer earns fees. Its past activity and earnings are still available.')}</p>
            </div>
          </div> : <div className="node-removal-summary" role="status">
            <div className="node-removal-stage" data-complete={bondUnlocked || undefined}>
              <MIcon name={bondUnlocked ? 'lock_open' : 'hourglass_top'} size={18} />
              <strong>{bondUnlocked && node.removalStage === 'unbonding' ? t('Bond unlocked') : removalLabel(node.removalStage)}</strong>
            </div>
            {progress && !(compact && failure && bondStage) && <ol className="node-removal-track">
              {progress.phases.map((phase, i) => <li key={phase.stages[0]}
                aria-current={i + 1 === progress.step ? 'step' : undefined}
                data-complete={i + 1 < progress.step || undefined}>{t(phase.label)}</li>)}
            </ol>}
            {node.serverGone && <p>{t('Continuing removal without the server')}</p>}
            {!compact && bondStage && <p>{t('The bond and funds return to your wallet automatically.')}</p>}
            {!compact && !failure && !onlyCleanupLeft && !bondStage &&
              <p>{t('Removing the node. This continues after an app restart.')}</p>}
          </div>}
          {!compact && failure && <div className="node-removal-recovery">
            <p className="node-removal-reason" role="alert">
              <MIcon name="error_outline" size={15} /><span>{t(failure.message)}</span>
            </p>
            <p className="node-removal-retry-note">{retryNote}</p>
          </div>}
          {bondStage && (
            <div className="node-bond-details">
              <dl>
                <div>
                  <dt>{t('Bond')}</dt>
                  <dd>
                    <span>1 tDVPN</span>
                    {node.unbondingPda && <a href={explorerAddr(node.unbondingPda)} target="_blank" rel="noreferrer"
                      aria-label={t('Unbonding account {unbondingPda}', { unbondingPda: node.unbondingPda })}
                      title={t('Unbonding account {unbondingPda}', { unbondingPda: shortAddr(node.unbondingPda, 6, 6) })}>
                      {!compact && <span>{t('Unbonding account {unbondingPda}', { unbondingPda: shortAddr(node.unbondingPda, 6, 6) })}</span>}
                      <MIcon name="open_in_new" size={12} />
                    </a>}
                  </dd>
                </div>
                <div><dt>{t('Unlock time')}</dt><dd>
                  {Number.isFinite(due) ? <time dateTime={node.unbondsAt} title={new Date(due).toLocaleString(intlLocale())}>
                    {new Date(due).toLocaleTimeString(intlLocale())}
                  </time> : t('Unknown')}
                  {left > 0 && <small className="live-countdown">{t('in {mm}m {ss}s', { mm, ss: String(ss).padStart(2, '0') })}</small>}
                </dd></div>
              </dl>
            </div>
          )}
        </div>
        {(failure || bondStage || (compact && needsReconnect)) && !done && (
          <footer className="node-removal-actions">
            {failure && <>
              {dockerRecovery && <>
                <button
                  className="btn btn-primary btn-sm"
                  onClick={() =>
                    void window.api.docker.start().then((r) =>
                      pushToast(
                        r.started
                          ? { title: t('Starting Docker Desktop'), body: t('The removal continues once Docker is up (about 30 s).'), tone: 'info' }
                          : { title: t('Could not start Docker Desktop'), body: r.error ?? t('Start it by hand, or use a server instead.'), tone: 'error' },
                      ),
                      (e: unknown) => pushToast({ title: t('Could not start Docker Desktop'), body: (e instanceof Error ? e.message : String(e)), tone: 'error' }),
                    )
                  }
                >
                  <MIcon name="play_arrow" size={12} />{' '}{t('Start Docker Desktop')}
                </button>
                <button className="btn btn-secondary btn-sm" onClick={() => navigate({ name: 'settings', section: 'servers' })}>
                  <MIcon name="cloud" size={12} />{' '}{t('Use a server instead')}
                </button>
              </>}
              <button className={`btn ${dockerRecovery ? 'btn-secondary' : 'btn-primary'} btn-sm`} disabled={retrying} onClick={() => void retryRemoval()}>
                <MIcon name="refresh" size={14} />{retrying ? t('Retrying') : t('Retry now')}
              </button>
              {node.target === 'remote' && !node.serverGone && !node.pendingHostCleanup && (
                <button className="btn btn-ghost btn-sm" onClick={() => void forgetServer()}>{t('Continue without the server')}</button>
              )}
            </>}
            {compact && needsReconnect && <button type="button" className="btn btn-secondary btn-sm" onClick={() => setConnectOpen(true)}>
              <MIcon name="link" size={14} />{t('Reconnect to server')}
            </button>}
            {bondStage && (
              <button
                className="btn btn-primary btn-sm"
                disabled={left > 0 || !!busy}
                onClick={() =>
                  void run('bond', async () => {
                    const r = await window.api.nodes.withdrawBond(node.id);
                    if (!r.ok) throw new Error(r.error);
                    pushToast({ title: t('Bond withdrawn'), body: t('Node key swept to your wallet.'), tone: 'success' });
                  })
                }
              >
                <WithdrawIcon size={16} />{busy === 'bond' ? t('Withdrawing') : t('Withdraw bond')}
              </button>
            )}
          </footer>
        )}
      </section>
    );
    return <>{removal}{reconnectCard}{connectModal}</>;
  }

  const readingAccount = !status && node.registeredOnChain;
  const accountClosed = status?.chainStatus === 'not-found';
  if (view === 'protocols' || view === 'overview') {
    // Before the first chain read the node may be closed: drawing the protocol picker and pricing first, then
    // "Node account closed", showed edit controls that never applied (screen audit 2026-12-16). Say it is reading.
    if (readingAccount) return (
      <section className="card workspace-closed-account loading-region" role="status" aria-busy="true">
        <span className="workspace-closed-mark"><MIcon name="sync" size={19} /></span>
        <h3>{t('Reading this node on Solana')}</h3>
      </section>
    );
    if (accountClosed) return (
      <section className="card workspace-closed-account">
        <span className="workspace-closed-mark"><MIcon name="inventory_2" size={19} /></span>
        <h3>{t('Node account closed')}</h3>
        <p>{t('This node no longer earns fees. Its past activity and earnings are still available.')}</p>
      </section>
    );
    const saved = nodeSet.split(',') as VpnServiceType[];
    // The picker edits membership and the main protocol. Secondary order is not editable.
    const changed = multiProtocol
      ? protocols[0] !== saved[0] || protocols.length !== saved.length || protocols.some(value => !saved.includes(value))
      : protocol !== node.serviceType;
    const locked = Boolean(busy) || confirmingProtocols;
    const applyProtocols = async () => {
      if (!changed || locked) return;
      const restart = t('The node will restart and disconnect active sessions.');
      const imageUpdate = multiProtocol && protocols.length > 1 && !imageRunsMultiProtocol(node.imageTag) && caps.imageTag
        ? t('The node image will update to version {version}.', { version: caps.imageTag.split(':').pop()?.replace(/^prebuilt-/, '') })
        : undefined;
      const onChain = status?.chainProtocols;
      const listingDiffers = onChain && (onChain.length !== saved.length || saved.some(value => !onChain.includes(value)));
      const listing = listingDiffers && [
        onChain.length
          ? t('Solana currently lists {protocols} for this node.', {
            protocols: new Intl.ListFormat(intlLocale()).format(onChain.map(value =>
              PROTOCOL_OPTIONS.find(option => option.id === value)?.label ?? value)),
          })
          : t('Solana currently lists no protocols for this node.'),
        t('The node publishes the new selection when it restarts.'),
      ].join(' ');
      const { walletEpoch } = useApp.getState();
      setConfirmingProtocols(true);
      try {
        const approved = await confirm({
          title: t('Change VPN protocols?'),
          body: [restart, imageUpdate, providerLeaseRestartNotice(status?.openLeases), listing].filter(Boolean).join('\n\n'),
          tone: 'warning',
          confirmLabel: t('Apply and restart'),
        });
        if (!approved || useApp.getState().walletEpoch !== walletEpoch) return;
        // Keep retained secondary protocols in their saved order when assigning ports.
        const next = [protocols[0], ...saved.filter(value => value !== protocols[0] && protocols.includes(value)),
          ...protocols.slice(1).filter(value => !saved.includes(value))];
        await run('protocol', async () => {
          const result = multiProtocol
            ? await window.api.nodes.setProtocols({ nodeId: node.id, serviceTypes: next })
            : await window.api.nodes.setProtocol({ nodeId: node.id, serviceType: protocol });
          if (!result.ok) throw new Error(result.error);
          pushToast({
            title: multiProtocol ? t('Now serving {protocols}', { protocols: next.join(', ') }) : t('Now serving {protocol}', { protocol }),
            body: t('Updated on chain.'),
            tone: 'success',
          });
        });
      } finally {
        setConfirmingProtocols(false);
      }
    };
    return (
      <section className="card workspace-protocols">
        <DeploymentProtocolPicker compact disabled={locked} value={multiProtocol ? protocols[0] : protocol}
          onChange={multiProtocol ? () => undefined : setProtocol} values={multiProtocol ? protocols : undefined}
          onChangeValues={multiProtocol ? setProtocols : undefined} />
        <div className="workspace-protocol-actions">
          <button type="button" className="btn btn-primary btn-sm" disabled={!changed || locked}
            aria-busy={busy === 'protocol' || undefined} onClick={() => void applyProtocols()}>
            {t('Apply protocols')}
          </button>
          <button type="button" className="btn btn-ghost btn-sm" disabled={!changed || locked} onClick={() => {
            setProtocol(node.serviceType);
            setProtocols(saved);
          }}>
            {t('Cancel')}
          </button>
        </div>
      </section>
    );
  }

  const listing = listingState(status ?? undefined);
  const expires = status?.listingExpiresAt ? Date.parse(status.listingExpiresAt) : 0;
  const hoursLeft = expires ? Math.max(0, (expires - now) / 3_600_000) : 0;

  return (
    <section className="card node-chain-panel">
      <header className="card-header">
        <h3 className="card-title">{t('On chain (Solana devnet)')}</h3>
        <div className="node-chain-listing">
          {expires > 0 && <time dateTime={status!.listingExpiresAt} title={new Date(expires).toLocaleString(intlLocale())}>
            {hoursLeft > 0 ? (status?.lastStatusAt ? t('{hoursLeft} h left, renewed {lastStatusAt}', { hoursLeft: fixed(hoursLeft, 2), lastStatusAt: relativeTime(status.lastStatusAt) }) : t('{hoursLeft} h left', { hoursLeft: fixed(hoursLeft, 2) })) : t('Ended {value}', { value: relativeTime(status!.listingExpiresAt!) })}
          </time>}
          <span className={`chip ${listing === 'listed' ? 'chip-success' : listing ? 'chip-warn' : 'chip-muted'}`}>
            {listing === 'listed' ? t('Listed') : listing ? (status?.chainStatus === 'not-found' ? t('Closed') : t('Not listed')) : status ? t('Not read') : t('Checking')}
          </span>
        </div>
      </header>
      <div className="card-body flex flex-col gap-3">
        {readingAccount && <p className="node-chain-state" role="status">{t('Reading this node on Solana')}</p>}
        {accountClosed && <p className="node-chain-state">{t('This node no longer earns fees. Its past activity and earnings are still available.')}</p>}
        {reconnectCard}
        {connectModal}
        <dl className="node-chain-facts node-chain-balances">
          <Fact label={t('Node key SOL')}>{node.balanceSOL === undefined ? '—' : `${solAmount.format(node.balanceSOL)} SOL`}</Fact>
          <Fact label={t('Bond')}>{status?.bondDVPN === undefined ? '—' : `${tokenAmount.format(status.bondDVPN)} tDVPN`}</Fact>
          <Fact label={t('Revenue (unwithdrawn)')}>{status?.revenueDVPN === undefined ? '—' : `${tokenAmount.format(status.revenueDVPN)} tDVPN`}{status?.revenueReadAt && <small>{t(', read {revenueReadAt}', { revenueReadAt: relativeTime(status.revenueReadAt) })}</small>}</Fact>
          <Fact label={t('Protocol fees')}>{status?.feesAccruedDVPN === undefined ? '—' : `${tokenAmount.format(status.feesAccruedDVPN)} tDVPN`}</Fact>
        </dl>
        <dl className="node-chain-identifiers">
          <Fact label={t('Node account')}>
            {node.nodePda ? (
              <a href={explorerAddr(node.nodePda)} target="_blank" rel="noreferrer" style={{ color: 'var(--accent)' }}>
                {shortAddr(node.nodePda, 6, 6)} <MIcon name="open_in_new" size={10} />
              </a>
            ) : (
              '—'
            )}
          </Fact>
          <Fact label={t('Node ID')}>{node.chainNodeId ? <bdi dir="ltr" style={{ overflowWrap: 'anywhere' }}>{node.chainNodeId}</bdi> : '—'}</Fact>
          <Fact label={t('Registration transaction')}>{node.openTx ? <a href={`https://explorer.solana.com/tx/${node.openTx}?cluster=devnet`} target="_blank" rel="noreferrer" style={{ color: 'var(--accent)' }}>{shortAddr(node.openTx, 6, 6)} <MIcon name="open_in_new" size={10} /></a> : '—'}</Fact>
          <Fact label={t('On-chain URI')}><bdi>{status?.chainUri ?? '—'}</bdi></Fact>
        </dl>

        {/* Nothing below can work on an account that no longer exists. */}
        {!accountClosed && !readingAccount && (
        <div className="node-chain-actions">
          <button
            className="btn btn-secondary btn-sm"
            disabled={!!busy}
            title={t('Run a real paid session through this node')}
            onClick={async () => {
              const ok = await confirm({
                title: t('Run a paid test session?'),
                body: t('Your wallet locks 0.2 tDVPN and 1 MB passes through the node. What is not spent returns within about 2 hours.'),
                tone: 'info',
                confirmLabel: t('Run test'),
              });
              if (!ok) return;
              void run('test', async () => {
                setTest(null);
                const r = await window.api.nodes.test(node.id);
                setTest(r);
                pushToast({
                  title: r.ok ? t('Test session passed') : t('Test session failed'),
                  body: r.ok ? t('{value} through the tunnel', { value: fmtBytes(r.downloadedBytes ?? 0) }) : r.error?.split('\n')[0],
                  tone: r.ok ? 'success' : 'error',
                });
              });
            }}
          >
            <MIcon name="science" size={12} /> {busy === 'test' ? t('Testing (≈1 min)') : t('Test node')}
          </button>
          {node.target === 'remote' && (
            <button
              className="btn btn-secondary btn-sm"
              disabled={!!busy}
              title={t('Run a paid VPN session from this computer')}
              onClick={async () => {
                const ok = await confirm({
                  title: t('Run a paid test from this computer?'),
                  body: t('This computer connects to the node like a real user. Your wallet locks 0.2 tDVPN; what is not spent returns.'),
                  tone: 'info',
                  confirmLabel: t('Run test'),
                });
                if (!ok) return;
                void run('test', async () => {
                  setTest(null);
                  const r = await window.api.nodes.test(node.id, { clientOn: 'here' });
                  setTest(r);
                  pushToast({
                    title: r.ok ? t('Test session passed') : r.blockedUpstream ? t('Blocked before reaching the server (nothing spent)') : t('Test session failed'),
                    body: r.ok ? t('{value} through the tunnel from this computer', { value: fmtBytes(r.downloadedBytes ?? 0) }) : r.error?.split('\n')[0],
                    tone: r.ok ? 'success' : r.blockedUpstream ? 'warn' : 'error',
                  });
                });
              }}
            >
              <MIcon name="public" size={12} /> {busy === 'test' ? t('Testing') : t('Test from here')}
            </button>
          )}
          <button
            className="btn btn-secondary btn-sm"
            disabled={!!busy}
            onClick={() =>
              void run('redeem', async () => {
                const r = await window.api.nodes.redeem(node.id);
                if (!r.ok) throw new Error(r.error);
                pushToast({ title: t('Vouchers redeemed'), tone: 'success' });
              })
            }
          >
            <MIcon name="redeem" size={12} /> {busy === 'redeem' ? t('Redeeming') : t('Redeem now')}
          </button>
          <button
            className="btn btn-secondary btn-sm"
            disabled={!!busy}
            onClick={() =>
              void run('relist', async () => {
                const r = await window.api.nodes.relist(node.id);
                if (!r.ok) throw new Error(r.error);
                pushToast({ title: t('Listing extended 24 h'), tone: 'success' });
              })
            }
          >
            <MIcon name="campaign" size={12} /> {busy === 'relist' ? t('Re-listing') : t('Re-list')}
          </button>
          <button
            className="btn btn-secondary btn-sm"
            disabled={!!busy}
            onClick={() =>
              void run('inspect', async () => {
                const r = await window.api.nodes.inspect(node.id);
                setInspect(r);
              })
            }
          >
            <MIcon name="fact_check" size={12} /> {busy === 'inspect' ? t('Inspecting') : t('Inspect')}
          </button>
          <button
            className="btn btn-secondary btn-sm"
            disabled={!!busy}
            title={t('Publish this node\'s hardware on chain again')}
            onClick={() =>
              void run('specs', async () => {
                const r = await window.api.nodes.publishSpecs(node.id, { force: true });
                if (!r.ok) throw new Error(r.error);
                pushToast({ title: t('Specs published'), body: r.txHash, tone: 'success' });
              })
            }
          >
            <MIcon name="publish" size={12} /> {busy === 'specs' ? t('Publishing') : t('Publish specs')}
          </button>
        </div>
        )}

        {inspect && (
          <div className="text-xs" style={{ color: 'var(--text-muted)' }}>
            {rich('Users can find it: <0/>, Reachable: <1/>', undefined, [<b style={{ color: inspect.discoverable ? 'var(--green)' : 'var(--red)' }}>{inspect.discoverable ? t('yes') : t('no')}</b>, <b style={{ color: inspect.reachable ? 'var(--green)' : 'var(--red)' }}>{inspect.reachable ? t('yes') : t('no')}</b>])}
            {inspect.reachable && (
              <>
                {rich(', TLS pin: <0/>', undefined, [<b style={{ color: inspect.tlsPinMatches === undefined ? 'var(--text-muted)' : inspect.tlsPinMatches ? 'var(--green)' : 'var(--red)' }}>{inspect.tlsPinMatches === undefined ? t('Not checked') : inspect.tlsPinMatches ? t('verified') : 'MISMATCH'}</b>])}
              </>
            )}
            {inspect.error && inspect.error !== inspect.guidance && <p>{inspect.error}</p>}
            {inspect.guidance && <div className="mt-1" style={{ color: inspect.blockedUpstream ? 'var(--yellow)' : 'var(--red)' }}>{inspect.blockedUpstream ? `${t('Blocked upstream (not the node):')} ` : ''}{inspect.guidance}</div>}
          </div>
        )}

        {test && (
          <details open className="text-xs">
            <summary>{test.ok ? t('Test session passed') : t('Test session failed')}</summary>
            {test.error && <p>{t(test.error)}</p>}
            <dl className="node-chain-facts">
              <Fact label={t('Protocol')}>{test.serviceType}</Fact>
              <Fact label={t('Duration')}>{fixed(test.durationMs / 1000, 2)} s</Fact>
              {test.channel && <Fact label={t('Channel')}><bdi dir="ltr" style={{ overflowWrap: 'anywhere' }}>{test.channel}</bdi></Fact>}
              {test.sessionId && <Fact label={t('Session')}><bdi dir="ltr" style={{ overflowWrap: 'anywhere' }}>{test.sessionId}</bdi></Fact>}
              {test.downloadedBytes !== undefined && <Fact label={t('Downloaded')}>{fmtBytes(test.downloadedBytes)}</Fact>}
              {test.clientBytes !== undefined && <Fact label={t('Metered')}>{fmtBytes(test.clientBytes)}</Fact>}
            </dl>
            <div
              className="text-[11px] px-3 py-2 mono-inline"
              style={{ background: 'var(--bg-input)', border: '1px solid var(--border)', borderRadius: 'var(--radius-md)', maxHeight: 160, overflowY: 'auto' }}
            >
              {test.steps.map((s, i) => (
                <div key={i}>{s}</div>
              ))}
            </div>
          </details>
        )}

      </div>
    </section>
  );
}

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <dt>{t(label)}</dt>
      <dd>{children}</dd>
    </div>
  );
}

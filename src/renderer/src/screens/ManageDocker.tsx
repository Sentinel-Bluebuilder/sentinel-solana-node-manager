import { DataViewport } from '../components/DataViewport';
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { useKeptState } from '../lib/kept-answers';
import { PageHeader } from '../components/PageHeader';
import { MIcon } from '../components/MIcon';
import { TablePager, usePager, type Pager } from '../components/TablePager';
import { useApp } from '../store/app';
import { fmtAmount, fmtBytes, relativeTime, fmtCount } from '../lib/format';
import type { DeployedNode, DockerDiskSpace, DockerOverview } from '../../../shared/types';
import { ContainerIllustration } from './ContainerIllustration';
import './system.css';
import { intlLocale, rich, t } from '../i18n';
import { useEvery } from '../lib/every';

const REFRESH_MS = 5000;

export function ManageDocker() {
  const { pushToast, confirm } = useApp();
  const nodes = useApp((st) => st.nodes);
  // The last answer shows at once after a reload or a return to this page, and is read again underneath
  // (screen audit 2026-12-16: "Checking Docker" over empty cards for ~2 s).
  const [overview, setOverview] = useKeptState<DockerOverview | null>('docker:overview', null);
  const [loaded, setLoaded] = useState(() => overview !== null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [storageRevision, refreshStorage] = useState(0);
  const pendingCheck = useRef<symbol | null>(null);

  const load = useCallback(async (manual = false) => {
    if (pendingCheck.current && !manual) return;
    const check = Symbol();
    pendingCheck.current = check;
    if (manual) {
      setLoading(true);
      refreshStorage(n => n + 1);
    }
    try {
      const o = await window.api.docker.overview();
      if (pendingCheck.current === check) setOverview(o);
    } catch (e) {
      if (pendingCheck.current !== check) return;
      setOverview({
        reachable: false,
        error: (e as Error).message,
        containers: { total: 0, running: 0, paused: 0, stopped: 0 },
        images: { count: 0, sizeBytes: 0 },
        sentinelContainers: [],
        sentinelImages: [],
      });
    } finally {
      if (pendingCheck.current === check) {
        pendingCheck.current = null;
        setLoaded(true);
        setLoading(false);
      }
    }
  }, []);

  useEvery(() => void load(), REFRESH_MS);

  const onForceQuit = async () => {
    const ok = await confirm({
      title: t('Force-quit Docker Desktop?'),
      body: window.api.platform === 'win32'
        ? t('This ends Docker processes and shuts down all WSL distributions. Running containers stop immediately.')
        : t('This ends Docker Desktop and its helper processes. Running containers stop immediately.'),
      tone: 'danger',
      confirmLabel: t('Force-quit'),
    });
    if (!ok) return;
    setBusy('force-quit');
    try {
      const r = await window.api.docker.forceQuit();
      const failed = r.steps.filter((s) => !s.ok);
      if (r.quit && failed.length === 0) {
        pushToast({
          title: t('Docker Desktop terminated'),
          body: t('{steps} steps completed. Wait ~10 seconds before restarting Docker.', { steps: r.steps.length }),
          tone: 'success',
        });
      } else {
        const failedNames = failed.map((s) => s.name).join(', ') || r.error || 'unknown';
        pushToast({
          title: t('Force-quit finished with errors'),
          body: t('Some steps did not succeed: {failedNames}.', { failedNames }),
          tone: 'warn',
        });
      }
    } catch (e) {
      pushToast({
        title: t('Force-quit failed'),
        body: (e as Error).message,
        tone: 'error',
      });
    } finally {
      setBusy(null);
      void load();
    }
  };

  const onStopSentinel = async () => {
    const ok = await confirm({
      title: t('Stop all Sentinel containers?'),
      body: t('Takes every local Sentinel node offline. Earnings pause until you restart them from My Nodes. Container data stays on disk.'),
      tone: 'warning',
      confirmLabel: t('Stop containers'),
    });
    if (!ok) return;
    setBusy('stop-sentinel');
    try {
      const r = await window.api.docker.stopAllSentinel();
      pushToast({
        title: r.failed > 0 ? t('Stopped with errors') : t('Sentinel containers stopped'),
        body:
          r.stopped === 0 && r.failed === 0
            ? t('No running Sentinel containers found.')
            : (r.stopped === 1 ? (r.failed > 0 ? t('{stopped} container stopped, {failed} failed.', { stopped: r.stopped, failed: r.failed }) : t('{stopped} container stopped.', { stopped: r.stopped })) : (r.failed > 0 ? t('{stopped} containers stopped, {failed} failed.', { stopped: r.stopped, failed: r.failed }) : t('{stopped} containers stopped.', { stopped: r.stopped }))),
        tone: r.failed > 0 ? 'warn' : 'success',
      });
    } catch (e) {
      pushToast({ title: t('Unable to stop containers'), body: (e as Error).message, tone: 'error' });
    } finally {
      setBusy(null);
      void load(true);
    }
  };

  const onPrune = async () => {
    const ok = await confirm({
      title: t('Prune dangling images?'),
      body: t('Removes unused, untagged images across this Docker engine. Tagged node images stay on disk.'),
      tone: 'info',
      confirmLabel: t('Prune now'),
    });
    if (!ok) return;
    setBusy('prune');
    try {
      const r = await window.api.docker.prune();
      pushToast({
        title: r.removed === 0 ? t('Nothing to prune') : t('Prune complete'),
        body:
          r.removed === 0
            ? t('No dangling images found.')
            : (r.removed === 1 ? t('{removed} image removed, {reclaimedBytes} reclaimed.', { removed: r.removed, reclaimedBytes: fmtBytes(r.reclaimedBytes) }) : t('{removed} images removed, {reclaimedBytes} reclaimed.', { removed: r.removed, reclaimedBytes: fmtBytes(r.reclaimedBytes) })),
        tone: 'success',
      });
    } catch (e) {
      pushToast({ title: t('Unable to prune images'), body: (e as Error).message, tone: 'error' });
    } finally {
      setBusy(null);
      void load(true);
    }
  };

  const onOpenSettings = async () => {
    const r = await window.api.docker.openSettings().catch((e: unknown) => ({ ok: false as const, error: (e instanceof Error ? e.message : String(e)) }));
    if (r.ok) {
      pushToast({
        title: t('Opening Docker Desktop'),
        body: t('In Docker Desktop, click the gear icon and choose Resources to change memory and cores.'),
        tone: 'info',
      });
    } else {
      pushToast({
        title: t('Unable to open Docker Desktop'),
        body: r.error ?? t('Open Docker Desktop yourself and go to Settings, Resources.'),
        tone: 'warn',
      });
    }
  };

  const reachable = loaded && !!overview?.reachable;
  const canForceQuit = loaded && !!overview?.desktop?.installed;

  const refresh = (
    <button className="btn btn-secondary" onClick={() => void load(true)} disabled={loading}>
      <MIcon name="refresh" size={14} />
      {loading ? t('Refreshing') : t('Refresh')}
    </button>
  );

  if (loaded && !reachable) {
    return (
      <div className="sy-page docker-page data-page">
        <PageHeader title={t('Manage Docker')} subtitle={t('Docker runs the nodes on this computer.')} right={refresh} />
        <DockerOff
          overview={overview}
          busy={busy}
          nodes={nodes.filter((node) => node.target === 'local')}
          checking={loading}
          onRefresh={() => void load(true)}
          onForceQuit={onForceQuit}
        />
      </div>
    );
  }

  return (
    <div className="sy-page docker-console data-page">
      <PageHeader title={t('Manage Docker')} subtitle={t('Docker runs the nodes on this computer.')} right={<>
        {canForceQuit && <ForceQuitButton busy={busy} onForceQuit={onForceQuit} />}
        {refresh}
      </>} />

      <StatusCard overview={overview} loaded={loaded} />

      {!loaded || !overview ? (
        <div className="card skeleton loading-region data-panel" role="status" aria-busy="true" aria-label={t('Loading')} />
      ) : (
        <>
          <StorageCard revision={storageRevision} />
          <div className="docker-inventories">
            <ContainersCard overview={overview} busy={busy} onStopAll={onStopSentinel} />
            <ImagesCard overview={overview} busy={busy} onPrune={onPrune} />
          </div>
          <EngineCard overview={overview} onOpenSettings={() => void onOpenSettings()} />
        </>
      )}
    </div>
  );
}

// ─── Docker off ───

function dockerRecovery(overview: DockerOverview | null, customSocket: boolean) {
  const error = overview?.error ?? '';
  const reason = overview?.reason;
  const disconnected = /ENOENT|ECONNREFUSED|ECONNRESET|socket hang up/i.test(error);
  if (/EACCES|EPERM|permission denied|access (?:is )?denied|status code 403/i.test(error)) {
    return { title: t('Docker access denied'), body: t('Check that your account has permission to use the Docker socket, then check again.'), action: 'check' };
  }
  if (/ETIMEDOUT|timed? out|ESOCKETTIMEDOUT/i.test(error)) {
    return { title: t('Docker took too long to respond'), body: t('If the engine is starting, give it a moment. This page checks again automatically.'), action: 'check' };
  }
  if (reason === 'windows-containers') {
    return { title: t('Docker is running Windows containers'), body: t('Nodes run in a Linux container. Right-click the Docker Desktop icon in the taskbar, choose Switch to Linux containers, then refresh.'), action: 'check' };
  }
  if (customSocket && (disconnected || reason)) {
    return { title: t('Check the Docker socket'), body: t('Check the socket path in Settings, or clear it to let Node Manager find Docker automatically.'), action: 'settings' };
  }
  if (reason === 'desktop-not-installed') {
    return { title: t('Docker Desktop is needed'), body: t('Install Docker Desktop and open it to run nodes on this computer.'), action: 'install' };
  }
  if (reason === 'desktop-not-running' || (disconnected && overview?.desktop?.installed)) {
    return { title: t('Docker Desktop isn’t ready'), body: t('Open Docker Desktop to bring the local engine online. Your containers will appear here when it’s ready.'), action: overview?.desktop?.startable ? 'start' : 'check' };
  }
  if (reason === 'engine-not-running' || (disconnected && window.api.platform === 'linux')) {
    return { title: t('Docker Engine is offline'), body: t('Start the Docker service on this computer. Node Manager will reconnect automatically.'), action: 'check' };
  }
  return { title: t('Couldn’t read Docker status'), body: t('Check that the engine is running, then try again.'), action: 'check' };
}

function DockerOff({
  overview,
  busy,
  nodes,
  checking,
  onRefresh,
  onForceQuit,
}: {
  overview: DockerOverview | null;
  busy: string | null;
  nodes: DeployedNode[];
  checking: boolean;
  onRefresh: () => void;
  onForceQuit: () => void;
}) {
  const navigate = useApp((state) => state.navigate);
  const customSocket = useApp((state) => Boolean(state.settings?.dockerSocket?.trim()));
  const nodesKnown = useApp((state) => Boolean(state.wallet?.address) && state.nodesRead && !state.nodesReadFailed);
  const recovery = dockerRecovery(overview, customSocket);
  const [launch, setLaunch] = useState<'idle' | 'requesting' | 'waiting' | 'slow' | 'failed'>('idle');
  const [launchError, setLaunchError] = useState('');
  const [detailsOpen, setDetailsOpen] = useState(false);
  const detailsId = useId();
  const starting = launch === 'requesting' || launch === 'waiting';
  useEffect(() => {
    if (launch !== 'waiting') return;
    const timer = window.setTimeout(() => setLaunch('slow'), 60_000);
    return () => window.clearTimeout(timer);
  }, [launch]);
  const start = async () => {
    setLaunchError('');
    setLaunch('requesting');
    try {
      const result = await window.api.docker.start();
      if (!result.started) throw new Error(result.error || t('The launcher did not start.'));
      setLaunch('waiting');
    } catch (error) {
      setLaunchError(error instanceof Error ? error.message : String(error));
      setLaunch('failed');
    }
    onRefresh();
  };
  const launchStatus = recovery.action === 'start' ? launch : 'idle';
  let { title, body } = recovery;
  if (launchStatus === 'requesting' || launchStatus === 'waiting') {
    title = t('Starting Docker Desktop');
    body = t('Waiting for the local engine. This page checks every five seconds and shows your containers when Docker is ready.');
  } else if (launchStatus === 'slow') {
    title = t('Still waiting for Docker');
    body = t('Open Docker Desktop and check its startup status. Node Manager is still checking for the engine.');
  } else if (launchStatus === 'failed') {
    title = t('Docker Desktop didn’t open');
    body = t('Open Docker Desktop from your applications, or try starting it again here.');
  }
  const details = launchStatus === 'failed' ? launchError : overview?.error;
  const localNodesTitle = rich('Local nodes <0/>', undefined, [<span className="docker-count">{nodes.length}</span>]);
  const myNodes = (
    <button className="btn btn-ghost btn-sm" onClick={() => navigate({ name: 'nodes' })}>
      {t('My Nodes')}{' '}<MIcon name="arrow_forward" size={14} />
    </button>
  );
  return (
    <>
      <section className="card docker-hero sy-in">
        <div className="docker-intro">
          <div role="status"><h2>{t(title)}</h2><p className="docker-lead">{t(body)}</p></div>
          <div className="docker-actions">
            {recovery.action === 'start' ? (
              <button className="btn btn-primary" onClick={() => void start()} disabled={busy !== null || starting}>
                <MIcon name="play_arrow" size={16} />
                {starting ? t('Starting') : launchStatus === 'failed' ? t('Try again') : t('Start Docker Desktop')}
              </button>
            ) : recovery.action === 'settings' ? (
              <button className="btn btn-secondary" onClick={() => navigate({ name: 'settings' })}>{t('Open Settings')}</button>
            ) : recovery.action === 'install' ? (
              <a
                className="btn btn-primary"
                href="https://www.docker.com/products/docker-desktop/"
                target="_blank"
                rel="noreferrer"
              >
                <MIcon name="open_in_new" size={16} />
                {t('Install Docker Desktop')}
              </a>
            ) : (
              <button className="btn btn-secondary" onClick={onRefresh} disabled={checking}>
                <MIcon name="refresh" size={16} />
                {checking ? t('Checking') : t('Check again')}
              </button>
            )}
            {overview?.desktop?.installed && <ForceQuitButton busy={busy} disabled={starting} offline onForceQuit={onForceQuit} />}
            {details && (
              <button type="button" className="btn btn-secondary docker-detail-toggle" id={`${detailsId}-toggle`}
                aria-expanded={detailsOpen} aria-controls={detailsId} onClick={() => setDetailsOpen(open => !open)}>
                {t('Technical details')}
                <MIcon name="expand_more" size={16} aria-hidden />
              </button>
            )}
          </div>
        </div>
        <ContainerIllustration />
        {details && (
          <pre id={detailsId} className="docker-error-detail" role="region" aria-labelledby={`${detailsId}-toggle`}
            hidden={!detailsOpen} tabIndex={0}>{details}</pre>
        )}
      </section>

      {nodesKnown && (nodes.length ? (
        <section className="card docker-nodes">
          <header>
            <h2>{localNodesTitle}</h2>
            {myNodes}
          </header>
          <ul>
            {nodes.map((node) => (
              <li key={node.id}>
                <button className="docker-node" onClick={() => navigate({ name: 'node-details', id: node.id })}>
                  <span className="docker-node-icon"><MIcon name="dns" size={20} /></span>
                  <span className="docker-node-name">
                    <strong className="node-name-label" dir="auto" title={node.moniker || node.name}>{node.moniker || node.name}</strong>
                    <span>{t('Port {port}', { port: node.port })}</span>
                  </span>
                  <span className="docker-node-state">
                    <MIcon name="pause_circle" size={14} />
                    {overview?.reason ? t('Waiting for Docker') : t('Status unavailable')}
                  </span>
                  <MIcon name="chevron_right" size={16} />
                </button>
              </li>
            ))}
          </ul>
        </section>
      ) : (
        <section className="card empty-state docker-nodes-empty">
          <MIcon name="dns" size={28} />
          <h2 className="empty-state-title">{localNodesTitle}</h2>
          <p className="empty-state-body">{t('This wallet has no local nodes.')}</p>
          {myNodes}
        </section>
      ))}
    </>
  );
}

// ─── Status ───

function StatusCard({ overview, loaded }: { overview: DockerOverview | null; loaded: boolean }) {
  const reachable = loaded && !!overview?.reachable;
  const line = reachable
    ? [overview?.version ? t('Engine {version}', { version: overview.version }) : null, overview?.os ?? null, overview?.arch ?? null]
        .filter(Boolean)
        .join(', ')
    : t('Asking the Docker engine on this computer.');
  const nodes = overview?.sentinelContainers ?? [];
  const nodesRunning = nodes.filter((c) => c.state === 'running').length;
  return (
    <section className="card sy-card sy-in docker-overview">
      <div className="sy-hero" title={line}>
        <img src="./brand/docker.svg" width="46" height="46" alt="" />
        <h2 className="sy-hero-title">{reachable ? t('Docker is running') : t('Checking Docker')}</h2>
      </div>
      {reachable && overview && (
        <dl className="sy-strip sy-strip-top">
          <StripCell
            label={t('Nodes running')}
            value={fmtCount(nodesRunning)}
            title={t('of {nodes} on this computer', { nodes: nodes.length })}
          />
          <StripCell
            label={t('Containers running')}
            value={fmtCount(overview.containers.running)}
            title={[
              t('of {total} in Docker', { total: overview.containers.total }),
              t('{paused} paused, {stopped} stopped', { paused: overview.containers.paused, stopped: overview.containers.stopped }),
            ].join('\n')}
          />
          <StripCell
            label={t('Engine memory')}
            // Memory counts in 1024s and says so (docs/NUMBERS-SCREENS.md), the same figure as on System.
            value={overview.totalMemoryMb ? fmtAmount(overview.totalMemoryMb / 1024, 2) : '—'}
            unit={overview.totalMemoryMb ? 'GiB' : undefined}
            title={t('The memory Docker gives its containers. On Windows this is usually less than the computer has.')}
          />
          <StripCell
            label={t('Engine CPU')}
            value={overview.ncpu ? fmtAmount(overview.ncpu, 0) : '—'}
            unit={overview.ncpu === 1 ? t('core') : overview.ncpu ? t('cores') : undefined}
            title={t('The processor cores Docker gives its containers.')}
          />
        </dl>
      )}
    </section>
  );
}

function StripCell({
  label,
  value,
  unit,
  title,
}: {
  label: string;
  value: string;
  unit?: string;
  title?: string;
}) {
  return (
    <div className="sy-cell" title={title}>
      <dt className="sy-label">{label}</dt>
      <dd className="sy-figure">{value}{unit && <span className="docker-overview-unit"> {unit}</span>}</dd>
    </div>
  );
}

// ─── Lists ───

function newestFirst(a: { createdUnix: number; id: string }, b: { createdUnix: number; id: string }) {
  return b.createdUnix - a.createdUnix || a.id.localeCompare(b.id);
}

function InventoryTable({ headingId, columns, empty, pager, children }: {
  headingId: string;
  columns: readonly string[];
  empty: string;
  pager: Pager;
  children: ReactNode;
}) {
  return (
    <>
      <DataViewport className="docker-inventory-scroll" empty={pager.total === 0} fullPage={pager.fullPage} key={`${pager.page}:${pager.pageSize}`}>
        <table className="tbl docker-inventory-table" aria-labelledby={headingId}>
          <thead>
            <tr>{columns.map(column => <th key={column} scope="col">{column}</th>)}</tr>
          </thead>
          <tbody>
            {pager.total > 0 ? children : (
              <tr><td colSpan={columns.length} className="docker-inventory-empty">{empty}</td></tr>
            )}
          </tbody>
        </table>
      </DataViewport>
      <nav className="docker-inventory-pages" aria-labelledby={headingId}>
        <TablePager pager={pager} compact />
      </nav>
    </>
  );
}

function compactExitAge(age: string): string {
  if (age.toLowerCase() === 'less than a second ago') return t('just now');
  const reading = /^(?:about )?(\d+|an?) (second|minute|hour|day|week|month|year)s? ago$/i.exec(age);
  if (!reading) return age;
  const amount = /^an?$/i.test(reading[1]) ? 1 : Number(reading[1]);
  const unit = reading[2].toLowerCase() as Intl.RelativeTimeFormatUnit;
  return new Intl.RelativeTimeFormat(intlLocale() ?? 'en', { style: 'narrow' }).format(-amount, unit);
}

function ContainerStatus({ state, status }: { state: string; status: string }) {
  const exit = state === 'exited' ? /^Exited \((-?\d+)\)(?: (.+))?$/i.exec(status.trim()) : null;
  const failed = exit !== null && Number(exit[1]) !== 0;
  const detail = exit ? compactExitAge(exit[2] ?? '') : status;
  const tone = state === 'running' ? 'green' : failed ? 'red' : 'off';
  const label = state === 'running' ? t('Running') : state === 'exited'
    ? (failed ? t('Stopped with errors') : t('Stopped')) : state;

  return (
    <td title={status || undefined}>
      <div className="docker-container-state"><span className={`sy-tag sy-tone-${tone}`}>{label}</span></div>
      {detail && <small className="tbl-sub">{detail}</small>}
    </td>
  );
}

function ContainersCard({
  overview,
  busy,
  onStopAll,
}: {
  overview: DockerOverview;
  busy: string | null;
  onStopAll: () => void;
}) {
  const headingId = useId();
  const list = useMemo(() => [...overview.sentinelContainers].sort(newestFirst), [overview.sentinelContainers]);
  const pager = usePager(list.length, 'docker-containers-page-size');
  const anyRunning = list.some((c) => c.state === 'running');
  return (
    <section aria-labelledby={headingId} className="card sy-card sy-in docker-inventory docker-containers" style={{ animationDelay: '40ms' }}>
      <header className="card-header sy-head">
        <div className="sy-head-main">
          <MIcon name="dns" size={16} />
          <h2 className="card-title" id={headingId}>{t('Node containers')}</h2>
          <span className="title-count">{list.length}</span>
        </div>
        <button
          className="btn btn-danger btn-sm"
          onClick={onStopAll}
          disabled={busy !== null || !anyRunning}
          title={
            anyRunning
              ? t('Takes every node on this computer offline. Start them again from My Nodes.')
              : t('No node is running.')
          }
        >
          <MIcon name="stop" size={14} />
          {busy === 'stop-sentinel' ? t('Stopping') : t('Stop all')}
        </button>
      </header>
      <InventoryTable headingId={headingId} columns={[t('Container'), t('Status'), t('Published ports')]}
        empty={t('No node containers yet. Deploy a node on this computer to create one.')} pager={pager}>
        {list.slice(pager.rowStart, pager.rowEnd).map(c => (
          <tr key={c.id}>
            <th scope="row">
              <strong className="tbl-line" title={c.name}><bdi dir="ltr">{c.name}</bdi></strong>
              <small className="tbl-sub" title={c.image}><bdi dir="ltr">{c.image}</bdi></small>
            </th>
            <ContainerStatus state={c.state} status={c.status} />
            <td className="docker-container-ports">
              {c.publishedPorts?.length ? (
                <ul>
                  {c.publishedPorts.map((port) => <li key={port}><bdi className="row-text" dir="ltr" title={port}>{port}</bdi></li>)}
                </ul>
              ) : '—'}
            </td>
          </tr>
        ))}
      </InventoryTable>
    </section>
  );
}

function ImagesCard({
  overview,
  busy,
  onPrune,
}: {
  overview: DockerOverview;
  busy: string | null;
  onPrune: () => void;
}) {
  const headingId = useId();
  const list = useMemo(() => [...overview.sentinelImages].sort(newestFirst), [overview.sentinelImages]);
  const pager = usePager(list.length, 'docker-images-page-size');
  return (
    <section aria-labelledby={headingId} className="card sy-card sy-in docker-inventory" style={{ animationDelay: '80ms' }}>
      <header className="card-header sy-head">
        <div className="sy-head-main">
          <MIcon name="layers" size={16} />
          <h2 className="card-title" id={headingId}>{t('Node images')}</h2>
          <span className="title-count">{list.length}</span>
        </div>
        <button
          className="btn btn-secondary btn-sm"
          onClick={onPrune}
          disabled={busy !== null}
          title={t('Removes leftover layers from old builds. Node images are kept.')}
        >
          <MIcon name="cleaning_services" size={14} />
          {busy === 'prune' ? t('Cleaning') : t('Clean up')}
        </button>
      </header>
      <InventoryTable headingId={headingId} columns={[t('Tag'), t('Containers'), t('Size')]}
        empty={t('No node images yet. The first deploy downloads one.')} pager={pager}>
        {list.slice(pager.rowStart, pager.rowEnd).map(img => (
          <tr key={img.id}>
            <th scope="row">
              <strong className="row-text" title={img.tag}>{img.tag}</strong>
              {img.createdUnix > 0 && <small>{t('Created')}: {relativeTime(new Date(img.createdUnix * 1000).toISOString())}</small>}
            </th>
            <td>{img.containerCount ?? '—'}</td>
            <td>{fmtBytes(img.sizeBytes)}</td>
          </tr>
        ))}
      </InventoryTable>
    </section>
  );
}

// ─── Engine ───

function EngineCard({
  overview,
  onOpenSettings,
}: {
  overview: DockerOverview;
  onOpenSettings: () => void;
}) {
  const isLinux = window.api.platform === 'linux';
  return (
    <section className="card docker-engine sy-in" style={{ animationDelay: '40ms' }}>
      <header className="docker-engine-heading">
        <h2>{t('Engine')}</h2>
        <dl className="docker-engine-versions">
          <KeyValue k={t('Version')} v={overview.version} />
          <KeyValue k="API" v={overview.apiVersion} />
        </dl>
        <div className="docker-engine-settings">
          <p className="sy-caption">
            {isLinux
              ? t('Adjust CPU and memory in /etc/docker/daemon.json, then restart Docker.')
              : t('Adjust CPU and memory in Settings → Resources.')}
          </p>
          {!isLinux && !window.api.simulation?.active && (
            <button type="button" className="btn btn-secondary btn-sm" onClick={onOpenSettings}
              title={t('Changing these restarts Docker, which stops running nodes.')}>
              <MIcon name="open_in_new" size={14} />{t('Open Docker Desktop')}
            </button>
          )}
        </div>
      </header>
      <dl className="docker-engine-details">
        <KeyValue k={t('System')} v={overview.os} />
        <KeyValue k={t('Processor type')} v={overview.arch} mono />
        <KeyValue k={t('Runtime')} v={overview.defaultRuntime} mono />
        <KeyValue k={t('Kernel')} v={overview.kernel} mono />
        <KeyValue k={t('Data folder')} v={overview.rootDir} mono />
        <KeyValue k={t('Storage driver')} v={overview.storageDriver} mono />
        <KeyValue k={t('Logging driver')} v={overview.loggingDriver} mono />
      </dl>
    </section>
  );
}

function KeyValue({ k, v, mono }: { k: string; v?: string; mono?: boolean }) {
  return (
    <div>
      <dt className="sy-caption">{k}</dt>
      <dd className={mono ? 'sy-mono' : 'sy-text'}>{v || '—'}</dd>
    </div>
  );
}

function ForceQuitButton({ busy, disabled, offline, onForceQuit }: {
  busy: string | null; disabled?: boolean; offline?: boolean; onForceQuit: () => void;
}) {
  return (
    <button type="button" className="btn btn-danger" onClick={onForceQuit} disabled={disabled || busy !== null}
      title={offline ? t('Force-quit if Docker is stuck starting and the tray menu won’t respond.') :
        t('Force-quit if Docker stops responding. Local nodes stop until Docker restarts.')}>
      <MIcon name="power_settings_new" size={14} />
      {busy === 'force-quit' ? t('Force-quitting') : t('Force-quit Docker')}
    </button>
  );
}

function StorageCard({ revision }: { revision: number }) {
  const [usage, setUsage] = useKeptState<DockerDiskSpace | null>('docker:disk', null);
  const [updatedAt, setUpdatedAt] = useState('');
  const [status, setStatus] = useState<'loading' | 'ready' | 'failed'>(() => (usage ? 'ready' : 'loading'));
  useEffect(() => {
    let current = true;
    // A kept answer stays on screen while the next one is read.
    if (!usage) setStatus('loading');
    (async () => {
      try {
        const next = await window.api.docker.diskSpace();
        if (current) { setUsage(next); setUpdatedAt(new Date().toISOString()); setStatus('ready'); }
      } catch (err) {
        console.warn('[docker] disk space read failed', (err as Error)?.message ?? String(err));
        if (current) { setUsage(null); setStatus('failed'); }
      }
    })();
    return () => { current = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- read again only on a new revision
  }, [revision]);
  const groups = [
    ['images', t('Images')], ['containers', t('Containers')], ['volumes', t('Volumes')], ['buildCache', t('Build cache')],
  ] as const;
  return (
    <section className="card docker-storage" aria-labelledby="docker-storage-title">
      <header className="card-header sy-head docker-storage-head">
        <div className="sy-head-main"><MIcon name="storage" size={17} /><h2 className="card-title" id="docker-storage-title">{t('Docker storage')}</h2></div>
        <span className="sy-caption docker-storage-status" role="status">{status === 'loading' ? t('Checking') : status === 'failed' ? t('Not available') :
          t('Updated {when}', { when: relativeTime(updatedAt) })}</span>
      </header>
      <dl className="docker-storage-grid">
        {groups.map(([key, label]) => {
          const metric = usage?.[key];
          const reclaimable = metric?.reclaimable === undefined ? undefined : `${t('Reclaimable')} ${fmtBytes(metric.reclaimable)}`;
          return (
            <div key={key}>
              <dt><span>{label}</span>{metric?.count !== undefined && <> <bdi className="docker-storage-count">{fmtCount(metric.count)}</bdi></>}</dt>
              <dd className="docker-storage-size" title={reclaimable}>
                <bdi dir="ltr">{metric?.bytes === undefined ? '—' : fmtBytes(metric.bytes)}</bdi>
              </dd>
            </div>
          );
        })}
      </dl>
    </section>
  );
}

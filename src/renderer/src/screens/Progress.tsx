import { useEffect, useMemo, useRef, useState } from 'react';
import { PageHeader } from '../components/PageHeader';
import { ProgressRing } from '../components/ProgressRing';
import { useCompactDeployLayout } from '../components/DeploymentForm';
import { ConnectLine } from '../components/ConnectLine';
import { MIcon } from '../components/MIcon';
import { useApp } from '../store/app';
import { DEPLOY_PHASE_ORDER, type DeployPhase, type DeployProgress } from '../../../shared/types';
import { type Msg, msg, rich, t } from '../i18n';

interface Props {
  jobId: string;
  moniker: string;
  origin?: 'local' | 'ssh';
}

const STEP_NAMES: Partial<Record<DeployPhase, Msg>> = {
  connecting: msg('SSH connection'),
  preflight: msg('Host checks'),
  'docker-check': msg('Docker engine'),
  'image-build': msg('Node image'),
  fund: msg('Node funding'),
  keygen: msg('Node setup'),
  configure: msg('Configuration & registration'),
  starting: msg('Container startup'),
  verifying: msg('Network checks'),
};

export function Progress({ jobId, moniker, origin }: Props) {
  const compact = useCompactDeployLayout();
  const { progress, navigate, setProgress, seedAck, deployLogs, pushToast, requestSeedShow, nodes, wallet } =
    useApp();
  const logRef = useRef<HTMLPreElement | null>(null);

  const signedIn = !!wallet?.address;
  const rawLines = (signedIn ? deployLogs[jobId] : undefined) ?? [];
  const lines = useMemo(() => rawLines, [rawLines]);

  useEffect(() => {
    if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight;
  }, [lines.length]);

  const isOurJob = signedIn && progress?.jobId === jobId;
  const observed = useRef<DeployProgress | null>(null);
  if (isOurJob) observed.current = progress;
  const [loaded, setLoaded] = useState<{ jobId: string; frame: DeployProgress | null }>();
  const [retry, setRetry] = useState(0);
  // The main process keeps a finished job's frame for only 60 s. Without a frame
  // the screen must not look like a deploy that never started: the log tells us
  // whether this job finished, and the node list confirms it.
  const loggedOutcome = useMemo(() => {
    if (lines.some((line) => line.includes('is listed on Solana devnet'))) return 'done';
    if (lines.some((line) => line.includes('Deploy cancelled by user'))) return 'cancelled';
    if (lines.some((line) => line.includes('Deployment failed'))) return 'error';
    return undefined;
  }, [lines]);
  const observedFrame = observed.current?.jobId === jobId ? observed.current : undefined;
  const hasObservedFrame = !!observedFrame;
  const frame = signedIn ? observedFrame ?? (loaded?.jobId === jobId ? loaded.frame : undefined) : undefined;
  useEffect(() => {
    if (!wallet?.address || observedFrame || loggedOutcome) return;
    let live = true;
    const timeout = setTimeout(() => {
      if (live) setLoaded({ jobId, frame: null });
    }, 5000);
    Promise.resolve().then(() => window.api.deploy.status(jobId)).then((result) => {
      if (live) setLoaded({ jobId, frame: !Array.isArray(result) && result?.jobId === jobId ? result : null });
    }, () => {
      if (live) setLoaded({ jobId, frame: null });
    }).finally(() => clearTimeout(timeout));
    return () => { live = false; clearTimeout(timeout); };
  }, [jobId, wallet?.address, hasObservedFrame, loggedOutcome, retry]);
  const phase = frame && ['done', 'error', 'cancelled'].includes(frame.phase) ? frame.phase : loggedOutcome ?? frame?.phase;
  const active = !!phase && !['done', 'error', 'cancelled'].includes(phase);
  const loading = signedIn && !phase && loaded?.jobId !== jobId;
  const percent = phase === 'done' ? 100 : frame ? Math.min(99, frame.percent) : undefined;
  const message = !signedIn ? t('No wallet yet') : phase === 'error'
    ? t('See deployment log')
    : frame?.phase === phase && frame
      ? frame.message
      : loggedOutcome === 'done' ? t('Node is listed')
      : loggedOutcome === 'cancelled' ? t('Cancelled')
      : loading ? t('Reading') : t('Status unavailable');
  const imageStep = frame?.phase === 'image-build' ? frame.message : '';
  // A phase may be reported again later (e.g. a preflight line during funding), so
  // the pipeline tracks the furthest step reached and never moves backwards.
  const maxIdxRef = useRef<{ jobId: string; idx: number }>({ jobId, idx: -1 });
  if (maxIdxRef.current.jobId !== jobId) maxIdxRef.current = { jobId, idx: -1 };
  const rawIdx = phase ? DEPLOY_PHASE_ORDER.indexOf(phase) : -1;
  if (phase !== 'error' && phase !== 'cancelled' && rawIdx > maxIdxRef.current.idx) {
    maxIdxRef.current.idx = rawIdx;
  }
  const currentIdx = phase === 'done' ? DEPLOY_PHASE_ORDER.length - 1 : maxIdxRef.current.idx;
  // Only this page's own deploy counts: with a second deploy running, `progress` is the other one's.
  const seedPending = phase === 'done' && !!frame?.mnemonicForBackup && !seedAck[jobId];

  const { clearDeployLog } = useApp.getState();

  const onCancel = async () => {
    try {
      const cancelled = await window.api.deploy.cancel(jobId);
      if (!cancelled) {
        const latest = await window.api.deploy.status(jobId);
        if (!Array.isArray(latest) && latest?.jobId === jobId) {
          observed.current = latest;
          setProgress(latest);
        }
        return;
      }
    } catch (err) {
      pushToast({ title: t('The deploy could not be cancelled'), body: err instanceof Error ? err.message : String(err), tone: 'error' });
      return;
    }
    if (isOurJob) setProgress(null);
    clearDeployLog(jobId);
    navigate({ name: 'nodes' });
  };

  const onDone = () => {
    if (seedPending) {
      pushToast({
        title: t('Save your recovery phrase first'),
        body: t('Confirm you saved it, then open the node.'),
        tone: 'warn',
      });
      return;
    }
    // Another deploy may be running: its progress stays, and its node id is not this page's.
    if (isOurJob) setProgress(null);
    clearDeployLog(jobId);
    // The frame may have expired; fall back to the node this page was opened for.
    const matches = nodes.filter((n) => n.moniker === moniker);
    const id = frame?.nodeId ?? (matches.length === 1 ? matches[0].id : undefined);
    if (id) navigate({ name: 'node-details', id });
    else navigate({ name: 'nodes' });
  };

  const node = nodes.find((n) => n.id === frame?.nodeId);
  const onServer = origin === 'ssh' || node?.target === 'remote';
  const unreachable = phase === 'done' && !!frame?.unreachable;
  const verifiedOnline = phase === 'done' && frame?.verification?.publicReachable === true;
  const statusTone =
    phase === 'done'
      ? unreachable ? 'chip-warn' : verifiedOnline ? 'chip-success' : 'chip-accent'
      : phase === 'error'
        ? 'chip-danger'
        : phase === 'cancelled'
          ? 'chip-warn'
          : 'chip-accent';
  const statusLabel =
    phase === 'done'
      ? unreachable ? t('Users cannot connect') : verifiedOnline ? t('Online') : t('Listed')
      : phase === 'error'
        ? t('Failed')
        : phase === 'cancelled'
          ? t('Cancelled')
          : active ? t('In progress') : loading ? t('Reading') : t('Status unavailable');

  return (
    <div className="deploy-progress flex flex-col gap-3">
      <PageHeader
        breadcrumb={signedIn &&
          <>
            {rich('Deploy <0/>', undefined, [<span className="mono-inline">{jobId.slice(0, 13)}</span>])}
          </>
        }
        title={signedIn ? moniker : t('Deployment log')}
        right={signedIn ? (
          <>
            <span
              className={`chip ${statusTone}`}
              style={{ padding: '6px 12px', fontSize: '12.5px', alignSelf: 'center' }}
            >
              <span
                className="h-1.5 w-1.5 rounded-full"
                style={{
                  background:
                    phase === 'done'
                      ? unreachable ? 'var(--yellow)' : verifiedOnline ? 'var(--green)' : 'var(--accent)'
                      : phase === 'error'
                        ? 'var(--red)'
                        : phase === 'cancelled'
                          ? 'var(--yellow)'
                          : 'var(--accent)',
                }}
              />
              {statusLabel}
            </span>
            {phase === 'done' ? (
              <>
                <button
                  className="btn btn-secondary"
                  onClick={() =>
                    navigate({ name: origin === 'ssh' ? 'deploy-ssh' : 'deploy-local' })
                  }
                  title={t('Start another deployment')}
                >
                  <MIcon name="add" size={14} />
                  {t('Host another node')}
                </button>
                <button
                  className="btn btn-primary"
                  onClick={onDone}
                  aria-disabled={seedPending}
                  title={seedPending ? t('Save the recovery phrase first (dialog below)') : undefined}
                  style={seedPending ? { opacity: 0.55, cursor: 'not-allowed' } : undefined}
                >
                  <MIcon name={seedPending ? 'lock' : 'arrow_forward'} size={14} />
                  {t('Open node')}
                </button>
              </>
            ) : phase === 'error' || phase === 'cancelled' ? (
              <button
                className="btn btn-secondary"
                onClick={() => {
                  if (isOurJob) setProgress(null);
                  clearDeployLog(jobId);
                  navigate({ name: 'nodes' });
                }}
              >
                <MIcon name="arrow_back" size={14} />
                {t('Back')}
              </button>
            ) : active ? (
              <>
                <button className="btn btn-secondary" onClick={() => navigate({ name: 'overview' })}>
                  {t('Run in background')}
                </button>
                <button className="btn btn-danger" onClick={onCancel}>
                  <MIcon name="close" size={14} />
                  {t('Cancel')}
                </button>
              </>
            ) : !loading && (
              <button className="btn btn-secondary" onClick={() => { setLoaded(undefined); setRetry((n) => n + 1); }}>
                {t('Retry')}
              </button>
            )}
          </>
        ) : (
          <button className="btn btn-primary" onClick={() => navigate({ name: 'wallet-setup' })}>
            {t('Create or restore a wallet')}
          </button>
        )}
      />

      {seedPending && (
        <div
          className="flex items-center gap-3 px-4 py-3"
          style={{
            background: 'color-mix(in srgb, var(--yellow) 12%, transparent)',
            border: '1px solid color-mix(in srgb, var(--yellow) 38%, transparent)',
            borderRadius: 'var(--radius-md)',
          }}
        >
          <MIcon name="key" size={18} />
          <div className="flex-1 min-w-0">
            <div className="text-[13px] font-medium" style={{ color: 'var(--text)' }}>
              {t('Save your recovery phrase')}
            </div>
            <div className="text-[12px]" style={{ color: 'var(--text-muted)' }}>
              {t('It is shown once. Store it offline.')}
            </div>
          </div>
          <button
            className="btn btn-primary btn-sm flex-shrink-0"
            onClick={() => wallet?.address ? requestSeedShow(jobId) : navigate({ name: 'wallet-setup' })}
          >
            <MIcon name="key" size={14} />
            {wallet?.address ? t('Show recovery phrase') : t('Create or restore a wallet')}
          </button>
        </div>
      )}

      {(imageStep === 'Downloading node image' || imageStep === 'Building node image') && (
        <div
          className="flex items-start gap-3 px-4 py-3"
          style={{
            background: 'color-mix(in srgb, var(--accent) 9%, transparent)',
            border: '1px solid color-mix(in srgb, var(--accent) 30%, transparent)',
            borderRadius: 'var(--radius-md)',
          }}
        >
          <MIcon name="schedule" size={18} />
          <div className="flex-1 min-w-0">
            <div className="text-[12px]" style={{ color: 'var(--text-muted)' }}>
              {imageStep === 'Downloading node image' ? t('The first download is about 100 MB. You can run this deployment in the background.') : t('Building from source can take 10–20 minutes. You can run this deployment in the background.')}
            </div>
          </div>
        </div>
      )}

      {signedIn && !onServer && <section className="card"><ConnectLine host={node?.remoteUrl} ports={node && `${node.port}-${node.port + (node.portCount ?? 5) - 1}`} /></section>}

      <div className="grid grid-cols-12 gap-4">
        <div className="card col-span-12 lg:col-span-4 flex flex-col">
          <div className="deploy-progress-ring card-body flex flex-col items-center gap-4">
            <ProgressRing
              percent={percent}
              size={compact ? 152 : undefined}
              stroke={compact ? 11 : undefined}
              active={active || loading}
              label={t(message)}
            />
          </div>

          <div
            className="deploy-progress-steps px-[22px] py-4"
            style={{ borderTop: '1px solid var(--border)' }}
          >
            <div
              className="text-[11px] uppercase tracking-wider mb-3"
              style={{ color: 'var(--text-muted)' }}
            >
              {t('Deployment steps')}
            </div>
            <ol className="flex flex-col gap-2">
              {DEPLOY_PHASE_ORDER.slice(0, -1).map((p, idx) => {
                // This computer is not reached over SSH; the step was ticked although it never ran.
                if (signedIn && p === 'connecting' && origin === 'local') return null;
                if (signedIn && p === 'docker-check' && origin === 'ssh') return null;
                const state =
                  !signedIn ? 'pending'
                    : phase === 'error' && idx === currentIdx
                    ? 'error'
                    : idx < currentIdx || phase === 'done'
                      ? 'done'
                      : idx === currentIdx
                        ? 'active'
                        : 'pending';
                const dot =
                  state === 'done'
                    ? 'var(--green)'
                    : state === 'active'
                      ? 'var(--accent)'
                      : state === 'error'
                        ? 'var(--red)'
                        : 'var(--border-strong)';
                const textColor =
                  state === 'pending' ? 'var(--text-dim)' : 'var(--text)';
                return (
                  <li key={p} className="flex items-center gap-3 text-xs">
                    <span
                      className="h-2 w-2 rounded-full flex-shrink-0"
                      style={{
                        background: dot,
                        boxShadow:
                          state === 'active' ? '0 0 0 4px var(--accent-glow)' : 'none',
                      }}
                    />
                    <span style={{ color: textColor }}>{t(STEP_NAMES[p])}</span>
                  </li>
                );
              })}
            </ol>
          </div>
        </div>

        <div className="card col-span-12 lg:col-span-8 flex flex-col min-h-0 overflow-hidden">
          <div className="card-header">
            <div className="card-title flex items-center gap-2">
              <MIcon name="terminal" size={14} />
              {t('Deployment log')}
            </div>
            <span className="mono-tag">deploy.log</span>
          </div>
          <div className="deploy-progress-log p-[22px]">
            <pre
              ref={logRef}
              className="h-full w-full overflow-auto text-[12px] leading-[1.65] whitespace-pre-wrap"
              style={{
                fontFamily: 'var(--font-mono)',
                background: 'var(--bg-input)',
                border: '1px solid var(--border)',
                borderRadius: 'var(--radius-md)',
                color: 'var(--text-muted)',
                padding: '14px 16px',
              }}
            >
              {!signedIn ? '—' : lines.length ? lines.join('\n') : t('[waiting for output]')}
            </pre>
          </div>
        </div>
      </div>

    </div>
  );
}

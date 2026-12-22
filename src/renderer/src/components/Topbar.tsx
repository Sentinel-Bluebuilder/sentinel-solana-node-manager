import { useEffect, useState } from 'react';
import { useApp } from '../store/app';
import { useBatch } from '../store/batch';
import { LanguagePicker } from './LanguagePicker';
import { fmtSpendable } from '../lib/format';
import { returnToFleetReport } from '../lib/report-navigation';
import { MIcon } from './MIcon';
import { useTheme } from '../lib/theme';
import { t } from '../i18n';
import { useRefreshing } from '../lib/use-refreshing';

// If the backend stops emitting deploy frames for this long, treat the
// in-flight job as wedged and surface a Cancel button instead of the
// silent spinning pill.
const STALE_PROGRESS_MS = 90_000;

export function Topbar() {
  const {
    wallet,
    refreshWallet,
    online,
    chainHealth,
    progress,
    progressAt,
    route,
    navigate,
    nodes,
    clearStuckDeploy,
    pushToast,
  } = useApp();
  const [switching, setSwitching] = useState(false);
  // The balance chip turns until the balance is read again (screen audit 2026-12-16).
  const [refreshing, startRefresh] = useRefreshing(wallet?.balanceReadAt);
  const simulation = window.api.simulation;
  async function switchData() {
    if (switching) return;
    setSwitching(true);
    try {
      await simulation.switchMode();
    } catch (error) {
      pushToast({ tone: 'error', title: t('Simulation'), body: t((error as Error).message) });
    } finally {
      setSwitching(false);
    }
  }
  const [theme, , toggleTheme] = useTheme();
  const batchRunning = useBatch((s) => s.running);
  const batchDone = useBatch((s) => s.rows.filter((r) => r.status === 'done').length);
  const batchTotal = useBatch((s) => s.rows.filter((r) => r.host.trim()).length);

  // Force a re-render every 5s so the staleness pill flips to "stuck" without
  // needing a new progress frame to arrive.
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!progress) return;
    const t = setInterval(() => setTick((n) => n + 1), 5_000);
    return () => clearInterval(t);
  }, [progress]);

  const loggedIn = Boolean(wallet?.address);
  const balance = wallet?.address && wallet.balanceReadAt !== undefined ? fmtSpendable(wallet.balanceDVPN) : null;
  const deployActive =
    loggedIn &&
    progress &&
    progress.phase !== 'done' &&
    progress.phase !== 'error' &&
    progress.phase !== 'cancelled' &&
    route.name !== 'progress';
  const isStuck =
    deployActive && progressAt !== null && Date.now() - progressAt > STALE_PROGRESS_MS;
  const activeNode = deployActive
    ? nodes.find((n) => n.id === progress.nodeId)
    : null;
  const deployMoniker = activeNode?.moniker ?? 'node';
  const report = (route.name === 'usage' || route.name === 'earnings') && route.nodeId ? route : undefined;
  const reportLabel = report?.name === 'usage' ? t('Usage') : t('Earnings');

  return (
    <header
      className="drag-region flex items-center px-6 gap-3 flex-shrink-0"
      style={{
        height: 'var(--header-h)',
        borderBottom: '1px solid var(--border)',
        background: 'var(--bg)',
      }}
    >
      <div id="node-workspace-toolbar" className="flex min-w-0 flex-1 items-center">
        {report && (
          <div className="workspace-toolbar no-drag">
            <button type="button" className="btn btn-ghost btn-sm" title={reportLabel} aria-label={reportLabel}
              onClick={() => returnToFleetReport(report)}>
              <MIcon name="arrow_back" size={16} /><span>{reportLabel}</span>
            </button>
          </div>
        )}
      </div>

      {simulation && <button type="button" className={`no-drag btn btn-sm ${simulation.active ? 'btn-primary' : 'btn-ghost'}`}
        aria-pressed={simulation.active} title={simulation.active ? t('Return to live data') : t('Explore sample nodes and reports')}
        disabled={switching} onClick={() => void switchData()}>
        <MIcon name="science" size={15} />
        {switching ? t('Loading') : simulation.active ? t('Exit simulation') : t('Simulation')}
      </button>}

      {loggedIn && batchRunning && route.name !== 'deploy-ssh-batch' && (
        <button className="no-drag btn btn-secondary btn-sm" onClick={() => navigate({ name: 'deploy-ssh-batch' })}
          title={t('A batch deploy is running. Click to see it.')}>
          <MIcon name="cloud_upload" size={14} />{' '}{t('Batch: {batchDone} of {batchTotal} deployed', { batchDone, batchTotal })}
        </button>
      )}

      {deployActive && (
        <div className="no-drag flex min-w-0 items-center gap-1">
          <button
            className="flex min-w-0 items-center gap-2 px-3 py-1.5"
            onClick={() =>
              navigate({
                name: 'progress',
                jobId: progress.jobId,
                moniker: deployMoniker,
              })
            }
            title={
              isStuck
                ? t('No update for {Math}s. Click to view, or ✕ to clear.', { Math: Math.round((Date.now() - (progressAt ?? Date.now())) / 1000) })
                : t('{message}. Click to return.', { message: t(progress.message) })
            }
            style={{
              background: isStuck
                ? 'color-mix(in srgb, var(--yellow) 18%, transparent)'
                : 'var(--accent-dim)',
              border: `1px solid ${
                isStuck
                  ? 'color-mix(in srgb, var(--yellow) 45%, transparent)'
                  : 'color-mix(in srgb, var(--accent) 35%, transparent)'
              }`,
              borderRadius: 'var(--radius-md)',
              color: 'var(--text)',
            }}
          >
            <span
              className="h-1.5 w-1.5 shrink-0 rounded-full"
              style={{
                background: isStuck ? 'var(--yellow)' : 'var(--accent)',
                animation: isStuck ? 'none' : 'pulse-dot 1.4s ease-in-out infinite',
              }}
            />
            <span
              className="shrink-0 text-[11px] uppercase tracking-wider"
              style={{ color: 'var(--text-dim)' }}
            >
              {isStuck ? t('Stuck') : t('Deploying')}
            </span>
            <span className="text-[12px] font-medium node-name-label w-[140px] text-start" dir="auto" title={deployMoniker}>
              {deployMoniker}
            </span>
            <span
              className="shrink-0 tabular-nums text-[12px] font-medium"
              style={{
                color: isStuck ? 'var(--yellow)' : 'var(--accent-bright, var(--accent))',
              }}
            >
              {Math.round(progress.percent)}%
            </span>
          </button>
          <button
            className="flex items-center justify-center"
            onClick={() => void clearStuckDeploy()}
            title={t('Cancel and clear this deploy')}
            style={{
              width: 28,
              height: 28,
              background: 'var(--bg-card)',
              border: '1px solid var(--border)',
              borderRadius: 'var(--radius-md)',
              color: 'var(--text-dim)',
            }}
          >
            <MIcon name="close" size={14} />
          </button>
        </div>
      )}

      {!online && (
        <span className="no-drag chip chip-warn">
          <MIcon name="wifi_off" size={12} />
          {t('Offline')}
        </span>
      )}

      <button
        type="button"
        className="no-drag topbar-wallet"
        onClick={() => { if (loggedIn) { startRefresh(); void refreshWallet(true); } else navigate({ name: 'wallet-setup' }); }}
        aria-busy={(loggedIn && refreshing) || undefined}
        aria-label={balance !== null ? `${t('Refresh balance')}, ${balance} tDVPN` : undefined}
        title={loggedIn ? t('Refresh balance') : t('Create or restore a wallet')}
      >
        <MIcon name="account_balance_wallet" size={16} className="topbar-wallet-icon" />
        {balance !== null ? <bdi className="topbar-wallet-value">{balance} <small>tDVPN</small></bdi>
          : <span>{loggedIn ? t('Refresh balance') : t('Wallet setup')}</span>}
        <MIcon name={loggedIn ? 'refresh' : 'arrow_forward'} size={13} className={loggedIn && refreshing ? 'ring-spin' : ''} />
      </button>

      <div
        className="no-drag flex items-center gap-2 px-3 py-2 text-[11px] uppercase tracking-wider"
        style={{
          background: 'var(--bg-card)',
          border: '1px solid var(--border)',
          borderRadius: 999,
          color: 'var(--text-dim)',
        }}
        title={
          chainHealth.length
            ? chainHealth
                .map(
                  (h) =>
                    `${h.rpcUrl.replace('https://', '')}: ${h.reachable ? 'ok' : (h.error ?? 'down')}`,
                )
                .join('\n')
            : t('probing')
        }
      >
        <img src="./brand/solana-mark.svg" alt="" width={16} height={13} className="shrink-0 object-contain" />
        Solana devnet
      </div>

      <LanguagePicker />

      <button
        className="no-drag btn btn-ghost !p-2"
        onClick={toggleTheme}
        title={theme === 'dark' ? t('Switch to light mode') : t('Switch to dark mode')}
        aria-label={t('Toggle theme')}
      >
        <MIcon name={theme === 'dark' ? 'light_mode' : 'dark_mode'} size={18} />
      </button>
    </header>
  );
}

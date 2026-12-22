import { DataViewport } from '../components/DataViewport';
import { pricesError, priceToUnit, PRICING_QUOTE, type PricingUnit } from '../lib/price';
import { createPortal } from 'react-dom';
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import './node-details.css';
import './node-workspace.css';
import { Activity } from './Activity';
import { Earnings } from './Earnings';
import { Usage } from './Usage';
import { Wallet } from './Wallet';
import { ProcessorIdentity } from '../components/HardwareSnapshot';
import { CapacityTable, DeploymentPricing, PricingCurrency, PROTOCOL_OPTIONS } from '../components/DeploymentForm';
import { PAGE_SIZES, TablePager, usePager } from '../components/TablePager';
import { PeerHistoryChart } from '../components/PeerHistoryChart';
import { NodeUsage } from '../components/NodeUsage';
import { NodeEarnings } from '../components/NodeEarnings';
import { ModalLayer } from '../components/ModalLayer';
import { QRCode } from '../components/QRCode';
import { InfoTip } from '../components/InfoTip';
import { MIcon } from '../components/MIcon';
import { WithdrawIcon } from '../components/WithdrawIcon';
import { nodeSectionIcons } from '../components/node-section-icons';
import { CountryFlag } from '../components/CountryFlag';
import { ReededFlag } from '../components/ReededFlag';
import { NODE_SECTIONS, useApp, type NodeReportState, type NodeSection, type NodeSetting } from '../store/app';
import { cameFromNodeReport } from '../lib/report-navigation';
import { providerLeaseRestartNotice, SolanaNodePanel } from '../components/SolanaNodePanel';
import { HnsResolverControl } from '../components/HnsResolverControl';
import { HEALTH_CHIP } from './Nodes';
import { listingState, nodeHealth } from '../../../shared/node-health';
import { useNodeWay } from '../components/ConnectLine';
import { NodeNetworkPanel, UnavailableNodeNetwork } from '../components/NodeNetworkPanel';
import { rangeText } from '../../../shared/network';
import { atLeast, fmtBytes, fmtDayTime, fmtSol, shortAddr, figure, price, fmtFigure } from '../lib/format';
import type {
  DeployedNode,
  EventKind,
  MetricsSample,
  NodeLiveStatus,
  NodeLogExportFormat,
} from '../../../shared/types';
import { dateFormat, intlLocale, msg, numberFormat, rich, t, timeUnit } from '../i18n';
import { countryName } from '../lib/country-name';
import { hasWithdrawableAmount, revenueUnread, unreadRevenueText } from '../lib/claim';
import { connectedTo, usersText } from '../lib/users';
import { copySecret } from '../lib/copy-secret';
import { ReportCard, Segmented } from './earnings-tabs/parts';
import type { UsageQuery, UsageSplit } from '../../../shared/usage';

interface Props {
  id: string;
  section?: NodeSection;
  setting?: NodeSetting;
  kinds?: EventKind[];
}

const settingLabels = { General: msg('General'), Protocols: msg('Protocols') };
const headerLayouts = ['underline', 'compact', 'split', 'centered', 'grid', 'icons', 'segmented', 'full', 'rail', 'classic'] as const;
type HeaderLayout = typeof headerLayouts[number];
const layoutKey = 'nodeDetails.headerLayout';
function readHeaderLayout(): HeaderLayout {
  try {
    const value = localStorage.getItem(layoutKey);
    return headerLayouts.find(layout => layout === value) ?? 'centered';
  } catch (error) {
    console.warn('Could not read node header layout', error);
  }
  return 'centered';
}
const tokenAmount = figure;
const usdRate = price;
const leaseDate = dateFormat({ month: 'short', day: 'numeric', year: 'numeric' });
const logCount = numberFormat({ maximumFractionDigits: 0 });

/** Counts up by itself, so the rest of the page (its charts above all) is not drawn again every second. */
function Uptime({ since }: { since: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const every = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(every);
  }, []);
  return <>{formatDuration(Math.max(0, now - since))}</>;
}

function EmptyRecordRow({ loginRequired, children }: { loginRequired?: boolean; children: ReactNode }) {
  return (
    <tr>
      <td colSpan={9} className="node-record-empty">
        <div role="status">
          <MIcon name={loginRequired ? 'lock' : 'list_alt'} size={18} />
          <span>{children}</span>
        </div>
      </td>
    </tr>
  );
}

const lastErrorText = (error: NonNullable<DeployedNode['lastError']>) =>
  ({ what: t(error.what), value: fmtDayTime(error.at), lastError: t(error.message) });

interface HeadNotice { tone: 'bad' | 'warn' | 'calm'; short: string; detail: string }

/** One symbol beside the status, in the colour of its most serious message; the messages open on hover or focus. */
function StatusNotices({ notices }: { notices: HeadNotice[] }) {
  if (!notices.length) return null;
  const tone = (['bad', 'warn', 'calm'] as const).find((one) => notices.some((n) => n.tone === one))!;
  const errors = notices.filter((n) => n.tone === 'bad');
  return (
    <span className="workspace-status-notices" data-tone={tone}>
      <InfoTip align="left" text={notices.map((n) => <span key={n.detail} className="workspace-status-notice">{n.detail}</span>)}
        trigger={(bubbleId) => (
          <button type="button" aria-label={notices.map((n) => n.short).join(' ')} aria-describedby={bubbleId}>
            <MIcon name={tone === 'bad' ? 'error' : tone === 'warn' ? 'warning' : 'info'} size={18} />
          </button>
        )} />
      {errors.length > 0 && <span className="sr-only" role="alert">{errors.map((n) => n.short).join(' ')}</span>}
    </span>
  );
}

export function NodeDetails(props: Props) {
  // Keyed, so a node's page never opens with the last node's dialogs and records.
  return <NodeDetailView key={props.id} {...props} />;
}

function WorkspaceTabs({ section, layout, onSelect }: {
  section: NodeSection; layout: HeaderLayout; onSelect: (section: NodeSection) => void;
}) {
  return <nav className="workspace-nav" aria-label={t('Node pages')}>
    {NODE_SECTIONS.map(name => (
      <button key={name} aria-current={section === name ? 'page' : undefined} onClick={() => onSelect(name)}>
        {layout === 'icons' && <MIcon name={nodeSectionIcons[name]} size={16} />}
        {t(name)}
      </button>
    ))}
  </nav>;
}

function WorkspaceSettingsTabs({ setting, onSelect }: { setting: NodeSetting; onSelect: (setting: NodeSetting) => void }) {
  return <nav className="workspace-settings-nav" aria-label={t('Node settings')}>
    {(['General', 'Protocols'] as const).map(name => (
      <button type="button" key={name} aria-current={setting === name ? 'page' : undefined}
        onClick={() => onSelect(name)}>{t(settingLabels[name])}</button>
    ))}
  </nav>;
}

function UnavailableNodeSection({ id, section, setting }: { id: string; section: NodeSection; setting: NodeSetting }) {
  if (section === 'Activity') return <Activity scopeId={id} unavailable />;
  if (section === 'Wallet') return <Wallet scope={{ id, unavailable: true }} />;

  const emptyCard = (title: string) => <ReportCard key={title} title={title}>
    <div className="er-chart-empty">{t('Not available')}</div>
  </ReportCard>;
  if (section === 'Network') return <UnavailableNodeNetwork />;
  if (section === 'Settings') {
    return setting === 'Protocols' ? emptyCard(t('Protocols')) : <>
      {emptyCard(t('On chain (Solana devnet)'))}
      {emptyCard(t('Pricing'))}
      {emptyCard(t('Runtime'))}
      {emptyCard(t('Container logs'))}
    </>;
  }
  if (section === 'Overview') {
    return <>
      <div className="node-readings">
        {[t('Ready to withdraw'), t('Listing'), t('Active sessions'), t('Uptime')].map(label => (
          <div key={label} className="node-reading"><div className="stat-label">{label}</div><div className="stat-value">—</div></div>
        ))}
      </div>
      <div className="report-pair">{emptyCard(t('Earnings over time'))}{emptyCard(t('Traffic recorded over time'))}</div>
    </>;
  }

  const earnings = section === 'Earnings';
  return <div className="report-pair">
    {emptyCard(earnings ? t('Earnings over time') : t('Traffic recorded over time'))}
    {emptyCard(earnings ? t('Earnings by payment type') : t('Usage by payment type'))}
  </div>;
}

function NodeDetailView({ id, section = 'Overview', setting: requestedSetting, kinds }: Props) {
  const setting = requestedSetting === 'Protocols' ? 'Protocols' : 'General';
  const [pricingUnit, setPricingUnit] = useState<PricingUnit>('tDVPN');
  const [toolbar, setToolbar] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => { setToolbar(document.getElementById('node-workspace-toolbar')); }, []);
  const [headerLayout] = useState(readHeaderLayout);
  const { route, history: routeHistory, nodes, wallet, walletEpoch, refreshStatus, liveStatuses, refreshNodes, nodesRead, nodesReadFailed, confirm } = useApp();
  const backToReport = cameFromNodeReport(routeHistory.at(-1), id);
  const backLabel = backToReport ? t('Back') : t('Back to nodes');
  const currentWallet = () => useApp.getState().walletEpoch === walletEpoch;
  const pushToast: ReturnType<typeof useApp.getState>['pushToast'] = (toast) =>
    currentWallet() ? useApp.getState().pushToast(toast) : '';
  const navigate: ReturnType<typeof useApp.getState>['navigate'] = (route) => {
    if (currentWallet()) useApp.getState().navigate(route);
  };
  const backFromNode = () => {
    if (!currentWallet()) return;
    if (backToReport) useApp.getState().goBack();
    else navigate({ name: 'nodes' });
  };
  const node = useMemo(() => nodes.find((n) => n.id === id) ?? null, [nodes, id]);
  const hasNode = Boolean(node && wallet?.address);
  const status = liveStatuses[id] ?? null;
  const [history, setHistory] = useState<MetricsSample[] | null>(null);
  const [historyFailed, setHistoryFailed] = useState(false);
  const [historyRetry, setHistoryRetry] = useState(0);
  const [records, setRecords] = useState<'sessions' | 'leases'>('sessions');
  const sessions = status?.activeSubscriptions ?? [];
  const leases = status?.linkedPlans ?? [];
  const remainingEscrow = useMemo(() => status?.linkedPlans?.reduce((sum, lease) => sum + lease.price, 0), [status?.linkedPlans]);
  const sessionsAvailable = !!status && !status.sshDisconnected && !status.sessionsUnread && (status.answers ?? status.reachable);
  const sessionPager = usePager(sessionsAvailable ? sessions.length : 0, 'nodeDetails.sessions.pageSize');
  const connected = sessionsAvailable ? connectedTo(status) : undefined;
  const leasePager = usePager(leases.length, 'nodeDetails.leases.pageSize');
  const pager = records === 'sessions' ? sessionPager : leasePager;
  const recordsUnavailable = !sessionsAvailable || (records === 'leases' && status?.uncollectedDVPN === undefined);
  const [closingSession, setClosingSession] = useState<string | null>(null);
  const [range, setRange] = useState<'1h' | '24h' | '7d'>('24h');
  const [historyView, setHistoryView] = useState<'users' | 'usage' | 'peers'>('usage');
  const reports = route.name === 'node-details' && route.id === id ? route.reports : undefined;
  const reportRange = reports?.range ?? '24h';
  const previewRanges = ['24h', '7d', '30d'] as const;
  const periods = reportRange === '90d' || reportRange === 'all' ? [...previewRanges, reportRange] as const : previewRanges;
  const [showSessionHistory, setShowSessionHistory] = useState(false);
  function updateReports(patch: NodeReportState) {
    useApp.setState(s => {
      if (s.walletEpoch !== walletEpoch || s.route.name !== 'node-details' || s.route.id !== id) return s;
      const next = { ...s.route.reports, ...patch };
      if (patch.range && patch.range !== (s.route.reports?.range ?? '24h')) {
        if (next.earnings?.historyView) next.earnings = { ...next.earnings, historyView: { ...next.earnings.historyView, dates: undefined } };
        if (next.usage?.historyView) next.usage = { ...next.usage, historyView: { ...next.usage.historyView, dates: undefined } };
      }
      return { route: { ...s.route, reports: next } };
    });
  }
  const [logsOpen, setLogsOpen] = useState(true);
  const [busy, setBusy] = useState<'' | 'start' | 'restart' | 'stop' | 'remove' | 'withdraw' | 'pricing'>('');
  const [reading, setReading] = useState(false);
  const [editingPricing, setEditingPricing] = useState(false);
  const [withdrawOpen, setWithdrawOpen] = useState(false);
  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const logToolsRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!exportMenuOpen) return;
    const dismiss = (event: PointerEvent) => {
      if (event.target instanceof Node && !logToolsRef.current?.contains(event.target)) setExportMenuOpen(false);
    };
    document.addEventListener('pointerdown', dismiss);
    return () => document.removeEventListener('pointerdown', dismiss);
  }, [exportMenuOpen]);
  const [exporting, setExporting] = useState(false);
  const [revealedMnemonic, setRevealedMnemonic] = useState<string | null>(null);
  const [revealOpen, setRevealOpen] = useState(false);
  const [revealLoading, setRevealLoading] = useState(false);

  useEffect(() => {
    setWithdrawOpen(false);
  }, [wallet?.address]);

  // The background rounds read this node's log tail only while its page is shown.
  useEffect(() => {
    if (!hasNode) return;
    window.api.nodes.viewing(id).catch((err: unknown) => console.warn('node page: viewing not sent', id, err));
    return () => {
      window.api.nodes.viewing(null).catch((err: unknown) => console.warn('node page: viewing not cleared', id, err));
    };
  }, [id, hasNode]);

  useEffect(() => {
    if (!hasNode) return;
    // After this the background rounds push the status (Settings → Background refresh).
    void refreshStatus(id).catch((err: unknown) => console.warn('node page: status not read', id, err));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, hasNode, node?.removalStage]);

  // The samples are read only while their chart is on screen.
  const peersShown = (section === 'Overview' && historyView === 'peers')
    || (section === 'Usage' && showSessionHistory && (!reports?.usage?.tab || ['Overview', 'Sessions'].includes(reports.usage.tab)));
  useEffect(() => {
    setHistory(null);
    setHistoryFailed(false);
  }, [id, range]);

  useEffect(() => {
    if (!hasNode || !peersShown) return;
    let mounted = true;
    let request = 0;
    const load = () => {
      const current = ++request;
      return window.api.nodes.history(id, range)
      .then((h) => {
        if (mounted && current === request) {
          setHistory(h);
          setHistoryFailed(false);
        }
      })
      .catch(() => {
        if (mounted && current === request) setHistoryFailed(true);
      });
    };
    const unsubscribe = window.api.nodes.onLiveStatus(update => {
      if (update.nodeId === id && update.wallet === useApp.getState().wallet?.address) void load();
    });
    void load();
    return () => {
      mounted = false;
      unsubscribe();
    };
  }, [id, range, historyRetry, hasNode, peersShown]);

  const chartWindowMs = useMemo(
    () =>
      range === '1h'
        ? 60 * 60 * 1000
        : range === '24h'
          ? 24 * 60 * 60 * 1000
          : 7 * 24 * 60 * 60 * 1000,
    [range],
  );
  const chartSamples = useMemo(() => (history ?? []).map(({ ts, peers }) => ({ ts, peers })), [history]);
  // Earliest meaningful x-axis value.
  // The earliest known moment of the node (startedAt / createdAt / first sample), so a young node
  // doesn't render against a mostly-empty axis. "24h" is the last 24 hours, as on the data chart.
  const chartMinStartMs = useMemo(() => {
    const candidates: number[] = [];
    if (node?.startedAt) candidates.push(Date.parse(node.startedAt));
    if (node?.createdAt) candidates.push(Date.parse(node.createdAt));
    if (history?.length) candidates.push(history[0].ts);
    const valid = candidates.filter((n) => Number.isFinite(n));
    if (valid.length === 0) return undefined;
    return Math.min(...valid);
  }, [node?.startedAt, node?.createdAt, history]);

  const parsedLogs = useMemo(() => {
    // A rolling tail shifts indices on refresh. Keep disclosures attached to their entries.
    const occurrences = new Map<string, number>();
    return (status?.logTail ?? []).slice(-300).map((raw) => {
      const occurrence = occurrences.get(raw) ?? 0;
      occurrences.set(raw, occurrence + 1);
      return { key: `${occurrence}:${raw}`, line: parseLogLine(raw) };
    }).reverse();
  }, [status?.logTail]);
  const logPager = usePager(parsedLogs.length, 'nodeDetails.logs.pageSize');
  const logStatus = !status ? 'loading' : status.serverDown || status.sshDisconnected || status.dockerUnavailable ? 'unavailable' : undefined;
  const logPageScrollable = logPager.rowEnd - logPager.rowStart > PAGE_SIZES[0];
  const logScrollRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const el = logScrollRef.current;
    if (el) el.scrollTop = 0;
  }, [logPager.page, logPager.pageSize, logsOpen, section, setting]);

  // Anchor uptime to wall-clock so it ticks every second locally instead of
  // jumping at poll boundaries. Hooks must run on every render path — keep
  // them above the `!node` early return.
  //
  // The anchor is `Date.now() - status.uptimeMs` from the *first* sample
  // we see. We deliberately do NOT re-anchor on every status push: doing
  // that causes a visible 1–2s stutter every poll when server-reported
  // uptime drifts from local wall-clock by network/poll jitter. We only
  // resync when divergence exceeds 5s (e.g. container restart, clock
  // skew, or coming back from sleep).
  const [uptimeSince, setUptimeSince] = useState<number | null>(null);
  const hasUptime = !!(status?.uptimeMs && status.uptimeMs > 0);
  useEffect(() => {
    const ms = status?.uptimeMs ?? 0;
    const incoming = Date.now() - ms;
    // Resync only on meaningful drift to avoid the visible stutter.
    setUptimeSince(since => (ms <= 0 ? null : since !== null && Math.abs(since - incoming) <= 5_000 ? since : incoming));
  }, [status?.uptimeMs]);

  // One action at a time, from the click itself: the Docker check below takes a moment, and a
  // second click in that moment would otherwise run the action twice.
  const acting = useRef(false);
  // Counts the openings of the recovery phrase window: an answer that arrives for a window
  // already closed is dropped, so the phrase never appears without a new Reveal.
  const revealRound = useRef(0);

  if (!wallet?.address) {
    return (
      <div className="node-detail-page flex flex-col gap-3">
        {toolbar && createPortal(
          <div className="workspace-toolbar no-drag">
            <button type="button" className="btn btn-ghost btn-sm" title={backLabel} aria-label={backLabel} onClick={backFromNode}>
              <MIcon name="arrow_back" size={16} /><span>{backLabel}</span>
            </button>
          </div>, toolbar)}
        <header className="workspace-head" data-layout={headerLayout}>
          <div className="workspace-identity">
            <div className="workspace-title"><h1>{t('Node')}</h1></div>
            <p className="workspace-meta">{t('No wallet yet')}</p>
          </div>
          <div className="workspace-header-tools">
            <div className="workspace-actions">
              <button type="button" className="btn btn-primary" onClick={() => navigate({ name: 'wallet-setup' })}>
                {t('Create or restore a wallet')}
              </button>
            </div>
          </div>
          <div className="workspace-header-nav">
            <WorkspaceTabs section={section} layout={headerLayout} onSelect={name => navigate({ name: 'node-details', id, section: name })} />
          </div>
        </header>
        {section === 'Settings' && <WorkspaceSettingsTabs setting={setting}
          onSelect={name => navigate({ name: 'node-details', id, section, setting: name })} />}
        <UnavailableNodeSection id={id} section={section} setting={setting} />
      </div>
    );
  }

  if (!node) {
    return (
      <div className="data-page">
        <div className="empty-state card data-panel data-state" role={nodesReadFailed ? 'alert' : 'status'}>
          <MIcon name="dns" size={40} style={{ color: 'var(--text-muted)' }} />
          <div className="empty-state-title">{nodesReadFailed ? t('The node list could not be read') : nodesRead ? t('Node not found') : t('Checking the node')}</div>
          {nodesRead && !nodesReadFailed && <div className="empty-state-body">{t('It may have been removed.')}</div>}
          <div className="flex flex-wrap justify-center gap-2">
            <button type="button" className="btn btn-secondary" onClick={backFromNode}>{backLabel}</button>
            {nodesReadFailed && <button type="button" className="btn btn-secondary" onClick={() => void refreshNodes()}>{t('Retry')}</button>}
          </div>
        </div>
      </div>
    );
  }

  const closeSession = async (sessionId: string) => {
    if (closingSession || !sessionsAvailable || node.removalStage) return;
    setClosingSession(sessionId);
    try {
      const result = await window.api.nodes.closeSession(id, sessionId);
      if (!result.ok) throw new Error(result.error || t('The node could not close the session.'));
      pushToast({ title: t('Session closed'), tone: 'success' });
      await refreshStatus(id);
    } catch (err) {
      pushToast({ title: t('Session update failed'), body: (err as Error).message, tone: 'error' });
    } finally {
      setClosingSession(null);
    }
  };

  // Local-node lifecycle requires Docker; if the daemon is down the
  // dockerode call surfaces a cryptic ECONNREFUSED. Probe first and route
  // the user to Manage Docker so they get a recovery path instead.
  const ensureDockerForLocal = async (): Promise<boolean> => {
    if (node?.target !== 'local') return true;
    const report = await window.api.system.report().catch(() => null);
    if (!currentWallet()) return false;
    if (report?.dockerReachable) return true;
    pushToast({
      title: t('Docker is not running'),
      body:
        report?.dockerError?.slice(0, 140) ??
        t('Start Docker Desktop first. You can do that in Manage Docker.'),
      tone: 'error',
    });
    navigate({ name: 'manage-docker' });
    return false;
  };

  const onStart = async () => {
    if (acting.current) return;
    acting.current = true;
    setBusy('start');
    try {
      if (!(await ensureDockerForLocal())) return;
      await window.api.nodes.start(id);
      await refreshNodes();
      pushToast({ title: t('Starting {moniker}', { moniker: node.moniker }), tone: 'info' });
    } catch (e) {
      pushToast({ title: t('Start failed'), body: (e as Error).message, tone: 'error' });
    } finally {
      acting.current = false;
      setBusy('');
    }
  };
  // Both Refresh buttons turn while the node is read: they gave no sign of work (screen audit 2026-12-16).
  const readAgain = (force: boolean) => {
    setReading(true);
    void refreshStatus(id, force)
      .catch((err: unknown) => console.warn('node status not read', err))
      .finally(() => setReading(false));
  };
  const onRestart = async () => {
    if (acting.current) return;
    // Asked like Stop: a restart disconnects everyone using the node (screen audit 2026-12-16, it ran on one click).
    const ok = await confirm({
      title: t('Restart {moniker}?', { moniker: node.moniker }),
      body: [t('Users connected to this node are disconnected while it restarts.'), providerLeaseRestartNotice(status?.openLeases)]
        .filter(Boolean).join('\n\n'),
      tone: 'warning',
      confirmLabel: t('Restart node'),
    });
    if (!ok || acting.current) return;
    acting.current = true;
    setBusy('restart');
    try {
      if (!(await ensureDockerForLocal())) return;
      await window.api.nodes.restart(id);
      await refreshNodes();
      pushToast({ title: t('Restarted {moniker}', { moniker: node.moniker }), tone: 'success' });
    } catch (e) {
      pushToast({ title: t('Restart failed'), body: (e as Error).message, tone: 'error' });
    } finally {
      acting.current = false;
      setBusy('');
    }
  };
  const onStop = async () => {
    const ok = await confirm({
      title: t('Stop {moniker}?', { moniker: node.moniker }),
      body: t('The node stops serving users and earning until you start it again.'),
      tone: 'warning',
      confirmLabel: t('Stop node'),
    });
    if (!ok || !currentWallet()) return;
    if (!(await ensureDockerForLocal())) return;
    setBusy('stop');
    try {
      await window.api.nodes.stop(id);
      await refreshNodes();
      pushToast({ title: t('Stopped {moniker}', { moniker: node.moniker }), tone: 'info' });
    } catch (e) {
      pushToast({ title: t('Stop failed'), body: (e as Error).message, tone: 'error' });
    } finally {
      setBusy('');
    }
  };
  const onRemove = async () => {
    const ok = await confirm({
      title: t('Remove {moniker}?', { moniker: node.moniker }),
      body: t('The node is stopped and closed on chain. Its earnings return to your wallet, and the 1 tDVPN bond follows after 1 hour. You can follow each step here.'),
      tone: 'danger',
      confirmLabel: t('Remove node'),
    });
    if (!ok || !currentWallet()) return;
    setBusy('remove');
    try {
      await window.api.nodes.remove(id);
      pushToast({ title: t('Removing {moniker}', { moniker: node.moniker }), body: t('The bond returns in 1 hour.'), tone: 'info' });
    } catch (e) {
      pushToast({ title: t('Removal failed'), body: (e as Error).message, tone: 'error' });
    } finally {
      setBusy('');
    }
  };

  const openWithdraw = () => {
    if (!wallet?.address) {
      pushToast({
        title: t('No wallet yet'),
        body: t('Set up a wallet first to receive the tDVPN.'),
        tone: 'info',
      });
      return;
    }
    if (!hasWithdrawableAmount(withdrawableDVPN)) {
      pushToast({
        title: t('Nothing to withdraw'),
        tone: 'info',
      });
      return;
    }
    setWithdrawOpen(true);
  };

  const doExportLogs = async (format: NodeLogExportFormat) => {
    setExportMenuOpen(false);
    const lines = status?.logTail ?? [];
    if (lines.length === 0) {
      pushToast({ title: t('Nothing to export'), body: t('No log lines captured yet.'), tone: 'warn' });
      return;
    }
    setExporting(true);
    try {
      const res = await window.api.nodes.exportLogs({ nodeId: id, format, lines });
      if (res.ok) {
        pushToast({
          title: t('Logs exported'),
          body: res.path,
          tone: 'success',
        });
      } else if (res.cancelled) {
        // user dismissed the save dialog — stay quiet
      } else {
        pushToast({ title: t('Export failed'), body: res.error, tone: 'error' });
      }
    } catch (e) {
      pushToast({ title: t('Export failed'), body: (e as Error).message, tone: 'error' });
    } finally {
      setExporting(false);
    }
  };

  const doWithdraw = async (amount: number, to: string) => {
    setBusy('withdraw');
    try {
      const res = await window.api.nodes.withdraw({ nodeId: id, to, amountDVPN: amount });
      if (res.ok) {
        pushToast({
          title: t('Withdrew {claimedAmount} tDVPN from {claimed} node', { claimedAmount: tokenAmount.format(res.amountDVPN ?? amount), claimed: 1 }),
          body: t('tx {txHash}…', { txHash: res.txHash?.slice(0, 16) }),
          tone: 'success',
        });
        await refreshNodes();
        setWithdrawOpen(false);
      } else {
        pushToast({ title: t('Withdrawal failed'), body: res.error, tone: 'error' });
      }
    } catch (e) {
      pushToast({ title: t('Withdrawal failed'), body: (e as Error).message, tone: 'error' });
    } finally {
      setBusy('');
    }
  };

  // Revenue is held on chain until withdrawn; the node key itself usually holds 0 tDVPN.
  const withdrawableDVPN = node.balanceDVPN + (status?.revenueDVPN ?? 0);
  const nodeRevenueUnread = revenueUnread(node, liveStatuses);
  const cachedRevenue = status?.revenueDVPN !== undefined && status.revenueReadAt;
  const amountText = tokenAmount.format(withdrawableDVPN);
  const balanceText = !nodeRevenueUnread ? amountText : withdrawableDVPN > 0 ? atLeast(amountText) : '—';
  const displayBalance = cachedRevenue ? balanceText + ' *' : balanceText;
  const balanceDetail = cachedRevenue
    ? [t('Solana could not be read, last known value'), new Date(cachedRevenue).toLocaleString(intlLocale())].join(', ')
    : unreadRevenueText([node], liveStatuses) ?? t('{balanceDVPN} on the node key + {value} revenue on chain', {
        balanceDVPN: fmtFigure(node.balanceDVPN),
        value: fmtFigure(status?.revenueDVPN ?? 0),
      });
  // hasUptime too: when the start time is lost the anchor is cleared only after this draw.
  const uptime = !hasUptime || uptimeSince === null ? '—' : <Uptime since={uptimeSince} />;
  // Same words and colours as My Nodes and Overview (shared/node-health.ts).
  const health = nodeHealth(node, status);
  const healthLook = HEALTH_CHIP[health.tone];
  const listing = listingState(status);

  const general = section === 'Settings' && setting === 'General';
  const openSection = (next: NodeSection, nextSetting?: NodeSetting) => {
    if (section !== next || (nextSetting && setting !== nextSetting))
      navigate({ name: 'node-details', id, section: next, setting: nextSetting, reports });
  };
  const showRecovery = () => {
    revealRound.current += 1;
    setRevealedMnemonic(null);
    setRevealOpen(true);
  };
  const openReports = () =>
    navigate({ name: 'node-details', id, section: 'Activity', kinds: ['specs-reported', 'specs-publish-failed'], reports });
  const centered = headerLayout === 'centered';
  const sample = window.api.simulation?.active === true;
  const fixedIdentity = sample && centered;
  const statusLabel = t(health.label);
  const statusDetail = t(health.detail);
  const interruptedChange = node.changePending && !node.removalStage && !busy && status?.answers !== undefined && !status.configChange;
  const lastError = node.lastError ? lastErrorText(node.lastError) : null;
  const savedProtocols = node.serviceTypes?.length ? node.serviceTypes : [node.serviceType];
  const onChain = status?.chainProtocols;
  const protocolsDiffer = !node.removalStage && onChain && (onChain.length !== savedProtocols.length || savedProtocols.some((one) => !onChain.includes(one)));
  const protocolNote = protocolsDiffer ? t('On chain: {protocols}. The node applies its protocols at its next start.', { protocols: onChain.join(', ') || '—' }) : undefined;
  const notices: HeadNotice[] = [
    ...(lastError ? [{ tone: 'bad' as const, short: t('{what} failed: {lastError}', lastError),
      detail: node.lastError?.what === 'Status check'
        ? t('{what} failed at {value}: {lastError} The app keeps retrying.', lastError)
        : t('{what} failed at {value}: {lastError}', lastError) }] : []),
    ...(interruptedChange ? [{ tone: 'warn' as const, short: t('Restart the node to apply the last change.'),
      detail: t('The last change to this node was interrupted. It is saved on the server, but the node may not use it yet. Restart the node to apply it.') }] : []),
    ...(protocolNote ? [{ tone: 'warn' as const, short: protocolNote, detail: protocolNote }] : []),
    ...(health.state === 'server-down' ? [{ tone: 'calm' as const, short: t('Server unreachable. The node resumes automatically.'),
      detail: `${statusDetail} ${t('If you’re retiring the server, remove the node. Its 1 tDVPN bond returns about an hour after the node closes.')}` }] : []),
  ];
  const healthStatus = <span className="workspace-status"><span className={fixedIdentity ? 'workspace-health row-text' : 'workspace-health'}
    style={{ color: healthLook.dot }} title={fixedIdentity ? `${statusLabel}\n${statusDetail}` : statusDetail}
    tabIndex={fixedIdentity ? 0 : undefined}>
    {statusLabel}
  </span><StatusNotices notices={notices} /></span>;
  const headerLinks = (
    <div className="workspace-header-links" aria-hidden={general || undefined}>
      <button type="button" className="btn btn-ghost" onClick={openReports}>
        <MIcon name="history" size={15} />{t('View report history')}
      </button>
      <button type="button" className="btn btn-ghost" onClick={showRecovery}>
        <MIcon name="key" size={15} />{node.keySource ? t('Node key') : t('Recovery phrase')}
      </button>
    </div>
  );
  const nodeControls = (
    <div className="node-tools">
      {/* NM-C9 (b): during a removal these do nothing; a disabled blue Start still read as
                enabled next to the "Removing" pill, so they are hidden and the removal card leads. */}
      {!node.removalStage && (
        <>
          {health.state === 'closed' ? null : node.status === 'offline' ? (
            // Disabled while the chain check runs: the node may be closed, and then Start cannot work.
            <button className="btn btn-tint" onClick={onStart} disabled={!!busy || !!node.removalStage || health.state === 'checking'}>
              <MIcon name="play_arrow" size={14} />
              {busy === 'start' ? t('Starting') : t('Start')}
            </button>
          ) : (
            <button className="btn btn-tint" onClick={onRestart} disabled={!!busy || !!node.removalStage}>
              <MIcon name="restart_alt" size={14} />
              {busy === 'restart' ? t('Restarting') : t('Restart')}
            </button>
          )}
          <button
            className="btn btn-danger"
            onClick={onStop}
            disabled={!!busy || node.status === 'offline' || health.state === 'closed' || !!node.removalStage}
          >
            <MIcon name="stop" size={14} />
            {busy === 'stop' ? t('Stopping') : t('Stop')}
          </button>
          <button
            className="btn btn-danger"
            onClick={onRemove}
            disabled={!!busy || !!node.removalStage}
            title={
              node.removalStage
                ? t('Removal in progress. See the panel below.')
                : t('Stop and close the node, and return its bond and funds to your wallet')
            }
          >
            <MIcon name="delete" size={14} />
            {busy === 'remove' ? t('Removing') : t('Remove node')}
          </button>
        </>
      )}
    </div>
  );
  const pricing = <NodePricing node={node} status={status} unit={pricingUnit} onUnitChange={setPricingUnit}
    onEditPricing={() => setEditingPricing(true)} />;
  const reportRanges = (label: string) => (
    <Segmented label={label} value={reportRange} onChange={range => updateReports({ range })}
      options={periods.map(period => [period, period === 'all' ? t('All time') : period] as const)} />
  );
  const peerRangeButtons = (['1h', '24h', '7d'] as const).map(w => (
    <button key={w} aria-pressed={w === range} onClick={() => setRange(w)}>{w}</button>
  ));
  const peerRanges = <div className="node-history-range" role="group" aria-label={t('History range')}>{peerRangeButtons}</div>;
  const historyError = (
    <>
      <span>{t('Could not load session history. Check the connection.')}</span>
      <button className="er-link" onClick={() => setHistoryRetry(n => n + 1)}>{t('Retry')}</button>
    </>
  );
  const peerChart = (
    <>
      {historyFailed && chartSamples.length > 0 && <div className="er-stale" role="status">{historyError}</div>}
      <PeerHistoryChart
        samples={chartSamples}
        windowMs={chartWindowMs}
        minStartMs={chartMinStartMs}
        height={220}
        minScale={10}
        emptyLabel={historyFailed && !chartSamples.length ? historyError : history === null ? t('Loading') : undefined}
      />
    </>
  );
  const reportLink = (label: string, to: NodeSection) => <button type="button" className="er-link" onClick={() => openSection(to)}>{label} ›</button>;
  const usageControls = <>
    <Segmented label={t('Node history chart')} value={historyView} onChange={setHistoryView} options={[
      ['users', t('Users')], ['peers', t('Open sessions over time')], ['usage', t('Data served')],
    ]} />
    {historyView === 'peers'
      ? <Segmented label={t('History range')} value={range} onChange={setRange} options={[['1h', '1h'], ['24h', '24h'], ['7d', '7d']]} />
      : reportRanges(t('History range'))}
    {reportLink(t('View usage'), 'Usage')}
  </>;
  // Card and tab share one view, so a split chosen on one is the split of the other.
  const usageView: UsageQuery = { measure: 'data', split: 'payment', filter: { nodeId: [id] }, ...reports?.usage?.view, range: reportRange };
  const splitUsage = (split: UsageSplit) => updateReports({ usage: { ...reports?.usage,
    // Connected time has no direction.
    view: { ...usageView, split, measure: split === 'direction' ? 'data' : usageView.measure } } });
  const offer = (
    <div className="workspace-offer">
      <div className={node.removalStage ? 'workspace-offer-state' : 'card workspace-offer-state'} role="region" aria-label={t('Node status')}>
        <SolanaNodePanel key={node.simulationState} node={node} status={status} view="overview" />
      </div>
      {pricing}
    </div>
  );

  return (
    <div className="node-detail-page flex flex-col gap-3">
      {toolbar && createPortal(
        <div className="workspace-toolbar no-drag">
          <button type="button" className="btn btn-ghost btn-sm" title={backLabel} aria-label={backLabel} onClick={backFromNode}>
            <MIcon name="arrow_back" size={16} /><span>{backLabel}</span>
          </button>
        </div>, toolbar)}
      <header className="workspace-head" data-layout={headerLayout} data-general={general || undefined} data-sample={sample || undefined}>
        <ReededFlag code={node.country} />
        <div className="workspace-identity">
            <div className="workspace-title">
              <h1 className="node-name-label" dir="auto" title={node.moniker}>{node.moniker}</h1>
              {!centered && healthStatus}
            </div>
            <ul className="workspace-meta">
              <li>
                <CountryFlag code={node.country} />
                {node.country ? countryName(node.country.toUpperCase()) : node.countryName || node.region || '—'}
              </li>
              <li>
                <MIcon name={node.target === 'remote' ? 'dns' : 'desktop_windows'} size={15} />
                <span className="workspace-hosting" data-alternate={fixedIdentity ? (node.target === 'remote' ? t('Local Docker') : t('SSH server')) : undefined}>
                  <span>{node.target === 'remote' ? t('SSH server') : t('Local Docker')}</span>
                </span>
              </li>
              <li>
                <img src="./brand/solana-mark.svg" alt="" />
                Solana devnet
              </li>
            </ul>
            {centered && healthStatus}
        </div>
        <div className="workspace-header-tools">
          {centered && headerLinks}
          <div className="workspace-actions" role="group" aria-label={t('Node actions')}>
            <button
              className="btn btn-secondary workspace-icon-action"
              onClick={() => readAgain(true)}
              disabled={reading}
              aria-busy={reading || undefined}
              title={t('Refresh node')}
              aria-label={t('Refresh node')}
            >
              <MIcon name="refresh" size={17} className={reading ? 'ring-spin' : ''} />
            </button>
            {!node.removalStage && nodeControls}
          </div>
        </div>
        <div className="workspace-header-nav">
          <WorkspaceTabs section={section} layout={headerLayout} onSelect={openSection} />
          {!centered && headerLinks}
        </div>
      </header>
      {section === 'Overview' && (
        <>
          <div className="node-readings">
            <div className="node-reading">
              <div className="stat-label">{t('Ready to withdraw')}</div>
              <div className="node-withdraw-line">
                <div
                  className="stat-value node-withdraw-amount"
                  title={balanceDetail}
                  aria-description={balanceDetail}
                  tabIndex={nodeRevenueUnread || cachedRevenue ? 0 : undefined}
                >
                  <bdi className="row-text">{displayBalance}</bdi>
                  <span className="node-withdraw-unit">tDVPN</span>
                </div>
                <button
                  type="button"
                  className="btn btn-primary node-withdraw-button"
                  onClick={openWithdraw}
                  disabled={!!busy || !!node.removalStage || !hasWithdrawableAmount(withdrawableDVPN)}
                  aria-label={t('Withdraw')}
                  title={
                    !hasWithdrawableAmount(withdrawableDVPN)
                      ? t('Nothing to withdraw yet')
                      : t('Withdraw {withdrawableDVPN} tDVPN to your wallet', {
                          withdrawableDVPN: fmtFigure(withdrawableDVPN),
                        })
                  }
                >
                  <WithdrawIcon size={15} />
                </button>
              </div>
            </div>
            <div className="node-reading">
              <div className="stat-label">{t('Listing')}</div>
              <div
                className="stat-value"
                title={status?.configChange
                  ? t('{configChange}… the node is restarting', {
                      configChange: changeLabel(status.configChange),
                    })
                  : !status
                    ? t('Checking')
                    : listing === 'listed'
                      ? health.state === 'online'
                        ? t('Users can find it')
                        : t('Still listed until {value}', {
                            value: status.listingExpiresAt
                              ? new Date(status.listingExpiresAt).toLocaleString(intlLocale(), {
                                  dateStyle: 'medium',
                                  timeStyle: 'short',
                                })
                              : t('its listing ends'),
                          })
                      : status.chainStatus === 'delisted'
                        ? t('Delisted on chain')
                        : status.chainStatus === 'not-found'
                          ? t('Node account closed')
                          : !node.registeredOnChain
                            ? t('Not registered on chain yet')
                            : listing === 'not-listed'
                              ? t('Its 24 h listing ended. A running node renews it.')
                              : t('Could not be read just now')}
                style={{ color: listing === 'listed' ? 'var(--green)' : 'var(--text-dim)' }}
              >
                {listing === 'listed' ? t('Listed') : listing === 'not-listed' ? t('Not listed') : '—'}
              </div>
            </div>
            <div className="node-reading">
              <div className="stat-label">{t('Active sessions')}</div>
              <div className="stat-value" title={sessionsAvailable
                  ? [
                      connected && (usersText(connected.users, connected.unnamed) === '1' ? t('{count} user', { count: 1 }) : t('{count} users', { count: usersText(connected.users, connected.unnamed) })),
                      fmtBytes(status.bytesIn + status.bytesOut),
                    ]
                      .filter(Boolean)
                      .join(', ')
                  : status?.answers && status.sshDisconnected
                    ? t('Log in to the server to see them')
                    : t(health.label)}>
                {sessionsAvailable ? status.sessions : '—'}
              </div>
            </div>
            <div className="node-reading">
              <div className="stat-label">{t('Uptime')}</div>
              <div className="stat-value">{health.state === 'online' ? uptime : '—'}</div>
            </div>
          </div>
          {offer}
          <div className="report-pair">
            <NodeEarnings nodeId={id} range={reportRange} split={reports?.earnings?.split ?? 'payment'}
              onSplit={split => updateReports({ earnings: { ...reports?.earnings, split } })}
              toolbar={<>{reportRanges(t('Earnings range'))}{reportLink(t('View earnings'), 'Earnings')}</>} />
            {historyView === 'peers'
              ? <ReportCard title={t('Open sessions over time')} toolbar={usageControls}>{peerChart}</ReportCard>
              : <NodeUsage nodeId={id} moniker={node.moniker} range={reportRange} split={usageView.split} onSplit={splitUsage}
                show={historyView === 'users' ? 'users' : 'data'} toolbar={usageControls} />}
          </div>
        </>
      )}
      {section === 'Earnings' && (
        <Earnings report={{ ...reports?.earnings, name: 'earnings', nodeId: id, moniker: node.moniker, range: reportRange }}
          onReportChange={({ range, tab, historyView, subscriptionTable, split }) => updateReports({ range, earnings: { tab, historyView, subscriptionTable, split } })} />
      )}
      {section === 'Usage' && (
        <Usage report={{ ...reports?.usage, name: 'usage', nodeId: id, moniker: node.moniker,
          view: usageView }}
          onReportChange={({ view, tab, historyView }) => updateReports({ range: view?.range, usage: { view, tab, historyView } })} />
      )}
      {section === 'Usage' && (!reports?.usage?.tab || ['Overview', 'Sessions'].includes(reports.usage.tab)) && (
        <>
          <section className="card node-monitor-chart">
            <div className="card-header">
              <button className="er-link" aria-expanded={showSessionHistory} onClick={() => setShowSessionHistory(open => !open)}>{t('Open sessions over time')}</button>
              {showSessionHistory && peerRanges}
            </div>
            {showSessionHistory && <div className="card-body">{peerChart}</div>}
          </section>
          <section className="card node-records data-panel">
            <header className="card-header">
              <div className="node-record-switch" role="group" aria-label={t('Node records')}>
                <button aria-pressed={records === 'sessions'} onClick={() => setRecords('sessions')}>
                  {t('Open sessions')} {sessionsAvailable && <span>{sessions.length}</span>}
                </button>
                <button aria-pressed={records === 'leases'} onClick={() => setRecords('leases')}>
                  {t('Leases')}{' '}
                  {sessionsAvailable && status.uncollectedDVPN !== undefined && <span>{leases.length}</span>}
                </button>
              </div>
              {records === 'sessions' && sessionsAvailable && (
                <span className="node-record-total">
                  {rich(
                    'Data in open sessions <0>{value}</0>',
                    { value: fmtBytes(status.bytesIn + status.bytesOut) },
                    [<strong />],
                  )}
                </span>
              )}
              {records === 'leases' && leases.length > 0 && remainingEscrow != null && (
                <span className="node-record-total">
                  {rich(
                    'Remaining escrow <0>{remainingEscrow} tDVPN</0>',
                    { remainingEscrow: tokenAmount.format(remainingEscrow) },
                    [<strong />],
                  )}
                </span>
              )}
            </header>
            <DataViewport className="node-record-list" empty={pager.total === 0} fullPage={pager.fullPage} key={`${records}-${pager.page}-${pager.pageSize}`}>
              {records === 'sessions' ? (
                <>
                  <table aria-label={t('Open sessions')}>
                    <thead>
                      <tr>
                        <th>{t('Session')}</th>
                        <th title={t('Wallet of the user')}>{t('User')}</th>
                        <th title={t('Address of the payment account, or of the user on older nodes')}>
                          {t('Account')}
                        </th>
                        <th title={t('Bytes sent by the node')}>{t('Downloaded')}</th>
                        <th title={t('Bytes received by the node')}>{t('Uploaded')}</th>
                        <th title={t('Time since the session opened')}>{t('Age')}</th>
                        <th title={t('Time counted in the daemon’s usage record')}>{t('Metered')}</th>
                        <th>{t('Status')}</th>
                        <th aria-label={t('Actions')} />
                      </tr>
                    </thead>
                    <tbody>
                      {sessionsAvailable && sessions.slice(pager.rowStart, pager.rowEnd).map((session) => (
                        <tr key={session.id}>
                          <td>
                            <details>
                              <summary>{shortAddr(session.id, 10, 6)}</summary>
                              <dl>
                                <dt>{t('Session')}</dt><dd>{session.id}</dd>
                                <dt>{t('Protocol')}</dt><dd>{session.protocol ?? t('Unreported')}</dd>
                                {session.peerId && <><dt>{t('Peer ID')}</dt><dd>{session.peerId}</dd></>}
                                {session.subscriber && <><dt>{t('Subscriber')}</dt><dd>{session.subscriber}</dd></>}
                                {session.position && <><dt>{t('Account')}</dt><dd>{session.position}</dd></>}
                              </dl>
                            </details>
                          </td>
                          <td title={session.user ?? t('The node did not report the user of this session.')}>
                            {session.user ? shortAddr(session.user, 5, 4) : '—'}
                          </td>
                          <td title={session.position || session.subscriber}>
                            {session.position ? shortAddr(session.position, 5, 4) : session.subscriberShort}
                          </td>
                          <td>{fmtBytes(session.bytesOut)}</td>
                          <td>{fmtBytes(session.bytesIn)}</td>
                          <td>{formatDuration(session.durationSeconds * 1000)}</td>
                          <td>
                            {session.meteredSeconds === undefined ? '—' : formatDuration(session.meteredSeconds * 1000)}
                          </td>
                          <td>
                            <span className="node-record-state" data-state={session.status?.toLowerCase()}>
                              {session.status ?? '—'}
                            </span>
                          </td>
                          <td>
                            <button
                              className="btn btn-secondary btn-sm"
                              title={t('Close this session')}
                              disabled={!!closingSession || !!node.removalStage}
                              onClick={() => void closeSession(session.id)}
                            >
                              {closingSession === session.id ? t('Closing') : t('Close')}
                            </button>
                          </td>
                        </tr>
                      ))}
                      {(!sessionsAvailable || !sessions.length) && (
                        <EmptyRecordRow loginRequired={status?.sshDisconnected}>
                          {!status
                            ? t('Checking the node')
                            : status.sshDisconnected
                              ? t('Log in to the server to see sessions.')
                              : status.sessionsUnread
                                ? t('The sessions could not be read.')
                                : !sessionsAvailable
                                  ? t(health.detail)
                                  : t('No open sessions.')}
                        </EmptyRecordRow>
                      )}
                    </tbody>
                  </table>
                </>
              ) : (
                <>
                  <table className="node-lease-table" aria-label={t('Leases')}>
                    <thead>
                      <tr>
                        <th>{t('Lease')}</th>
                        <th>{t('Owner / provider')}</th>
                        <th>{t('Mode')}</th>
                        <th>
                          {t('Escrowed')} <small>tDVPN</small>
                        </th>
                        <th>
                          {t('Redeemed')} <small>tDVPN</small>
                        </th>
                        <th>
                          {t('Remaining')} <small>tDVPN</small>
                        </th>
                        <th className="lease-opened">{t('Opened')}</th>
                        <th>{t('Age')}</th>
                        <th>{t('Status')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {status && leases.slice(pager.rowStart, pager.rowEnd).map((lease) => {
                        const account = lease.owner || lease.provider;
                        const accountTitle = [
                          lease.owner && t('Owner: {owner}', { owner: lease.owner }),
                          lease.provider && t('Provider: {provider}', { provider: lease.provider }),
                        ]
                          .filter(Boolean)
                          .join('\n');
                        const opened = lease.openedAtMs ? leaseDate.format(lease.openedAtMs) : '—';
                        return (
                          <tr key={lease.id}>
                            <td title={lease.id}>{shortAddr(lease.id, 8, 6)}</td>
                            <td title={accountTitle}>{shortAddr(account, 6, 4)}</td>
                            <td>{lease.paymentMode ?? '—'}</td>
                            <td>{lease.escrowDVPN == null ? '—' : tokenAmount.format(lease.escrowDVPN)}</td>
                            <td>{lease.redeemedDVPN == null ? '—' : tokenAmount.format(lease.redeemedDVPN)}</td>
                            <td className="lease-balance">{price.format(lease.price)}</td>
                            <td className="lease-opened">{opened}</td>
                            <td title={opened}>{timeUnit(lease.durationDays, 'day')}</td>
                            <td>
                              <span className="node-record-state" data-state={lease.status?.toLowerCase()}>
                                {lease.status ?? '—'}
                              </span>
                            </td>
                          </tr>
                        );
                      })}
                      {(!status || !leases.length) && (
                        <EmptyRecordRow loginRequired={status?.sshDisconnected}>
                          {!status
                            ? t('Checking the node')
                            : status.sshDisconnected
                              ? t('Log in to the server to see leases.')
                              : !sessionsAvailable && !status.sessionsUnread
                                ? t(health.detail)
                                : status.sessionsUnread || status.uncollectedDVPN === undefined
                                  ? t('The leases could not be read.')
                                  : t('No leases. Providers can lease the node at its hourly lease price.')}
                        </EmptyRecordRow>
                      )}
                    </tbody>
                  </table>
                </>
              )}
            </DataViewport>
            <TablePager pager={pager} status={pager.total ? undefined : !status ? 'loading' : recordsUnavailable ? 'unavailable' : undefined} />
          </section>
        </>
      )}
      {section === 'Network' && <NodeNetworkPanel node={node} />}
      {section === 'Activity' && <Activity key={kinds?.join() ?? 'all'} scopeId={id} kinds={kinds} />}
      {section === 'Wallet' && (
        <Wallet
          scope={{
            id,
            available: withdrawableDVPN,
            balanceText: displayBalance,
            balanceDetail,
            locked: !!busy || !!node.removalStage,
            onWithdraw: openWithdraw,
          }}
        />
      )}
      {section === 'Settings' && (
        <>
          <WorkspaceSettingsTabs setting={setting} onSelect={name => openSection('Settings', name)} />
          {setting === 'Protocols' && offer}
          {general && (
            <div className="workspace-general" data-removing={node.removalStage ? true : undefined}>
              {node.removalStage && <SolanaNodePanel key={node.simulationState} node={node} status={status} view="general" />}
              <GeneralSettings
                node={node}
                status={status}
                onReportHistory={openReports}
                onReveal={() => {
                  showRecovery();
                }}
                onCopy={async (label, value) => {
                  // A copy can be refused (window not focused); it was an unhandled error with no word (screen audit 2026-12-16).
                  try {
                    await navigator.clipboard.writeText(value);
                    pushToast({ title: t('{label} copied', { label: t(label) }), tone: 'success' });
                  } catch (e) {
                    console.warn('[node settings] copy failed', e);
                    pushToast({ title: t('Could not copy {label}', { label: t(label) }), body: t('Select the text to copy it manually.'), tone: 'error' });
                  }
                }}
              />
              {!node.removalStage && <div className="workspace-listing">
                <SolanaNodePanel node={node} status={status} view="general" />
              </div>}
              {pricing}
              {!node.removalStage && (
                <section className="card workspace-controls">
                  <header>
                    <h2>{t('Runtime')}</h2>
                    <span className={`chip ${healthLook.chip}`} title={t(health.detail)}>{t(health.label)}</span>
                  </header>
                  <dl className="workspace-runtime">
                    {node.imageTag && <div><dt>{t('Node image')}</dt><dd><bdi>{node.imageTag}</bdi></dd></div>}
                    <div><dt>{t('Uptime')}</dt><dd>{health.state === 'online' ? uptime : '—'}</dd></div>
                  </dl>
                </section>
              )}
              <section className="card workspace-logs">
                <header>
                  <h2>
                    <button type="button" aria-expanded={logsOpen} aria-controls="node-log-output" onClick={() => {
                      setLogsOpen(!logsOpen);
                      setExportMenuOpen(false);
                    }}>
                      <MIcon name={logsOpen ? 'expand_more' : 'chevron_right'} size={16} />
                      {t('Container logs')} <span className="node-log-count">{logCount.format(logPager.total)}</span>
                    </button>
                  </h2>
                  {logsOpen && <div className="node-log-tools" ref={logToolsRef} onBlur={event => {
                    if (!event.currentTarget.contains(event.relatedTarget)) setExportMenuOpen(false);
                  }} onKeyDown={event => {
                    if (event.key === 'Escape' && exportMenuOpen) {
                      setExportMenuOpen(false);
                      event.currentTarget.querySelector<HTMLButtonElement>('[aria-expanded]')?.focus();
                    }
                  }}>
                    <div className="node-log-export">
                      <button
                        className="btn btn-ghost btn-sm"
                        onClick={() => setExportMenuOpen((v) => !v)}
                        aria-expanded={exportMenuOpen}
                        disabled={exporting || parsedLogs.length === 0}
                        title={parsedLogs.length === 0 ? t('No log lines yet') : t('Export container logs')}
                      >
                        <MIcon name="download" size={12} />
                        {exporting ? t('Exporting') : t('Export')}
                        <MIcon name="arrow_drop_down" size={12} />
                      </button>
                      {exportMenuOpen && (
                        <div className="card-elev node-log-export-menu" role="group" aria-label={t('Export container logs')}>
                          <ExportMenuItem
                            icon="description"
                            format="txt"
                            title={t('Plain text (.txt)')}
                            subtitle={t('Plain text, one line per row')}
                            onClick={() => void doExportLogs('txt')}
                          />
                          <ExportMenuItem
                            icon="article"
                            format="log"
                            title={t('Log file (.log)')}
                            subtitle={t('Same as .txt, for log viewers')}
                            onClick={() => void doExportLogs('log')}
                          />
                          <ExportMenuItem
                            icon="data_object"
                            format="json"
                            title={t('Structured JSON (.json)')}
                            subtitle={t('Parsed timestamp, level, message, fields')}
                            onClick={() => void doExportLogs('json')}
                          />
                        </div>
                      )}
                    </div>
                    <button
                      className="btn btn-ghost btn-sm node-log-refresh"
                      onClick={() => readAgain(false)}
                      disabled={reading}
                      aria-busy={reading || undefined}
                      title={t('Refresh')}
                      aria-label={t('Refresh')}
                    >
                      <MIcon name="refresh" size={15} className={reading ? 'ring-spin' : ''} />
                    </button>
                  </div>}
                </header>
                <div id="node-log-output" hidden={!logsOpen}>
                  {logsOpen && <>
                    <div
                      ref={logScrollRef}
                      className="node-log-list"
                      data-scrollable={logPageScrollable || undefined}
                      tabIndex={logPageScrollable ? 0 : undefined}
                      role="region"
                      aria-label={t('Container logs')}
                      dir="ltr"
                    >
                      {parsedLogs.length > 0 ? (
                        <>
                          <div className="node-log-columns">
                            <span>{t('Time')}</span>
                            <span>{t('Level')}</span>
                            <span>{t('Message')}</span>
                          </div>
                          {parsedLogs.slice(logPager.rowStart, logPager.rowEnd).map(({ key, line }) => <LogRow key={key} line={line} />)}
                        </>
                      ) : (
                        <p className="node-log-empty" role="status">{logStatus === 'loading' ? t('Loading') : logStatus === 'unavailable' ? t('Not available') : t('No log output yet.')}</p>
                      )}
                    </div>
                    <TablePager pager={logPager} status={logPager.total ? undefined : logStatus} />
                  </>}
                </div>
              </section>
            </div>
          )}
        </>
      )}

      {withdrawOpen && wallet?.address && (
        <WithdrawEditor
          nodeBalance={Math.round((node.balanceDVPN + (status?.revenueDVPN ?? 0)) * 1e6) / 1e6}
          revenueOnChain={status?.revenueDVPN === undefined ? nodeRevenueUnread : status.revenueDVPN > 0}
          defaultTo={wallet.address}
          pending={busy === 'withdraw'}
          onCancel={() => setWithdrawOpen(false)}
          onSubmit={(amount, to) => doWithdraw(amount, to)}
        />
      )}

      {editingPricing && (
        <PricingEditor
          initialGiga={node.gigabytePriceDVPN}
          initialHour={node.hourlyPriceDVPN}
          initialLease={node.leaseHourlyPriceDVPN ?? node.hourlyPriceDVPN}
          leaseNotice={providerLeaseRestartNotice(status?.openLeases)}
          unit={pricingUnit}
          onUnitChange={setPricingUnit}
          onCancel={() => setEditingPricing(false)}
          onSubmit={async (giga, hour, lease) => {
            setBusy('pricing');
            try {
              const res = await window.api.nodes.updatePricing({
                nodeId: id,
                gigabytePriceDVPN: giga,
                hourlyPriceDVPN: hour,
                leaseHourlyPriceDVPN: lease,
              });
              if (res.ok) {
                pushToast({ title: t('Pricing updated'), body: t('New prices are on chain.'), tone: 'success' });
                await refreshNodes();
                await refreshStatus(id);
                setEditingPricing(false);
              } else {
                pushToast({ title: t('Pricing update failed'), body: res.error, tone: 'error' });
              }
            } catch (e) {
              pushToast({ title: t('Pricing update failed'), body: (e as Error).message, tone: 'error' });
            } finally {
              setBusy('');
            }
          }}
        />
      )}

      {revealOpen && node.keySource && <WalletKeyModal node={node} onClose={() => setRevealOpen(false)} />}

      {revealOpen && !node.keySource && (
        <RevealMnemonicModal
          loading={revealLoading}
          mnemonic={revealedMnemonic}
          onClose={() => {
            revealRound.current += 1;
            setRevealOpen(false);
            setRevealedMnemonic(null);
          }}
          onReveal={async () => {
            const round = revealRound.current;
            setRevealLoading(true);
            try {
              const res = await window.api.nodes.revealMnemonic(id);
              if (round !== revealRound.current) return;
              if (res.ok) {
                setRevealedMnemonic(res.mnemonic);
              } else {
                pushToast({ title: t('Could not show the recovery phrase'), body: res.error, tone: 'error' });
                setRevealOpen(false);
              }
            } catch (e) {
              if (round !== revealRound.current) return;
              pushToast({ title: t('Could not show the recovery phrase'), body: (e as Error).message, tone: 'error' });
              setRevealOpen(false);
            } finally {
              setRevealLoading(false);
            }
          }}
          onCopy={async () => {
            if (!revealedMnemonic) return;
            await copySecret(revealedMnemonic);
            pushToast({ title: t('Recovery phrase copied'), tone: 'success' });
          }}
        />
      )}
    </div>
  );
}

function WalletKeyModal({ node, onClose }: { node: DeployedNode; onClose: () => void }) {
  const { pushToast, wallet } = useApp();
  const source = node.keySource!;
  const own = wallet?.address === source.wallet;
  const save = async () => {
    const res = await window.api.nodes.exportKeyFile(node.id).catch((e: unknown) => ({ ok: false as const, cancelled: false, error: (e as Error).message }));
    if (res.ok) pushToast({ title: t('Key file saved'), body: res.path, tone: 'success' });
    else if (!res.cancelled) pushToast({ title: t('Could not save the key file'), body: res.error, tone: 'error' });
  };
  return (
    <ModalLayer label={t('Node key')} onClose={onClose} closeOnBackdrop>
      <div className="confirm" data-tone="info" data-wide="" onClick={(e) => e.stopPropagation()}>
        <header className="confirm-head">
          <h2 className="confirm-title">{t('Recovered by your wallet phrase')}</h2>
        </header>
        <div className="confirm-body">
          <p className="confirm-lead">{own
            ? t('This node has no words of its own. Enter your wallet phrase on any computer and the node comes back.')
            : t('This node has no words of its own. It comes back with the phrase of the wallet that made it, not the wallet you are signed in with.')}</p>
          <dl className="confirm-facts">
            <div><dt>{t('Wallet')}</dt><dd data-mono=""><bdi>{source.wallet}</bdi></dd></div>
            <div><dt>{t('Key number')}</dt><dd data-mono=""><bdi>{source.index}</bdi></dd></div>
          </dl>
          <p className="confirm-warn"><MIcon name="warning" size={18} /><span>{t('You can also save the key of this node alone as a file. Anyone with that file controls the node.')}</span></p>
        </div>
        <div className="confirm-actions">
          <button className="btn btn-secondary" onClick={() => void save()}><MIcon name="save" size={14} />{t('Save key file')}</button>
          <button className="btn btn-primary" onClick={onClose}>{t('Done')}</button>
        </div>
      </div>
    </ModalLayer>
  );
}

function RevealMnemonicModal({
  loading,
  mnemonic,
  onClose,
  onReveal,
  onCopy,
}: {
  loading: boolean;
  mnemonic: string | null;
  onClose: () => void;
  onReveal: () => void;
  onCopy: () => void;
}) {
  return (
    <ModalLayer label={t('Show recovery phrase')} onClose={onClose} closeOnBackdrop>
      <div className="confirm" data-tone="info" data-wide={mnemonic ? '' : undefined} onClick={(e) => e.stopPropagation()}>
        <header className="confirm-head">
          <h2 className="confirm-title">{t('Show recovery phrase')}</h2>
        </header>
        {!mnemonic ? (
          <>
            <div className="confirm-body">
              <p className="confirm-warn">
                <MIcon name="warning" size={18} />
                <span>{t('These 24 words control this node. Anyone with them can withdraw its earnings. Reveal them only on a screen you trust.')}</span>
              </p>
            </div>
            <div className="confirm-actions">
              <button className="btn btn-secondary" onClick={onClose}>{t('Cancel')}</button>
              <button className="btn btn-primary" onClick={onReveal} disabled={loading}>
                <MIcon name="visibility" size={16} />
                {loading ? t('Decrypting') : t('Reveal')}
              </button>
            </div>
          </>
        ) : (
          <>
            <div className="confirm-body">
              <ol className="confirm-words">
                {mnemonic.trim().split(/\s+/).map((word, i) => (
                  <li key={i}><span>{String(i + 1).padStart(2, '0')}</span><bdi className="row-text" title={word}>{word}</bdi></li>
                ))}
              </ol>
              <p className="confirm-lead">{t('The phrase stays encrypted on this device.')}</p>
            </div>
            <div className="confirm-actions">
              <button className="btn btn-secondary" onClick={onCopy}><MIcon name="content_copy" size={16} />{t('Copy')}</button>
              <button className="btn btn-primary" onClick={onClose}>{t('Done')}</button>
            </div>
          </>
        )}
      </div>
    </ModalLayer>
  );
}

function ExportMenuItem({
  icon,
  format,
  title,
  subtitle,
  onClick,
}: {
  icon: string;
  format: NodeLogExportFormat;
  title: string;
  subtitle: string;
  onClick: () => void;
}) {
  const descriptionId = useId();
  const suffix = `(.${format})`;
  const label = title.endsWith(suffix) ? title.slice(0, -suffix.length).trimEnd() : title;
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={title}
      aria-describedby={descriptionId}
      className="node-log-export-option"
    >
      <MIcon name={icon} size={16} />
      <span className="node-log-export-label">
        <span>{label}</span>
        <small id={descriptionId}>{subtitle}</small>
      </span>
      <bdi className="node-log-export-extension" dir="ltr">.{format}</bdi>
    </button>
  );
}

// ─── IdentityDisclosure primitives ───────────────────────────────────────
// Single canonical scale used inside the expanded "Node details" panel:
function ConnectionFact({ label, children }: { label: string; children: ReactNode }) {
  return <div><dt>{label}</dt><dd>{children}</dd></div>;
}

function KV({ label, value }: { label: string; value: ReactNode }) {
  return <div className="node-profile-fact"><span>{t(label)}</span><div>{value}</div></div>;
}

function hostAndPort(host: string, port: number) {
  if (port <= 0) return host;
  return `${host.includes(':') && !host.startsWith('[') ? `[${host}]` : host}:${port}`;
}

function CopyMono({ text, onClick, label, fullValue }: { text: string; onClick: () => void; label?: string; fullValue?: string }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="mono-inline tabular-nums text-[11.5px] inline-flex items-center gap-1 hover:underline"
      style={{ color: 'var(--accent)' }}
      aria-label={label ? `${t('Copy')}: ${label}` : undefined}
      title={fullValue ? `${t('Copy')}: ${fullValue}` : t('Copy')}
    >
      <MIcon name="content_copy" size={11} />
      <bdi>{text}</bdi>
    </button>
  );
}

function GeneralSettings({
  node,
  status,
  onReportHistory,
  onReveal,
  onCopy,
}: {
  node: DeployedNode;
  status: NodeLiveStatus | null;
  onReportHistory: () => void;
  onReveal: () => void;
  onCopy: (label: string, value: string) => void | Promise<void>;
}) {
  const operatorAddr = node.operatorAddress ?? '';
  const addressMidpoint = Math.ceil(operatorAddr.length / 2);
  const nodeAddr = status?.chainAddress || node.nodePda;
  const way = useNodeWay(node.remoteUrl);
  const region = node.region ?? '—';
  const host = node.host || (node.target === 'local' ? '127.0.0.1' : undefined);
  const configuredHost = node.remoteUrl || (node.target === 'remote' ? host : undefined);
  const configuredUri = configuredHost && node.port > 0 ? `https://${hostAndPort(configuredHost, node.port)}` : undefined;
  const publicUri = status?.chainUri || configuredUri;
  const endpointLabel = status?.chainUri ? t('On-chain URI') : t('Public URI');
  const protocols = node.serviceTypes?.length ? node.serviceTypes : node.serviceType ? [node.serviceType] : [];
  const countryLabel = node.country ? countryName(node.country.toUpperCase()) : (node.countryName ?? region);

  return (
    <>
      <section className="node-profile-section node-connection" aria-labelledby="node-connection-title">
        <header>
          <h3 id="node-connection-title">{t('Connection')}</h3>
        </header>
        <div className="node-connection-summary">
          <div className="node-endpoint">
            <span className="node-endpoint-label">{endpointLabel}</span>
            {publicUri ? (
              <button type="button" className="node-endpoint-copy" onClick={() => void onCopy(endpointLabel, publicUri)}
                aria-label={`${t('Copy')}: ${endpointLabel}`} title={t('Copy')}>
                <bdi>{publicUri}</bdi><MIcon name="content_copy" size={14} />
              </button>
            ) : <span className="node-endpoint-empty">{t('Not reported')}</span>}
            {node.target === 'local' && (way.way !== 'other' || publicUri !== configuredUri) && <small>{way.title}</small>}
          </div>
          <dl className="node-profile-location">
            <dt>{node.country || node.countryName ? t('Country') : t('Location')}</dt>
            <dd>
              {node.country && <CountryFlag code={node.country} />}
              <span>{countryLabel}</span>
            </dd>
          </dl>
        </div>
        <div className="node-connection-columns">
          <dl className="node-connection-facts">
            <ConnectionFact label={t('Hosting')}>{node.target === 'local' ? t('This computer') : t('Remote server')}</ConnectionFact>
            <ConnectionFact label={t('Node ports')}><bdi>{node.port > 0 ? rangeText([{ first: node.port, last: node.port + (node.portCount ?? 5) - 1 }]) : '—'}</bdi></ConnectionFact>
            {nodeAddr && <ConnectionFact label={t('Node address')}>
              <CopyMono label={t('Node address')} fullValue={nodeAddr} onClick={() => void onCopy(t('Node address'), nodeAddr)} text={shortAddr(nodeAddr, 8, 6)} />
            </ConnectionFact>}
          </dl>
          <dl className="node-connection-facts">
            <ConnectionFact label={t('Host')}><bdi>{host ? hostAndPort(host, node.port) : '—'}</bdi></ConnectionFact>
            <ConnectionFact label={t('Protocols')}>{protocols.length ? protocols.map(id => PROTOCOL_OPTIONS.find(option => option.id === id)?.label ?? id).join(', ') : t('Not reported')}</ConnectionFact>
            {node.tlsSha256 && <ConnectionFact label={`${t('TLS pin')} (SHA-256)`}>
              <CopyMono label={t('TLS fingerprint')} fullValue={node.tlsSha256} onClick={() => void onCopy(t('TLS fingerprint'), node.tlsSha256 ?? '')} text={shortAddr(node.tlsSha256, 8, 6)} />
            </ConnectionFact>}
          </dl>
        </div>
        <div className="node-connection-resolver"><span>{t('HNS resolver')}</span><HnsResolverControl node={node} status={status} /></div>
      </section>
      <SpecsReportingPanel node={node} onCopy={onCopy} onReportHistory={onReportHistory} />
      <section className="node-profile-operator" aria-labelledby="node-keys-heading">
        <header>
          <h3 id="node-keys-heading">{t('Keys & recovery')}</h3>
          <button type="button" className="btn btn-secondary btn-sm" onClick={onReveal}
            title={node.keySource ? t('Recovered by your wallet phrase') : t("Show this node's 24-word recovery phrase")}>
            <MIcon name="key" size={13} />
            {node.keySource ? t('Node key') : t('Recovery phrase')}
          </button>
        </header>
        <div className="node-key-identity">
          {operatorAddr && <div className="node-profile-qr" role="img" aria-label={t('Operator address')}><QRCode value={operatorAddr} size={88} /></div>}
          <div className="node-key-address">
            <span className="node-key-label">{t('Operator address')}</span>
            {operatorAddr ? (
              <bdi dir="ltr" className="node-key-value mono-inline">
                {operatorAddr.slice(0, addressMidpoint)}<wbr />{operatorAddr.slice(addressMidpoint)}
              </bdi>
            ) : <span className="node-key-pending">{t('Waiting for the node key')}</span>}
            {(operatorAddr || node.keySource) && (
              <div className="node-key-tools">
                {operatorAddr && <button type="button" onClick={() => void onCopy(t('Operator address'), operatorAddr)}
                  aria-label={t('Copy') + ': ' + t('Operator address')}
                  title={t('Copy') + ': ' + t('Operator address')}>
                  <MIcon name="content_copy" size={13} />{t('Copy')}
                </button>}
                {node.keySource && <small>{t('Key number')} <bdi>{node.keySource.index}</bdi></small>}
              </div>
            )}
          </div>
        </div>
      </section>
    </>
  );
}

function NodePricing({
  node,
  status,
  unit,
  onUnitChange,
  onEditPricing,
}: {
  node: DeployedNode;
  status: NodeLiveStatus | null;
  unit: PricingUnit;
  onUnitChange: (unit: PricingUnit) => void;
  onEditPricing: () => void;
}) {
  const leasePrice = node.leaseHourlyPriceDVPN ?? node.hourlyPriceDVPN;
  const rates = [
    { label: t('Data transfer'), value: node.gigabytePriceDVPN, basis: 'GB' },
    { label: t('Connection time'), value: node.hourlyPriceDVPN, basis: t('hour') },
    { label: t('Node lease'), value: leasePrice, basis: t('hour') },
  ];
  const chainPrices = status?.chainPrices;
  const pendingPrices = chainPrices &&
    (chainPrices.perGb !== node.gigabytePriceDVPN ||
      chainPrices.perHour !== node.hourlyPriceDVPN ||
      chainPrices.leasePerHour !== leasePrice) &&
    t('On chain: {perGb} / {perHour} / {leasePerHour} tDVPN. The node applies new prices at its next start.', {
      perGb: price.format(chainPrices.perGb),
      perHour: price.format(chainPrices.perHour),
      leasePerHour: price.format(chainPrices.leasePerHour),
    });
  return (
    <section className="card workspace-pricing" aria-label={t('Pricing')}>
      <header>
        <div className="workspace-pricing-title">
          <h3>{t('Pricing')}</h3>
          {pendingPrices && <InfoTip text={pendingPrices} align="left" trigger={id => (
            <button type="button" className="workspace-price-warning" aria-label={t('On chain')} aria-describedby={id}>
              <MIcon name="warning" size={16} />
            </button>
          )} />}
        </div>
        <div className="workspace-pricing-actions">
          <PricingCurrency unit={unit} onUnitChange={onUnitChange} showQuote={false} />
          {/* A closed account takes no new prices, and before the first chain read it may be closed (screen audit 2026-12-16). */}
          <button type="button" className="btn btn-secondary btn-sm" onClick={onEditPricing}
            disabled={status?.chainStatus === 'not-found' || (!status && !!node.registeredOnChain) || !!node.removalStage}
            title={status?.chainStatus === 'not-found' ? t('This node account is closed, so its prices cannot change.')
              : node.removalStage ? t('This node is being removed.')
              : !status && node.registeredOnChain ? t('Reading this node on Solana') : undefined}>
            <MIcon name="price_change" size={14} /> {t('Edit pricing')}
          </button>
        </div>
      </header>
      <dl className="workspace-rates">
        {rates.map(({ label, value, basis }) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>
              <bdi>{unit === 'USD' ? usdRate.format(Number(priceToUnit(String(value), unit))) : price.format(value)}</bdi>
              <small>{unit} / {basis}</small>
            </dd>
          </div>
        ))}
      </dl>
      <p className="workspace-pricing-quote">{t(PRICING_QUOTE)}</p>
    </section>
  );
}

function SpecsReportingPanel({
  onReportHistory,
  node,
  onCopy,
}: {
  onReportHistory: () => void;
  node: DeployedNode;
  onCopy: (label: string, value: string) => void | Promise<void>;
}) {
  const specs = node.specs;
  const txHash = node.specsTxHash;
  const pending = node.specsPublishPending === true;
  const publishedAt = typeof node.specsPublishedAt === 'number' ? new Date(node.specsPublishedAt) : null;
  const hasPublishedAt = publishedAt !== null && Number.isFinite(publishedAt.getTime());
  const explorerUrl = txHash ? `https://explorer.solana.com/tx/${txHash}?cluster=devnet` : null;
  const empty = !specs && !hasPublishedAt && !txHash && !pending;

  return (
    <section className="node-profile-section node-hardware-report" aria-labelledby="node-hardware-report-title">
      <header>
        <h3 id="node-hardware-report-title">{t('Hardware report')}</h3>
        <button type="button" className="btn btn-secondary btn-sm" onClick={onReportHistory}>{t('View report history')}</button>
      </header>
      {specs && (
        <>
          <ProcessorIdentity model={specs.cpu || t('Processor unknown')} />
          <CapacityTable capacity={{ hostCores: specs.c, dockerCores: specs.cr, hostMemoryMb: specs.r, dockerMemoryMb: specs.rr }} />
        </>
      )}
      {hasPublishedAt && (
        <KV
          label={t('Published')}
          value={
            <time dateTime={publishedAt.toISOString()} title={publishedAt.toLocaleString(intlLocale())}>
              {publishedAt.toLocaleString(intlLocale(), { dateStyle: 'medium', timeStyle: 'short' })}
            </time>
          }
        />
      )}
      {txHash ? (
        <KV
          label={t('Transaction')}
          value={
            <span className="node-hardware-tx">
              <CopyMono
                onClick={() => void onCopy(t('Specs tx hash'), txHash)}
                text={shortAddr(txHash, 8, 6)}
              />
              {explorerUrl && (
                <a
                  className="text-[11px] inline-flex items-center gap-0.5 hover:underline"
                  style={{ color: 'var(--accent)' }}
                  href={explorerUrl}
                  target="_blank"
                  rel="noreferrer"
                  title={t('View on Solana Explorer (devnet)')}
                >
                  {t('View')}
                  <MIcon name="open_in_new" size={11} />
                </a>
              )}
            </span>
          }
        />
      ) : null}
      {pending && (
        <div className="node-hardware-status">
          <strong>{t('Awaiting broadcast')}</strong> {t('Queued. Retries at the next app start.')}
        </div>
      )}
      {empty && (
        <div className="node-hardware-empty">
          <span className="node-hardware-empty-icon"><MIcon name="memory" size={22} /></span>
          <p>{t('No hardware report yet.')}</p>
        </div>
      )}
    </section>
  );
}

function WithdrawEditor({
  nodeBalance,
  revenueOnChain,
  defaultTo,
  pending,
  onCancel,
  onSubmit,
}: {
  nodeBalance: number;
  /** Revenue on chain goes to the node key first: one transaction more. */
  revenueOnChain: boolean;
  defaultTo: string;
  pending: boolean;
  onCancel: () => void;
  onSubmit: (amount: number, to: string) => void | Promise<void>;
}) {
  // Fees are paid in SOL by the node key, so the whole tDVPN amount is withdrawable.
  const maxWithdrawable = Math.max(0, Math.round(nodeBalance * 1e6) / 1e6);
  const suggested = maxWithdrawable;
  const [amount, setAmount] = useState(suggested.toFixed(6));
  const [to, setTo] = useState(defaultTo);

  const amountNum = Number(amount) || 0;
  const valid =
    hasWithdrawableAmount(amountNum) && Number(amountNum.toFixed(6)) === amountNum &&
    amountNum <= maxWithdrawable &&
    /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(to.trim());
  const leaving = Math.max(0, maxWithdrawable - amountNum);

  return (
    <ModalLayer label={t('Withdraw from node')} onClose={() => { if (!pending) onCancel(); }}>
      <div className="wl-withdraw-sheet">
        <header className="wl-dialog-head">
          <h2>{t('Withdraw from node')}</h2>
          <button className="btn btn-ghost btn-sm" disabled={pending} onClick={onCancel} aria-label={t('Cancel')} title={t('Cancel')}>
            <MIcon name="close" size={18} />
          </button>
        </header>
        <div className="wl-dialog-body wl-form">
          <p className="wl-withdraw-description">{t("Collects the node's earnings and sends them to the address below.")}</p>
          <div className="wl-amount-card">
            <div className="wl-field-head">
              <label htmlFor="wl-withdraw-amount"><img alt="" src="./brand/sentinel-shield-transparent.png" />{t('Amount (tDVPN)')}</label>
              <button type="button" onClick={() => setAmount(maxWithdrawable.toFixed(6))}>{t('Max')}</button>
            </div>
            <input id="wl-withdraw-amount" type="number" step="0.000001" min="0" max={maxWithdrawable}
              className="field-input" value={amount} onChange={(e) => setAmount(e.target.value)} />
            <small>{t('{balanceDVPN} tDVPN available', { balanceDVPN: tokenAmount.format(maxWithdrawable) })}</small>
          </div>
          <label><span>{t('Destination address')}</span>
            <input className="field-input input-mono" spellCheck={false} value={to} onChange={(e) => setTo(e.target.value)} />
          </label>
          <p className="wl-withdraw-description">
            {rich('Node will retain <0>{leaving} tDVPN</0> after the transaction.', { leaving: tokenAmount.format(leaving) }, [<strong />])}
          </p>
        </div>
        <footer className="wl-dialog-foot">
          <div className="wl-fee"><span>{t('Network fee')}</span>
            <strong><bdi dir="ltr">{fmtSol((revenueOnChain ? 2 : 1) * 5_000 / 1e9)}</bdi> SOL</strong>
          </div>
          <button className="btn btn-primary" disabled={!valid || pending} onClick={() => onSubmit(amountNum, to.trim())}>
            {pending ? t('Broadcasting') : t('Withdraw {amountNum} tDVPN', { amountNum: tokenAmount.format(amountNum) })}
          </button>
        </footer>
      </div>
    </ModalLayer>
  );
}

function PricingEditor({
  initialGiga,
  initialHour,
  initialLease,
  leaseNotice,
  unit,
  onUnitChange,
  onCancel,
  onSubmit,
}: {
  initialGiga: number;
  initialHour: number;
  initialLease: number;
  leaseNotice?: string;
  unit: PricingUnit;
  onUnitChange: (unit: PricingUnit) => void;
  onCancel: () => void;
  onSubmit: (giga: number, hour: number, lease: number) => void | Promise<void>;
}) {
  const [giga, setGiga] = useState(String(initialGiga));
  const [hour, setHour] = useState(String(initialHour));
  const [lease, setLease] = useState(String(initialLease));
  const [pending, setPending] = useState(false);
  // All three are sent together.
  const priceError = pricesError([giga, hour, lease], unit);
  return (
    <ModalLayer onClose={onCancel}>
      <div className="confirm" data-tone="info" data-wide="">
        <header className="confirm-head">
          <h2 className="confirm-title">{t('Update node pricing')}</h2>
        </header>
        <div className="confirm-body">
          <p className="confirm-lead">{t('Saves the prices and restarts the node, which then updates them on chain.')}</p>
          {leaseNotice && <p className="confirm-warn" role="note"><MIcon name="warning" size={18} /><span>{leaseNotice}</span></p>}

          <div className="confirm-form">
            <DeploymentPricing hideTitle disabled={pending} unit={unit} onUnitChange={onUnitChange} rates={[
              { label: t('Per GB'), value: giga, onChange: setGiga },
              { label: t('Per hour'), value: hour, onChange: setHour },
              { label: t('Lease per hour'), value: lease, onChange: setLease },
            ]} />
          </div>

          {priceError && <p className="confirm-error" role="alert">{priceError}</p>}
        </div>
          <div className="confirm-actions">
            <button className="btn btn-secondary" onClick={onCancel} disabled={pending}>
              {t('Cancel')}
            </button>
            <button
              className="btn btn-primary"
              disabled={!!priceError || pending}
              onClick={async () => {
                setPending(true);
                try {
                  await onSubmit(Number(giga), Number(hour), Number(lease));
                } finally {
                  setPending(false);
                }
              }}
            >
              {pending ? t('Updating (≈30 s)') : t('Update prices')}
            </button>
          </div>
      </div>
    </ModalLayer>
  );
}

function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  const s = Math.floor(ms / 1000);
  if (s < 60) return timeUnit(s, 'second');
  const m = Math.floor(s / 60);
  if (m < 60) return timeUnit(m, 'minute');
  const h = Math.floor(m / 60);
  if (h < 48) return `${timeUnit(h, 'hour')} ${timeUnit(m % 60, 'minute')}`;
  const d = Math.floor(h / 24);
  return `${timeUnit(d, 'day')} ${timeUnit(h % 24, 'hour')}`;
}

interface LogField {
  key: string;
  value: string;
}

interface ParsedLog {
  time: string;
  level: string;
  message: string;
  fields: LogField[];
}

const LEVEL_COLORS: Record<string, string> = {
  ERROR: 'var(--red)',
  FATAL: 'var(--red)',
  WARN: 'var(--yellow)',
  WARNING: 'var(--yellow)',
  INFO: 'var(--accent-bright)',
  DEBUG: 'var(--text-dim)',
  TRACE: 'var(--text-muted)',
};

// Matches ANSI CSI escapes like ESC[90m, ESC[0m, ESC[1m, etc. Also matches
// the stripped form (bare `[90m`) some log backends emit when the ESC byte
// was already consumed somewhere upstream.
// eslint-disable-next-line no-control-regex
const ANSI_RE = /\[[0-9;]*[A-Za-z]|\[[0-9]{1,3}(?:;[0-9]{1,3})*m/g;

function stripAnsi(s: string): string {
  return s.replace(ANSI_RE, '');
}

/** dvpnd logs one JSON object per line: {"level","time","message", ...fields}. */
function parseJsonLogLine(line: string): ParsedLog | null {
  if (!line.startsWith('{')) return null;
  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return null; // not JSON after all — fall back to the text parser
  }
  const t = typeof obj.time === 'string' ? new Date(obj.time) : null;
  const time =
    t && !Number.isNaN(t.getTime())
      ? `${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}:${String(t.getSeconds()).padStart(2, '0')}`
      : '';
  const level = normalizeLevel(String(obj.level ?? ''));
  const message = String(obj.message ?? obj.msg ?? '');
  const fields: LogField[] = Object.entries(obj)
    .filter(([k]) => !['level', 'time', 'message', 'msg'].includes(k))
    .map(([key, v]) => ({ key, value: typeof v === 'string' ? v : JSON.stringify(v) }));
  return { time, level, message, fields };
}

function parseLogLine(raw: string): ParsedLog {
  const line = stripAnsi(raw).replace(/\s+$/u, '');
  const json = parseJsonLogLine(line);
  if (json) return json;
  let time = '';
  let rest = line;
  const tsMatch = rest.match(
    /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)\s+(.*)$/u,
  );
  if (tsMatch) {
    const d = new Date(tsMatch[1]);
    if (!Number.isNaN(d.getTime())) {
      time = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
    }
    rest = tsMatch[2];
  }
  let level = '';
  const lvlMatch = rest.match(
    /^\[?(ERROR|ERR|WARN(?:ING)?|INFO|INF|DEBUG|DBG|TRACE|TRC|FATAL|FTL)\]?[:\s]\s*(.*)$/iu,
  );
  if (lvlMatch) {
    level = normalizeLevel(lvlMatch[1]);
    rest = lvlMatch[2];
  }
  const { message, fields } = splitKV(rest);
  return { time, level, message, fields };
}

function splitKV(rest: string): { message: string; fields: LogField[] } {
  // zerolog-style: `Message text key=value key2="quoted value" key3=[1,2]`
  //
  // Some console-format daemons drop whitespace between the message and the
  // first field, and between subsequent fields, so the input becomes
  // `Registering nodeprice=1000remote_addrs=[...]`.
  // To recover sane fields:
  //   1. Find every `<key>=` boundary, treating the *last* run of `[A-Za-z_]\w*`
  //      directly before `=` as the key. Any preceding alphanumerics belong
  //      to the previous value (or the message).
  //   2. Each field's value runs from the `=` up to the start of the next
  //      key (or end of string). Quoted strings and bracketed lists are
  //      consumed greedily so embedded `=` doesn't fool us.
  const fields: LogField[] = [];
  const boundaries: { keyStart: number; keyEnd: number; valStart: number }[] = [];
  // Match any `=` not inside quotes/brackets, then walk back for the key.
  const eqRe = /=/g;
  let inQuote = false;
  let bracketDepth = 0;
  for (let i = 0; i < rest.length; i++) {
    const ch = rest[i];
    if (inQuote) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === '"') inQuote = false;
      continue;
    }
    if (ch === '"') {
      inQuote = true;
      continue;
    }
    if (ch === '[') bracketDepth++;
    else if (ch === ']' && bracketDepth > 0) bracketDepth--;
    else if (ch === '=' && bracketDepth === 0) {
      // Walk back to find the key. Key chars: [A-Za-z_][A-Za-z0-9_.-]*
      let k = i - 1;
      while (k >= 0 && /[A-Za-z0-9_.-]/.test(rest[k]!)) k--;
      // Inside the key range, the *first* char must match [A-Za-z_].
      // If the run is purely digits/punctuation, skip — not a real key.
      const keyStart = k + 1;
      if (keyStart >= i) continue;
      if (!/[A-Za-z_]/.test(rest[keyStart]!)) {
        // Trim leading non-letters so e.g. "5key=" still extracts "key".
        let s = keyStart;
        while (s < i && !/[A-Za-z_]/.test(rest[s]!)) s++;
        if (s >= i) continue;
        boundaries.push({ keyStart: s, keyEnd: i, valStart: i + 1 });
      } else {
        boundaries.push({ keyStart, keyEnd: i, valStart: i + 1 });
      }
    }
  }
  eqRe.lastIndex = 0;

  if (boundaries.length === 0) {
    return { message: rest.trim(), fields };
  }

  for (let bi = 0; bi < boundaries.length; bi++) {
    const b = boundaries[bi]!;
    const next = boundaries[bi + 1];
    // Value ends right before the next key (which starts at next.keyStart).
    const valEnd = next ? next.keyStart : rest.length;
    let value = rest.slice(b.valStart, valEnd).trim();
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
      value = value.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    }
    // Strip trailing comma/semicolon left over from glued field separation.
    value = value.replace(/[,;]+$/u, '');
    const key = rest.slice(b.keyStart, b.keyEnd);
    fields.push({ key, value });
  }
  // Message = everything before the first key, with trailing punctuation
  // and connecting whitespace stripped.
  const message = rest.slice(0, boundaries[0]!.keyStart).replace(/[\s,;:]+$/u, '').trim();
  return { message, fields };
}

function normalizeLevel(lvl: string): string {
  const u = lvl.toUpperCase();
  if (u === 'ERR') return 'ERROR';
  if (u === 'INF') return 'INFO';
  if (u === 'WARNING') return 'WARN';
  if (u === 'DBG') return 'DEBUG';
  if (u === 'TRC') return 'TRACE';
  if (u === 'FTL') return 'FATAL';
  return u;
}

function LogRow({ line }: { line: ParsedLog }) {
  const color = LEVEL_COLORS[line.level] ?? 'var(--text-dim)';
  const field = (key: string) => line.fields.find((entry) => entry.key === key)?.value;
  const method = field('grpc.method');
  const code = field('grpc.code');
  const duration = field('grpc.time_ms');
  const message = t(line.message);
  const title = method || message || line.fields[0]?.key;
  const summary = (
    <>
      <span className="node-log-time font-mono">{line.time || '—'}</span>
      <span className="node-log-level" style={{ color }}>{line.level || '—'}</span>
      <span className="node-log-content">
        <span className="node-log-message row-text">{title}</span>
        {code && <span className="node-log-code row-text" data-ok={code === 'OK'}>{code}</span>}
        {duration && <span className="node-log-duration row-text">{duration} ms</span>}
      </span>
    </>
  );
  if (!line.fields.length) {
    return <div className="node-log-entry"><div className="node-log-summary">{summary}</div></div>;
  }
  return (
    <details
      className="node-log-entry"
      onToggle={(event) => {
        const entry = event.currentTarget;
        const list = entry.parentElement;
        if (!entry.open || !list) return;
        // Reveal the fields of the last row without moving the rest of the node page.
        const bounds = entry.getBoundingClientRect();
        const viewport = list.getBoundingClientRect();
        const shift = Math.min(bounds.top - viewport.top, bounds.bottom - viewport.bottom);
        if (shift > 0) list.scrollTop += shift;
      }}
    >
      <summary className="node-log-summary">
        {summary}
        <MIcon name="expand_more" size={15} />
      </summary>
      <div className="node-log-details">
        {message && <p>{message}</p>}
        <dl>
          {line.fields.map(({ key, value }, index) => (
            <div key={index}>
              <dt>{key}</dt>
              <dd className="font-mono">{value || '""'}</dd>
            </div>
          ))}
        </dl>
      </div>
    </details>
  );
}


/** 'A protocol switch' -> 'Switching protocol' for the status line while a change runs (T9 d). */
function changeLabel(change: string): string {
  const m: Record<string, string> = {
    ['A protocol switch']: t('Switching protocol'),
    ['A restart']: t('Restarting'),
    ['A price change']: t('Applying the new prices'),
    ['An HNS resolver switch']: t('Switching the HNS resolver'),
  };
  return m[change] ?? t('Applying a change');
}

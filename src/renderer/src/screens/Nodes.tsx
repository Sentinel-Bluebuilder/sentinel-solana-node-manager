import { DataViewport } from '../components/DataViewport';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { keepAnswer, keptAnswer, useKeptState } from '../lib/kept-answers';
import { PageHeader } from '../components/PageHeader';
import { ClaimButton } from '../components/ClaimButton';
import { MIcon } from '../components/MIcon';
import { CountryFlag } from '../components/CountryFlag';
import { InfoTip } from '../components/InfoTip';
import { TablePager, usePager } from '../components/TablePager';
import { useApp } from '../store/app';
import { canWithdraw, claimFrom, claimableNodes, unreadRevenueText, withdrawable as withdrawableOf, withdrawableText } from '../lib/claim';
import { removalLabel, removalStep } from '../lib/removal';
import { fmtDVPN, fmtDVPNExact, relativeTime, fmtFigure } from '../lib/format';
import { inUnit, unitFor } from '../lib/usage-view';
import { usersText } from '../lib/users';
import { usageBytes, type UsageSummary } from '../../../shared/usage';
import { Figure, Segmented } from './earnings-tabs/parts';
import { ReconnectServersModal } from '../components/ReconnectServersModal';
import { RecoverNodesHelp } from '../components/RecoverNodesHelp';
import { useOffServers } from '../lib/off-servers';
import { displayEndpoint, endpointKey, reconnectNodesByEndpoint, walletRecoveryTargets, type ReconnectNode, type WalletRecoveryTarget } from '../lib/wallet-recovery';
import { nodeHealth, serverAttention, type NodeHealth, type NodeHealthTone } from '../../../shared/node-health';
import type { DeployedNode, DiscoveredNodeView, NodeLiveStatus, RecoveryServerView, RemovalStage, VpnServiceType, NodeDeployTarget } from '../../../shared/types';
import { EARNINGS_RANGES, type EarningsRange } from '../../../shared/types';

import './nodes.css';
import './earnings.css';
import { dateFormat, intlLocale, msg, t, type Msg } from '../i18n';
import { countryName } from '../lib/country-name';

type TargetFilter = 'all' | NodeDeployTarget;
type ProtocolFilter = 'all' | VpnServiceType;

/** Official logo and full name per protocol (same files the deploy form uses). */
const PROTOCOLS: Record<VpnServiceType, { name: string; logo: string }> = {
  wireguard: { name: 'WireGuard', logo: './brand/protocols/wireguard.svg' },
  amneziawg: { name: 'AmneziaWG', logo: './brand/protocols/amneziawg.svg' },
  v2ray: { name: 'V2Ray', logo: './brand/protocols/v2ray.png' },
  xray: { name: 'Xray', logo: './brand/protocols/xray.svg' },
  openvpn: { name: 'OpenVPN', logo: './brand/protocols/openvpn.svg' },
  hysteria2: { name: 'Hysteria2', logo: './brand/protocols/hysteria2.svg' },
};

function inventoryProtocols(node: DeployedNode) {
  return [...new Set(node.serviceTypes?.length ? node.serviceTypes : [node.serviceType])];
}

function ProtocolCell({ node }: { node: DeployedNode }) {
  const protocols = inventoryProtocols(node);
  const single = protocols.length === 1;
  return (
    <ul className="nd-protocol-summary" aria-label={t('Served protocols')}>
      {protocols.map(type => {
        const protocol = PROTOCOLS[type];
        const name = protocol?.name ?? type;
        return (
          <li key={type}>
            {protocol && (
              <InfoTip text={name} placement="above">
                <span className="nd-protocol-logo"><img src={protocol.logo} alt="" /></span>
              </InfoTip>
            )}
            {(single || !protocol) && <span>{name}</span>}
          </li>
        );
      })}
    </ul>
  );
}

const BULK_CONCURRENCY = 8;

// ─── Pagination ───
const PAGE_SIZE_KEY = 'nodes.pageSize';

async function runWithLimit<T>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<PromiseSettledResult<void>[]> {
  const results: PromiseSettledResult<void>[] = new Array(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= items.length) return;
      try {
        await worker(items[idx]!);
        results[idx] = { status: 'fulfilled', value: undefined };
      } catch (err) {
        results[idx] = { status: 'rejected', reason: err };
      }
    }
  });
  await Promise.all(runners);
  return results;
}

const fleetRangeLabels = { '24h': msg('24 hours'), '7d': msg('7 days'), '30d': msg('30 days'), '90d': msg('90 days'), all: msg('All time') };
const fleetRangeKey = 'nodes.summaryRange';
function savedFleetRange(): EarningsRange {
  try {
    const saved = localStorage.getItem(fleetRangeKey);
    return EARNINGS_RANGES.find(range => range === saved) ?? 'all';
  } catch (error) {
    console.warn('nodes: saved summary range unavailable', error);
    return 'all';
  }
}

function FleetSummary({ range, refresh }: { range: EarningsRange; refresh: number }) {
  const { nodes, liveStatuses, wallet } = useApp();
  const available = !!wallet?.address && nodes.length > 0;
  // The last figures of this range show at once after a reload; they said "—" for ~3 s (screen audit 2026-12-16).
  const [usage, setUsage] = useKeptState<UsageSummary | undefined>(`nodes:usage:${range}`, undefined);
  const [earned, setEarned] = useKeptState<number | undefined>(`nodes:earned:${range}`, undefined);
  useEffect(() => {
    if (!available) return;
    let active = true;
    let timer: number;
    async function read() {
      const [traffic, earnings] = await Promise.allSettled([
        window.api.usage?.summary?.({ range, measure: 'data', split: 'none', filter: {} }),
        window.api.earnings?.summary?.({ range, split: 'none' }),
      ]);
      if (!active) return;
      setUsage(traffic.status === 'fulfilled' ? traffic.value : undefined);
      setEarned(earnings.status === 'fulfilled' ? earnings.value?.earned : undefined);
      timer = window.setTimeout(read, 60_000);
    }
    void read();
    return () => { active = false; window.clearTimeout(timer); };
  }, [available, range, refresh, setUsage, setEarned]);

  const bytes = available && usage ? usageBytes(usage) + usage.mixed : undefined;
  const unit = unitFor('data', bytes ?? 0);
  const eligible = nodes.filter(canWithdraw);
  const remembered = eligible.some(node => liveStatuses[node.id]?.revenueReadAt);
  return (
    <section className="er-strip report-summary nd-fleet-summary" aria-label={t('My Nodes')}>
      <Figure label={t('Users')} unit={null} value={available && usage ? usersText(usage.people.users, usage.people.unnamed) : '—'} hint={t(fleetRangeLabels[range])} />
      <Figure label={t('Data served')} unit={unit.name} value={bytes === undefined ? '—' : inUnit(bytes, unit)} hint={t(fleetRangeLabels[range])} />
      <Figure label={t('Earned')} value={!available || earned === undefined ? '—' : fmtDVPNExact(earned)} hint={t(fleetRangeLabels[range])} />
      <Figure label={t('Ready to withdraw')} value={available ? withdrawableText(eligible, liveStatuses) + (remembered ? ' *' : '') : '—'}
        hint={available && remembered ? t('Solana could not be read, last known value') : unreadRevenueText(eligible, liveStatuses) ?? t('Current balance')} />
    </section>
  );
}

export function Nodes() {
  const {
    nodes,
    nodesRead,
    nodesReadFailed,
    navigate,
    refreshStatus,
    liveStatuses,
    refreshNodes,
    reapStuckNodes,
    confirm,
    pushToast,
    dismissToast,
    wallet,
    walletEpoch,
  } = useApp();
  const hasWallet = !!wallet?.address;
  const [summaryRefresh, setSummaryRefresh] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const [summaryRange, setSummaryRange] = useState(savedFleetRange);
  function chooseSummaryRange(range: EarningsRange) {
    setSummaryRange(range);
    try {
      localStorage.setItem(fleetRangeKey, range);
    } catch (error) {
      console.warn('nodes: could not save summary range', error);
    }
  }
  const [targetFilter, setTargetFilter] = useState<TargetFilter>('all');
  const [protocolFilter, setProtocolFilter] = useState<ProtocolFilter>('all');
  const [bulkRunning, setBulkRunning] = useState<'start' | 'stop' | 'claim' | null>(null);

  // ─── NM032: nodes found from the wallet + servers waiting for a login ───
  // Show the last scan while the current wallet's recovery data refreshes.
  // `read` is false until a scan answered (or failed): the totals count the found nodes, and said 120 and then 171
  // while the scan was still running (god mode, 2026-12-19).
  const [recovery, setRecovery] = useState<{ epoch: number; read: boolean; discovered: DiscoveredNodeView[]; servers: RecoveryServerView[] }>(() => {
    const kept = keptAnswer<{ discovered: DiscoveredNodeView[]; servers: RecoveryServerView[] }>('nodes:recovery');
    return { epoch: walletEpoch, discovered: [], servers: [], ...kept, read: kept !== undefined };
  });
  const [recoveryFailed, setRecoveryFailed] = useState(false);
  useEffect(() => {
    if (hasWallet && recovery.read && recovery.epoch === walletEpoch) keepAnswer('nodes:recovery', { discovered: recovery.discovered, servers: recovery.servers });
  }, [hasWallet, recovery, walletEpoch]);
  const discovered = hasWallet && recovery.epoch === walletEpoch ? recovery.discovered : [];
  const servers = hasWallet && recovery.epoch === walletEpoch ? recovery.servers : [];
  const recoveryTargets = useMemo(() => walletRecoveryTargets(discovered, servers), [discovered, servers]);
  const foundKnown = !hasWallet || (recovery.read && recovery.epoch === walletEpoch);
  const [reconnectOpen, setReconnectOpen] = useState(false);
  const [reconnectHost, setReconnectHost] = useState<string | undefined>(undefined);
  const [scanning, setScanning] = useState(false);
  const loadRecovery = async () => {
    const app = useApp.getState();
    if (!app.wallet?.address || app.walletEpoch !== walletEpoch) return;
    const epoch = app.walletEpoch;
    try {
      const [discovered, servers] = await Promise.all([window.api.nodes.discovered(), window.api.nodes.recoveryServers()]);
      if (useApp.getState().walletEpoch !== epoch) return;
      setRecovery({ epoch, read: true, discovered, servers });
      setRecoveryFailed(false);
    } catch (err) {
      console.warn('recovery state unavailable', err);
      if (useApp.getState().walletEpoch === epoch) setRecoveryFailed(true);
    }
  };
  useEffect(() => {
    void loadRecovery();
  }, [nodes, hasWallet, walletEpoch]);
  // Only nodes already checked count: a server that does not answer must not be offered a login.
  const attention = useMemo(() => serverAttention(nodes, liveStatuses), [nodes, liveStatuses]);
  const downEndpoints = useMemo(
    () => [...new Set(nodes.filter((n) => n.host && liveStatuses[n.id]?.serverDown).map(n => n.host!.toLowerCase() + ':' + (n.sshPort ?? 22)))],
    [nodes, liveStatuses],
  );
  const waitingServers = servers.filter(s => s.discovered + s.listedWaiting > 0 && !downEndpoints.includes(s.host.toLowerCase() + ':' + s.port));
  const hasSampleServers = window.api.simulation?.active === true && servers.some(server => server.simulationExample && !server.connected);
  const loginEndpoints = attention.login.endpoints;
  const offServers = useOffServers(attention.down.hosts, nodes, liveStatuses);
  const showBatchConnect = (waitingServers.length > 1 || hasSampleServers) && attention.login.nodes === 0 && discovered.length === 0;
  const actionCount = [loginEndpoints.length > 0, Boolean(wallet && discovered.length), offServers.hosts.length > 0, showBatchConnect].filter(Boolean).length;
  const actionsDialog = useRef<HTMLDialogElement>(null);
  const actionsTrigger = useRef<HTMLButtonElement>(null);
  const [reconnectPort, setReconnectPort] = useState(22);
  const [reconnectSession, setReconnectSession] = useState<{
    epoch: number;
    recoveryTargets?: WalletRecoveryTarget[];
    loginServers?: RecoveryServerView[];
    nodesByEndpoint?: ReadonlyMap<string, ReconnectNode[]>;
  }>();
  const openReconnect = (host?: string, port = 22, targets?: WalletRecoveryTarget[], loginServers?: RecoveryServerView[]) => {
    if (actionsDialog.current?.open) {
      actionsDialog.current.close();
      actionsTrigger.current?.focus();
    }
    setReconnectPort(port);
    setReconnectHost(host);
    setReconnectSession({
      epoch: walletEpoch,
      recoveryTargets: targets,
      loginServers,
      nodesByEndpoint: targets || host !== undefined ? undefined : reconnectNodesByEndpoint(nodes, loginServers ? [] : recoveryTargets),
    });
    setReconnectOpen(true);
  };
  const openServerLogin = () => {
    const loginServers = loginEndpoints.map(({ host, port, nodes: listedWaiting }) => ({
      ...servers.find(server => endpointKey(server) === endpointKey({ host, port })),
      host, port, listedWaiting, discovered: 0, connected: false,
    }));
    const single = loginServers.length === 1 ? loginServers[0] : undefined;
    openReconnect(single?.host, single?.port, undefined, loginServers);
  };
  const findMyNodes = async () => {
    if (!hasWallet) return;
    const currentWallet = () => useApp.getState().walletEpoch === walletEpoch;
    setScanning(true);
    try {
      const r = await window.api.nodes.discover();
      if (!currentWallet()) return;
      await loadRecovery();
      if (!currentWallet()) return;
      if (r.incomplete) {
        pushToast({ tone: 'warn', title: t('The search did not finish'), body: t('Solana could not be read completely, so nodes may be missing. Try again in a moment.') });
      }
      const back = r.recovered?.length ?? 0;
      const finishing = r.finishing?.length ?? 0;
      if (back) pushToast({ tone: 'success', title: back === 1 ? t('1 node is back, with its key') : t('{back} nodes are back, with their keys', { back }), body: r.recovered!.join(', ').slice(0, 160) });
      if (finishing) pushToast({ tone: 'success', title: finishing === 1 ? t('1 removal continues') : t('{finishing} removals continue', { finishing }), body: t('The money on it returns to your wallet.') });
      if (!r.found.length && (r.incomplete || back || finishing)) return;
      pushToast({
        tone: r.found.length ? 'success' : 'info',
        title: r.found.length ? (r.found.length === 1 ? t('Found {found} node from your wallet', { found: r.found.length }) : t('Found {found} nodes from your wallet', { found: r.found.length })) : t('No missing nodes found'),
        body: (r.alreadyManaged ? t('Checked {scannedTxs} wallet transactions, {alreadyManaged} already listed{value}.', { scannedTxs: r.scannedTxs, alreadyManaged: r.alreadyManaged, value: r.fundedOnly ? (r.fundedOnly === 1 ? t(', {fundedOnly} cancelled deploy skipped', { fundedOnly: r.fundedOnly }) : t(', {fundedOnly} cancelled deploys skipped', { fundedOnly: r.fundedOnly })) : '' }) : t('Checked {scannedTxs} wallet transactions{value}.', { scannedTxs: r.scannedTxs, value: r.fundedOnly ? (r.fundedOnly === 1 ? t(', {fundedOnly} cancelled deploy skipped', { fundedOnly: r.fundedOnly }) : t(', {fundedOnly} cancelled deploys skipped', { fundedOnly: r.fundedOnly })) : '' })),
      });
    } catch (err) {
      if (currentWallet()) pushToast({ tone: 'error', title: t('Could not search for your nodes'), body: (err as Error).message });
    } finally {
      setScanning(false);
    }
  };

  // Withdrawable = tDVPN already on the node key + revenue still held on chain
  // (withdraw moves the revenue to the key first). Revenue comes from the live status.
  const withdrawable = (n: (typeof nodes)[number]) => withdrawableOf(n, liveStatuses);
  const claimable = useMemo(() => claimableNodes(nodes, liveStatuses), [nodes, liveStatuses]);
  const totalClaimable = useMemo(() => withdrawableText(claimable, liveStatuses), [claimable, liveStatuses]);

  // Tick while any node is unbonding so its countdown chip stays honest between polls.
  const [, setNowTick] = useState(0);
  const anyUnbonding = nodes.some((n) => n.removalStage === 'unbonding');
  useEffect(() => {
    if (!anyUnbonding) return;
    const iv = setInterval(() => setNowTick((t) => t + 1), 30_000);
    return () => clearInterval(iv);
  }, [anyUnbonding]);

  const nodeIdsKey = useMemo(() => nodes.map((n) => n.id).sort().join(','), [nodes]);
  useEffect(() => {
    for (const id of nodeIdsKey.split(',').filter(Boolean)) void refreshStatus(id).catch((err: unknown) => console.warn('node status not read', err));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nodeIdsKey]);

  const stoppable = useMemo(
    () =>
      nodes.filter(
        (n) =>
          !n.removalStage &&
          (n.status === 'offline' || n.status === 'error') &&
          // Start cannot help these: the server is gone, the deploy never finished, or it is closed on chain.
          !liveStatuses[n.id]?.serverDown &&
          !['deploy-failed', 'closed'].includes(nodeHealth(n, liveStatuses[n.id]).state),
      ),
    [nodes, liveStatuses],
  );
  const running = useMemo(
    () => nodes.filter((n) => !n.removalStage && (n.status === 'online' || n.status === 'loading')),
    [nodes],
  );
  // A node whose deploy is running is not stuck (the main process skips it too).
  const deployingId = useApp((s) => (s.progress && !['done', 'error', 'cancelled'].includes(s.progress.phase) ? s.progress.nodeId : undefined));
  const stuckCount = useMemo(
    () => nodes.filter((n) => n.target === 'local' && (n.status === 'loading' || n.status === 'error') && !n.removalStage && n.registeredOnChain === false && n.id !== deployingId).length,
    [nodes, deployingId],
  );

  const handleReapStuck = async () => {
    const ok = await confirm({
      title: stuckCount > 0 ? (stuckCount === 1 ? t('Clear {stuckCount} stuck node?', { stuckCount }) : t('Clear {stuckCount} stuck nodes?', { stuckCount })) : t('Clear stuck nodes?'),
      body:
        t('Removes nodes stuck on "Starting" that never ran, along with their files on this computer.'),
      tone: 'warning',
      confirmLabel: t('Clear stuck'),
    });
    if (!ok) return;
    await reapStuckNodes();
  };

  const bulkAction = async (mode: 'start' | 'stop') => {
    let targets = mode === 'start' ? stoppable : running;
    if (targets.length === 0) return;
    const ok = await confirm({
      title: mode === 'start' ? t('Start {targets} nodes?', { targets: targets.length }) : t('Stop {targets} nodes?', { targets: targets.length }),
      body:
        mode === 'start'
          ? t('Starts every stopped node, on this computer and on your servers.')
          : t('Stops every running node. Their data is kept, and Start all brings them back.'),
      tone: mode === 'stop' ? 'warning' : 'info',
      confirmLabel: mode === 'start' ? t('Start all') : t('Stop all'),
    });
    if (!ok) return;

    if (mode === 'start' && targets.some((n) => n.target === 'local')) {
      const report = await window.api.system.report().catch(() => null);
      if (!report?.dockerReachable) {
        pushToast({
          title: t('Docker is not running'),
          body:
            report?.dockerError?.slice(0, 140) ??
            t('Start Docker Desktop first. You can do that in Manage Docker.'),
          tone: 'error',
        });
        // Docker is only needed on this computer: the nodes on servers are still started.
        targets = targets.filter((n) => n.target !== 'local');
        if (targets.length === 0) return;
      }
    }

    setBulkRunning(mode);
    const progressId = pushToast({
      title: mode === 'start' ? t('Starting {targets} nodes', { targets: targets.length }) : t('Stopping {targets} nodes', { targets: targets.length }),
      tone: 'info',
      durationMs: 60_000,
    });

    const results = await runWithLimit(targets, BULK_CONCURRENCY, async (n) => {
      if (mode === 'start') await window.api.nodes.start(n.id);
      else await window.api.nodes.stop(n.id);
    });

    dismissToast(progressId);
    const fulfilled = results.filter((r) => r.status === 'fulfilled').length;
    const failed = results.length - fulfilled;
    if (failed === 0) {
      pushToast({
        title: mode === 'start' ? t('Started {nodes}', { nodes: nodeCount(fulfilled) }) : t('Stopped {nodes}', { nodes: nodeCount(fulfilled) }),
        tone: 'success',
      });
    } else {
      // Each failed node by name with its own reason (the first three; the rest are counted).
      const lines = results.flatMap((r, i) =>
        r.status === 'rejected' ? [`${targets[i].moniker || targets[i].name}: ${t(r.reason instanceof Error ? r.reason.message : String(r.reason))}`] : [],
      );
      pushToast({
        title: mode === 'start' ? t('Started {fulfilled}, {failed} failed', { fulfilled, failed }) : t('Stopped {fulfilled}, {failed} failed', { fulfilled, failed }),
        body: lines.slice(0, 3).join(', ').slice(0, 300) + (lines.length > 3 ? `, +${lines.length - 3}` : ''),
        tone: 'warn',
      });
    }

    await refreshNodes();
    for (const n of targets) void refreshStatus(n.id).catch((err: unknown) => console.warn('node status not read', err));
    setBulkRunning(null);
  };

  const bulkClaim = async () => {
    setBulkRunning('claim');
    try {
      await claimFrom(claimable);
    } finally {
      setBulkRunning(null);
    }
  };

  const counts = useMemo(() => {
    let local = 0;
    let ssh = 0;
    for (const n of nodes) {
      if (n.target === 'local') local++;
      else ssh++;
    }
    return { local, ssh };
  }, [nodes]);

  const filtered = useMemo(() => {
    return nodes.filter((n) => {
      if (targetFilter !== 'all' && n.target !== targetFilter) return false;
      if (protocolFilter !== 'all' && !inventoryProtocols(n).includes(protocolFilter)) return false;
      return true;
    });
  }, [nodes, targetFilter, protocolFilter]);
  // Nodes found from the wallet are server nodes of unknown protocol: they follow the Target filter
  // and only show under "all" protocols (they used to show under every filter, e.g. Local).
  const shownDiscovered = targetFilter !== 'local' && protocolFilter === 'all' ? discovered : [];

  // Keep managed workspaces at the top. The recovery banner still leads to wallet matches.
  const totalRows = filtered.length + shownDiscovered.length;
  const { page, pageSize, rowStart, rowEnd, setPage, ...pageSettings } = usePager(totalRows, PAGE_SIZE_KEY);
  const pager = { page, pageSize, rowStart, rowEnd, setPage, ...pageSettings };
  const includesFound = targetFilter !== 'local' && protocolFilter === 'all';
  const totalKnown = hasWallet && (nodesRead || nodes.length > 0) && (!includesFound || foundKnown);
  const readFailed = nodesReadFailed || (includesFound && recoveryFailed);
  const inventoryStatus = !hasWallet || readFailed ? 'unavailable' : !totalKnown ? 'loading' : undefined;
  const tableScroll = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (tableScroll.current) tableScroll.current.scrollTop = 0;
  }, [page, pageSize, targetFilter, protocolFilter]);
  const pageNodes = filtered.slice(rowStart, rowEnd);
  const pageDiscovered = shownDiscovered.slice(
    Math.max(0, rowStart - filtered.length),
    Math.max(0, rowEnd - filtered.length),
  );
  useEffect(() => {
    setPage(0);
  }, [targetFilter, protocolFilter, setPage]);
  const deployEmpty = totalRows === 0 && inventoryStatus === undefined && nodes.length + discovered.length === 0;
  const showDeployLinks = !hasWallet || deployEmpty;

  return (
    <div className={`data-page gap-3${totalRows >= 10 ? ' nd-inventory-page' : ' data-page-fit'}`}>
      <PageHeader
        title={t('Nodes')}
        subtitle={
          nodes.length === 0 && discovered.length === 0
            ? undefined
            : (discovered.length ? t('{local} local, {ssh} SSH, {nodes} total, {discovered} view only', { local: counts.local, ssh: counts.ssh, nodes: nodes.length, discovered: discovered.length }) : t('{local} local, {ssh} SSH, {nodes} total', { local: counts.local, ssh: counts.ssh, nodes: nodes.length }))
        }
        right={
          <>
            <div className="nd-summary-period">
              <Segmented label={t('Time range')} value={summaryRange} onChange={chooseSummaryRange}
                options={EARNINGS_RANGES.map(range => [range, t(fleetRangeLabels[range])] as const)} />
              <select className="field-input" aria-label={t('Time range')} value={summaryRange}
                onChange={event => chooseSummaryRange(event.target.value as EarningsRange)}>
                {EARNINGS_RANGES.map(range => <option key={range} value={range}>{t(fleetRangeLabels[range])}</option>)}
              </select>
            </div>
            <button ref={actionsTrigger} type="button" className="btn btn-ghost nd-actions-trigger"
              data-pending={actionCount > 0 || undefined}
              aria-haspopup="dialog" aria-label={`${t('Node actions')} (${actionCount})`} title={t('Node actions')}
              onClick={() => actionsDialog.current?.showModal()}>
              <MIcon name={actionCount > 0 ? 'warning' : 'notifications'} size={16} filled={actionCount > 0} />
              <span>{actionCount}</span>
            </button>
            <span className="nd-recovery-actions">
              <button
                className="btn btn-secondary"
                onClick={() => void findMyNodes()}
                disabled={!hasWallet || scanning || bulkRunning !== null}
                title={t('Find nodes your wallet funded that are missing from this list.')}
              >
                <MIcon name={scanning ? 'hourglass_top' : 'restore'} size={14} />
                {scanning ? t('Searching') : t('Recover nodes')}
              </button>
              <RecoverNodesHelp align="right" />
            </span>
            <button
              className="btn btn-secondary"
              onClick={() => {
                // The button turns while the reads run: it gave no sign it had done anything (screen audit 2026-12-16).
                setRefreshing(true);
                setSummaryRefresh(value => value + 1);
                void Promise.allSettled([
                  refreshNodes(),
                  ...nodes.map((n) => refreshStatus(n.id, true).catch((err: unknown) => console.warn('node status not read', err))),
                ]).finally(() => setRefreshing(false));
              }}
              disabled={bulkRunning !== null || refreshing}
              aria-busy={refreshing || undefined}
            >
              <MIcon name="refresh" size={14} className={refreshing ? 'ring-spin' : ''} />
              {t('Refresh')}
            </button>
          </>
        }
      />
      <FleetSummary key={`${walletEpoch}:${summaryRange}`} range={summaryRange} refresh={summaryRefresh} />

      <dialog key={walletEpoch} ref={actionsDialog} className="nd-actions-dialog" aria-labelledby="nd-actions-title">
        <header>
          <h2 id="nd-actions-title">{t('Node actions')}</h2>
          <button type="button" className="btn btn-ghost" aria-label={t('Close')} onClick={() => actionsDialog.current?.close()}>
            <MIcon name="close" size={16} />
          </button>
        </header>
        <div className="nd-recovery">
          {actionCount === 0 && <p className="nd-actions-empty">{t('None')}</p>}
          {loginEndpoints.length > 0 && (
            <NodesBanner
              label={t('Servers that need a login')}
              icon="link"
              title={t('SSH login required')}
              body={`${nodeCount(attention.login.nodes)}: ${loginEndpoints.map(displayEndpoint).join(', ')}`}
              action={<button type="button" className="btn btn-secondary btn-sm" onClick={openServerLogin}>
                {loginEndpoints.length === 1 ? t('Connect server') : t('Connect multiple servers')}<MIcon name="arrow_forward" size={14} />
              </button>}
            />
          )}
          {wallet && discovered.length > 0 && (
            <NodesBanner
              label={t('Nodes to reconnect')}
              className="nd-wallet-recovery"
              icon="settings_backup_restore"
              title={t('Node recovery')}
              body={discovered.length === 1 ? discovered[0].moniker : t('Found in your wallet history.')}
              facts={[[t('Nodes'), discovered.length], [t('Servers'), recoveryTargets.every(target => target.host) ? recoveryTargets.length : t('Unknown')]]}
              action={<button type="button" className="btn btn-secondary btn-sm" onClick={() => {
                const single = recoveryTargets.length === 1 && (recoveryTargets[0].host || discovered.length === 1) ? recoveryTargets[0] : undefined;
                openReconnect(single?.host, single?.port, recoveryTargets);
              }}>
                {t('Review recovery')}<MIcon name="arrow_forward" size={15} />
              </button>}
            />
          )}
          {offServers.hosts.length > 0 && (
            <NodesBanner
              label={t('Servers that are off')}
              className="nd-server-off"
              icon="cloud_off"
              title={offServers.hosts.length === 1 ? t('1 server is off') : t('{count} servers are off', { count: offServers.hosts.length })}
              body={offServers.hosts.slice(0, 3).join(', ') + (offServers.hosts.length > 3 ? `, +${offServers.hosts.length - 3}` : '')}
              action={<button type="button" className="btn btn-ghost btn-sm" onClick={offServers.dismiss}>{t('Dismiss')}</button>}
            />
          )}
          {showBatchConnect && <div className="nd-actions-batch"><button type="button" className="btn btn-secondary" onClick={() => openReconnect()}>{t('Connect multiple servers')}</button></div>}
        </div>
      </dialog>

      <ReconnectServersModal
        open={reconnectOpen && reconnectSession?.epoch === walletEpoch}
        servers={reconnectSession?.loginServers ?? servers}
        downEndpoints={downEndpoints}
        initialHost={reconnectHost}
        initialPort={reconnectPort}
        recoveryTargets={reconnectSession?.epoch === walletEpoch ? reconnectSession.recoveryTargets : undefined}
        nodesByEndpoint={reconnectSession?.epoch === walletEpoch ? reconnectSession.nodesByEndpoint : undefined}
        discovered={discovered}
        onClose={() => setReconnectOpen(false)}
        onFinished={() => {
          void refreshNodes();
          void loadRecovery();
        }}
      />

      <div className="card overflow-hidden nd-inventory data-panel" aria-busy={inventoryStatus === 'loading' || undefined}>
        <div className="nd-filters nd-toolbar">
            {totalKnown && <span className="sr-only" role="status">{t('{totalRows} of {nodes} nodes shown', { totalRows, nodes: nodes.length + discovered.length })}</span>}
            <div className="nd-filter-controls">
              <div className="nd-hosting" role="group" aria-label={t('Filter by hosting')}>
                {([
                  ['all', t('All'), foundKnown ? nodes.length + discovered.length : '—'],
                  ['local', t('Local'), counts.local],
                  ['remote', 'SSH', foundKnown ? counts.ssh + discovered.length : '—'],
                ] as const).map(([target, label, count]) => (
                  <button type="button" key={target} aria-pressed={targetFilter === target}
                    onClick={() => setTargetFilter(target)}>
                    {label}<span>{count}</span>
                  </button>
                ))}
              </div>
              <label className="nd-protocol">
                <span>{t('Protocol')}</span>
                <select className="field-input" value={protocolFilter} onChange={(e) => setProtocolFilter(e.target.value as ProtocolFilter)}>
                  <option value="all">{t('All protocols')}</option>
                  {Object.entries(PROTOCOLS).map(([key, protocol]) => <option key={key} value={key}>{protocol.name}</option>)}
                </select>
              </label>
            </div>
            <div className="nd-fleet-actions" role="group" aria-label={t('Fleet actions')}>
              <button
                className="btn btn-tint nd-start"
                onClick={() => void bulkAction('start')}
                disabled={stoppable.length === 0 || bulkRunning !== null}
                title={stoppable.length === 0 ? t('No stopped nodes.') : (stoppable.length === 1 ? t('Start {stoppable} stopped node', { stoppable: stoppable.length }) : t('Start {stoppable} stopped nodes', { stoppable: stoppable.length }))}
              >
                <MIcon name={bulkRunning === 'start' ? 'hourglass_top' : 'play_arrow'} size={15} filled />
                {bulkRunning === 'start' ? t('Starting') : t('Start all')}
                {bulkRunning !== 'start' && stoppable.length > 0 && <span className="nd-action-count">{stoppable.length}</span>}
              </button>
              <button
                className="btn btn-danger nd-stop"
                onClick={() => void bulkAction('stop')}
                disabled={running.length === 0 || bulkRunning !== null}
                title={running.length === 0 ? t('No running nodes.') : (running.length === 1 ? t('Stop {running} running node', { running: running.length }) : t('Stop {running} running nodes', { running: running.length }))}
              >
                <MIcon name={bulkRunning === 'stop' ? 'hourglass_top' : 'stop'} size={15} filled />
                {bulkRunning === 'stop' ? t('Stopping') : t('Stop all')}
                {bulkRunning !== 'stop' && running.length > 0 && <span className="nd-action-count">{running.length}</span>}
              </button>
              <ClaimButton
                amount={claimable.length > 0 ? totalClaimable : undefined}
                busy={bulkRunning === 'claim'}
                onClick={() => void bulkClaim()}
                disabled={claimable.length === 0 || bulkRunning !== null}
                title={
                  claimable.length === 0
                    ? t('Nothing to withdraw yet.')
                    : (claimable.length === 1 ? t('Withdraw about {totalClaimable} tDVPN from {claimable} node.', { totalClaimable: totalClaimable, claimable: claimable.length }) : t('Withdraw about {totalClaimable} tDVPN from {claimable} nodes.', { totalClaimable: totalClaimable, claimable: claimable.length }))
                }
              />
              {stuckCount > 0 ? (
                <button
                  className="btn btn-secondary"
                  onClick={() => void handleReapStuck()}
                  disabled={bulkRunning !== null}
                  title={(stuckCount === 1 ? t('Clear {stuckCount} node stuck on "Starting".', { stuckCount }) : t('Clear {stuckCount} nodes stuck on "Starting".', { stuckCount }))}
                  style={{ color: 'var(--yellow)' }}
                >
                  <MIcon name="cleaning_services" size={14} />
                  {t('Clear stuck ({stuckCount})', { stuckCount })}
                </button>
              ) : null}
            </div>
        </div>
        {readFailed && totalRows > 0 && <p className="er-stale" role="status">
          {t('The node list could not be read')} <button type="button" className="er-link"
            onClick={() => { void refreshNodes(); void loadRecovery(); }}>{t('Retry')}</button>
        </p>}
        <DataViewport className="overflow-auto nd-inventory-scroll" empty={totalRows === 0} fullPage={pager.fullPage} viewportRef={tableScroll}>
        <table className="tbl nd-inventory-table">
          <thead>
            <tr>
              <th scope="col">{t('Moniker')}</th>
              <th scope="col" className="nd-location node-flag-head">{t('Location')}</th>
              <th scope="col" className="nd-compact-column">{t('Hosting')}</th>
              <th scope="col">{t('Address')}</th>
              <th scope="col">{t('Status')}</th>
              <th scope="col" className="nd-protocol-column">{t('Protocols')}</th>
              <th scope="col">{t('Withdrawable')}</th>
              <th scope="col" className="nd-compact-column">{t('Created')}</th>
            </tr>
          </thead>
          <tbody>
            {totalRows === 0 && <tr className="nd-inventory-empty"><td colSpan={8}>
              <div className="empty-state" data-deploy-options={showDeployLinks || undefined} data-no-wallet={!hasWallet || undefined} role={readFailed ? 'alert' : 'status'}>
                {showDeployLinks && <span className="nd-empty-mark"><MIcon name={hasWallet ? 'dns' : 'account_balance_wallet'} size={28} /></span>}
                <div className="empty-state-title">{!hasWallet ? t('No wallet yet')
                  : readFailed ? t('The node list could not be read')
                    : inventoryStatus === 'loading' ? t('Loading')
                      : deployEmpty ? t('No nodes deployed yet') : t('No nodes match.')}</div>
                {readFailed && <button type="button" className="btn btn-secondary"
                  onClick={() => { void refreshNodes(); void loadRecovery(); }}>{t('Retry')}</button>}
                {showDeployLinks && (
                  <>
                    {deployEmpty && <p className="empty-state-body">{t('Deploy your first node to start earning tDVPN: on this computer, or on your own server.')}</p>}
                    <div className="nd-empty-deploy-options">
                      <button className="btn btn-primary" onClick={() => navigate({ name: 'deploy-local' })}>
                        <MIcon name="desktop_windows" size={18} />{t('Deploy locally')}
                      </button>
                      <button className="btn btn-secondary" onClick={() => navigate({ name: 'deploy-ssh' })}>
                        <MIcon name="cloud" size={18} />{t('Deploy via SSH')}
                      </button>
                      <button className="btn btn-ghost" onClick={() => navigate({ name: 'deploy-ssh-batch' })}>
                        <MIcon name="grid_view" size={18} />{t('Batch deploy')}
                      </button>
                    </div>
                  </>
                )}
              </div>
            </td></tr>}
            {pageNodes.map((n) => {
              const s = liveStatuses[n.id];
              const openNode = () => navigate({ name: 'node-details', id: n.id });
              const address = n.target === 'local' ? `:${n.port}` : `${n.host}:${n.port}`;
              const location = n.country ? countryName(n.country.toUpperCase()) : (n.countryName ?? t('Unknown'));
              return (
                <tr
                  key={n.id}
                  onClick={openNode}
                  style={{ cursor: 'pointer' }}
                >
                  <td style={{ color: 'var(--text)', fontWeight: 500 }}>
                    <button
                      type="button"
                      className="nd-cell-content nd-node-open"
                      onClick={(event) => {
                        event.stopPropagation();
                        openNode();
                      }}
                    >
                      <MIcon name="dns" size={16} />
                      <span className="node-name-label" dir="auto" title={n.moniker}>
                        {n.moniker}
                      </span>
                    </button>
                    <small className="nd-compact-meta mono-inline row-text" title={address}>{address}</small>
                  </td>
                  <td className="nd-location">
                    {n.target === 'local' ? (
                      <span className="nd-cell-content text-[11px]" style={{ color: 'var(--text)' }}>
                        <MIcon name="desktop_windows" size={14} />
                        <span className="row-text">{t('This device')}</span>
                      </span>
                    ) : (
                      <span className="nd-cell-content text-[11px]" style={{ color: 'var(--text)' }}>
                        <CountryFlag code={n.country} />
                        <span className="row-text" title={location}>{location}</span>
                      </span>
                    )}
                    <small className="nd-compact-meta row-text">{n.target === 'local' ? t('Local') : 'SSH'}</small>
                  </td>
                  <td>
                    <span className={`chip ${n.target === 'local' ? 'chip-accent' : 'chip-success'}`}>
                      <MIcon name={n.target === 'local' ? 'desktop_windows' : 'cloud'} size={12} />
                      {n.target === 'local' ? t('Local') : 'SSH'}
                    </span>
                  </td>
                  <td>
                    <span
                      className="mono-inline text-[11px] block row-text"
                      style={{ color: 'var(--text-dim)' }}
                      title={address}
                    >
                      {address}
                    </span>
                  </td>
                  <td className="nd-status">
                    <StatusChip
                      health={nodeHealth(n, s)}
                      removalStage={n.removalStage}
                      unbondsAt={n.unbondsAt}
                      pendingHostCleanup={n.pendingHostCleanup}
                    />
                  </td>
                  <td>
                    <ProtocolCell node={n} />
                  </td>
                  <td
                    className="mono-inline"
                    style={{ color: 'var(--text-muted)' }}
                    title={
                      n.pendingHostCleanup
                        ? t('The bond and node funds are back in your wallet. Only server cleanup is left.')
                        : s?.revenueReadAt
                          ? t('{balanceDVPN} on the node key, {value} revenue on chain, read {revenueReadAt}', { balanceDVPN: fmtFigure(n.balanceDVPN), value: s?.revenueDVPN === undefined ? '—' : fmtFigure(s.revenueDVPN), revenueReadAt: relativeTime(s.revenueReadAt) })
                          : t('{balanceDVPN} on the node key, {value} revenue on chain', { balanceDVPN: fmtFigure(n.balanceDVPN), value: s?.revenueDVPN === undefined ? '—' : fmtFigure(s.revenueDVPN) })
                    }
                  >
                    {withdrawableText([n], liveStatuses)} tDVPN
                  </td>
                  <td style={{ color: 'var(--text-muted)' }}>
                    {relativeTime(n.createdAt)}
                  </td>
                </tr>
              );
            })}
            {pageDiscovered.map((d) => (
              <tr key={`found-${d.operatorAddress}`}>
                <td style={{ color: 'var(--text)', fontWeight: 500 }}>
                  <div className="nd-cell-content">
                    <MIcon name="dns" size={16} />
                    <span className="node-name-label" dir="auto" title={d.moniker}>
                      {d.moniker}
                    </span>
                  </div>
                  <small className="nd-compact-meta mono-inline row-text" title={d.host}>{d.host ?? t('server not known yet')}</small>
                </td>
                <td className="nd-location text-[11px]" style={{ color: 'var(--text-dim)' }}><span className="nd-location-empty">—</span><small className="nd-compact-meta row-text">SSH</small></td>
                <td>
                  <span className="chip chip-success">
                    <MIcon name="cloud" size={12} />
                    SSH
                  </span>
                </td>
                <td>
                  <span
                    className="mono-inline text-[11px] block row-text"
                    style={{ color: 'var(--text-dim)' }}
                    title={d.host ?? undefined}
                  >
                    {d.host ?? t('server not known yet')}
                  </span>
                </td>
                <td>
                  <div className="nd-discovery-status">
                  {d.unverified ? (
                    <span
                      className="chip chip-warn"
                      title={t('Could not read this node on chain. Use Recover nodes to check again. Node key {operatorAddress}', { operatorAddress: d.operatorAddress })}
                    >
                      {t('Not verified')}
                    </span>
                  ) : (
                    <span className={`chip ${d.chainStatus === 0 ? 'chip-muted' : 'chip-accent'}`} title={d.nodePda ? t('Node account {nodePda}', { nodePda: d.nodePda }) : t('Node key {operatorAddress}', { operatorAddress: d.operatorAddress })}>
                      {d.chainStatus === 1 ? t('Listed on chain') : d.chainStatus === 0 ? t('Delisted') : t('On chain')}
                    </span>
                  )}
                  <small title={t('Found from your wallet. Reconnect its server to manage it.')}>{t('View only')}</small>
                  </div>
                </td>
                <td className="uppercase text-[11px] tracking-wider" style={{ color: 'var(--text-muted)' }}>
                  —
                </td>
                <td>
                  —
                </td>
                <td style={{ color: 'var(--text-muted)' }}>{relativeTime(d.fundedAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        </DataViewport>
        <TablePager pager={pager} totalKnown={totalKnown && !readFailed} status={totalRows === 0 ? inventoryStatus : undefined} />
      </div>
    </div>
  );
}

function nodeCount(count: number): string {
  return count === 1 ? t('{count} node', { count }) : t('{count} nodes', { count });
}

function NodesBanner({ label, icon, className, title, body, facts, action }: {
  label: string; icon: string; className?: string; title: string; body: string;
  /** Short name and value pairs shown between the text and the action. */
  facts?: ReadonlyArray<readonly [string, ReactNode]>; action: ReactNode;
}) {
  return (
    <section aria-label={label} className={`nd-recovery-row${className ? ` ${className}` : ''}`}>
      <span className="nd-recovery-icon"><MIcon name={icon} size={18} /></span>
      <div className="nd-recovery-copy">
        <h3>{title}</h3>
        <p className="row-text" title={body} tabIndex={0}>{body}</p>
      </div>
      {facts && (
        <dl className="nd-recovery-facts">
          {facts.map(([name, value]) => <div key={name}><dt>{name}</dt><dd>{value}</dd></div>)}
        </dl>
      )}
      {action}
    </section>
  );
}

type ReportStatusLook = { tone: 'positive' | 'neutral' | 'progress' | 'warning' | 'danger'; icon: string };

const REPORT_STATUS: Record<NodeHealth['state'], ReportStatusLook> = {
  online: { tone: 'positive', icon: 'check_circle' },
  stopped: { tone: 'neutral', icon: 'pause_circle' },
  closed: { tone: 'neutral', icon: 'inventory_2' },
  checking: { tone: 'progress', icon: 'search' },
  starting: { tone: 'progress', icon: 'schedule' },
  removing: { tone: 'progress', icon: 'schedule' },
  'not-listed': { tone: 'warning', icon: 'visibility_off' },
  unknown: { tone: 'warning', icon: 'help' },
  'deploy-failed': { tone: 'danger', icon: 'error' },
  'node-down': { tone: 'danger', icon: 'error' },
  'server-down': { tone: 'neutral', icon: 'cloud_off' },
};

function StatusBadge({ text, detail, chip, report }: {
  text: string;
  detail?: string;
  chip?: string;
  report?: ReportStatusLook;
}) {
  if (!report) return <span className={`chip ${chip}`} title={detail}><span className="row-text">{text}</span></span>;
  return (
    <span className="report-status" data-tone={report.tone} title={detail}>
      <MIcon name={report.icon} size={14} />
      <span>{text}</span>
    </span>
  );
}

const reportRemovalDate = dateFormat({ day: 'numeric', month: 'short', year: 'numeric' });

/** The shorter word My Nodes shows for a state (docs/ALERTS.md). Same state, same tone as everywhere else. */
export const HEALTH_BADGE_LABELS: Partial<Record<string, Msg>> = {
  "Can't check": msg('Unknown'),
  'Not listed': msg('Unlisted'),
  'Waiting for Docker': msg('Waiting'),
  'Users cannot connect': msg('Unreachable'),
  'Relay not connected': msg('Disconnected'),
  'Node down': msg('Down'),
  'Server off': msg('Offline'),
  'Deploy failed': msg('Failed'),
};

const REMOVAL_BADGE_LABELS: Record<RemovalStage, Msg> = {
  redeem: msg('Redeeming'),
  stop: msg('Stopping'),
  delist: msg('Delisting'),
  close: msg('Closing'),
  unbonding: msg('Unbonding'),
  'withdraw-bond': msg('Withdrawing'),
  sweep: msg('Refunding'),
  done: msg('Removed'),
};

export function ReportNodeStatus({ node, status, removedAt }: {
  node?: DeployedNode;
  status?: NodeLiveStatus;
  removedAt?: number;
}) {
  if (!node) {
    return <StatusBadge text={t('Removed')} detail={removedAt ? t('Removed {when}', { when: reportRemovalDate.format(removedAt) }) : undefined}
      report={REPORT_STATUS.closed} />;
  }
  return <StatusChip health={nodeHealth(node, status)} removalStage={node.removalStage} unbondsAt={node.unbondsAt}
    pendingHostCleanup={node.pendingHostCleanup} report />;
}

export function StatusChip({
  health,
  removalStage,
  unbondsAt,
  pendingHostCleanup,
  report,
}: {
  health: NodeHealth;
  removalStage?: RemovalStage;
  unbondsAt?: string;
  pendingHostCleanup?: DeployedNode['pendingHostCleanup'];
  report?: boolean;
}) {
  if (removalStage) {
    // Everything on chain is already settled here and the funds are back in the wallet;
    // only the remote box still holds our firewall rules and node directory, and that
    // needs SSH. Say so, or it reads as a hung removal.
    if (pendingHostCleanup) {
      return (
        <StatusBadge chip={pendingHostCleanup.serverDown ? 'chip-muted' : 'chip-warn'}
          report={report ? (pendingHostCleanup.serverDown ? { tone: 'neutral', icon: 'cloud_off' } : { tone: 'warning', icon: 'link' }) : undefined}
          detail={pendingHostCleanup.serverDown
            ? t('The node is closed and its funds are back in your wallet. The server is not responding. Use Skip server cleanup only if the server has been permanently taken out of service.')
            : t('The node is closed and its funds are back in your wallet. Firewall rules and files remain on the server. Reconnect to remove them. Last attempt: {reason}', { reason: t(pendingHostCleanup.reason) })}
          text={pendingHostCleanup.serverDown ? t('Cleanup') : t('Reconnect')} />
      );
    }
    // The unbonding stage is gated by the program (1 h), not by the app: say until when,
    // so a node waiting for its bond doesn't read as a hung removal.
    const due = removalStage === 'unbonding' && unbondsAt ? Date.parse(unbondsAt) : NaN;
    const left = due - Date.now();
    const unlocked = Number.isFinite(due) && left <= 0;
    const label = unlocked ? t('Unlocked') : t(REMOVAL_BADGE_LABELS[removalStage]);
    const bondDetail = unlocked ? t('Bond unlocked, finishing') : [
      Number.isFinite(due) && t('Bond unlocks in {Math}m', { Math: Math.max(1, Math.round(left / 60_000)) }),
      t('The node is closed. Its 1 tDVPN bond unlocks at {value} and returns to your wallet automatically.', {
        value: Number.isFinite(due) ? new Date(due).toLocaleTimeString(intlLocale()) : t('the end of the waiting period'),
      }),
    ].filter(Boolean).join('. ');
    return (
      <StatusBadge
        chip="chip-warn"
        report={report ? (removalStage === 'done' ? REPORT_STATUS.closed : REPORT_STATUS.removing) : undefined}
        detail={
          removalStage === 'unbonding'
            ? bondDetail
            : removalStage === 'done' ? t('Node removed')
            : [removalStep(removalStage), removalLabel(removalStage), t('Removing the node. This continues after an app restart.')].filter(Boolean).join('. ')
        }
        text={label} />
    );
  }
  const look = HEALTH_CHIP[health.tone];
  const reportLook = health.label === 'Listed' ? { tone: 'neutral', icon: 'fact_check' } as const
    // Docker switched off on this computer: the node is off, not broken.
    : health.state === 'node-down' && health.tone === 'neutral' ? { tone: 'neutral', icon: 'cloud_off' } as const
    : REPORT_STATUS[health.state];
  const label = HEALTH_BADGE_LABELS[health.label] ?? health.label;
  return <StatusBadge text={t(label)} detail={t(health.detail)} chip={look.chip} report={report ? reportLook : undefined} />;
}

/** Chip colours per health tone; the words come from nodeHealth, shared with every other screen. */
export const HEALTH_CHIP: Record<NodeHealthTone, { chip: string; dot: string }> = {
  good: { chip: 'chip-success', dot: 'var(--green)' },
  busy: { chip: 'chip-warn', dot: 'var(--yellow)' },
  bad: { chip: 'chip-danger', dot: 'var(--red)' },
  neutral: { chip: 'chip-muted uppercase tracking-[0.06em]', dot: 'var(--text-muted)' },
};

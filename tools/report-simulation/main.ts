import QRCode from 'qrcode';
import { isSimulationState } from '../../src/shared/simulation-states';
import { sampleNodeState } from './node-state';
import { app, BrowserWindow, ipcMain } from 'electron';
import { mkdirSync, promises as fs } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { IPC, type AppEvent, type CliRunResult, type CliServerState, type DeployProgress, type DeployRequest, type DockerOverview, type NodeLiveStatus, type ReachRequest, type SSHCredentials, type SSHTestResult } from '../../src/shared/types';
import { address, sampleSpecs, seed, seedVariant, signature } from './seed';
import { sampleRecovery } from './recovery';
import { HEALTH_SCENARIOS, RECOVERY_SCENARIOS, REMOVAL_SCENARIOS, type SimulationState } from '../../src/shared/simulation-states';
import { MULTI_PROTOCOL_READY } from '../../src/main/services/chain';
import { PREBUILT_IMAGE_TAG } from '../../src/main/services/prebuilt-image';
import {
  earningsQuery,
  earningsSummary,
  readEarningsNodes,
  readEarningsMonths,
  readPayouts,
  readReceiptFees,
  noteFeeRate,
} from '../../src/main/services/earnings';
import {
  usageQuery,
  readUsageSummary,
  readUsageUsers,
  readUsageSessions,
  readUsageNodes,
  readUsageMonths,
  exportUsageCsv,
  reportCsv,
} from '../../src/main/services/usage';
import { readReportHistory } from '../../src/main/services/report-history';
import { paymentsQuery, readPayments } from '../../src/main/services/payments';
import { subscriptionsView, subscriptionRowsCsv } from '../../src/main/services/subscriptions';
import { exportEarningsTable } from '../../src/main/services/earnings-export';
import { getSettings, updateSettings } from '../../src/main/services/settings';
import { validateHostPort } from '../../src/main/services/validate';
import { withWalletScope } from '../../src/main/services/wallet-scope';
import { rangeWindow } from '../../src/shared/earnings-range';
import { isAppPage } from '../../src/main/services/window-guard';
import { verifyRun, verifyStatus } from '../../src/main/services/github-verify';
import { judgeNetwork, type NetworkFacts, type NodeNetwork, type OutsideCheck, type RelayStatus } from '../../src/shared/network';
import { IPC_UPDATER, type UpdaterState } from '../../src/shared/updater-types';
import { MAIN_COMMANDS } from '../../src/main/services/cli-registry';
import { sampleChainHealth, sampleDockerDesktop, sampleNodeEvents, sampleNodeHistory, sampleNodeLogs, sampleRpcUsage, sampleSlot, sampleSystemReport, sampleSystemStats } from './workspace-data';

const integrated = process.argv.includes('--node-manager-simulation');
// Screen inspection's `ui.data`: each data set keeps its own seeded ledger.
const variant = seedVariant(process.env.SNM_SIM_DATASET);
const suffix = variant === 'normal' ? '' : '-' + variant;
// A separate seed keeps the revised venue, session, receipt and payout data in sync.
const LEDGER_PREFIX = 'sample-ledger-workspace';
const workspace = app.getPath('userData');
const profile = integrated ? path.join(workspace, LEDGER_PREFIX + suffix) : path.join(__dirname, 'profile-workspace' + suffix);
// Each seed revision got a new folder and the old ones stayed (1.1 GB found). Data sets of this revision are kept.
if (integrated) void dropOldLedgers().catch((err: unknown) => console.warn('old sample ledgers not checked', (err as Error).message));
async function dropOldLedgers(): Promise<void> {
  const entries = await fs.readdir(workspace, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith('sample-ledger') || entry.name.startsWith(LEDGER_PREFIX)) continue;
    await fs.rm(path.join(workspace, entry.name), { recursive: true, force: true })
      .catch((err: unknown) => console.warn('old sample ledger not removed', entry.name, (err as Error).message));
  }
}
mkdirSync(profile, { recursive: true });
app.setPath('userData', profile);
app.setPath('sessionData', profile);
app.setName('dVPN Report Simulation');
const verify = process.argv.includes('--verify');
const outputDir = integrated ? path.join(app.getAppPath(), 'out') : path.join(process.cwd(), 'out');
const page = { file: path.join(outputDir, 'renderer/index.html'), devUrl: integrated && !app.isPackaged ? process.env.ELECTRON_RENDERER_URL : undefined };
if (integrated) process.once('disconnect', () => app.exit(0));

async function start() {
  const { wallet, nodes, end, db } = await seed(variant);
  const clock = end + 1;
  const one = (sql: string) => db.prepare(sql).pluck().get();
  console.log('Synthetic ledger', {
    nodes: one('SELECT count(*) FROM earn_nodes'),
    sessions: one('SELECT count(*) FROM use_sessions'),
    wallets: one('SELECT count(DISTINCT user) FROM use_sessions'),
    payments: one('SELECT count(*) FROM earn_payments'),
    withdrawals: one('SELECT count(*) FROM earn_payouts'),
    providers: one('SELECT count(*) FROM sub_providers'),
    plans: one('SELECT count(*) FROM sub_plans'),
    leases: one('SELECT count(*) FROM sub_leases'),
    through: new Date(end).toISOString(),
  });
  const statuses = new Map<string, NodeLiveStatus>();
  const nodeFees = db.prepare('SELECT node_id, SUM(fee) fee FROM earn_payments GROUP BY node_id').all() as { node_id: string; fee: number }[];
  const feesByNode = new Map(nodeFees.map(row => [row.node_id, row.fee / 1e6]));
  for (const node of nodes) {
    const active = db
      .prepare('SELECT session_id id,user,rx,tx,time_to-started seconds,protocol,channel FROM use_sessions WHERE node_id=? AND closed=0')
      .all(node.id) as Array<{ id: string; user: string | null; rx: number; tx: number; seconds: number; protocol: string; channel: string }>;
    const balance = db.prepare('SELECT total,last FROM earn_state WHERE node_id=?').get(node.id) as {
      total: number;
      last: number;
    };
    const users = [...new Set(active.flatMap((s) => (s.user ? [s.user] : [])))];
    const open = node.status === 'online';
    statuses.set(node.id, {
      nodeId: node.id,
      reachable: open,
      answers: open,
      checkedAt: end,
      chainStatus: 'listed',
      chainAddress: node.nodePda,
      chainProtocols: node.serviceTypes,
      chainPrices: { perGb: node.gigabytePriceDVPN, perHour: node.hourlyPriceDVPN, leasePerHour: node.leaseHourlyPriceDVPN ?? node.hourlyPriceDVPN },
      chainHeight: sampleSlot,
      chainUri: `https://${node.host ?? '203.0.113.42'}:${node.port}`,
      apiLatencyMs: node.target === 'local' ? 14 : 42,
      bondDVPN: 1,
      feesAccruedDVPN: feesByNode.get(node.id),
      unnamedSessions: active.filter(s => !s.user).length,
      uptimeMs: open ? 12 * 86400000 : 0,
      lastStatusAt: new Date(end).toISOString(),
      sessions: active.length,
      users,
      payers: users,
      bytesIn: active.reduce((sum, s) => sum + s.rx, 0),
      bytesOut: active.reduce((sum, s) => sum + s.tx, 0),
      activeSubscriptions: active.map((s) => ({
        id: s.id,
        protocol: s.protocol,
        position: s.channel,
        peerId: s.id,
        user: s.user ?? undefined,
        subscriber: s.user ?? '',
        subscriberShort: s.user?.slice(0, 8) ?? '—',
        bytesIn: s.rx,
        bytesOut: s.tx,
        durationSeconds: s.seconds,
      })),
      linkedPlans: db
        .prepare(
          "SELECT address id,provider,'tDVPN' denom,(escrow-redeemed)/1000000.0 price,escrow/1000000.0 escrowDVPN,redeemed/1000000.0 redeemedDVPN,opened*1000 openedAtMs,CAST((?-opened*1000)/86400000 AS INTEGER) durationDays,'open' status FROM sub_leases WHERE node_id=? AND ended_at IS NULL",
        )
        .all(end, node.id) as NodeLiveStatus['linkedPlans'],
      logTail: sampleNodeLogs(node, end, active.length),
      earnedDVPN: balance.total / 1e6,
      revenueDVPN: balance.last / 1e6,
      uncollectedDVPN: open ? 3.5 : undefined,
      uncollectedLeaseDVPN: open ? 1.25 : undefined,
      vouchersReadAt: open ? end : undefined,
    });
  }
  const subscriptions = () => withWalletScope(() => subscriptionsView(nodes, clock));
  const output = path.join(profile, 'exports');
  async function save(name: string, contents: string, extension: 'csv' | 'json' | 'txt' | 'log' = 'csv') {
    await fs.mkdir(output, { recursive: true });
    const file = path.join(output, name.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 100) + '-' + randomUUID() + '.' + extension);
    await fs.writeFile(file, contents, 'utf8');
    return { ok: true, path: file };
  }
  // Simulation handlers use only the isolated profile, sample values and local exports.
  const push = (event: string, payload: unknown) => {
    if (integrated) { if (process.connected) process.send?.({ event, payload }); }
    else for (const window of BrowserWindow.getAllWindows()) window.webContents.send(event, payload);
  };
  const reads = new Map<string, (...args: any[]) => unknown>();
  const handle = (channel: string, read: (...args: any[]) => unknown) => {
    if (integrated) { reads.set(channel, read); return; }
    ipcMain.handle(channel, (event, ...args) => {
      if (!event.senderFrame || event.senderFrame.parent || !isAppPage(event.senderFrame.url, page)) throw new Error('Window unavailable');
      return read(...args);
    });
  };
  handle(IPC.SIMULATION_SWITCH, () => { setImmediate(() => app.quit()); });
  handle(IPC.SECURITY_STATUS, () => ({ on: false, locked: false }));
  // The public source is real in both modes; there is no sample of it.
  handle(IPC.VERIFY_STATUS, () => verifyStatus());
  handle(IPC.VERIFY_RUN, (force) => verifyRun(force === true));
  handle(IPC.WALLET_GET, () => wallet);
  handle(IPC.WALLET_QR, (text: string) => QRCode.toString(text, {
    type: 'svg', errorCorrectionLevel: 'M', margin: 1, color: { dark: '#0B1020', light: '#FFFFFF' },
  }));
  handle(IPC.WALLET_REFRESH_BALANCE, () => wallet);
  const overrides = new Map<string, ReturnType<typeof sampleNodeState>>();
  const recovery = sampleRecovery(variant, end, address, signature, {
    nodes, statuses, overrides,
    changed(restored = []) {
      push(IPC.NODES_CHANGED, null);
      for (const status of restored) {
        push(IPC.NODES_LIVE_STATUS, { wallet: wallet.address, nodeId: status.nodeId, status });
      }
    },
  });
  const { displayed: displayedNodes, statusAt: currentStatus, nodeAt: findNode } = recovery;
  handle(IPC.SIMULATION_NODE_STATE, (id, state) => {
    const node = nodes.find(sample => sample.id === id);
    const live = statuses.get(id);
    if (!node || !live || !isSimulationState(state)) throw new Error('Unknown sample node or state');
    const snapshot = sampleNodeState(node, live, state, Date.now());
    if (state === 'default') overrides.delete(id);
    else overrides.set(id, snapshot);
    return { node: snapshot.node, status: snapshot.status.superseded ? null : { ...snapshot.status, checkedAt: Date.now() } };
  });
  // `errors` data set: every named state on its own node.
  if (variant === 'errors') {
    const states = [...Object.keys(HEALTH_SCENARIOS), ...Object.keys(REMOVAL_SCENARIOS), ...Object.keys(RECOVERY_SCENARIOS)] as SimulationState[];
    nodes.forEach((node, i) => {
      const live = statuses.get(node.id);
      if (live && i < states.length) overrides.set(node.id, sampleNodeState(node, live, states[i], Date.now()));
    });
  }
  handle(IPC.NODES_LIST, displayedNodes);
  handle(IPC.NODES_GET, id => findNode(id) ?? null);
  handle(IPC.NODES_SSH_STATUS, recovery.sshConnected);
  const loginUsers = ['operator', 'ubuntu', 'admin', 'deploy', 'node-manager'];
  const loginLimit = variant === 'large' ? 64 : variant === 'tiny' ? 2 : 24;
  let savedLogins = recovery.servers().slice(0, loginLimit).map(({ host, port }, index) => ({
    host,
    port,
    username: loginUsers[index % loginUsers.length],
    method: index % 3 === 1 ? 'password' : 'key',
    savedAt: new Date(end - index * 3_600_000).toISOString(),
  }));
  handle(IPC.NODES_DISCOVERED, recovery.discovered);
  handle(IPC.NODES_DISCOVER, () => {
    const found = recovery.discovered();
    return { found, fundedOnly: 0, alreadyManaged: nodes.length, scannedTxs: nodes.length + found.length };
  });
  handle(IPC.NODES_RECOVERY_SERVERS, recovery.servers);
  handle(IPC.NODES_RETRY_REMOVAL, recovery.retryRemoval);
  handle(IPC.NODES_FORGET_SERVER, recovery.forgetServer);
  handle(IPC.SSH_FORGET_HOST_KEY, (request: { host: string; port?: number }) => {
    const { host, port } = validateHostPort(request?.host, request?.port);
    return recovery.forgetHostKey(host, port);
  });
  handle(IPC.SIMULATION_CONNECT_SERVER, async (address: string, sshPort: number) => {
    const { host, port } = validateHostPort(address, sshPort);
    // Leave time to stop a bulk run between sample targets.
    await delay(400);
    return recovery.connect(host, port);
  });
  handle(IPC.SSH_LOGINS_LIST, () => savedLogins);
  handle(IPC.SSH_LOGINS_FORGET, (host, port = 22) => {
    const count = savedLogins.length;
    savedLogins = savedLogins.filter(login => login.host !== host || login.port !== port);
    return { removed: savedLogins.length < count };
  });
  handle(IPC.NODES_OTHER_LOCAL, () => []);
  let engineRunning = true;
  const desktop = sampleDockerDesktop;
  handle(IPC.DOCKER_OVERVIEW, (): DockerOverview => {
    if (!engineRunning) return { reachable: false, reason: 'desktop-not-running', desktop,
      containers: { total: 0, running: 0, paused: 0, stopped: 0 }, images: { count: 0, sizeBytes: 0 },
      sentinelContainers: [], sentinelImages: [] };
    const createdUnix = Math.floor(end / 1000) - 86400 * 4;
    const sentinelContainers = displayedNodes().filter(node => node.target === 'local').map((node, i) => ({
      id: node.id, name: 'sentinel-sol-' + node.id.slice(0, 12), image: PREBUILT_IMAGE_TAG,
      state: node.status === 'online' ? 'running' : 'exited',
      status: node.status === 'online' ? 'Up 4 days' : 'Exited (0)', createdUnix,
      publishedPorts: node.status === 'online' ? [String(20010 + i) + '/udp'] : [],
    }));
    const total = sentinelContainers.length + 1;
    const running = sentinelContainers.filter(c => c.state === 'running').length + 1;
    return { reachable: true, desktop, version: '29.4.0', apiVersion: '1.54', os: 'Docker Desktop', arch: 'x86_64',
      kernel: '6.6.87.2-microsoft-standard-WSL2', rootDir: '/var/lib/docker', storageDriver: 'overlayfs',
      loggingDriver: 'json-file', defaultRuntime: 'runc', totalMemoryMb: 7987, ncpu: 8,
      containers: { total, running, paused: 0, stopped: total - running }, images: { count: 3, sizeBytes: 812000000 },
      sentinelContainers, sentinelImages: [
        { id: 'sample-current', tag: PREBUILT_IMAGE_TAG, sizeBytes: 345400000, createdUnix, containerCount: sentinelContainers.length },
        { id: 'sample-previous', tag: 'node-manager/dvpnd:prebuilt-0.3.9', sizeBytes: 345380000, createdUnix: createdUnix - 259200, containerCount: 0 },
      ] };
  });
  handle(IPC.DOCKER_DISK_SPACE, () => ({
    images: { count: 3, bytes: 517000000, reclaimable: 56000000 },
    containers: { count: displayedNodes().filter(n => n.target === 'local').length + 1, bytes: 7200000, reclaimable: 0 },
    volumes: { count: 2, bytes: 83000000, reclaimable: 0 }, buildCache: { count: 12, bytes: 114000000, reclaimable: 28000000 },
  }));
  handle(IPC.DOCKER_FORCE_QUIT, () => { engineRunning = false; return { quit: true, steps: [{ name: 'Docker Desktop', ok: true }] }; });
  handle(IPC.DOCKER_START, () => { engineRunning = true; return { started: true }; });
  handle(IPC.DOCKER_PRUNE, () => ({ removed: 0, reclaimedBytes: 0 }));
  handle(IPC.DOCKER_STOP_ALL_SENTINEL, () => {
    const active = displayedNodes().filter(n => n.target === 'local' && n.status === 'online');
    for (const node of active) overrides.set(node.id, sampleNodeState(node, statuses.get(node.id)!, 'stopped', Date.now()));
    return { stopped: active.length, failed: 0 };
  });
  handle(IPC.NODES_STATUS, id => {
    const override = overrides.get(id)?.status;
    const status = override ?? statuses.get(id);
    if (!status) throw new Error('Node not found.');
    const now = Date.now();
    return {
      ...status, checkedAt: now, chainCheckedAt: now, openLeases: status.linkedPlans.length,
      listingExpiresAt: override ? status.listingExpiresAt : new Date(now + 36 * 60_000).toISOString(),
    };
  });
  handle(IPC.NODES_HISTORY, (id, window) => {
    const node = findNode(id);
    return node ? sampleNodeHistory(db, node, window, clock) : [];
  });
  handle(IPC.NODES_VIEWING, () => undefined);
  handle(IPC.NODES_LOGS, id => (overrides.get(id)?.status ?? statuses.get(id))?.logTail ?? []);
  handle(IPC.NODES_EXPORT_LOGS, async request => {
    const node = findNode(request.nodeId);
    if (!node) return { ok: false, error: 'Node not found.' };
    const lines = currentStatus(node.id)?.logTail ?? [];
    const format = request.format === 'json' ? 'json' : request.format === 'log' ? 'log' : 'txt';
    return save('node-logs-' + node.moniker, format === 'json' ? JSON.stringify({ lines }, null, 2) : lines.join('\n'), format);
  });
  handle(IPC.NODES_INSPECT, id => {
    const node = findNode(id);
    const status = overrides.get(id)?.status ?? statuses.get(id);
    if (!node || !status) return { reachable: false, discoverable: false, error: 'Node not found.' };
    return { inspect: { address: node.nodePda, uri: status.chainUri, specs: node.specs, protocols: node.serviceTypes },
      reachable: status.reachable, tlsPinMatches: status.reachable, discoverable: status.chainStatus === 'listed', answersOnHost: status.answers };
  });
  handle(IPC.NODES_LEASES, id => currentStatus(id)?.linkedPlans ?? []);
  handle(IPC.NODES_SESSIONS, id => currentStatus(id)?.activeSubscriptions ?? []);
  handle(IPC.NODES_REAP_STUCK, () => 0);
  handle(IPC.CHAIN_HOST_GET, () => null);
  // One fixed answer, as the real store gives: a time made on every read moved its seconds between the kept answer and
  // the fresh read, so Wallet drew "next return after …:22" and then "…:27" (god mode VISIBLE_VALUE_REWRITTEN).
  const testEscrow = {
    channels: 3, open: 2, refundPending: true, lastSweepAt: Date.now() - 300_000,
    nextMaturesAt: new Date(Date.now() + 25 * 60_000).toISOString(),
  };
  handle(IPC.TEST_ESCROW_STATUS, () => ({ ...testEscrow }));
  const payouts = await readPayouts('all', undefined, clock);
  const events: AppEvent[] = payouts.map(payout => ({
    id: payout.id, kind: 'withdraw-sent', title: 'Withdrawal', subtitle: payout.moniker,
    timestamp: new Date(payout.at).toISOString(), amountDVPN: payout.amount,
    wallet: wallet.address ?? undefined, relatedNodeId: payout.nodeId, txHash: payout.txHash,
  }));
  events.push(
    ...nodes.flatMap(node => sampleNodeEvents(node, wallet.address ?? undefined)),
    { id: 'sample-wallet-created', kind: 'wallet-created', title: 'App wallet created', subtitle: 'Sample operator wallet',
      timestamp: wallet.createdAt ?? new Date(end).toISOString(), wallet: wallet.address ?? undefined },
  );
  events.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
  handle(IPC.EVENTS_LIST, (limit?: number) => events.slice(0, limit));
  handle(IPC.SETTINGS_GET, async () => ({ ...(await getSettings()), seenOnboarding: true }));
  handle(IPC.SETTINGS_SET, async patch => ({ ...(await updateSettings(patch)), seenOnboarding: true }));
  handle(IPC.CHAIN_HEALTH, async () => sampleChainHealth((await getSettings()).rpcUrls));
  handle(IPC.RPC_USAGE, async () => sampleRpcUsage((await getSettings()).rpcUrls, Date.now()));
  handle(IPC.RPC_OLD_NODES, () => ({ nodes: Math.min(3, nodes.length) }));
  handle(IPC.SYSTEM_LOW_GRAPHICS, () => false);
  handle(IPC.SYSTEM_SET_LANGUAGE, () => true);
  const systemReport = () => sampleSystemReport(process.platform, engineRunning);
  handle(IPC.SYSTEM_REPORT, systemReport);
  handle(IPC.SYSTEM_DIAGNOSTICS, () => save('simulation-diagnostics', JSON.stringify(systemReport(), null, 2), 'json'));
  let statsTimer: ReturnType<typeof setTimeout> | undefined;
  const sampleStats = () => {
    push(IPC.SYSTEM_LIVE_STATS, sampleSystemStats(systemReport(), Date.now()));
    statsTimer = setTimeout(sampleStats, 1_000);
    statsTimer.unref();
  };
  handle(IPC.SYSTEM_LIVE_STATS_START, () => {
    if (!statsTimer) sampleStats();
    return { ok: true };
  });
  handle(IPC.SYSTEM_LIVE_STATS_STOP, () => {
    clearTimeout(statsTimer);
    statsTimer = undefined;
    return { ok: true };
  });
  let update: UpdaterState = { stage: 'up-to-date', version: app.getVersion(), checkedAt: end };
  handle(IPC_UPDATER.STATUS, () => update);
  handle(IPC_UPDATER.CHECK, () => (update = { ...update, checkedAt: Date.now() }));
  const commands = MAIN_COMMANDS.map(({ name, group, summary, usage, args }) => ({ name, group, summary, usage, args }));
  const cliOff: CliServerState = { status: 'off', endpoint: null, sessionStartedAt: null, discoveryPath: null, error: null };
  let cli = cliOff;
  let cliSequence = 0;
  const sampleCommand = (line: string): CliRunResult => {
    const name = typeof line === 'string' ? line.trim().split(/\s+/, 1)[0] : '';
    switch (name) {
      case 'help': return { ok: true, text: commands.map(command => command.usage).join('\n') };
      case 'nodes.list': return { ok: true, text: JSON.stringify(displayedNodes().map(({ id, moniker, status }) => ({ id, moniker, status })), null, 2) };
      case 'wallet.get':
      case 'wallet.refreshBalance': return { ok: true, text: JSON.stringify(wallet, null, 2) };
      case 'system.report': return { ok: true, text: JSON.stringify(systemReport(), null, 2) };
      default: return { ok: false, text: '', error: 'This command has no Simulation example.' };
    }
  };
  handle(IPC.CLI_COMMANDS, () => commands);
  handle(IPC.CLI_STATUS, () => cli);
  handle(IPC.CLI_START, () => (cli = { ...cliOff, status: 'app-active', sessionStartedAt: new Date().toISOString() }));
  handle(IPC.CLI_STOP, () => (cli = cliOff));
  handle(IPC.CLI_EXEC, sampleCommand);
  handle(IPC.CLI_RUN, line => {
    const result = sampleCommand(line);
    const stream = { ts: new Date().toISOString(), source: 'app', wallet: wallet.address };
    push(IPC.CLI_STREAM, { ...stream, seq: ++cliSequence, kind: 'input', text: line });
    push(IPC.CLI_STREAM, { ...stream, seq: ++cliSequence, kind: result.ok ? 'ok' : 'err', text: result.ok ? result.text : result.error });
    return result;
  });
  const deployments = new Map<string, DeployProgress>();
  handle(IPC.DEPLOY_STATUS, (jobId?: string) => jobId ? deployments.get(jobId) ?? null : [...deployments.values()]);
  handle(IPC.DEPLOY_START, (request: DeployRequest) => {
    const template = nodes[0];
    const jobId = randomUUID();
    const nodeId = randomUUID();
    const now = Date.now();
    const node = {
      ...template, id: nodeId, name: request.moniker, moniker: request.moniker, target: request.target,
      host: request.target === 'remote' ? request.ssh?.host : undefined, country: request.country ?? template.country,
      status: 'online' as const, port: request.port, balanceDVPN: 45, balanceSOL: 0.12,
      createdAt: new Date(now).toISOString(), nodePda: address(nodeId + '/node'), operatorAddress: address(nodeId + '/operator'),
      openTx: signature(nodeId + '/open'), specsTxHash: signature(nodeId + '/specs'), specsPublishedAt: now,
      gigabytePriceDVPN: request.gigabytePriceDVPN, hourlyPriceDVPN: request.hourlyPriceDVPN,
      leaseHourlyPriceDVPN: request.leaseHourlyPriceDVPN, serviceType: request.serviceType,
      serviceTypes: request.serviceTypes ?? [request.serviceType],
    };
    const frame: DeployProgress = { jobId, nodeId, phase: 'done', percent: 100, wallet: wallet.address ?? undefined,
      message: 'Node is listed', log: `${node.moniker} is listed on Solana devnet (Simulation)`,
      operatorAddress: node.operatorAddress, txSig: node.openTx };
    nodes.unshift(node);
    statuses.set(node.id, {
      nodeId, reachable: true, answers: true, chainStatus: 'listed', chainAddress: node.nodePda,
      chainHeight: sampleSlot, bondDVPN: 1, lastStatusAt: node.createdAt, uptimeMs: 1_000,
      sessions: 0, bytesIn: 0, bytesOut: 0, activeSubscriptions: [], linkedPlans: [], logTail: [frame.log],
    });
    events.unshift(...sampleNodeEvents(node, wallet.address ?? undefined).reverse());
    deployments.set(jobId, frame);
    push(IPC.DEPLOY_PROGRESS, frame);
    push(IPC.NODES_CHANGED, null);
    push(IPC.EVENTS_CHANGED, null);
    return { jobId, nodeId };
  });
  handle(IPC.DEPLOY_CANCEL, () => false);
  handle(IPC.SSH_TEST, (login: SSHCredentials, includeCapacity: boolean, reach?: ReachRequest): SSHTestResult => ({
    ok: true, message: 'Connected', osInfo: 'Ubuntu 24.04 LTS', latencyMs: 28,
    capacity: includeCapacity ? { cpuModel: sampleSpecs.cpu, hostCores: 8, hostMemoryMb: 16_384, dockerCores: 8, dockerMemoryMb: 16_384 } : undefined,
    reach: reach ? { ok: true, address: reach.address || login.host,
      ports: Array.from({ length: Math.max(0, Math.min(64, reach.count)) }, (_, i) => reach.first + i), tcpBlocked: [], udpBlocked: [], busy: [] } : undefined,
  }));
  handle(IPC.DEPLOY_CAPABILITIES, () => ({ multiProtocol: MULTI_PROTOCOL_READY, imageTag: PREBUILT_IMAGE_TAG }));
  const facts: NetworkFacts = {
    checkedAt: new Date(end).toISOString(), online: true, localIp: '192.0.2.10', gateway: '192.0.2.1', publicIp: '203.0.113.42',
    route: [{ ttl: 1, ip: '192.0.2.1' }, { ttl: 2, ip: '198.51.100.1', reached: true }],
    ownRoute: [{ ttl: 1, ip: '192.0.2.1' }, { ttl: 2, ip: '203.0.113.42', reached: true }],
    dns: ['192.0.2.53', '198.51.100.53'], missing: [], provider: 'Example ISP', asn: 64496, country: 'US', city: 'New York',
    router: { model: 'Example Edge Router', wanIp: '203.0.113.42' },
    adapter: { name: 'Ethernet', kind: 'wired', speedMbps: 1000, mtu: 1500 }, latencyMs: 14,
    details: { docker: true, udp: 'same', ipv6Works: true, ipv6: '2001:db8::42', firewall: { name: 'System firewall', on: true } },
  };
  const outsideCheck = (host: string, port: number, reachable = true): OutsideCheck => ({
    host, port, state: reachable ? 'open' : 'closed',
    from: reachable ? ['Frankfurt, DE', 'New York, US'] : [], tried: ['Frankfurt, DE', 'New York, US'], at: new Date().toISOString(),
  });
  const networkStatus = () => {
    const current = { ...facts, checkedAt: new Date().toISOString(), details: { ...facts.details!, docker: engineRunning } };
    const outside = outsideCheck(current.publicIp!, 20010);
    return { facts: current, outside, verdict: judgeNetwork(current, outside) };
  };
  handle(IPC.NETWORK_STATUS, networkStatus);
  handle(IPC.NETWORK_CHECK_PORT, port => outsideCheck(facts.publicIp!, port));
  handle(IPC.NETWORK_OPEN_PORTS, range => ({ ok: true, opened: [`${range.first}-${range.last} TCP`, `${range.first}-${range.last} UDP`] }));
  handle(IPC.NETWORK_NODE, (id) => {
    const node = displayedNodes().find(one => one.id === id);
    if (!node) throw new Error('Node not found.');
    const sampleStatus = overrides.get(id)?.status;
    if (node.target === 'remote' && sampleStatus?.sshDisconnected) return {
      place: 'server', address: node.host, code: 'unknown', facts: { route: [], ownRoute: [], dns: [], missing: [], checkedAt: new Date().toISOString(), online: !sampleStatus.serverDown },
      problem: { code: sampleStatus.serverDown ? 'failed' : 'login', message: sampleStatus.serverDown ? 'Server off' : 'SSH login required' },
    } satisfies NodeNetwork;
    if (node.target === 'local') {
      const status = networkStatus();
      return { place: 'here', address: node.remoteUrl ?? facts.publicIp, facts: status.facts, code: status.verdict.code } satisfies NodeNetwork;
    }
    const remoteFacts: NetworkFacts = {
      ...facts, checkedAt: new Date().toISOString(), localIp: '198.51.100.8', gateway: '198.51.100.1',
      publicIp: node.host, provider: 'Example Cloud', country: node.country, latencyMs: 2, router: undefined,
      adapter: { name: 'ens4', kind: 'other', speedMbps: 1000, mtu: 1460 }, dns: ['198.51.100.2'],
      details: { docker: true, udp: 'same', ipv6Works: true, ipv6: '2001:db8:2::8', firewall: { name: 'UFW', on: true } },
    };
    return {
      place: 'server', address: node.host, facts: remoteFacts,
      code: judgeNetwork(remoteFacts, outsideCheck(node.host ?? '', node.port, sampleStatus?.reachable ?? node.status === 'online')).code,
    } satisfies NodeNetwork;
  });
  handle(IPC.NETWORK_CHECK_NODE, (id) => {
    const node = displayedNodes().find(one => one.id === id);
    if (!node) throw new Error('Node not found.');
    const reachable = overrides.get(id)?.status.reachable ?? node.status === 'online';
    return outsideCheck(node.remoteUrl || (node.target === 'local' ? facts.publicIp! : node.host ?? ''), node.port, reachable);
  });
  const relayedNodes = nodes.filter(node => node.target === 'local' && node.remoteUrl);
  const relay = {
    host: '198.51.100.44', publicIp: '198.51.100.44', sshPort: 22, username: 'operator',
    ranges: relayedNodes.map(node => ({ first: node.port, last: node.port + (node.portCount ?? 5) - 1 })),
    setupAt: new Date(end - 4 * 86400000).toISOString(),
  };
  handle(IPC.RELAY_STATUS, (): RelayStatus => ({
    state: engineRunning ? 'working' : 'docker-off', relay, nodeIds: relayedNodes.map(node => node.id),
    handshakeAgeSec: engineRunning ? 24 : undefined, receivedBytes: 5_318_442_240, sentBytes: 1_154_809_856, otherNodes: 0,
  }));
  handle(IPC.RELAY_RECHECK, () => ({ ok: engineRunning, relay, ports: { ok: engineRunning, tunnel: engineRunning, tcpBlocked: [], udpBlocked: [] } }));
  handle(IPC.NETWORK_NODES, () => ({
    fetchedAt: end,
    nodes: displayedNodes().filter(node => node.registeredOnChain && overrides.get(node.id)?.status.chainStatus !== 'not-found').map(node => ({
      address: node.nodePda, owner: node.operatorAddress, country: node.country, listed: (overrides.get(node.id)?.status ?? statuses.get(node.id))?.chainStatus === 'listed', protocols: 63,
    })),
  }));
  handle(IPC.EARNINGS_SUMMARY, (q, at = clock) =>
    withWalletScope(() => ({ ...earningsSummary(earningsQuery(q), at), feeBps: 200 })),
  );
  noteFeeRate(200);
  handle(IPC.EARNINGS_NODES, (range, at = clock, nodeId) => readEarningsNodes(range, at, nodeId));
  handle(IPC.EARNINGS_PAYOUTS, (range, id, at = clock) => readPayouts(range, id, at));
  handle(IPC.EARNINGS_MONTHS, readEarningsMonths);
  handle(IPC.EARNINGS_PAYMENTS, (q, at = clock) => readPayments(paymentsQuery(q), at));
  handle(IPC.EARNINGS_FEES, (q, at = clock) => readReceiptFees(earningsQuery(q), at));
  handle(IPC.EARNINGS_SUBSCRIPTIONS, subscriptions);
  handle(IPC.EARNINGS_VERIFY_RECEIPTS, (query, at = clock) => {
    const { range, nodeId } = earningsQuery(query);
    const { start, end: through } = rangeWindow(range, at, 0);
    // No independent chain exists for these receipts. Exercise the recorded-only review state.
    const rows = db
      .prepare(
        `SELECT n.node_id nodeId,n.moniker name,COUNT(p.signature) recordOnly
      FROM earn_nodes n LEFT JOIN earn_payments p ON p.node_id=n.node_id AND p.ts>=? AND p.ts<?
      WHERE (? IS NULL OR n.node_id=?) GROUP BY n.node_id ORDER BY n.moniker`,
      )
      .all(start, through, nodeId ?? null, nodeId ?? null);
    return {
      from: start,
      through,
      nodes: rows.map((row) => ({
        ...(row as object),
        history: 'rpc-unavailable',
        unreadable: 0,
        matched: 0,
        chainOnly: 0,
        different: 0,
        fees: 0,
      })),
    };
  });
  handle(IPC.EARNINGS_CANCEL_RECEIPT_CHECK, () => undefined);
  handle(IPC.USAGE_SUMMARY, (q, at = clock) => readUsageSummary(usageQuery(q), at));
  handle(IPC.USAGE_NODES, (q, at = clock) => readUsageNodes(usageQuery(q), at));
  handle(IPC.USAGE_USERS, (q, page, at = clock) => readUsageUsers(usageQuery(q), page, at));
  handle(IPC.USAGE_SESSIONS, (q, page, at = clock) => readUsageSessions(usageQuery(q), page, at));
  handle(IPC.USAGE_MONTHS, (q) => readUsageMonths(usageQuery(q)));
  handle(IPC.REPORT_HISTORY, (q) => readReportHistory(q, clock));
  handle(IPC.USAGE_EXPORT, async (q, what, selection, at = clock) =>
    save(what, await exportUsageCsv(what, usageQuery(q), selection, at)),
  );
  handle(IPC.EARNINGS_EXPORT, async (range, what, id, search, at = clock) =>
    save(
      what,
      what === 'leases'
        ? subscriptionRowsCsv(await subscriptions(), id, search)
        : await withWalletScope(() => exportEarningsTable(what, range, id, search, at)),
    ),
  );
  handle(IPC.REPORT_TABLE_EXPORT, (name, table) => save(name, reportCsv(table.columns, table.rows)));
  if (integrated) {
    process.on('message', async (message: 'close-sample' | { id: number; channel: string; args: unknown[] }) => {
      if (message === 'close-sample') { app.exit(0); return; }
      const { id, channel, args } = message;
      const read = reads.get(channel);
      try {
        if (!read) throw new Error('Unavailable in simulation');
        const value = await read(...args);
        if (process.connected) process.send?.({ id, value });
      } catch (error) {
        if (process.connected) process.send?.({ id, error: error instanceof Error ? error.message : String(error) });
      }
    });
    process.send?.({ channels: Array.from(reads.keys()) });
    return;
  }
  const win = new BrowserWindow({
    title: 'Sentinel Node Manager (Simulation)',
    width: 1366,
    height: 870,
    show: false,
    autoHideMenuBar: true,
    webPreferences: { preload: path.join(outputDir, 'preload/index.cjs'), contextIsolation: true, sandbox: true, additionalArguments: ['--sample-node-data'] },
  });
  win.on('page-title-updated', (event) => event.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event, url) => { if (!isAppPage(url, page)) event.preventDefault(); });
  win.webContents.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (details, cb) =>
    cb({ cancel: !page.devUrl || new URL(details.url).origin !== new URL(page.devUrl).origin }),
  );
  if (page.devUrl) await win.loadURL(page.devUrl);
  else await win.loadFile(page.file);
  if (!verify) win.show();
  const { openReport, checkReports } = await import('./verify');
  await openReport(win, 'Usage');
  if (verify) {
    await checkReports(win, db);
    app.quit();
  }
}

if (!app.requestSingleInstanceLock()) {
  if (verify) console.error('Close the open simulation before running verification.');
  app.exit(verify ? 1 : 0);
} else {
  app.on('second-instance', () => {
    const win = BrowserWindow.getAllWindows()[0];
    win?.show();
    win?.focus();
  });
  app.on('window-all-closed', () => app.quit());
  app
    .whenReady()
    .then(start)
    .catch((error) => {
      console.error(error);
      app.exit(1);
    });
}

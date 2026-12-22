import type { UsageExport, UsageMonth, UsageNodeRow, UsageQuery, UsageSessionRow, UsageSummary, UsageUserPage, UsageUsers } from '../shared/usage';
import { contextBridge, ipcRenderer } from 'electron';
import { IPC_UPDATER, type UpdaterState } from '../shared/updater-types';
import type { RpcUsage } from '../shared/rpc-usage';
import {
  IPC,
  type AdoptHostResultView,
  type AppEvent,
  type DiscoveredNodeView,
  type DiscoverResultView,
  type RecoveryServerView,
  type AppSettings,
  type ChainHealth,
  type CliRunResult,
  type CliServerState,
  type CliStreamEvent,
  type DeployProgress,
  type DockerOverview,
  type DockerDiskSpace,
  type DeployRequest,
  type DeployedNode,
  type EarningsExport,
  type PaymentsAnswer,
  type PaymentsQuery,
  type EarningsExportResult,
  type EarningsMonth,
  type EarningsNodeRow,
  type EarningsQuery,
  type EarningsRange,
  type EarningsSummary,
  type ReceiptFeeReport,
  type ReceiptVerification,
  type ReceiptCheckProgress,
  type Payout,
  type LiveSystemStats,
  type LocalSystemReport,
  type MetricsSample,
  type MetricsWindow,
  type MnemonicExportResult,
  type NetworkView,
  type NodeLiveStatus,
  type NodeLiveStatusUpdate,
  type NodeLogExportRequest,
  type NodeLogExportResult,
  type NodePlanLink,
  type NodeWithdrawRequest,
  type NodeWithdrawResult,
  type SSHCredentials,
  type SSHTestResult,
  type AppLockStatus,
  type SendTxRequest,
  type SendTxResult,
  type UpdateNodePricingRequest,
  type SetProtocolRequest,
  type SetProtocolsRequest,
  type SetHandshakeDnsRequest,
  type NodeTestResult,
  type PhraseWallets,
  type WalletDraft,
  type WalletState,
  ReachRequest,
} from '../shared/types';
import type { SubscriptionsView } from '../shared/payments';
import type {
  NetworkStatus, NodeNetwork, OutsideCheck, PortRange, RelayLogin, RelayProgress, RelayServerCheck, RelaySetupResult, RelayStatus, RouterPorts,
} from '../shared/network';
import type { VerifyReport } from '../shared/github-verify';
import { cleanIpcError } from '../shared/ipc-error';

const subscribe = <T,>(channel: string, cb: (payload: T) => void): (() => void) => {
  const listener = (_evt: unknown, payload: T) => cb(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
};

// ─── invoke ───
// Every call goes through here so a failed handler reaches the renderer without Electron's prefix.
const sampleData = process.argv.includes('--sample-node-data');
// The Simulation view lives in its own partition, so the language chosen in the live window is handed over at start
// (journeys in German, Arabic, Japanese, Russian: the view opened in English). Read by i18n's saved choice ('locale').
if (sampleData) {
  const chosen = process.argv.find((a) => a.startsWith('--ui-language='))?.slice('--ui-language='.length);
  if (chosen && /^[a-z]{2}$/.test(chosen)) {
    try {
      window.localStorage.setItem('locale', chosen);
    } catch (err) {
      console.warn('[i18n] Simulation view keeps its own language', (err as Error).message);
    }
  }
}
// Reads in flight: screen inspection waits for 0 before it measures (docs/SCREEN-INSPECTION.md).
let pendingCalls = 0;
/** The slowest recent reads (channel, ms), so a page-speed failure names the read that held the page. */
const slowCalls: { channel: string; ms: number; at: number }[] = [];
const inFlight = new Map<number, { channel: string; at: number }>();
let callSeq = 0;
const invoke = (channel: string, ...args: unknown[]): Promise<any> => {
  pendingCalls++;
  const started = Date.now();
  const seq = ++callSeq;
  inFlight.set(seq, { channel, at: started });
  return ipcRenderer.invoke(channel, ...args)
    .catch((err: unknown) => {
      throw cleanIpcError(err, sampleData);
    })
    .finally(() => {
      pendingCalls--;
      inFlight.delete(seq);
      const ms = Date.now() - started;
      if (ms >= 300) {
        slowCalls.push({ channel, ms, at: started });
        if (slowCalls.length > 50) slowCalls.shift();
      }
    });
};

const api = {
  platform: process.platform as NodeJS.Platform,
  simulation: {
    active: sampleData,
    connectServer: (host: string, port: number): Promise<AdoptHostResultView> => invoke(IPC.SIMULATION_CONNECT_SERVER, host, port),
    setNodeState: (id: string, state: import('../shared/simulation-states').SimulationState): Promise<{ node: DeployedNode; status: NodeLiveStatus | null }> =>
      invoke(IPC.SIMULATION_NODE_STATE, id, state),
    switchMode: (): Promise<void> => invoke(IPC.SIMULATION_SWITCH),
  },
  inspect: {
    /** App reads still waiting for an answer. */
    pending: (): number => pendingCalls,
    /** Reads of 300 ms or more that were still running at or after `since` (epoch ms). */
    slow: (since: number): { channel: string; ms: number; at: number }[] => slowCalls.filter(c => c.at + c.ms >= since).map(c => ({ ...c })),
    /** Reads waiting for an answer now, oldest first, with how long they have waited. */
    waiting: (): { channel: string; ms: number }[] => [...inFlight.values()].map(c => ({ channel: c.channel, ms: Date.now() - c.at })),
    /** Screen inspection: is the control port open, and on which port. */
    state: (): Promise<{ on: boolean; port?: number; headless: boolean }> => invoke(IPC.INSPECT_STATE),
  },

  system: {
    report: (includeMemoryHardware = false): Promise<LocalSystemReport> => invoke(IPC.SYSTEM_REPORT, includeMemoryHardware),
    lowGraphics: (): Promise<boolean> => invoke(IPC.SYSTEM_LOW_GRAPHICS),
    /** A recovery phrase was copied: take it off the clipboard after a minute. */
    forgetClipboard: (text: string): Promise<void> => invoke(IPC.SYSTEM_FORGET_CLIPBOARD, text),
    /** Write a line of the window's own console to app.log. Main scrubs, caps and limits it; false = dropped. */
    log: (level: 'error' | 'warn', text: string): Promise<boolean> => invoke(IPC.SYSTEM_RENDERER_LOG, level, text),
    /** Language of the tray menu and save dialogs, which the main process draws. */
    setLanguage: (code: string): Promise<boolean> => invoke(IPC.SYSTEM_SET_LANGUAGE, code),
    exportDiagnostics: (): Promise<{ ok: boolean; path?: string; cancelled?: boolean; error?: string }> =>
      invoke(IPC.SYSTEM_DIAGNOSTICS),
    startLiveStats: (): Promise<{ ok: boolean }> =>
      invoke(IPC.SYSTEM_LIVE_STATS_START),
    stopLiveStats: (): Promise<{ ok: boolean }> =>
      invoke(IPC.SYSTEM_LIVE_STATS_STOP),
    onLiveStats: (cb: (s: LiveSystemStats) => void) =>
      subscribe<LiveSystemStats>(IPC.SYSTEM_LIVE_STATS, cb),
  },

  verify: {
    /** The last check, or null. Reads nothing from GitHub. */
    status: (): Promise<VerifyReport> => invoke(IPC.VERIFY_STATUS),
    run: (force = false): Promise<VerifyReport> => invoke(IPC.VERIFY_RUN, force),
  },

  network: {
    status: (fresh = false, full = false): Promise<NetworkStatus> => invoke(IPC.NETWORK_STATUS, fresh, full),
    checkPort: (port: number): Promise<OutsideCheck> => invoke(IPC.NETWORK_CHECK_PORT, port),
    checkNode: (id: string): Promise<OutsideCheck> => invoke(IPC.NETWORK_CHECK_NODE, id),
    node: (id: string, fresh = false): Promise<NodeNetwork> => invoke(IPC.NETWORK_NODE, id, fresh),
    openPorts: (range: PortRange): Promise<RouterPorts> => invoke(IPC.NETWORK_OPEN_PORTS, range),
    closePorts: (range: PortRange): Promise<{ ok: boolean; closed: number; error?: string }> => invoke(IPC.NETWORK_CLOSE_PORTS, range),
  },

  relay: {
    status: (): Promise<RelayStatus> => invoke(IPC.RELAY_STATUS),
    checkServer: (login: RelayLogin, ranges?: PortRange[]): Promise<RelayServerCheck> => invoke(IPC.RELAY_CHECK_SERVER, login, ranges),
    setup: (login: RelayLogin, opts?: { ranges?: PortRange[]; remember?: boolean; replace?: boolean }): Promise<RelaySetupResult> =>
      invoke(IPC.RELAY_SETUP, login, opts),
    recheck: (login?: RelayLogin): Promise<RelaySetupResult> => invoke(IPC.RELAY_RECHECK, login),
    repair: (login?: RelayLogin, opts?: { replace?: boolean }): Promise<RelaySetupResult> => invoke(IPC.RELAY_REPAIR, login, opts),
    useFor: (nodeId: string): Promise<{ ok: boolean; error?: string }> => invoke(IPC.RELAY_USE_FOR, nodeId),
    remove: (opts?: { login?: RelayLogin; forgetServer?: boolean }): Promise<{ ok: boolean; moved: number; serverCleaned: boolean; serverFailed?: boolean; error?: string }> =>
      invoke(IPC.RELAY_REMOVE, opts),
    onProgress: (cb: (p: RelayProgress) => void) => subscribe<RelayProgress>(IPC.RELAY_PROGRESS, cb),
  },

  docker: {
    /**
     * Attempt to start Docker Desktop (Windows/macOS only). The call
     * returns as soon as the launcher is spawned — the daemon itself
     * takes 10–30 s to come up, so callers should poll `system.report()`
     * afterwards to detect when the engine becomes reachable.
     */
    start: (): Promise<{ started: boolean; launchPath?: string; error?: string }> =>
      invoke(IPC.DOCKER_START),
    overview: (): Promise<DockerOverview> => invoke(IPC.DOCKER_OVERVIEW),
    diskSpace: (): Promise<DockerDiskSpace> => invoke(IPC.DOCKER_DISK_SPACE),
    quit: (): Promise<{ quit: boolean; error?: string }> =>
      invoke(IPC.DOCKER_QUIT),
    forceQuit: (): Promise<{
      quit: boolean;
      steps: { name: string; ok: boolean; detail?: string }[];
      error?: string;
    }> => invoke(IPC.DOCKER_FORCE_QUIT),
    stopAllSentinel: (): Promise<{ stopped: number; failed: number }> =>
      invoke(IPC.DOCKER_STOP_ALL_SENTINEL),
    prune: (): Promise<{ removed: number; reclaimedBytes: number }> =>
      invoke(IPC.DOCKER_PRUNE),
    openSettings: (): Promise<{ ok: boolean; error?: string }> =>
      invoke(IPC.DOCKER_OPEN_SETTINGS),
  },

  settings: {
    get: (): Promise<AppSettings> => invoke(IPC.SETTINGS_GET),
    set: (patch: Partial<AppSettings>): Promise<AppSettings> => invoke(IPC.SETTINGS_SET, patch),
    onChanged: (cb: (next: AppSettings) => void): (() => void) => subscribe(IPC.SETTINGS_CHANGED, cb),
    chainHealth: (now = false): Promise<ChainHealth[]> => invoke(IPC.CHAIN_HEALTH, now),
    rpcUsage: (): Promise<RpcUsage> => invoke(IPC.RPC_USAGE),
    nodesOnOldRpc: (): Promise<{ nodes: number }> => invoke(IPC.RPC_OLD_NODES),
  },

  security: {
    status: (): Promise<AppLockStatus> => invoke(IPC.SECURITY_STATUS),
    unlock: (password: string): Promise<AppLockStatus> => invoke(IPC.SECURITY_UNLOCK, password),
    lock: (): Promise<AppLockStatus> => invoke(IPC.SECURITY_LOCK),
    /** `current` is needed only when a password is already set. */
    setPassword: (next: string, current?: string): Promise<AppLockStatus> => invoke(IPC.SECURITY_SET_PASSWORD, next, current),
    removePassword: (current: string): Promise<AppLockStatus> => invoke(IPC.SECURITY_REMOVE_PASSWORD, current),
    /** Puts what the password protects aside and starts without a wallet. */
    forgetPassword: (): Promise<{ folder: string }> => invoke(IPC.SECURITY_FORGET_PASSWORD),
    onChanged: (cb: (s: AppLockStatus) => void) => subscribe<AppLockStatus>(IPC.SECURITY_CHANGED, cb),
  },

  wallet: {
    get: (): Promise<WalletState> => invoke(IPC.WALLET_GET),
    /** A new phrase to show. Nothing is saved, and the signed-in wallet stays, until `create`. */
    draft: (expected?: string | null): Promise<WalletDraft> => invoke(IPC.WALLET_DRAFT, expected),
    discardDraft: (): Promise<void> => invoke(IPC.WALLET_DRAFT_DISCARD),
    /** Saves the drafted wallet and signs it in, once its phrase was checked. */
    create: (address: string, expected?: string | null): Promise<WalletState> =>
      invoke(IPC.WALLET_CREATE, address, expected),
    /** `path`: an address of `phraseWallets` other than the standard one. */
    restore: (mnemonic: string, expected?: string | null, path?: string): Promise<WalletState> =>
      invoke(IPC.WALLET_RESTORE, mnemonic, expected, path),
    phraseWallets: (mnemonic: string): Promise<PhraseWallets> => invoke(IPC.WALLET_PHRASE_WALLETS, mnemonic),
    /** The signed-in wallet's phrase. `password`: needed when an app password is set. */
    revealPhrase: (password?: string): Promise<string> => invoke(IPC.WALLET_REVEAL_PHRASE, password),
    phraseChecked: (address: string): Promise<WalletState> => invoke(IPC.WALLET_PHRASE_CHECKED, address),
    /** Renames a wallet file that does not open. No `path`: it opened after all. */
    setAsideUnreadable: (): Promise<{ path?: string; wallet: WalletState }> => invoke(IPC.WALLET_SET_ASIDE),
    refreshBalance: (): Promise<WalletState> => invoke(IPC.WALLET_REFRESH_BALANCE),
    send: (req: SendTxRequest): Promise<SendTxResult> => invoke(IPC.WALLET_SEND, req),
    qrSvg: (text: string): Promise<string> => invoke(IPC.WALLET_QR, text),
    logout: (expected?: string | null): Promise<void> => invoke(IPC.WALLET_LOGOUT, expected),
    /** Import a solana-keygen key file; pass the file's text. */
    importKey: (body: string, expected?: string | null): Promise<WalletState> => invoke(IPC.WALLET_IMPORT_KEY, body, expected),
    /** Pushed whenever the main process refreshes or replaces the wallet. */
    onChanged: (cb: (w: WalletState | null) => void) => subscribe<WalletState | null>(IPC.WALLET_CHANGED, cb),
  },

  events: {
    list: (limit?: number): Promise<AppEvent[]> => invoke(IPC.EVENTS_LIST, limit),
    onChanged: (cb: () => void) => subscribe<null>(IPC.EVENTS_CHANGED, cb),
  },

  updater: {
    status: (): Promise<UpdaterState> => invoke(IPC_UPDATER.STATUS),
    check: (): Promise<UpdaterState> => invoke(IPC_UPDATER.CHECK),
    install: (): Promise<{ ok: boolean; error?: string }> =>
      invoke(IPC_UPDATER.INSTALL),
    onChanged: (cb: (s: UpdaterState) => void) =>
      subscribe<UpdaterState>(IPC_UPDATER.CHANGED, cb),
  },

  ssh: {
    test: (creds: SSHCredentials, includeCapacity = false, reach?: ReachRequest): Promise<SSHTestResult> => invoke(IPC.SSH_TEST, creds, includeCapacity, reach),
    forgetHostKey: (req: { host: string; port?: number }): Promise<{ ok: true }> =>
      invoke(IPC.SSH_FORGET_HOST_KEY, req),
  },

  deploy: {
    start: (req: DeployRequest): Promise<{ jobId: string; nodeId: string }> =>
      invoke(IPC.DEPLOY_START, req),
    cancel: (jobId: string): Promise<boolean> => invoke(IPC.DEPLOY_CANCEL, jobId),
    /** What this build can deploy: several protocols per node needs a multi-protocol node image. */
    capabilities: (): Promise<{ multiProtocol: boolean; imageTag: string }> => invoke(IPC.DEPLOY_CAPABILITIES),
    status: (jobId?: string): Promise<DeployProgress | DeployProgress[] | null> =>
      invoke(IPC.DEPLOY_STATUS, jobId),
    onProgress: (cb: (p: DeployProgress) => void) => subscribe<DeployProgress>(IPC.DEPLOY_PROGRESS, cb),
  },

  nodes: {
    list: (): Promise<DeployedNode[]> => invoke(IPC.NODES_LIST),
    get: (id: string): Promise<DeployedNode | null> => invoke(IPC.NODES_GET, id),
    start: (id: string): Promise<void> => invoke(IPC.NODES_START, id),
    restart: (id: string): Promise<void> => invoke(IPC.NODES_RESTART, id),
    stop: (id: string): Promise<void> => invoke(IPC.NODES_STOP, id),
    remove: (id: string): Promise<void> => invoke(IPC.NODES_REMOVE, id),
    reapStuck: (): Promise<number> => invoke(IPC.NODES_REAP_STUCK),
    logs: (id: string): Promise<string[]> => invoke(IPC.NODES_LOGS, id),
    /** This node's page is shown (null: none is): its log tail comes with the background rounds. */
    viewing: (id: string | null): Promise<void> => invoke(IPC.NODES_VIEWING, id),
    exportLogs: (req: NodeLogExportRequest): Promise<NodeLogExportResult> =>
      invoke(IPC.NODES_EXPORT_LOGS, req),
    status: (id: string, fresh = false): Promise<NodeLiveStatus> => invoke(IPC.NODES_STATUS, id, fresh),
    history: (id: string, window: MetricsWindow): Promise<MetricsSample[]> =>
      invoke(IPC.NODES_HISTORY, id, window),
    withdraw: (req: NodeWithdrawRequest): Promise<NodeWithdrawResult> =>
      invoke(IPC.NODES_WITHDRAW, req),
    updatePricing: (req: UpdateNodePricingRequest): Promise<SendTxResult> =>
      invoke(IPC.NODES_UPDATE_PRICING, req),
    publishSpecs: (
      nodeId: string,
      opts?: { force?: boolean },
    ): Promise<{ ok: boolean; txHash?: string; error?: string }> =>
      invoke(IPC.NODES_PUBLISH_SPECS, nodeId, opts),
    backupMnemonic: (nodeId: string, mnemonic: string): Promise<{ ok: boolean; error?: string }> =>
      invoke(IPC.NODES_BACKUP_MNEMONIC, nodeId, mnemonic),
    /** Asks where to save this node's key as a Solana key file. The key never reaches the window. */
    exportKeyFile: (nodeId: string): Promise<MnemonicExportResult> => invoke(IPC.NODES_EXPORT_KEY, nodeId),
    exportMnemonic: (nodeId: string, mnemonic: string): Promise<MnemonicExportResult> =>
      invoke(IPC.NODES_EXPORT_MNEMONIC, nodeId, mnemonic),
    revealMnemonic: (
      nodeId: string,
    ): Promise<{ ok: true; mnemonic: string } | { ok: false; error: string }> =>
      invoke(IPC.NODES_REVEAL_MNEMONIC, nodeId),
    setProtocol: (req: SetProtocolRequest): Promise<{ ok: boolean; error?: string }> =>
      invoke(IPC.NODES_SET_PROTOCOL, req),
    setProtocols: (req: SetProtocolsRequest): Promise<{ ok: boolean; error?: string }> =>
      invoke(IPC.NODES_SET_PROTOCOLS, req),
    /** Server that runs chain commands when this computer's Docker cannot (memory only). null forgets it. */
    setChainHost: (creds: SSHCredentials | null): Promise<{ ok: boolean; error?: string; label: string | null }> =>
      invoke(IPC.CHAIN_HOST_SET, creds),
    chainHost: (): Promise<string | null> => invoke(IPC.CHAIN_HOST_GET),
    /** Turn the HNS resolver (hnsd) on or off; restarts the node daemon. */
    setHandshakeDns: (req: SetHandshakeDnsRequest): Promise<{ ok: boolean; error?: string }> =>
      invoke(IPC.NODES_SET_HANDSHAKE_DNS, req),
    redeem: (id: string): Promise<{ ok: boolean; result?: unknown; error?: string }> =>
      invoke(IPC.NODES_REDEEM, id),
    relist: (id: string): Promise<{ ok: boolean; txHash?: string; error?: string }> =>
      invoke(IPC.NODES_RELIST, id),
    withdrawBond: (id: string): Promise<{ ok: boolean; error?: string }> =>
      invoke(IPC.NODES_WITHDRAW_BOND, id),
    retryRemoval: (id: string): Promise<{ ok: boolean; error?: string }> => invoke(IPC.NODES_RETRY_REMOVAL, id),
    /** Go on with a removal whose server no longer exists. `continues`: chain steps are still to come. */
    forgetServer: (id: string): Promise<{ ok: boolean; continues?: boolean; error?: string }> =>
      invoke(IPC.NODES_FORGET_SERVER, id),
    /** `clientOn: 'here'` runs the paying client on this machine (a real outside client for a remote node). */
    test: (id: string, opts?: { clientOn?: 'host' | 'here' }): Promise<NodeTestResult> => invoke(IPC.NODES_TEST, id, opts),
    sweepTestChannels: (opts?: { dryRun?: boolean }): Promise<unknown> => invoke(IPC.NODES_SWEEP_TEST_CHANNELS, opts),
    /** Test-node escrow waiting to come home (fix B). */
    testEscrow: (): Promise<{ channels: number; open: number; nextMaturesAt?: string; refundPending: boolean; lastError?: { message: string; at: number }; lastSweepAt?: number }> =>
      invoke(IPC.TEST_ESCROW_STATUS),
    /** Start closes / finish matured closes now; null when nothing was due or a sweep is running. */
    reclaimTestEscrow: (): Promise<{ startedClose: string[]; closed: string[]; withdrawnBase: number; errors: string[] } | null> =>
      invoke(IPC.TEST_ESCROW_RECLAIM),
    leases: (id: string): Promise<NodePlanLink[]> => invoke(IPC.NODES_LEASES, id),
    sessions: (id: string): Promise<unknown[]> => invoke(IPC.NODES_SESSIONS, id),
    closeSession: (id: string, sid: string): Promise<{ ok: boolean; error?: string }> =>
      invoke(IPC.NODES_CLOSE_SESSION, id, sid),
    positions: (id: string): Promise<unknown[]> => invoke(IPC.NODES_POSITIONS, id),
    redemptions: (id: string): Promise<unknown> => invoke(IPC.NODES_REDEMPTIONS, id),
    inspect: (id: string): Promise<{ inspect?: unknown; reachable: boolean; tlsPinMatches?: boolean; discoverable: boolean; answersOnHost?: boolean; blockedUpstream?: boolean; error?: string; guidance?: string }> =>
      invoke(IPC.NODES_INSPECT, id),
    daemon: (id: string): Promise<{ status: unknown; version: unknown }> => invoke(IPC.NODES_DAEMON, id),
    reconnect: (
      creds: SSHCredentials,
      opts?: { remember?: boolean },
    ): Promise<{ ok: boolean; nodes: string[]; error?: string; saved?: boolean; saveError?: string }> =>
      invoke(IPC.NODES_RECONNECT, creds, opts),
    savedLogins: (): Promise<Array<{ host: string; port: number; username: string; method: 'password' | 'key'; savedAt: string }>> =>
      invoke(IPC.SSH_LOGINS_LIST),
    forgetLogin: (host: string, port?: number): Promise<{ removed: boolean }> => invoke(IPC.SSH_LOGINS_FORGET, host, port),
    discover: (): Promise<DiscoverResultView> => invoke(IPC.NODES_DISCOVER),
    discovered: (): Promise<DiscoveredNodeView[]> => invoke(IPC.NODES_DISCOVERED),
    network: (force?: boolean): Promise<NetworkView> => invoke(IPC.NETWORK_NODES, force),
    recoveryServers: (): Promise<RecoveryServerView[]> => invoke(IPC.NODES_RECOVERY_SERVERS),
    adoptHost: (creds: SSHCredentials, opts?: { remember?: boolean }): Promise<AdoptHostResultView> =>
      invoke(IPC.NODES_ADOPT_HOST, creds, opts),
    sshConnected: (id: string): Promise<boolean> => invoke(IPC.NODES_SSH_STATUS, id),
    /** Nodes of other wallets on this computer: only what a new local node must keep clear of. */
    otherLocal: (): Promise<Array<Pick<DeployedNode, 'port' | 'portCount' | 'removalStage'>>> => invoke(IPC.NODES_OTHER_LOCAL),
    onChanged: (cb: () => void) => subscribe<null>(IPC.NODES_CHANGED, () => cb()),
    onLiveStatus: (cb: (u: NodeLiveStatusUpdate) => void) =>
      subscribe<NodeLiveStatusUpdate>(IPC.NODES_LIVE_STATUS, cb),
  },

  exportReportTable: (name:string, table:import('../shared/report-history').HistoryTable, wallet: string):Promise<EarningsExportResult> =>
    invoke(IPC.REPORT_TABLE_EXPORT,name,table,wallet),
  history: (q: import('../shared/report-history').HistoryQuery): Promise<import('../shared/report-history').HistoryTable> => invoke(IPC.REPORT_HISTORY, q),
  earnings: {
    summary: (q: EarningsQuery, endAt?: number): Promise<EarningsSummary> => invoke(IPC.EARNINGS_SUMMARY, q, endAt),
    nodes: (range: EarningsRange, endAt?: number, nodeId?: string): Promise<EarningsNodeRow[]> => invoke(IPC.EARNINGS_NODES, range, endAt, nodeId),
    payouts: (range: EarningsRange, nodeId?: string, endAt?: number): Promise<Payout[]> => invoke(IPC.EARNINGS_PAYOUTS, range, nodeId, endAt),
    months: (nodeId?: string): Promise<EarningsMonth[]> => invoke(IPC.EARNINGS_MONTHS, nodeId),
    payments: (q: PaymentsQuery, endAt?: number): Promise<PaymentsAnswer> => invoke(IPC.EARNINGS_PAYMENTS, q, endAt),
    fees: (q: Pick<EarningsQuery, 'range' | 'nodeId'>, endAt: number): Promise<ReceiptFeeReport | null> =>
      invoke(IPC.EARNINGS_FEES, q, endAt),
    verifyReceipts: (q: Pick<EarningsQuery, 'range' | 'nodeId'>, endAt: number, id: string, wallet: string): Promise<ReceiptVerification | null> =>
      invoke(IPC.EARNINGS_VERIFY_RECEIPTS, q, endAt, id, wallet),
    cancelReceiptCheck: (id: string): Promise<void> => invoke(IPC.EARNINGS_CANCEL_RECEIPT_CHECK, id),
    onReceiptCheckProgress: (cb: (progress: ReceiptCheckProgress & { id: string }) => void) =>
      subscribe(IPC.EARNINGS_RECEIPT_CHECK_PROGRESS, cb),
    /** `force` reads the chain and asks the providers again, also when that was done a moment ago. */
    subscriptions: (force = false): Promise<SubscriptionsView> => invoke(IPC.EARNINGS_SUBSCRIPTIONS, force),
    exportCsv: (range: EarningsRange, what: EarningsExport = 'earnings', nodeId?: string, search?: string, endAt?: number): Promise<EarningsExportResult> => invoke(IPC.EARNINGS_EXPORT, range, what, nodeId, search, endAt),
  },

  usage: {
    summary: (q: Partial<UsageQuery>, endAt?: number): Promise<UsageSummary> => invoke(IPC.USAGE_SUMMARY, q, endAt),
    nodes: (q: Partial<UsageQuery>, endAt?: number): Promise<UsageNodeRow[]> => invoke(IPC.USAGE_NODES, q, endAt),
    sessions: (q: Partial<UsageQuery>, page: { limit?: number; offset?: number } & import('../shared/usage').SessionOptions = {}, endAt?: number): Promise<{ total: number; rows: UsageSessionRow[] }> => invoke(IPC.USAGE_SESSIONS, q, page, endAt),
    users: (q: Partial<UsageQuery>, page: Partial<UsageUserPage> = {}, endAt?: number): Promise<UsageUsers> => invoke(IPC.USAGE_USERS, q, page, endAt),
    months: (q: Partial<UsageQuery>): Promise<UsageMonth[]> => invoke(IPC.USAGE_MONTHS, q),
    exportCsv: (q: Partial<UsageQuery>, what: UsageExport = 'usage', selection?:import('../shared/usage').UsageTableSelection, endAt?: number): Promise<EarningsExportResult> => invoke(IPC.USAGE_EXPORT, q, what, selection, endAt),
  },

  program: {
    status: (): Promise<{ params: unknown; status: unknown; image: unknown }> => invoke(IPC.PROGRAM_STATUS),
  },

  cli: {
    status: (): Promise<CliServerState> => invoke(IPC.CLI_STATUS),
    start: (): Promise<CliServerState> => invoke(IPC.CLI_START),
    stop: (): Promise<CliServerState> => invoke(IPC.CLI_STOP),
    run: (line: string): Promise<CliRunResult> => invoke(IPC.CLI_RUN, line),
    /** Command metadata from the main-process registry (the only registry). */
    commands: (): Promise<Array<{ name: string; group: string; summary: string; usage: string; args: Array<{ name: string; kind: string; required?: boolean; describe: string }> }>> =>
      invoke(IPC.CLI_COMMANDS),
    /** Execute a command line directly (used while the CLI server is off). */
    exec: (line: string): Promise<CliRunResult> => invoke(IPC.CLI_EXEC, line),
    /** Windows: opens PowerShell. Elsewhere: `command` is the line for the person's own terminal. */
    openPowerShell: (): Promise<{ ok: boolean; command?: string; error?: string }> =>
      invoke(IPC.CLI_OPEN_POWERSHELL),
    onStateChanged: (cb: (s: CliServerState) => void) =>
      subscribe<CliServerState>(IPC.CLI_STATE_CHANGED, cb),
    onStream: (cb: (e: CliStreamEvent) => void) =>
      subscribe<CliStreamEvent>(IPC.CLI_STREAM, cb),
  },
} as const;

export type AppAPI = typeof api;

contextBridge.exposeInMainWorld('api', api);

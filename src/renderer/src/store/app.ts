import { create } from 'zustand';
import { applyBatchProgress, isBatchJob, useBatch } from './batch';
import { readNetwork, readRelay, resetRelayStatus } from './network';
import type {
  AppEvent,
  AppSettings,
  ChainHealth,
  CliServerState,
  CliStreamEvent,
  DeployProgress,
  DeployedNode,
  EventKind,
  LiveSystemStats,
  MetricsSample,
  MetricsWindow,
  NodeLiveStatus,
  WalletState,
} from '../../../shared/types';
import { t } from '../i18n';
import { DEPLOY_VERIFICATION_MS, keepDeployVerification, verifiedDeployStatus } from '../../../shared/node-health';

export const NODE_SECTIONS = ['Overview', 'Earnings', 'Usage', 'Network', 'Activity', 'Wallet', 'Settings'] as const;
export type NodeSection = typeof NODE_SECTIONS[number];
export type NodeSetting = 'General' | 'Protocols';
export type SubscriptionTableView = 'provider' | 'node' | 'unleased' | 'payments';

export interface NodeReportState {
  range?: import('../../../shared/types').EarningsRange;
  earnings?: Pick<Extract<Route, { name: 'earnings' }>, 'tab' | 'historyView' | 'subscriptionTable' | 'split'>;
  usage?: Pick<Extract<Route, { name: 'usage' }>, 'tab' | 'view' | 'historyView'>;
}

type ReportListState<Sort> = {
  sort: { key: Sort; down: boolean } | null;
  search: string;
  page: number;
  scroll: number;
  pageScroll?: number;
};
type ReportReturn<Filter, Sort> = {
  historyView?: import('../../../shared/report-history').HistoryView;
  list?: ReportListState<Sort> & { filter: Filter };
};
export type Route =
  | { name: 'wallet-setup' }
  | { name: 'overview' }
  | { name: 'nodes' }
  | { name: 'node-details'; id: string; section?: NodeSection; setting?: NodeSetting; kinds?: EventKind[]; reports?: NodeReportState }
  | { name: 'deploy-local' }
  | { name: 'deploy-ssh' }
  | { name: 'deploy-ssh-batch' }
  | { name: 'progress'; jobId: string; moniker: string; origin?: 'local' | 'ssh' }
  | ReportReturn<'all'|'local'|'cloud'|'removed', 'moniker'|'users'|'bytes'|'tx'|'rx'|'seconds'|'sessions'|'lastUsedAt'> & { name: 'usage'; nodeId?:string; moniker?:string; tab?:'Overview'|'Nodes'|'Users'|'Sessions'|'History'; view?:import('../../../shared/usage').UsageQuery }
  | ReportReturn<'all'|'local'|'cloud'|'removed'|'unknown'|'idle', 'moniker'|'earned'|'p2p'|'subscription'|'bytes'|'perGb'|'waiting'|'ready'> & { name: 'earnings'; nodeId?:string; moniker?:string; tab?:'all'|'nodes'|'p2p'|'subscriptions'|'withdrawals'|'history'|'fees'|'details'; range?:import('../../../shared/types').EarningsRange; split?:import('../../../shared/types').EarningsSplit; subscriptionTable?: SubscriptionTableView; feeNodes?: ReportListState<'moniker'|'paid'|'fee'|'net'|'count'|'rate'> }
  | { name: 'wallet' }
  | { name: 'settings'; section?: 'network' | 'runtime' | 'app' | 'servers' }
  | { name: 'manage-docker' }
  | { name: 'network' }
  | { name: 'cli' }
  | { name: 'activity'; kinds?: EventKind[]; nodeId?: string }
  | { name: 'on-chain-specs' }
  | { name: 'system' }
  | { name: 'github-verify' }
  | { name: 'help' };

export interface Toast {
  id: string;
  title: string;
  body?: string;
  tone?: 'success' | 'error' | 'warn' | 'info';
  durationMs?: number;
  /** A path, an address or a command, set in mono under the detail. Never translated. */
  data?: string;
  /** Work in progress: a spinner stands in place of the icon. */
  busy?: boolean;
  /** One next step, as a small button. Pressing it also closes the toast. */
  action?: { label: string; onClick: () => void };
}

export interface ConfirmPrompt {
  variant?: 'wallet-logout';
  withdrawalAmount?: string;
  id: string;
  title: string;
  body?: string;
  tone?: 'info' | 'warning' | 'danger';
  /** Icon of the red tile beside the title. Destructive prompts only; defaults to the bin. */
  icon?: string;
  /** The things acted on, by name, under the title. */
  names?: string;
  /** What happens, as label and value rows. A third entry of 'mono' sets the value in mono. */
  facts?: Array<[label: string, value: string, mono?: 'mono']>;
  /** The one thing that is lost or cannot be undone. Yellow, one line. */
  warn?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  /** When set, user must type this string to enable the confirm button. */
  requireType?: string;
  resolve: (ok: boolean) => void;
}

export interface CliOutputEntry {
  id: number;
  kind: 'input' | 'ok' | 'err' | 'info';
  source?: 'app' | 'shell' | 'agent' | 'system';
  text: string;
  poll?: boolean;
}

// Read-only commands hammered in polling loops; their input + reply are
// flagged so the CLI screen's "Hide poll spam" toggle can collapse them.
const POLL_COMMANDS = new Set([
  'deploy.status',
  'nodes.list',
  'nodes.get',
  'nodes.status',
  'system.report',
  'wallet.refreshBalance',
  'wallet.get',
  'settings.chainHealth',
  'cli.status',
  'updater.status',
  'events.list',
  'docker.overview',
]);
const CLI_OUTPUT_MAX = 500;
const CLI_HISTORY_MAX = 200;
const INITIAL_CLI_ENTRY: CliOutputEntry = {
  id: 0,
  kind: 'info',
  text: '', // the CLI screen shows its translated intro
};

function commandFromInput(text: string): string | null {
  const stripped = text.startsWith('$ ') ? text.slice(2) : text;
  const tok = stripped.trim().split(/\s+/)[0];
  return tok || null;
}
function isPollInput(text: string): boolean {
  const cmd = commandFromInput(text);
  return cmd != null && POLL_COMMANDS.has(cmd);
}

interface AppState {
  // routing
  route: Route;
  history: Route[];
  navigate: (r: Route) => void;
  goBack: () => void;

  // data
  wallet: WalletState | null;
  walletEpoch: number;
  walletBootstrapped: boolean;
  bootError: string | null;
  setWallet: (w: WalletState | null) => void;
  /** False when the balance could not be read. `byHand`: a person pressed a button, so a failure is said on screen. */
  refreshWallet: (byHand?: boolean) => Promise<boolean>;
  logoutWallet: (expectedAddress?: string | null) => Promise<void>;

  nodes: DeployedNode[];
  /** True once this wallet's node list has been read: before that, an empty list means "not read", not "no nodes". */
  nodesRead: boolean;
  nodesReadFailed: boolean;
  /** Nodes of other wallets on this computer: what a new local node must keep clear of. */
  otherLocal: Array<Pick<DeployedNode, 'port' | 'portCount' | 'removalStage'>>;
  refreshNodes: () => Promise<void>;
  /** Force-drop every local node stuck in `loading` whose container isn't
   * actually running. Surfaced from the Nodes screen as a manual escape
   * hatch when the auto-reaper hasn't caught up (e.g. a node that wedged
   * before this build's reaper code shipped). */
  reapStuckNodes: () => Promise<void>;

  events: AppEvent[];
  refreshEvents: () => Promise<void>;

  settings: AppSettings | null;
  /** Why the last settings read failed (the Settings page shows it with Try again instead of loading for good). */
  settingsFailed: string | null;
  refreshSettings: () => Promise<void>;
  saveSettings: (patch: Partial<AppSettings>) => Promise<void>;

  chainHealth: ChainHealth[];
  /** `now` asks every endpoint; otherwise a recent answer will do. */
  refreshChainHealth: (now?: boolean) => Promise<void>;

  liveStatuses: Record<string, NodeLiveStatus>;
  /** `fresh` (a person pressed Refresh) reads Solana now; otherwise the figures of the last round will do. */
  refreshStatus: (id: string, fresh?: boolean) => Promise<NodeLiveStatus>;

  nodeHistory: Record<string, MetricsSample[]>;
  loadHistory: (id: string, window: MetricsWindow) => Promise<MetricsSample[]>;

  progress: DeployProgress | null;
  /** Wall-clock ms when the most recent progress frame arrived. Used by the
   * Topbar pill to detect a wedged backend (no frame in N seconds → stale). */
  progressAt: number | null;
  setProgress: (p: DeployProgress | null) => void;
  /** Force-clear a stuck deploy: cancels the job server-side, drops the pill
   * and the cumulative log. Surfaced from the Topbar when the backend is
   * not emitting frames anymore. */
  clearStuckDeploy: () => Promise<void>;

  // Per-jobId cumulative deploy log. Each progress frame carries only the
  // latest chunk, so we accumulate them here in the store rather than in the
  // Progress screen's local state — that way leaving and returning to the
  // Progress screen keeps the full log visible.
  deployLogs: Record<string, string[]>;
  appendDeployLog: (jobId: string, chunk: string) => void;
  clearDeployLog: (jobId: string) => void;

  // Seed-phrase: keyed by jobId. Set when the user has either saved-to-
  // keychain or copied/exported and ticked the confirmation. Until acked,
  // the Progress screen stays mounted and shows the recovery phrase inline.
  seedAck: Record<string, boolean>;
  acknowledgeSeed: (jobId: string) => void;
  // When the user clicks "Show recovery phrase" on the Progress banner we
  // stash the jobId here so SeedPhraseModal skips its 3.3 s grace delay.
  seedShowRequested: string | null;
  requestSeedShow: (jobId: string) => void;
  clearSeedShowRequest: () => void;

  // CLI session — persisted across screen navigation. The CLI screen used to
  // hold output/history in component-local state, which meant leaving and
  // returning wiped the buffer. Lifting it here (and subscribing to CLI
  // events from bootstrap) keeps the log alive for the whole app session
  // and accumulates events even while the screen isn't mounted.
  cliOutput: CliOutputEntry[];
  cliHistory: string[];
  cliServerState: CliServerState | null;
  appendCliOutput: (entry: Omit<CliOutputEntry, 'id'>) => void;
  clearCliOutput: () => void;
  pushCliHistory: (line: string) => void;
  setCliServerState: (s: CliServerState | null) => void;

  // chrome: toasts + confirm + connectivity
  toasts: Toast[];
  pushToast: (t: Omit<Toast, 'id'>) => string;
  dismissToast: (id: string) => void;

  confirmPrompt: ConfirmPrompt | null;
  confirm: (opts: Omit<ConfirmPrompt, 'id' | 'resolve'>) => Promise<boolean>;
  resolveConfirm: (ok: boolean) => void;

  online: boolean;

  // System screen toggles — lifted into the store so they survive screen
  // navigation. Live Specs in particular was getting reset every time the
  // user clicked away because it was local component state in System.tsx.
  systemLive: boolean;
  systemReporting: boolean;
  systemStats: LiveSystemStats | null;
  setSystemLive: (next: boolean) => void;
  setSystemReporting: (next: boolean) => void;

  bootstrap: () => Promise<void>;
}

const genId = () => Math.random().toString(36).slice(2) + Date.now().toString(36);

// Specs-reported toast bookkeeping (module scope so it survives store
// re-reads). First refresh seeds the seen-set to suppress the toast for
// pre-existing events; later refreshes toast on any new id.
const seenSpecsEventIds = new Set<string>();
let specsToastSeed = true;

// ─── Node statuses, drawn together ───
// With 100 nodes the answers come in by the dozen, each one twice (as a reply and as a push), and each would
// draw the whole page again: My Nodes stood still for many seconds (W47). The first is shown at once, those
// that follow within the pause are shown together.

const STATUS_PAUSE_MS = 150;
/** `over` = what the window showed for the node when the answer came in. */
let waitingStatuses: Record<string, { status: NodeLiveStatus; over: NodeLiveStatus | undefined; wallet: string | null | undefined }> = {};
let statusesShownAt = 0;
let nextShow: Promise<void> | undefined;

function showWaitingStatuses(): void {
  const add = waitingStatuses;
  waitingStatuses = {};
  nextShow = undefined;
  const { liveStatuses, wallet } = useApp.getState();
  // A newer update may have replaced the status while this answer was queued, or another wallet is here by now.
  const still = Object.entries(add).filter(([id, { over, wallet: of }]) => liveStatuses[id] === over && of === wallet?.address);
  if (still.length) useApp.setState({ liveStatuses: { ...liveStatuses, ...Object.fromEntries(still.map(([id, { status }]) => [id, status])) } });
  statusesShownAt = performance.now();
}

/** Resolves once the status is in `liveStatuses`. */
function showStatus(id: string, status: NodeLiveStatus, wallet = useApp.getState().wallet?.address): Promise<void> {
  if (!wallet || status.superseded) return Promise.resolve();
  const shown = useApp.getState().liveStatuses[id];
  const queued = waitingStatuses[id];
  const latest = queued?.status ?? shown;
  if (status.checkedAt !== undefined && latest?.checkedAt !== undefined && status.checkedAt < latest.checkedAt) {
    return nextShow ?? Promise.resolve();
  }
  const visible = keepDeployVerification(status, latest?.deploymentVerification);
  waitingStatuses[id] = { status: visible, over: queued ? queued.over : shown, wallet };
  if (nextShow) return nextShow;
  if (performance.now() - statusesShownAt >= STATUS_PAUSE_MS) {
    showWaitingStatuses();
    return Promise.resolve();
  }
  nextShow = new Promise((resolve) => {
    setTimeout(() => {
      showWaitingStatuses();
      resolve();
    }, STATUS_PAUSE_MS);
  });
  return nextShow;
}

function showCompletedDeploy(progress: DeployProgress): void {
  if (progress.phase !== 'done' || !progress.verification || Date.now() - progress.verification.checkedAt >= DEPLOY_VERIFICATION_MS) return;
  const { nodeId, verification } = progress;
  const state = useApp.getState();
  const previous = waitingStatuses[nodeId]?.status ?? state.liveStatuses[nodeId];
  if (previous?.deploymentVerification?.checkedAt === verification.checkedAt) return;
  const status = previous ? keepDeployVerification(previous, verification) : verifiedDeployStatus(nodeId, verification);
  if (status === previous) return;
  delete waitingStatuses[nodeId];
  useApp.setState({ liveStatuses: { ...state.liveStatuses, [nodeId]: status } });
}

let latestNodeListRead = 0;

export const useApp = create<AppState>((set, get) => ({
  route: { name: 'wallet-setup' },
  history: [],
  navigate: (r) =>
    set((s) => s.route.name === 'node-details' && r.name === 'node-details' && s.route.id === r.id ? { route: r } : ({
      route: r,
      history: [...s.history, s.route].slice(-30),
    })),
  goBack: () => {
    const { history } = get();
    const prev = history.at(-1);
    if (!prev) return;
    set({
      route: prev,
      history: history.slice(0, -1),
    });
  },

  wallet: null,
  walletEpoch: 0,
  walletBootstrapped: false,
  bootError: null,
  setWallet: (wallet) => {
    const before = get().wallet?.address ?? null;
    const now = wallet?.address ?? null;
    if (now === before) {
      set({ wallet });
      return;
    }
    const { route, confirmPrompt } = get();
    confirmPrompt?.resolve(false);
    useBatch.getState().reset();
    resetRelayStatus();
    seenSpecsEventIds.clear();
    specsToastSeed = true;
    waitingStatuses = {};
    cliPendingPollBySource.clear();
    set({
      wallet, walletEpoch: get().walletEpoch + 1, nodes: [], nodesRead: false, nodesReadFailed: false, otherLocal: [], events: [], liveStatuses: {}, nodeHistory: {},
      cliOutput: [INITIAL_CLI_ENTRY], cliHistory: [], progress: null, progressAt: null, deployLogs: {},
      seedAck: {}, seedShowRequested: null,
      toasts: [], confirmPrompt: null, history: [],
      ...((route.name === 'earnings' || route.name === 'usage') ? { route: {name:route.name} } : {}),
        ...(route.name === 'node-details' ? { route: { name: 'nodes' } } : {}),
      ...(route.name === 'progress' ? { route: { name: route.origin === 'ssh' ? 'deploy-ssh' : 'deploy-local' } } : {}),
    });
    if (now) {
      void get().refreshNodes();
      void get().refreshEvents();
    }
  },
  refreshWallet: async (byHand = false) => {
    const epoch = get().walletEpoch;
    try {
      const result = await window.api.wallet.refreshBalance();
      if (get().walletEpoch !== epoch) return false;
      get().setWallet(result);
      return true;
    } catch (e) {
      // eslint-disable-next-line no-console
      console.warn('[refreshWallet]', e);
      if (byHand && get().walletEpoch === epoch) {
        get().pushToast({ title: t('The balance was not updated'), body: get().wallet?.balanceReadAt === undefined ? undefined : t('Solana could not be read. The figure on screen is from the last reading. Try again in a moment.'), tone: 'warn' });
      }
      return false;
    }
  },
  logoutWallet: async (expectedAddress) => {
    const { wallet, walletEpoch } = get();
    await window.api.wallet.logout(expectedAddress === undefined ? wallet?.address ?? null : expectedAddress);
    if (get().walletEpoch === walletEpoch) get().setWallet(null);
  },

  nodes: [],
  nodesRead: false,
  nodesReadFailed: false,
  otherLocal: [],
  refreshNodes: async () => {
    const { wallet, walletEpoch } = get();
    if (!wallet?.address) return;
    const readId = ++latestNodeListRead;
    try {
      const nodes = await window.api.nodes.list();
      if (get().walletEpoch !== walletEpoch || readId !== latestNodeListRead) return;
      const ids = new Set(nodes.map((n) => n.id));
      set((s) => ({
        nodes,
        nodesRead: true,
        nodesReadFailed: false,
        liveStatuses: Object.fromEntries(Object.entries(s.liveStatuses).filter(([id]) => ids.has(id))),
      }));
    } catch (e) {
      // eslint-disable-next-line no-console
      console.warn('[refreshNodes]', e);
      if (get().walletEpoch === walletEpoch && readId === latestNodeListRead) set({ nodesReadFailed: true });
    }
    // Not waited for: the list does not need it, and the deploy itself checks ports and slots again before paying.
    void (async () => {
      const otherLocal = await window.api.nodes.otherLocal();
      if (get().walletEpoch === walletEpoch) set({ otherLocal });
    })()
      // eslint-disable-next-line no-console
      .catch((e: unknown) => console.warn('[otherLocal]', e));
  },
  reapStuckNodes: async () => {
    try {
      const dropped = await window.api.nodes.reapStuck();
      get().pushToast(
        dropped > 0
          ? {
              title: (dropped === 1 ? t('Cleared {dropped} stuck node', { dropped }) : t('Cleared {dropped} stuck nodes', { dropped })),
              body: t('Nodes whose containers were not running were dropped from the inventory.'),
              tone: 'success',
            }
          : {
              title: t('Nothing to clear'),
              body: t('No stuck local nodes were found.'),
              tone: 'info',
            },
      );
      void get().refreshNodes();
    } catch (e) {
      // eslint-disable-next-line no-console
      console.warn('[reapStuckNodes]', e);
      get().pushToast({
        title: t('Could not clear stuck nodes'),
        body: e instanceof Error ? e.message : String(e),
        tone: 'error',
      });
    }
  },

  events: [],
  refreshEvents: async () => {
    const { wallet, walletEpoch } = get();
    if (!wallet?.address) return;
    try {
      const next = await window.api.events.list(50);
      if (get().walletEpoch !== walletEpoch) return;
      const prev = get().events;
      set({ events: next });
      if (specsToastSeed) {
        // First refresh — seed without toasting so existing events don't fire.
        for (const e of next) if (e.kind === 'specs-reported') seenSpecsEventIds.add(e.id);
        specsToastSeed = false;
        return;
      }
      const prevIds = new Set(prev.map((e) => e.id));
      for (const e of next) {
        if (e.kind !== 'specs-reported') continue;
        if (prevIds.has(e.id) || seenSpecsEventIds.has(e.id)) continue;
        seenSpecsEventIds.add(e.id);
        get().pushToast({
          title: t('Hardware Specs posted On-Chain'),
          body: e.subtitle ?? e.title,
          tone: 'success',
        });
      }
    } catch (e) {
      // eslint-disable-next-line no-console
      console.warn('[refreshEvents]', e);
    }
  },

  settings: null,
  settingsFailed: null,
  refreshSettings: async () => {
    try {
      set({ settings: await window.api.settings.get(), settingsFailed: null });
    } catch (e) {
      // eslint-disable-next-line no-console
      console.warn('[refreshSettings]', e);
      set({ settingsFailed: e instanceof Error ? e.message : String(e) });
    }
  },
  saveSettings: async (patch) => set({ settings: await window.api.settings.set(patch) }),

  chainHealth: [],
  refreshChainHealth: async (now) => {
    try {
      set({ chainHealth: await window.api.settings.chainHealth(now) });
    } catch (e) {
      // eslint-disable-next-line no-console
      console.warn('[refreshChainHealth]', e);
    }
  },

  liveStatuses: {},
  refreshStatus: async (id, fresh) => {
    const { wallet, walletEpoch } = get();
    const status = await window.api.nodes.status(id, fresh);
    if (get().walletEpoch !== walletEpoch) throw new Error('The connected wallet changed. Check the wallet and try again.');
    await showStatus(id, status, wallet?.address);
    return status;
  },

  nodeHistory: {},
  loadHistory: async (id, w) => {
    const { wallet, walletEpoch } = get();
    if (!wallet?.address) return [];
    const samples = await window.api.nodes.history(id, w);
    if (get().walletEpoch !== walletEpoch) return [];
    set((s) => ({ nodeHistory: { ...s.nodeHistory, [id]: samples } }));
    return samples;
  },

  progress: null,
  progressAt: null,
  setProgress: (progress) =>
    set({ progress, progressAt: progress ? Date.now() : null }),
  clearStuckDeploy: async () => {
    const p = get().progress;
    if (!p) {
      set({ progress: null, progressAt: null });
      return;
    }
    try {
      await window.api.deploy.cancel(p.jobId);
    } catch (e) {
      // The deploy may still be running and spending: its chip stays, and the person is told.
      console.warn('[clearStuckDeploy] cancel failed', e);
      get().pushToast({ title: t('The deploy could not be cancelled'), body: e instanceof Error ? e.message : String(e), tone: 'error' });
      return;
    }
    set({ progress: null, progressAt: null });
    get().clearDeployLog(p.jobId);
    void get().refreshNodes();
  },

  deployLogs: {},
  appendDeployLog: (jobId, chunk) =>
    set((s) => {
      const prev = s.deployLogs[jobId] ?? [];
      const next = [...prev];
      for (const line of chunk.split(/\r?\n/)) {
        if (line.trim()) next.push(line);
      }
      return { deployLogs: { ...s.deployLogs, [jobId]: next.slice(-1000) } };
    }),
  clearDeployLog: (jobId) =>
    set((s) => {
      if (!(jobId in s.deployLogs)) return s;
      const { [jobId]: _drop, ...rest } = s.deployLogs;
      return { deployLogs: rest };
    }),

  seedAck: {},
  acknowledgeSeed: (jobId) =>
    set((s) => ({
      seedAck: { ...s.seedAck, [jobId]: true },
      seedShowRequested: s.seedShowRequested === jobId ? null : s.seedShowRequested,
    })),
  seedShowRequested: null,
  requestSeedShow: (jobId) => set({ seedShowRequested: jobId }),
  clearSeedShowRequest: () => set({ seedShowRequested: null }),

  cliOutput: [INITIAL_CLI_ENTRY],
  cliHistory: [],
  cliServerState: null,
  appendCliOutput: (entry) =>
    set((s) => {
      const next = [...s.cliOutput, { id: cliOutputIdCounter++, ...entry }];
      return {
        cliOutput:
          next.length > CLI_OUTPUT_MAX ? next.slice(next.length - CLI_OUTPUT_MAX) : next,
      };
    }),
  clearCliOutput: () => set({ cliOutput: [] }),
  pushCliHistory: (line) =>
    set((s) => {
      const trimmed = line.trim();
      if (!trimmed) return s;
      const next = [...s.cliHistory, trimmed];
      return {
        cliHistory:
          next.length > CLI_HISTORY_MAX ? next.slice(next.length - CLI_HISTORY_MAX) : next,
      };
    }),
  setCliServerState: (cliServerState) => set({ cliServerState }),

  toasts: [],
  pushToast: (t) => {
    const id = genId();
    // Five at most. When one has to go it is the oldest that is not an error, so a burst of
    // ordinary messages cannot push a failure off the screen before it was read.
    set((s) => {
      const all = [...s.toasts, { ...t, id }];
      while (all.length > 5) {
        const drop = all.findIndex((x) => x.tone !== 'error');
        all.splice(drop === -1 ? 0 : drop, 1);
      }
      return { toasts: all };
    });
    return id;
  },
  dismissToast: (id) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),

  confirmPrompt: null,
  confirm: (opts) =>
    new Promise<boolean>((resolve) => {
      // One question at a time: a new one answers the one it replaces with no, so nothing waits for ever.
      get().confirmPrompt?.resolve(false);
      set({
        confirmPrompt: {
          ...opts,
          id: genId(),
          resolve,
        },
      });
    }),
  resolveConfirm: (ok) => {
    const p = get().confirmPrompt;
    if (!p) return;
    p.resolve(ok);
    set({ confirmPrompt: null });
  },

  online: typeof navigator !== 'undefined' ? navigator.onLine : true,

  systemLive: true,
  systemReporting: true,
  systemStats: null,
  // The 1 s sampler runs only while the System page is shown in a visible window (System.tsx starts and stops it):
  // before, bootstrap started it for the whole run, one main-process reading and one push to the page every second.
  setSystemLive: (systemLive) => set(systemLive ? { systemLive } : { systemLive, systemStats: null }),
  setSystemReporting: (systemReporting) => set({ systemReporting }),

  bootstrap: async () => {
    if (bootstrapped) return;
    bootstrapped = true;
    for (const off of subscriptions.splice(0)) {
      try { off(); } catch (e) { console.warn('[bootstrap] off-fn threw', e); }
    }
    try {
      let receivedWallet = false;
      subscriptions.push(window.api.wallet.onChanged((wallet) => {
        receivedWallet = true;
        get().setWallet(wallet);
      }));
      subscriptions.push(window.api.nodes.onChanged(() => void get().refreshNodes()));
      subscriptions.push(window.api.events.onChanged(() => void get().refreshEvents()));
      const [walletR, settingsR, chainR] = await Promise.allSettled([
        window.api.wallet.get(),
        window.api.settings.get(),
        window.api.settings.chainHealth(),
      ]);
      if (!receivedWallet && walletR.status === 'fulfilled') get().setWallet(walletR.value);
      const { wallet, walletEpoch } = get();
      const settings = settingsR.status === 'fulfilled' ? settingsR.value : null;
      const chainHealth = chainR.status === 'fulfilled' ? chainR.value : [];

      const critical = [walletR, settingsR].filter((r) => r.status === 'rejected');
      if (critical.length > 0 && !wallet && !settings) {
        const reason = (critical[0] as PromiseRejectedResult).reason;
        set({
          bootError:
            reason instanceof Error ? reason.message : String(reason ?? t('Bootstrap failed')),
          walletBootstrapped: true,
        });
        return;
      }

      const hasWallet = Boolean(wallet?.address);
      set({
        settings,
        chainHealth,
        walletBootstrapped: true,
        bootError: null,
        route: hasWallet ? { name: 'overview' } : { name: 'wallet-setup' },
      });

      // Per-jobId one-shot redirect + toast tracking. Without these the
      // subscriber re-fires on every `done` frame the main process
      // re-broadcasts (it caches the last frame and replays on resubscribe),
      // which yanks the user back to the Progress page after they've moved on
      // to Node Details. One terminal frame, one redirect, one toast.
      const handledDoneJobs = new Set<string>();
      const handledErrorJobs = new Set<string>();
      subscriptions.push(
        window.api.deploy.onProgress((p) => {
          const address = get().wallet?.address;
          if (!address || p.wallet !== address) return;
          showCompletedDeploy(p);
          // A batch reports on its own rows: no page change, no phrase dialog and no toast per node.
          if (isBatchJob(p.jobId)) {
            applyBatchProgress(p);
            if (p.log) get().appendDeployLog(p.jobId, p.log);
            if (p.phase === 'done' || p.phase === 'error') {
              void get().refreshNodes();
              // The deploy looked from outside: the sidebar and "How users connect" follow what it found.
              void Promise.all([readNetwork(), readRelay()]).catch((err: unknown) => console.warn('connection not read after the deploy', err));
            }
            return;
          }
          get().setProgress(p);
          if (p.log) get().appendDeployLog(p.jobId, p.log);
          if (p.phase === 'done') {
            if (handledDoneJobs.has(p.jobId)) return;
            handledDoneJobs.add(p.jobId);
            const unverified = p.verification && p.verification.publicReachable === undefined;
            get().pushToast({
              title: p.unreachable ? t('Users cannot connect') : unverified ? t('Node is listed') : t('Node deployed'),
              body: get().nodes.find((node) => node.id === p.nodeId)?.moniker,
              tone: p.unreachable ? 'warn' : unverified ? 'info' : 'success',
            });
            // Recovery phrase ships with the terminal frame and is shown
            // only on the Progress screen. If the user navigated away
            // mid-deploy, force them back ONCE so they can save the
            // mnemonic. Subsequent frames for the same job are ignored.
            const ackd = get().seedAck[p.jobId];
            if (get().wallet?.address && p.mnemonicForBackup && !ackd) {
              const currentRoute = get().route;
              const onProgressForJob =
                currentRoute.name === 'progress' && currentRoute.jobId === p.jobId;
              if (!onProgressForJob) {
                const node = get().nodes.find((n) => n.id === p.nodeId);
                get().navigate({
                  name: 'progress',
                  jobId: p.jobId,
                  moniker: node?.moniker ?? 'node',
                  origin: node?.target === 'remote' ? 'ssh' : 'local',
                });
              }
            }
            void get().refreshNodes();
          } else if (p.phase === 'error') {
            if (handledErrorJobs.has(p.jobId)) return;
            handledErrorJobs.add(p.jobId);
            get().pushToast({ title: t('Deployment failed'), body: t('Check the deployment log for details.'), tone: 'error' });
            void get().refreshNodes();
          }
        }),
      );

      // Rehydrate any deploy that was already running before this renderer
      // mounted (app reload mid-deploy, or tab change followed by a hot
      // refresh). We pull whatever the main process has cached, restore the
      // store, and route the user back onto the Progress screen if they were
      // still mid-flight.
      try {
        const live = await window.api.deploy.status();
        const list = Array.isArray(live) ? live : live ? [live] : [];
        const active = list.find((p) => p.phase !== 'error' && p.phase !== 'cancelled');
        if (active && hasWallet && get().walletEpoch === walletEpoch) {
          showCompletedDeploy(active);
          get().setProgress(active);
          if (active.log) get().appendDeployLog(active.jobId, active.log);
          // Route back to Progress if the deploy is still mid-flight, OR if
          // it finished but the user never acked the recovery phrase.
          const seedUnacked =
            active.phase === 'done' &&
            !!active.mnemonicForBackup &&
            !get().seedAck[active.jobId];
          if (active.phase !== 'done' || seedUnacked) {
            const node = get().nodes.find((n) => n.id === active.nodeId);
            get().navigate({
              name: 'progress',
              jobId: active.jobId,
              moniker: node?.moniker ?? 'node',
              origin: node?.target === 'remote' ? 'ssh' : 'local',
            });
          }
        }
      } catch (e) {
        // eslint-disable-next-line no-console
        console.warn('[bootstrap] deploy.status rehydrate failed', e);
      }
      subscriptions.push(
        window.api.nodes.onLiveStatus((u) => {
          if (u.wallet === get().wallet?.address && get().nodes.some((node) => node.id === u.nodeId)) {
            void showStatus(u.nodeId, u.status, u.wallet);
          }
        }),
      );
      subscriptions.push(window.api.settings.onChanged((settings) => set({ settings })));

      // Live system stats: the readings land here; the System page starts the sampler while it is shown.
      subscriptions.push(
        window.api.system.onLiveStats((s) => set({ systemStats: s })),
      );

      // CLI session — subscribe once at bootstrap so events accumulate across
      // screen navigation. The CLI screen reads from store.cliOutput and never
      // owns the buffer itself.
      const cli = window.api?.cli;
      if (cli) {
        void cli.status().then((s) => get().setCliServerState(s), (e: unknown) => console.warn('[bootstrap] CLI server status not read', e));
        subscriptions.push(cli.onStateChanged((s) => get().setCliServerState(s)));
        subscriptions.push(
          cli.onStream((ev: CliStreamEvent) => {
            if (ev.seq <= cliLastSeq) return;
            cliLastSeq = ev.seq;
            const address = get().wallet?.address;
            if (!address || (ev.wallet !== undefined && ev.wallet !== address)) return;
            let poll = false;
            const src = ev.source ?? 'app';
            if (ev.kind === 'input') {
              // Typed in this window: always shown. Only outside clients poll.
              poll = src !== 'app' && isPollInput(ev.text);
              cliPendingPollBySource.set(src, poll);
            } else if (ev.kind === 'ok' || ev.kind === 'err') {
              poll = cliPendingPollBySource.get(src) === true;
              cliPendingPollBySource.delete(src);
            } else if (ev.kind === 'info' && ev.source === 'system') {
              poll =
                /connected\. In-app prompt is now read-only/.test(ev.text) ||
                /disconnected\. In-app prompt re-enabled/.test(ev.text);
            }
            get().appendCliOutput({ kind: ev.kind, source: ev.source, text: ev.text, poll });
          }),
        );
      }

      window.addEventListener('online', () => set({ online: true }));
      window.addEventListener('offline', () => set({ online: false }));

      window.addEventListener('keydown', (e) => {
        const mod = e.metaKey || e.ctrlKey;
        if (mod && e.key === 'r') {
          e.preventDefault();
          void get().refreshWallet();
          void get().refreshNodes();
        }
        if (mod && e.key === ',') {
          e.preventDefault();
          get().navigate({ name: 'settings' });
        }
        if (e.key === 'Escape') {
          if (get().confirmPrompt) get().resolveConfirm(false);
        }
      });

      if (hasWallet) void get().refreshWallet();
    } catch (e) {
      bootstrapped = false;
      set({
        bootError: e instanceof Error ? e.message : String(e),
        walletBootstrapped: true,
      });
    }
  },
}));

let bootstrapped = false;
const subscriptions: Array<() => void> = [];
// Monotonic id counter for CLI output entries. Module-scope so it survives
// store rehydration and never collides with previously-rendered entries.
let cliOutputIdCounter = 1;
// Highest CLI stream `seq` we've consumed; lets us drop duplicates if the
// renderer reconnects mid-session.
let cliLastSeq = -1;
// Per-source flag tracking whether the most recent input event was a poll
// command, so the matching ok/err reply gets the same `poll` tag. Keyed by
// source so two concurrent clients (app/shell/agent) can't cross-tag.
const cliPendingPollBySource = new Map<string, boolean>();

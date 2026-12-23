import type { HistoryTable } from '../shared/report-history';
import { verifyRun, verifyStatus } from './services/github-verify';
import { openSimulation } from './services/open-simulation';
import { BrowserWindow, app, dialog, ipcMain, safeStorage, shell } from 'electron';

/** True when Chromium composites in software (no usable GPU), or SNM_LOW_GRAPHICS=1 forces it. */
function lowGraphics(): boolean {
  if (process.env.SNM_LOW_GRAPHICS === '1') return true;
  if (process.env.SNM_LOW_GRAPHICS === '0') return false;
  const st = app.getGPUFeatureStatus() as unknown as Record<string, string | undefined>;
  const comp = st.gpu_compositing ?? '';
  return comp.startsWith('disabled') || comp.startsWith('unavailable');
}
import fs from 'node:fs/promises';
import { closeSync, openSync, writeSync } from 'node:fs';
import path from 'node:path';
import QRCode from 'qrcode';
import {
  IPC,
  type AppSettings,
  type DeployProgress,
  type DeployRequest,
  type EarningsExportResult,
  type MetricsWindow,
  type MnemonicExportResult,
  type NodeLogExportRequest,
  type NodeLogExportResult,
  type NodeWithdrawRequest,
  type SSHCredentials,
  type SSHTestResult,
  type SendTxRequest,
  type UpdateNodePricingRequest,
  type SetProtocolRequest,
  type SetProtocolsRequest,
  type SetHandshakeDnsRequest,
  type ReachRequest,
} from '../shared/types';
import { testSSHConnection } from './services/ssh';
import { cleanRanges, type PortRange } from '../shared/network';
import { checkNodeAddress, checkOwnPort, networkStatus } from './services/network-check';
import { nodeNetwork } from './services/node-network';
import { reachForNewNode } from './services/server-reach';
import { closeRouterPorts, openRouterPorts } from './services/router-ports';
import { DEFAULT_RANGE, checkRelayServer, readRelayStatus, recheckRelay, relayLogin, removeRelay, repairRelay, setupRelay, useRelayFor, type RelaySetupOptions } from './services/relay';
import { vUUID, validateSSHCredentials, validateHostPort, clampEventLimit } from './services/validate';
import { forgetLogin, listSavedLogins } from './services/ssh-vault';
import { decodeBackup, keypairFromBackup, noPhraseMessage } from './services/node-backup';
import { isValidMnemonic, keypairToJson } from './services/keys';
import { clearSecretClipboard, forgetClipboardSoon } from './services/secret-clipboard';
import { sealText } from './services/app-password';
import { registerSecurityIpc } from './services/security';
import { adoptHost, autoDiscover, recoveryServers } from './services/adopt';
import { discoveredNodes } from './services/recovery';
import { discoverNodes, networkView, nodesOnOldRpc } from './services/node-manager';
import { rpcUsageToday } from './services/background';
import { everyMs } from './services/scheduler';
import { maskRpcUrl } from '../shared/rpc-url';
import { writeDiagnosticsZip, renderLogExport } from './services/diagnostics';
import { forgetHostKey } from './services/host-keys';
import { emptyUsageSummary, reportCsv, exportUsageCsv, readUsageMonths, readUsageNodes, readUsageSessions, readUsageSummary, readUsageUsers, usageExport, usageQuery } from './services/usage';
import { readReportHistory } from './services/report-history';
import { NO_USAGE } from '../shared/usage';
import { paymentsQuery, readPayments } from './services/payments';
import { verifyReceipts } from './services/receipt-verification';
import { readSubscriptions } from './services/subscriptions';
import { exportEarningsTable } from './services/earnings-export';
import { emptyEarningsSummary, earningsExport, earningsQuery, earningsRange, readEarnings, readEarningsMonths, readEarningsNodes, readPayouts, readReceiptFees } from './services/earnings';
import { publishNodeSpecs } from './services/node-specs';
import {
  startDeploy,
  cancelDeploy,
  deployCapabilities,
  primeDeploySettings,
  getDeployProgress,
  listDeployProgress,
} from './services/deploy';
import {
  getWallet,
  discardWalletDraft,
  draftWallet,
  saveDraftedWallet,
  findPhraseWallets,
  markPhraseChecked,
  revealWalletPhrase,
  setAsideUnreadable,
  restoreWallet,
  refreshWalletBalance,
  sendTokens,
  logoutWallet,
  importKeyFile,
  signerFromMnemonic,
} from './services/wallet';
import {
  listNodes,
  getNode,
  removeNode,
  restartNode,
  startNode,
  stopNode,
  recentLogs,
  setViewedNode,
  nodeStatus,
  nodeHistory,
  withdrawFromNode,
  updateNodePricing,
  reapStuckNow,
  setNodeProtocol,
  setNodeProtocols,
  setNodeHandshakeDns,
  useChainHost,
  chainHostLabel,
  redeemNow,
  relistNow,
  withdrawBondNow,
  retryRemovalNow,
  forgetServerNow,
  testNodeSession,
} from './services/nodes';
import { autoSweepTestChannels, sweepTestChannels, testEscrowStatus } from './services/test-channels';
import {
  closeNodeSession,
  inspectNodeTrust,
  nodeDaemonInfo,
  nodePositions,
  nodeRedemptions,
  nodeSessions,
  programOverview,
  reconnectHost,
  hasSSH,
  nodeLeases,
} from './services/node-manager';
import { listEvents } from './services/events';
import { assertWalletScope, otherNodes, ownNodes, payoutAddress, requireWalletNode, walletRead, withWalletScope } from './services/wallet-scope';
import { getSettings, maskedSettings, onSettingsChanged, updateSettings } from './services/settings';
import { mainText, setMainLanguage } from './services/main-text';
import { refreshTrayMenu } from './services/tray';
import {
  startDockerDesktop,
  resetDockerClient,
  pruneDangling,
  readDockerDiskSpace,
  quitDockerDesktop,
  forceQuitDockerDesktop,
} from './services/docker';
import { healthAll } from './services/solana-client';
import { buildLocalSystemReport } from './services/system-report';
import { startLiveStats, stopLiveStats } from './services/live-stats';
import { log, redactText } from './services/logger';
import { readStore, writeStore } from './services/store';
import {
  getCliState,
  runFromApp,
  startCliServer,
  stopCliServer,
} from './services/cli-server';
import { execFile, spawn } from 'node:child_process';
import { MAIN_COMMANDS, runCommand } from './services/cli-registry';
import { ownDockerOverview, stopAllSentinel } from './services/stop-all';
import { inspectState } from './services/inspect/server';

// ─── IPC payload validators ──────────────────────────────────────────────────
//
// The renderer is sandboxed (contextIsolation), but we still treat every
// IPC payload as untrusted: a renderer compromise is the most likely
// attack vector for a desktop app. Validators throw on bad input so
// `ipcMain.handle` returns a structured error to the caller instead of
// silently passing malformed data into the service layer.

function broadcast(channel: string, payload: unknown) {
  for (const win of BrowserWindow.getAllWindows()) {
    win.webContents.send(channel, payload);
  }
}

const walletNodeId = (id: unknown) => requireWalletNode(vUUID(id, 'node id'));

function reportEnd(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > Date.now()) {
    throw new Error('Invalid report end time.');
  }
  return value;
}

async function readWalletNode<T>(id: unknown, read: (nodeId: string) => T | Promise<T>): Promise<T> {
  return walletRead(async () => read(await walletNodeId(id)), () => {
    throw new Error('Node not found in the connected wallet.');
  });
}

// Token-bucket rate limiter: protects expensive / state-changing IPC
// channels from a runaway renderer. Capacity = burst, refill = per-second.
// All limiter state lives in-process and resets on app restart.
type Bucket = { tokens: number; last: number };
const RATE_BUCKETS = new Map<string, Bucket>();
function rateOk(key: string, capacity: number, refillPerSec: number): boolean {
  // Monotonic time: a clock set back would refuse every paced button for as long as it went back (A16-3).
  const now = performance.now();
  const b = RATE_BUCKETS.get(key) ?? { tokens: capacity, last: now };
  const elapsed = (now - b.last) / 1000;
  b.tokens = Math.min(capacity, b.tokens + elapsed * refillPerSec);
  b.last = now;
  if (b.tokens < 1) {
    RATE_BUCKETS.set(key, b);
    return false;
  }
  b.tokens -= 1;
  RATE_BUCKETS.set(key, b);
  return true;
}
/** Longest window log line kept: a stack's first lines, never a whole page of text. */
const RENDERER_LOG_MAX = 1_000;

function enforceRate(key: string, capacity: number, refillPerSec: number): void {
  if (!rateOk(key, capacity, refillPerSec)) {
    throw new Error('You\'re going a bit too fast. Please wait a few seconds and try again.');
  }
}

/**
 * For calls a screen makes many of on purpose (batch deploy, Claim all): wait for a turn instead of
 * failing. With a hard limit of 3, the 4th server of every batch failed with "going a bit too fast".
 */
async function paceRate(key: string, capacity: number, refillPerSec: number): Promise<void> {
  while (!rateOk(key, capacity, refillPerSec)) await new Promise((resolve) => setTimeout(resolve, 250));
}

// Convert a thrown error into a user-safe message: strip stack frames,
// absolute paths (which may contain the OS username), and runaway length.
// The full error is still logged via the main-process logger for triage.
function toUserError(err: unknown, ctx?: string): string {
  const raw = err instanceof Error ? err.message : String(err ?? 'Unknown error');
  let msg = raw.split('\n')[0] ?? raw;
  // Replace any Windows or POSIX absolute path with a placeholder.
  msg = msg.replace(/[A-Za-z]:\\[^\s'"]+/g, '<path>');
  msg = msg.replace(/\/(?:home|Users|root|etc|var|tmp)\/[^\s'"]+/g, '<path>');
  if (msg.length > 400) msg = msg.slice(0, 400) + '…';
  if (ctx) log.warn(`ipc handler error: ${ctx}`, { err: String(err) });
  return msg;
}

export function registerIpcHandlers(): void {
  registerSecurityIpc();
  ipcMain.handle(IPC.SIMULATION_SWITCH, (event) => openSimulation(event.sender));
  ipcMain.handle(IPC.INSPECT_STATE, () => inspectState());
  const receiptChecks = new Map<number, { id: string; controller: AbortController }>();
  ipcMain.handle(IPC.SYSTEM_REPORT, (_event, includeMemoryHardware: unknown) => buildLocalSystemReport(includeMemoryHardware === true));
  // Q0582: no GPU compositing (VMs, remote desktops, old drivers) = every frame is drawn on the CPU and
  // the browser process presents it; the renderer then turns blur and endless animations off.
  ipcMain.handle(IPC.SYSTEM_LOW_GRAPHICS, () => lowGraphics());
  ipcMain.handle(IPC.SYSTEM_FORGET_CLIPBOARD, (_e, text: unknown) => {
    if (typeof text !== 'string' || !text.trim() || text.length > 4096) throw new Error('Nothing to forget.');
    forgetClipboardSoon(text);
  });
  // The window's errors reach app.log and diagnostics. Never throws: a refused line must not raise another error there.
  ipcMain.handle(IPC.SYSTEM_RENDERER_LOG, (_e, level: unknown, text: unknown) => {
    if ((level !== 'error' && level !== 'warn') || typeof text !== 'string' || !text) return false;
    if (!rateOk('renderer-log', 20, 1)) return false;
    const line = redactText(text.length > RENDERER_LOG_MAX ? text.slice(0, RENDERER_LOG_MAX) + '…' : text);
    log[level]('renderer: ' + line);
    return true;
  });
  ipcMain.handle(IPC.SYSTEM_SET_LANGUAGE, (_e, code: unknown) => {
    const known = setMainLanguage(code);
    if (known) refreshTrayMenu();
    return known;
  });
  // One subscription per window: a reload asks again under the same id, and a closed window lets go of its own.
  const liveStatsWindows = new Set<number>();
  ipcMain.handle(IPC.SYSTEM_LIVE_STATS_START, ({ sender }) => {
    const id = sender.id;
    startLiveStats(id);
    if (!liveStatsWindows.has(id)) {
      liveStatsWindows.add(id);
      sender.once('destroyed', () => {
        liveStatsWindows.delete(id);
        stopLiveStats(id);
      });
    }
    return { ok: true };
  });
  ipcMain.handle(IPC.SYSTEM_LIVE_STATS_STOP, ({ sender }) => {
    stopLiveStats(sender.id);
    return { ok: true };
  });
  // -- GitHub Verify --
  ipcMain.handle(IPC.VERIFY_STATUS, () => verifyStatus());
  ipcMain.handle(IPC.VERIFY_RUN, (_e, force?: boolean) => {
    // GitHub allows 60 calls an hour without a login: a forced check at most twice, then one a minute.
    if (force === true) enforceRate('verify-run', 2, 1 / 60);
    return verifyRun(force === true);
  });

  // -- Network and relay -----------------------------------------------------
  const portRange = (r: PortRange): PortRange => cleanRanges([{ first: Number(r?.first), last: Number(r?.last) }])[0];
  ipcMain.handle(IPC.NETWORK_STATUS, async (_e, fresh?: boolean, full?: boolean) => {
    if (fresh === true) await paceRate('outside-check', 3, 0.2); // a fresh status asks the same outside service
    return networkStatus(fresh === true, full === true);
  });
  ipcMain.handle(IPC.NETWORK_CHECK_PORT, async (_e, port: number) => {
    await paceRate('outside-check', 3, 0.2); // a public service, shared with others
    return checkOwnPort(Number(port));
  });
  ipcMain.handle(IPC.NETWORK_CHECK_NODE, async (_e, id: string) => {
    await paceRate('outside-check', 3, 0.2);
    return checkNodeAddress(await requireWalletNode(id));
  });
  ipcMain.handle(IPC.NETWORK_NODE, async (_e, id: string, fresh?: boolean) => nodeNetwork(await requireWalletNode(id), fresh === true));
  ipcMain.handle(IPC.NETWORK_OPEN_PORTS, (_e, r: PortRange) => openRouterPorts(portRange(r)));
  ipcMain.handle(IPC.NETWORK_CLOSE_PORTS, (_e, r: PortRange) => closeRouterPorts(portRange(r)));
  ipcMain.handle(IPC.RELAY_STATUS, () => readRelayStatus());
  ipcMain.handle(IPC.RELAY_CHECK_SERVER, async (_e, login: unknown, ranges?: PortRange[]) => {
    await paceRate('ssh-connect', 10, 3);
    return checkRelayServer(await relayLogin(login), ranges?.length ? ranges : [DEFAULT_RANGE]);
  });
  ipcMain.handle(IPC.RELAY_SETUP, async (_e, login: unknown, opts?: RelaySetupOptions) =>
    setupRelay(await relayLogin(login), { ranges: opts?.ranges, remember: opts?.remember === true, replace: opts?.replace === true }));
  ipcMain.handle(IPC.RELAY_RECHECK, async (_e, login?: unknown) => recheckRelay(login ? await relayLogin(login) : undefined));
  ipcMain.handle(IPC.RELAY_REPAIR, async (_e, login?: unknown, opts?: { replace?: boolean }) =>
    repairRelay(login ? await relayLogin(login) : undefined, { replace: opts?.replace === true }));
  ipcMain.handle(IPC.RELAY_USE_FOR, async (_e, id: string) => useRelayFor(await walletNodeId(id)));
  ipcMain.handle(IPC.RELAY_REMOVE, async (_e, opts?: { login?: unknown; forgetServer?: boolean }) =>
    removeRelay({
      login: opts?.login ? await relayLogin(opts.login) : undefined,
      forgetServer: opts?.forgetServer === true,
      newHost: (await networkStatus()).facts.publicIp,
    }));

  ipcMain.handle(IPC.DOCKER_START, async () => {
    const result = await startDockerDesktop();
    // Clear the cached Docker client so once the daemon finishes booting,
    // the next `dockerHealth()` re-probes sockets instead of returning
    // the stale "not reachable" client.
    resetDockerClient();
    return result;
  });
  ipcMain.handle(IPC.DOCKER_OVERVIEW, () => ownDockerOverview());
  ipcMain.handle(IPC.DOCKER_DISK_SPACE, () => readDockerDiskSpace());
  ipcMain.handle(IPC.DOCKER_STOP_ALL_SENTINEL, async () =>
    (await readStore()).wallet?.address ? stopAllSentinel() : { stopped: 0, failed: 0 });
  ipcMain.handle(IPC.DOCKER_PRUNE, () => pruneDangling());
  ipcMain.handle(IPC.DOCKER_OPEN_SETTINGS, async () => {
    // Docker Desktop has no public deep-link to the Resources pane (the
    // `docker-desktop://` scheme only handles launch + OAuth callbacks),
    // so we just bring Docker Desktop itself to the front and the
    // renderer tells the user to navigate to Settings → Resources. On
    // Linux there is no Docker Desktop GUI.
    if (process.platform === 'linux') {
      return {
        ok: false,
        error: 'On Linux, Docker resources are configured via /etc/docker/daemon.json and a daemon restart.',
      };
    }
    const result = await startDockerDesktop();
    if (result.started) return { ok: true };
    return {
      ok: false,
      error: result.error ?? 'Docker Desktop could not be opened.',
    };
  });
  ipcMain.handle(IPC.DOCKER_QUIT, async () => {
    const result = await quitDockerDesktop();
    resetDockerClient();
    return result;
  });
  ipcMain.handle(IPC.DOCKER_FORCE_QUIT, async () => {
    const result = await forceQuitDockerDesktop();
    resetDockerClient();
    return result;
  });

  // -- Settings --------------------------------------------------------------
  // The window follows every change, also one made from the command line.
  onSettingsChanged((s) => broadcast(IPC.SETTINGS_CHANGED, maskedSettings(s)));
  ipcMain.handle(IPC.SETTINGS_GET, async () => maskedSettings(await getSettings()));
  ipcMain.handle(IPC.SETTINGS_SET, async (_e, patch: Partial<AppSettings>) => {
    const next = await updateSettings(patch);
    await primeDeploySettings();
    return maskedSettings(next);
  });
  ipcMain.handle(IPC.CHAIN_HEALTH, async (_e, now?: boolean) =>
    (await healthAll(now === true ? 0 : everyMs('rpc') * 0.9)).map((h) => ({ ...h, rpcUrl: maskRpcUrl(h.rpcUrl) })),
  );
  ipcMain.handle(IPC.RPC_USAGE, () => rpcUsageToday());
  ipcMain.handle(IPC.RPC_OLD_NODES, () => walletRead(nodesOnOldRpc, () => ({ nodes: 0 })));

  // -- Wallet ----------------------------------------------------------------
  ipcMain.handle(IPC.WALLET_GET, () => getWallet());
  ipcMain.handle(IPC.WALLET_DRAFT, (_e, expected?: string | null) => draftWallet(expected));
  ipcMain.handle(IPC.WALLET_DRAFT_DISCARD, () => discardWalletDraft());
  ipcMain.handle(IPC.WALLET_CREATE, async (_e, address: string, expected?: string | null) => {
    const saved = await saveDraftedWallet(address, expected);
    void clearSecretClipboard(); // a phrase copied for the backup has done its work
    return saved;
  });
  ipcMain.handle(IPC.WALLET_REVEAL_PHRASE, (_e, password?: unknown) => {
    enforceRate('wallet-reveal', 5, 0.2);
    return revealWalletPhrase(password);
  });
  ipcMain.handle(IPC.WALLET_PHRASE_CHECKED, (_e, address: string) => markPhraseChecked(address));
  ipcMain.handle(IPC.WALLET_SET_ASIDE, () => setAsideUnreadable());
  ipcMain.handle(IPC.WALLET_PHRASE_WALLETS, (_e, mnemonic: string) => {
    if (typeof mnemonic !== 'string' || mnemonic.length > 4096) throw new Error('Invalid recovery phrase.');
    return findPhraseWallets(mnemonic);
  });
  ipcMain.handle(IPC.WALLET_RESTORE, async (_e, mnemonic: string, expected?: string | null, path?: string) => {
    if (typeof mnemonic !== 'string' || mnemonic.length > 4096) throw new Error('Invalid recovery phrase.');
    const w = await restoreWallet(mnemonic, expected, { path });
    autoDiscover('wallet restored'); // NM032: a re-imported wallet finds its nodes again
    return w;
  });
  ipcMain.handle(IPC.WALLET_REFRESH_BALANCE, () => refreshWalletBalance({ strict: true }));
  ipcMain.handle(IPC.WALLET_SEND, (_e, req: SendTxRequest) => {
    enforceRate('wallet-send', 5, 0.5); // 5 burst, ~one every 2s after that
    return sendTokens(req);
  });
  // The SVG is inlined in the window (QRCode.tsx): only text the app shows as a code, never a long payload.
  ipcMain.handle(IPC.WALLET_QR, (_e, text: unknown) => {
    if (typeof text !== 'string' || !text || text.length > 256) throw new Error('Nothing to show as a QR code.');
    return QRCode.toString(text, {
      type: 'svg',
      errorCorrectionLevel: 'M',
      margin: 1,
      color: { dark: '#0B1020', light: '#FFFFFF' },
    });
  });
  ipcMain.handle(IPC.WALLET_LOGOUT, (_e, expected?: string | null) => logoutWallet(expected));
  ipcMain.handle(IPC.WALLET_IMPORT_KEY, (_e, body: string, expected?: string | null) => {
    if (typeof body !== 'string' || body.length > 4096) throw new Error('key file body must be a short JSON string');
    return importKeyFile(body, expected).then((w) => {
      autoDiscover('wallet key file imported'); // NM032
      return w;
    });
  });

  // -- Events ----------------------------------------------------------------
  ipcMain.handle(IPC.EVENTS_LIST, (_e, limit?: number) => walletRead(() => listEvents(clampEventLimit(limit)), () => []));

  // -- Earnings --------------------------------------------------------------
  ipcMain.handle(IPC.EARNINGS_SUMMARY, (_e, q: unknown, endAt: unknown) => {
    const query = earningsQuery(q);
    const end = reportEnd(endAt);
    return walletRead(() => readEarnings(query, end), () => emptyEarningsSummary(query.range, end));
  });
  ipcMain.handle(IPC.EARNINGS_NODES, (_e, range: unknown, endAt: unknown, nodeId?: unknown) => walletRead(() => {
    const query = earningsQuery({ range, nodeId });
    return readEarningsNodes(query.range, reportEnd(endAt), query.nodeId);
  }, () => []));
  ipcMain.handle(IPC.EARNINGS_PAYOUTS, (_e, range: unknown, nodeId?: unknown, endAt?: unknown) =>
    walletRead(() => readPayouts(earningsRange(range), earningsQuery({ range, nodeId }).nodeId, reportEnd(endAt)), () => []));
  ipcMain.handle(IPC.EARNINGS_MONTHS, (_e,nodeId?: unknown) => walletRead(() => readEarningsMonths(earningsQuery({range:"all",nodeId}).nodeId), () => []));
  ipcMain.handle(IPC.EARNINGS_PAYMENTS, (_e, q: unknown, endAt?: unknown) =>
    walletRead(() => readPayments(paymentsQuery(q), reportEnd(endAt)), () => ({ rows: [], total: 0 })));
  ipcMain.handle(IPC.EARNINGS_FEES, (_e, q: unknown, endAt: unknown) => {
    const query = earningsQuery(q);
    const end = reportEnd(endAt);
    return walletRead(() => readReceiptFees(query, end), () => null);
  });
  ipcMain.handle(IPC.EARNINGS_VERIFY_RECEIPTS, ({ sender }, q: unknown, endAt: unknown, request: unknown, expectedWallet: unknown) => {
    const id = vUUID(request, 'receipt check');
    const query = earningsQuery(q);
    const end = reportEnd(endAt);
    const senderId = sender.id;
    receiptChecks.get(senderId)?.controller.abort();
    const controller = new AbortController();
    receiptChecks.set(senderId, { id, controller });
    const stop = () => controller.abort();
    sender.once('destroyed', stop);
    return walletRead(async (address) => {
      if (address !== expectedWallet || controller.signal.aborted) return null;
      return verifyReceipts(query, end, controller.signal, (progress) => {
        if (!sender.isDestroyed() && !controller.signal.aborted) sender.send(IPC.EARNINGS_RECEIPT_CHECK_PROGRESS, { id, ...progress });
      });
    }, () => null).catch((error: unknown) => {
      if (controller.signal.aborted) return null;
      throw error;
    }).finally(() => {
      if (receiptChecks.get(senderId)?.controller === controller) receiptChecks.delete(senderId);
      sender.removeListener('destroyed', stop);
    });
  });
  ipcMain.handle(IPC.EARNINGS_CANCEL_RECEIPT_CHECK, ({ sender }, id: unknown) => {
    const job = receiptChecks.get(sender.id);
    if (job && job.id === id) job.controller.abort();
  });
  ipcMain.handle(IPC.EARNINGS_SUBSCRIPTIONS, (_e, force: unknown) =>
    walletRead(() => readSubscriptions(force === true, false), () => ({ providers: [], unleased: [], next30Days: 0, funded: 0, paying: 0, stale: false, reading: false })));
  ipcMain.handle(IPC.EARNINGS_EXPORT, async (_e, range: unknown, table: unknown, nodeId?: unknown, search?: string, endAt?: unknown): Promise<EarningsExportResult> => {
    try {
      const wallet = (await readStore()).wallet;
      if (!wallet?.address) return { ok: false, error: 'No wallet yet' };
      const r = earningsRange(range);
      const what = earningsExport(table ?? 'earnings');
      const end = reportEnd(endAt);
      const { filePath, canceled } = await dialog.showSaveDialog({
        title: mainText().exportEarnings,
        defaultPath: `sentinel-${what}-${what === 'months' ? 'all' : what === 'leases' ? 'now' : r}-${new Date().toISOString().split('T')[0]}.csv`,
        filters: [{ name: 'CSV', extensions: ['csv'] }],
      });
      if (canceled || !filePath || (await readStore()).wallet !== wallet) return { ok: false, cancelled: true };
      const csv = await withWalletScope(() => exportEarningsTable(what, r, earningsQuery({ range: r, nodeId }).nodeId, typeof search === 'string' ? search : undefined, end), wallet);
      if ((await readStore()).wallet !== wallet) return { ok: false, cancelled: true };
      await fs.writeFile(filePath, csv, 'utf8');
      shell.showItemInFolder(filePath);
      return { ok: true, path: filePath };
    } catch (err) {
      return { ok: false, error: toUserError(err, 'export-earnings') };
    }
  });

  // -- Usage -----------------------------------------------------------------
  ipcMain.handle(IPC.USAGE_SUMMARY, (_e, q: unknown, endAt: unknown) => {
    const query = usageQuery(q);
    const end = reportEnd(endAt);
    return walletRead(() => readUsageSummary(query, end), () => emptyUsageSummary(query, end));
  });
  ipcMain.handle(IPC.USAGE_NODES, (_e, q: unknown, endAt: unknown) => walletRead(() => readUsageNodes(usageQuery(q), reportEnd(endAt)), () => []));
  ipcMain.handle(IPC.USAGE_SESSIONS, (_e, q: unknown, page: unknown, endAt: unknown) =>
    walletRead(() => readUsageSessions(usageQuery(q), (page ?? {}) as { limit?: unknown; offset?: unknown; user?: unknown }, reportEnd(endAt)), () => ({ total: 0, rows: [] })));
  ipcMain.handle(IPC.USAGE_USERS, (_e, q: unknown, page: unknown, endAt: unknown) =>
    walletRead(() => readUsageUsers(usageQuery(q), (page ?? {}) as Record<string, unknown>, reportEnd(endAt)), () => ({ total: 0, rows: [], unnamed: { ...NO_USAGE } })));
  ipcMain.handle(IPC.REPORT_TABLE_EXPORT, async (_event, name:string, table:HistoryTable, expectedWallet: unknown):Promise<EarningsExportResult> => {
    try {
      const wallet=(await readStore()).wallet;
      if(!wallet?.address || expectedWallet !== wallet.address) return {ok:false,cancelled:true};
      if(!/^[a-zA-Z0-9_-]{1,180}$/.test(name) || !Array.isArray(table.columns) ||
          !table.columns.length || table.columns.some(c=>!/^[a-z0-9_]+$/.test(c)) ||
          // Rows come from the window: only finite numbers and bounded texts, which the CSV guard knows how to write.
          !Array.isArray(table.rows) || table.rows.length > 200_000 ||
          table.rows.some(r=>!Array.isArray(r) || r.length > table.columns.length ||
            r.some(c=>!(typeof c==='number' && Number.isFinite(c)) && !(typeof c==='string' && c.length<=4096) && c!==null && c!==undefined)))
        throw new Error('Invalid report table.');
      const {canceled,filePath}=await dialog.showSaveDialog({defaultPath:'sentinel-'+name+'.csv',filters:[{name:'CSV',extensions:['csv']}]});
      if(canceled || !filePath || (await readStore()).wallet!==wallet) return {ok:false,cancelled:true};
      await fs.writeFile(filePath,reportCsv(table.columns,table.rows),'utf8');
      shell.showItemInFolder(filePath);
      return {ok:true,path:filePath};
    } catch(error){return {ok:false,error:toUserError(error,'export-report')};}
  });
  ipcMain.handle(IPC.REPORT_HISTORY, (_e, query) => walletRead(() => readReportHistory(query), () => ({ columns: [], rows: [] })));
  ipcMain.handle(IPC.USAGE_MONTHS, (_e, q: unknown) => walletRead(() => readUsageMonths(usageQuery(q)), () => []));
  ipcMain.handle(IPC.USAGE_EXPORT, async (_e, q: unknown, table: unknown, selection?:import('../shared/usage').UsageTableSelection, endAt?: unknown): Promise<EarningsExportResult> => {
    try {
      const wallet = (await readStore()).wallet;
      if (!wallet?.address) return { ok: false, error: 'No wallet yet' };
      const query = usageQuery(q);
      const what = usageExport(table ?? 'usage');
      const end = reportEnd(endAt);
      const { filePath, canceled } = await dialog.showSaveDialog({
        title: mainText().exportUsage,
        defaultPath: `sentinel-usage-${what}-${what === 'months' ? 'all' : query.range}-${new Date().toISOString().split('T')[0]}.csv`,
        filters: [{ name: 'CSV', extensions: ['csv'] }],
      });
      if (canceled || !filePath || (await readStore()).wallet !== wallet) return { ok: false, cancelled: true };
      // Written as it is made, next to the file and moved over it when whole: an export of a year of 100 nodes held
      // 2.7 GB as one text (DB4c). A wallet switch meanwhile leaves no file.
      const part = `${filePath}.part`;
      const fd = openSync(part, 'w');
      try {
        await withWalletScope(() => exportUsageCsv(what, query, selection, end, (chunk) => void writeSync(fd, chunk, null, 'utf8')), wallet);
      } catch (err) {
        closeSync(fd);
        await fs.rm(part, { force: true });
        throw err;
      }
      closeSync(fd);
      if ((await readStore()).wallet !== wallet) {
        await fs.rm(part, { force: true });
        return { ok: false, cancelled: true };
      }
      await fs.rename(part, filePath);
      shell.showItemInFolder(filePath);
      return { ok: true, path: filePath };
    } catch (err) {
      return { ok: false, error: toUserError(err, 'export-usage') };
    }
  });

  // -- SSH -------------------------------------------------------------------
  ipcMain.handle(
    IPC.SSH_TEST,
    async (_e, raw: SSHCredentials, includeCapacity?: boolean, reach?: ReachRequest): Promise<SSHTestResult> => {
      const creds = validateSSHCredentials(raw);
      // Each test opens an SSH connection to a host the window names: paced (a batch waits its turn, a loop cannot scan).
      await paceRate('ssh-connect', 10, 3);
      if (reach && reach.batch !== true) await paceRate('outside-check', 3, 0.2);
      const result = await testSSHConnection(creds, includeCapacity === true, true);
      return result.ok && reach ? { ...result, reach: await reachForNewNode(creds, reach) } : result;
    },
  );
  ipcMain.handle(
    IPC.SSH_FORGET_HOST_KEY,
    async (_e, req: { host: string; port?: number }) => {
      if (!req || typeof req !== 'object') throw new Error('Invalid forget-host-key request');
      const { host, port } = validateHostPort(req.host, req.port);
      await forgetHostKey(host, port);
      return { ok: true };
    },
  );

  // -- Deploy ----------------------------------------------------------------
  ipcMain.handle(IPC.DEPLOY_CAPABILITIES, () => deployCapabilities());
  ipcMain.handle(IPC.DEPLOY_START, async (_e, req: DeployRequest) => {
    await paceRate('deploy-start', 5, 2); // 5 at once, then 2 a second; more wait their turn
    // The cleaned login is the one used: the address is trimmed here, and the deploy and the
    // "another node on this server" check must see the same text that Test connection saw.
    // A target other than these two passed the per-server lock and was saved as a node no overlap check sees.
    if (!req || typeof req !== 'object' || (req.target !== 'local' && req.target !== 'remote')) throw new Error('Invalid deploy target.');
    if (typeof req.moniker !== 'string' || req.moniker.length > 128) throw new Error('The node name must be at most 128 characters.');
    if (req.ssh) req.ssh = validateSSHCredentials(req.ssh);
    await primeDeploySettings();
    return startDeploy(req, () => {
      // deploy.ts broadcasts every frame itself (so CLI-started deploys reach the UI too).
    });
  });
  ipcMain.handle(IPC.DEPLOY_CANCEL, (_e, jobId: string) =>
    walletRead((address) => getDeployProgress(jobId)?.wallet === address && cancelDeploy(jobId), () => false));
  ipcMain.handle(IPC.DEPLOY_STATUS, (_e, jobId?: string) =>
    walletRead<DeployProgress | DeployProgress[] | null>((address) => {
      if (!jobId) return listDeployProgress().filter((progress) => progress.wallet === address);
      const progress = getDeployProgress(jobId);
      return progress?.wallet === address ? progress : null;
    }, () => jobId ? null : []),
  );

  // -- Nodes -----------------------------------------------------------------
  ipcMain.handle(IPC.NODES_LIST, () => walletRead(ownNodes, () => []));
  ipcMain.handle(IPC.NODES_OTHER_LOCAL, () => walletRead(async () => (await otherNodes()).filter((n) => n.target === 'local').map((n) => ({ port: n.port, portCount: n.portCount, removalStage: n.removalStage })), () => []));
  ipcMain.handle(IPC.NODES_GET, (_e, id: string) => readWalletNode(id, getNode));
  ipcMain.handle(IPC.NODES_RESTART, async (_e, id: string) => restartNode(await walletNodeId(id)));
  ipcMain.handle(IPC.NODES_STOP, async (_e, id: string) => stopNode(await walletNodeId(id)));
  ipcMain.handle(IPC.NODES_START, async (_e, id: string) => startNode(await walletNodeId(id)));
  ipcMain.handle(IPC.NODES_REMOVE, async (_e, id: string) => removeNode(await walletNodeId(id)));
  ipcMain.handle(IPC.NODES_REAP_STUCK, () => reapStuckNow());
  ipcMain.handle(IPC.NODES_LOGS, (_e, id: string) => readWalletNode(id, recentLogs));
  ipcMain.handle(IPC.NODES_VIEWING, (_e, id: unknown) => setViewedNode(typeof id === 'string' ? id : null));
  ipcMain.handle(
    IPC.NODES_EXPORT_LOGS,
    async (_e, req: NodeLogExportRequest): Promise<NodeLogExportResult> =>
      readWalletNode(req?.nodeId, () => exportNodeLogs(req)),
  );
  ipcMain.handle(IPC.NODES_STATUS, (_e, id: string, fresh?: boolean) => readWalletNode(id, (nodeId) => nodeStatus(nodeId, fresh === true)));
  ipcMain.handle(IPC.NODES_HISTORY, (_e, id: string, window: MetricsWindow) => {
    if (!['1h', '24h', '7d', '30d'].includes(window)) throw new Error('Invalid metrics window');
    return readWalletNode(id, (nodeId) => nodeHistory(nodeId, window));
  });
  ipcMain.handle(IPC.NODES_WITHDRAW, async (_e, req: NodeWithdrawRequest) => {
    const wallet = (await readStore()).wallet;
    const id = await walletNodeId(req?.nodeId);
    await paceRate('nodes-withdraw', 5, 0.5);
    const to = req.to ?? (await payoutAddress(id)) ?? wallet?.address;
    if (!wallet || !to || (await readStore()).wallet !== wallet) return { ok: false, error: 'The connected wallet changed. Check the wallet and try again.' };
    await walletNodeId(id);
    return withdrawFromNode(id, to, req.amountDVPN, wallet);
  });
  ipcMain.handle(IPC.NODES_UPDATE_PRICING, async (_e, req: UpdateNodePricingRequest) => {
    enforceRate('nodes-update-pricing', 5, 0.5);
    await walletNodeId(req?.nodeId);
    return updateNodePricing(req.nodeId, req.gigabytePriceDVPN, req.hourlyPriceDVPN, {
      leaseHourlyPriceDVPN: req.leaseHourlyPriceDVPN,
    });
  });
  ipcMain.handle(IPC.NODES_SET_PROTOCOL, async (_e, req: SetProtocolRequest) => {
    enforceRate('nodes-set-protocol', 3, 0.2);
    return setNodeProtocol(await walletNodeId(req?.nodeId), req.serviceType);
  });
  ipcMain.handle(IPC.NODES_SET_PROTOCOLS, async (_e, req: SetProtocolsRequest) => {
    enforceRate('nodes-set-protocols', 3, 0.2);
    // normalizeProtocols (inside) rejects unknown names, repeats and an empty list.
    return setNodeProtocols(await walletNodeId(req?.nodeId), Array.isArray(req?.serviceTypes) ? req.serviceTypes : []);
  });
  ipcMain.handle(IPC.CHAIN_HOST_SET, async (_e, creds: SSHCredentials | null) => {
    enforceRate('chain-host-set', 3, 0.1);
    return useChainHost(creds ? validateSSHCredentials(creds) : null);
  });
  ipcMain.handle(IPC.CHAIN_HOST_GET, () => walletRead(chainHostLabel, () => null));
  ipcMain.handle(IPC.NODES_SET_HANDSHAKE_DNS, async (_e, req: SetHandshakeDnsRequest) => {
    enforceRate('nodes-set-hns', 3, 0.2);
    if (typeof req?.enabled !== 'boolean') throw new Error('enabled must be true or false');
    return setNodeHandshakeDns(await walletNodeId(req.nodeId), req.enabled);
  });
  // Each sends transactions and may top up the node key's gas from the wallet: refused when repeated (they are one-node
  // buttons; a burst of relists each sent a top-up, as the balance check runs outside the node's queue).
  ipcMain.handle(IPC.NODES_REDEEM, async (_e, id: string) => {
    enforceRate('nodes-redeem', 3, 0.1);
    return redeemNow(await walletNodeId(id));
  });
  ipcMain.handle(IPC.NODES_RELIST, async (_e, id: string) => {
    enforceRate('nodes-relist', 3, 0.1);
    return relistNow(await walletNodeId(id));
  });
  ipcMain.handle(IPC.NODES_WITHDRAW_BOND, async (_e, id: string) => {
    enforceRate('nodes-withdraw-bond', 3, 0.1);
    return withdrawBondNow(await walletNodeId(id));
  });
  ipcMain.handle(IPC.NODES_RETRY_REMOVAL, async (_e, id: string) => {
    enforceRate('retry-removal', 5, 0.2);
    return retryRemovalNow(await walletNodeId(id));
  });
  ipcMain.handle(IPC.NODES_FORGET_SERVER, async (_e, id: string) => {
    enforceRate('nodes-forget-server', 3, 0.1);
    return forgetServerNow(await walletNodeId(id));
  });
  ipcMain.handle(IPC.NODES_TEST, async (_e, id: string, opts?: { clientOn?: 'host' | 'here' }) => {
    enforceRate('nodes-test', 2, 0.05);
    const clientOn = opts?.clientOn === 'here' ? 'here' : 'host';
    // The wallet open at the call pays the test: a switch during the test must not make another wallet pay.
    const wallet = (await readStore()).wallet?.address ?? null;
    const nodeId = await walletNodeId(id);
    return testNodeSession(nodeId, { clientOn, wallet });
  });
  ipcMain.handle(IPC.NODES_SWEEP_TEST_CHANNELS, async (_e, opts?: { dryRun?: boolean }) => {
    enforceRate('test-escrow-reclaim', 3, 0.05); // shares the Reclaim button's bucket: each sweep opens a runtime
    return sweepTestChannels({ dryRun: opts?.dryRun === true });
  });
  ipcMain.handle(IPC.TEST_ESCROW_STATUS, () => walletRead(testEscrowStatus, () => ({ channels: 0, open: 0, refundPending: false })));
  ipcMain.handle(IPC.TEST_ESCROW_RECLAIM, async () => {
    enforceRate('test-escrow-reclaim', 3, 0.05);
    return autoSweepTestChannels({ force: true });
  });
  ipcMain.handle(IPC.NODES_LEASES, (_e, id: string) => readWalletNode(id, nodeLeases));
  ipcMain.handle(IPC.NODES_SESSIONS, (_e, id: string) => readWalletNode(id, nodeSessions));
  ipcMain.handle(IPC.NODES_CLOSE_SESSION, async (_e, id: string, sid: string) => {
    if (typeof sid !== 'string' || !/^[A-Za-z0-9-]{1,80}$/.test(sid)) throw new Error('invalid session id');
    return closeNodeSession(await walletNodeId(id), sid);
  });
  ipcMain.handle(IPC.NODES_POSITIONS, (_e, id: string) => readWalletNode(id, nodePositions));
  ipcMain.handle(IPC.NODES_REDEMPTIONS, (_e, id: string) => readWalletNode(id, nodeRedemptions));
  ipcMain.handle(IPC.NODES_INSPECT, (_e, id: string) => readWalletNode(id, inspectNodeTrust));
  ipcMain.handle(IPC.NODES_DAEMON, (_e, id: string) => readWalletNode(id, nodeDaemonInfo));
  ipcMain.handle(IPC.PROGRAM_STATUS, () => programOverview());
  ipcMain.handle(IPC.NODES_RECONNECT, async (_e, creds: SSHCredentials, opts?: { remember?: boolean }) => {
    const login = validateSSHCredentials(creds);
    await paceRate('ssh-connect', 10, 3);
    return reconnectHost(login, { remember: opts?.remember === true });
  });
  ipcMain.handle(IPC.SSH_LOGINS_LIST, () => walletRead(listSavedLogins, () => []));
  // A whole wallet-history scan: calls that arrive while one runs share it (it throws itself if the wallet changes).
  let discovering: ReturnType<typeof discoverNodes> | undefined;
  ipcMain.handle(IPC.NODES_DISCOVER, () => (discovering ??= discoverNodes().finally(() => { discovering = undefined; })));
  ipcMain.handle(IPC.NODES_DISCOVERED, () => walletRead(discoveredNodes, () => []));
  ipcMain.handle(IPC.NETWORK_NODES, (_e, force?: boolean) => networkView({ force: force === true }));
  ipcMain.handle(IPC.NODES_RECOVERY_SERVERS, () => walletRead(recoveryServers, () => []));
  ipcMain.handle(IPC.NODES_ADOPT_HOST, async (_e, creds: SSHCredentials, opts?: { remember?: boolean }) => {
    const login = validateSSHCredentials(creds);
    await paceRate('ssh-connect', 10, 3);
    return adoptHost(login, { remember: opts?.remember === true });
  });
  ipcMain.handle(IPC.SSH_LOGINS_FORGET, (_e, host: string, port?: number) => {
    const { host: h, port: p } = validateHostPort(host, port ?? 22);
    return forgetLogin(h, p);
  });
  ipcMain.handle(IPC.NODES_SSH_STATUS, (_e, id: string) => readWalletNode(id, hasSSH));
  ipcMain.handle(
    IPC.NODES_PUBLISH_SPECS,
    async (_e, nodeId: string, opts?: { force?: boolean }) => {
      enforceRate('nodes-publish-specs', 3, 0.2); // memo tx on chain — keep tight
      return publishNodeSpecs(await walletNodeId(nodeId), {
        force: !!opts?.force,
      });
    },
  );

  ipcMain.handle(IPC.NODES_BACKUP_MNEMONIC, async (_e, nodeId: string, mnemonic: string) => withWalletScope(async () => {
    await walletNodeId(nodeId);
    if (typeof mnemonic !== 'string' || !mnemonic.trim()) return { ok: false, error: 'No mnemonic to back up.' };
    // The backup is the node's signing key: it replaces whatever is stored, so only the node's own phrase may go in.
    if (mnemonic.length > 1024 || !isValidMnemonic(mnemonic)) return { ok: false, error: 'That is not a valid BIP-39 phrase.' };
    const owner = (await getNode(nodeId))?.operatorAddress;
    if (!owner || signerFromMnemonic(mnemonic).publicKey.toBase58() !== owner) {
      return { ok: false, error: 'That phrase is not the key of this node.' };
    }
    if (!safeStorage.isEncryptionAvailable()) {
      return { ok: false, error: 'OS keychain unavailable — cannot back up.' };
    }
    const store = await readStore();
    await assertWalletScope();
    store.nodeBackups[nodeId] = sealText(mnemonic).toString('base64');
    await writeStore(store);
    return { ok: true };
  }));

  ipcMain.handle(
    IPC.NODES_EXPORT_MNEMONIC,
    async (_e, nodeId: string, mnemonic: string): Promise<MnemonicExportResult> => withWalletScope(async () => {
      await walletNodeId(nodeId);
      if (typeof mnemonic !== 'string' || !mnemonic.trim()) {
        return { ok: false, error: 'No mnemonic to export.' };
      }
      const date = new Date().toISOString().split('T')[0];
      const { filePath, canceled } = await dialog.showSaveDialog({
        title: mainText().exportPhrase,
        defaultPath: `sentinel-recovery-${nodeId.slice(0, 8)}-${date}.txt`,
        filters: [{ name: 'Text file', extensions: ['txt'] }],
      });
      if (canceled || !filePath) return { ok: false, cancelled: true };
      try {
        await assertWalletScope();
        await walletNodeId(nodeId);
        const body =
          `# Sentinel node recovery phrase\n` +
          `# Node: ${nodeId}\n` +
          `# Exported: ${new Date().toISOString()}\n` +
          `# Keep this file offline. Anyone with these words can control the operator wallet.\n\n` +
          `${mnemonic.trim()}\n`;
        await fs.writeFile(filePath, body, { encoding: 'utf8', mode: 0o600 });
        shell.showItemInFolder(filePath);
        return { ok: true, path: filePath };
      } catch (err) {
        return { ok: false, error: toUserError(err, 'mnemonic-export') };
      }
    }),
  );

  ipcMain.handle(IPC.NODES_EXPORT_KEY, async (_e, nodeId: string): Promise<MnemonicExportResult> => withWalletScope(async () => {
    await walletNodeId(nodeId);
    const store = await readStore();
    const wallet = store.wallet;
    const blob = store.nodeBackups[nodeId];
    if (!blob) return { ok: false, error: 'This computer holds no key for this node.' };
    const { filePath, canceled } = await dialog.showSaveDialog({
      defaultPath: `sentinel-node-key-${nodeId.slice(0, 8)}.json`,
      filters: [{ name: 'Solana key file', extensions: ['json'] }],
    });
    if (canceled || !filePath || (await readStore()).wallet !== wallet) return { ok: false, cancelled: true };
    try {
      await assertWalletScope();
      await walletNodeId(nodeId);
      await fs.writeFile(filePath, keypairToJson(keypairFromBackup(blob)), { encoding: 'utf8', mode: 0o600 });
      shell.showItemInFolder(filePath);
      return { ok: true, path: filePath };
    } catch (err) {
      return { ok: false, error: toUserError(err, 'key-export') };
    }
  }));

  ipcMain.handle(IPC.NODES_REVEAL_MNEMONIC, async (_e, nodeId: string) => readWalletNode(nodeId, async () => {
    const store = await readStore();
    const blob = store.nodeBackups[nodeId];
    if (!blob) {
      return {
        ok: false,
        error:
          'No mnemonic backup is stored for this node. The mnemonic is shown only once during deploy; if you skipped saving the encrypted backup then, it cannot be recovered here.',
      };
    }
    if (!safeStorage.isEncryptionAvailable()) {
      return { ok: false, error: 'OS keychain unavailable — cannot decrypt backup.' };
    }
    try {
      const d = decodeBackup(blob);
      if (d.kind === 'keypair') return { ok: false, error: noPhraseMessage(nodeId, (await getNode(nodeId))?.keySource) };
      return { ok: true, mnemonic: d.mnemonic };
    } catch (err) {
      return { ok: false, error: `Failed to decrypt backup: ${toUserError(err, 'mnemonic-decrypt')}` };
    }
  }));

  // -- CLI server ------------------------------------------------------------
  ipcMain.handle(IPC.CLI_STATUS, () => getCliState());
  ipcMain.handle(IPC.CLI_START, async () => {
    try {
      return await startCliServer();
    } catch (err) {
      return { ...getCliState(), error: toUserError(err, 'cli-start') };
    }
  });
  ipcMain.handle(IPC.CLI_STOP, () => stopCliServer());
  // Single registry: the renderer reads command metadata and executes through main.
  ipcMain.handle(IPC.CLI_COMMANDS, () =>
    MAIN_COMMANDS.map((c) => ({ name: c.name, group: c.group, summary: c.summary, usage: c.usage, args: c.args })),
  );
  ipcMain.handle(IPC.CLI_EXEC, async (_e, line: string) => {
    if (typeof line !== 'string' || line.length > 20_000) throw new Error('invalid command line');
    enforceRate('cli-run', 10, 5); // same bucket as CLI_RUN: the registry holds wallet.send, nodes.withdraw, ssh.test…
    const address = (await readStore()).wallet?.address ?? null;
    // A command that intentionally changes wallets must be allowed to return its result.
    return runCommand(line, address);
  });
  ipcMain.handle(IPC.CLI_RUN, async (_e, line: string) => {
    if (typeof line !== 'string' || line.length > 20_000) throw new Error('invalid command line');
    if (!(await readStore()).wallet?.address) throw new Error('No wallet yet');
    enforceRate('cli-run', 10, 5); // 10-burst, 5/sec sustained
    return runFromApp(line);
  });
  ipcMain.handle(IPC.CLI_OPEN_POWERSHELL, async () => {
    const state = getCliState();
    if (state.status === 'off') {
      return { ok: false, error: 'CLI server is not running. Start it first.' };
    }
    // An installed app carries the client next to app.asar (plain Node cannot read inside it).
    const script = path.join(app.isPackaged ? process.resourcesPath : app.getAppPath(), 'bin', 'sentinel-node-manager.js');
    if (process.platform !== 'win32') {
      // There is no one terminal to open here: hand the command over for the person's own.
      return { ok: true, command: `node '${script.replace(/'/g, `'\\''`)}'` };
    }
    try {
      const hasNode = await new Promise<boolean>((resolve) => {
        execFile('where.exe', ['node'], { windowsHide: true, timeout: 10_000 }, (err) => resolve(!err));
      });
      if (!hasNode) return { ok: false, error: 'The command-line client needs Node.js. Install it from https://nodejs.org and restart the app.' };
      // `cmd /c start` is the canonical way to spawn a new visible console
      // window from a GUI process on Windows. `spawn(powershell, …, { detached })`
      // alone doesn't get a console — the window never appears. The text
      // after `start` is the window title. It needs a space in it, so that Node
      // quotes it: `start` only takes a quoted first argument as the title, and
      // an empty one arrived as `\\`.
      // Single quotes: PowerShell expands `$name` and backticks inside double quotes, so an install folder such as
      // `C:\Users\$me\…` ran as code (audit 2026-12-16). Inside single quotes only `'` needs doubling. No double
      // quotes inside, so the whole command reaches `start` as one quoted argument and cmd leaves `&` and `|` alone.
      const psCmd = `Write-Host 'Sentinel Node Manager CLI — type help'; node '${script.replace(/'/g, "''")}'`;
      const child = spawn(
        'cmd.exe',
        [
          '/c',
          'start',
          'Sentinel Node Manager CLI',
          'powershell.exe',
          '-NoProfile',
          '-NoLogo',
          '-NoExit',
          '-ExecutionPolicy',
          'Bypass',
          '-Command',
          psCmd,
        ],
        {
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
        },
      );
      child.on('error', (err) => log.warn('cli powershell spawn error', { err: String(err) }));
      child.unref();
      return { ok: true };
    } catch (err) {
      return { ok: false, error: toUserError(err, 'cli-open-powershell') };
    }
  });

  // -- Diagnostics / online ---------------------------------------------------
  ipcMain.handle(IPC.SYSTEM_ONLINE, () => true); // Renderer-side probe is more meaningful
  ipcMain.handle(IPC.SYSTEM_DIAGNOSTICS, async () => {
    const wallet = (await readStore()).wallet;
    const { filePath } = await dialog.showSaveDialog({
      title: mainText().exportDiagnostics,
      defaultPath: `sentinel-dvpn-diagnostics-${new Date().toISOString().split('T')[0]}.zip`,
      filters: [{ name: 'ZIP archive', extensions: ['zip'] }],
    });
    if (!filePath) return { ok: false, cancelled: true };
    if ((await readStore()).wallet !== wallet) return { ok: false, cancelled: true };
    await writeDiagnosticsZip(filePath, wallet);
    shell.showItemInFolder(filePath);
    return { ok: true, path: filePath };
  });
}

async function exportNodeLogs(req: NodeLogExportRequest): Promise<NodeLogExportResult> {
  try {
    if (!req || typeof req !== 'object') throw new Error('Invalid log export request');
    vUUID(req.nodeId, 'node id');
    if (!['txt', 'log', 'json'].includes(req.format)) throw new Error('Invalid export format');
    if (!Array.isArray(req.lines)) throw new Error('Invalid log lines');
    const node = await getNode(req.nodeId);
    const moniker = node?.moniker?.replace(/[^A-Za-z0-9_.-]/g, '_') ?? req.nodeId;
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const ext = req.format === 'json' ? 'json' : req.format === 'log' ? 'log' : 'txt';
    const filters =
      req.format === 'json'
        ? [{ name: 'JSON', extensions: ['json'] }]
        : req.format === 'log'
          ? [{ name: 'Log file', extensions: ['log'] }]
          : [{ name: 'Plain text', extensions: ['txt'] }];
    const { filePath, canceled } = await dialog.showSaveDialog({
      title: mainText().exportLogs,
      defaultPath: `${moniker}-logs-${stamp}.${ext}`,
      filters,
    });
    if (canceled || !filePath) return { ok: false, cancelled: true };
    await assertWalletScope();
    await walletNodeId(req.nodeId);
    await fs.writeFile(filePath, renderLogExport({ ...req, lines: req.lines.map(String) }, node?.moniker ?? null), 'utf8');
    shell.showItemInFolder(filePath);
    return { ok: true, path: filePath };
  } catch (err) {
    return { ok: false, error: toUserError(err, 'export-node-logs') };
  }
}

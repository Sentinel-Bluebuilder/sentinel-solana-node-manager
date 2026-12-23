/**
 * Main-process CLI command registry — the ONLY registry.
 *
 * The in-app CLI screen, the local pipe / unix socket (PowerShell, AI agent)
 * and the e2e suite all execute through `runCommand` here. The renderer only
 * reads command metadata over IPC (`CLI_COMMANDS`).
 *
 * Every command declares its arguments; `runCommand` rejects a flag that a
 * command does not declare, so a typo (`--dry-run` on a command without one)
 * fails loudly instead of silently running the un-flagged action.
 */

import { safeStorage } from 'electron';
import { forgetLogin, listSavedLogins } from './ssh-vault';
import { decodeBackup, keypairFromBackup, noPhraseMessage } from './node-backup';
import { adoptHost, recoveryServers } from './adopt';
import { nodeHealth } from '../../shared/node-health';
import { discoveredNodes } from './recovery';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import QRCode from 'qrcode';
import {
  type AppSettings,
  type DeployProgress,
  type DeployRequest,
  type LocalSystemReport,
  type MetricsWindow,
  type NodeLogExportRequest,
  type NodeLogExportResult,
  type NodeWithdrawRequest,
  type SSHCredentials,
  type SendTxRequest,
  type UpdateNodePricingRequest,
  type VpnServiceType,
} from '../../shared/types';
import { testSSHConnection } from './ssh';
import { validateSSHCredentials, validateHostPort, clampEventLimit, isSolanaAddress, requireNodeId, requireNodeRef } from './validate';
import { writeDiagnosticsZip, renderLogExport } from './diagnostics';
import { isValidMnemonic, keypairToJson } from './keys';
import { forgetHostKey } from './host-keys';
import {
  startDeploy,
  cancelDeploy,
  deployCapabilities,
  primeDeploySettings,
  getDeployProgress,
  listDeployProgress,
  stripToHost,
} from './deploy';
import { verifyRun, verifyStatus } from './github-verify';
import { getUpdaterState, checkForUpdatesNow, installPendingUpdate } from './updater';
import {
  getWallet,
  createWallet,
  restoreWallet,
  refreshWalletBalance,
  sendTokens,
  logoutWallet,
  importKeyFile,
  signerFromMnemonic,
} from './wallet';
import {
  getNode,
  removeNode,
  restartNode,
  startNode,
  stopNode,
  recentLogs,
  nodeStatus,
  nodeHistory,
  withdrawFromNode,
  updateNodePricing,
  setNodeProtocol,
  setNodeProtocols,
  setNodeHandshakeDns,
  setNodeHost,
  useChainHost,
  chainHostLabel,
  redeemNow,
  relistNow,
  withdrawBondNow,
  forgetServerNow,
  testNodeSession,
} from './nodes';
import {
  retryRemovalNow,
  reapStuckNow,
  nodesOnOldRpc,
  networkNodes,
  hasSSH,
  chainNodeByRef,
  closeNodeSession,
  inspectNodeTrust,
  nodeDaemonInfo,
  nodeLeasesByRef,
  nodePositions,
  nodeRedemptions,
  nodeSession,
  nodeSessions,
  programOverview,
  reconnectHost,
  discoverNodes,
  cleanHostLeftovers,
  unwatchNode,
  watchNode,
  watchedNodes,
} from './node-manager';
import { ownDockerOverview, stopAllSentinel } from './stop-all';
import { autoSweepTestChannels, sweepTestChannels, testEscrowStatus } from './test-channels';
import { PROTOCOLS, parseProtocolList } from './chain';
import { publishNodeSpecs, readPublishedSpecs } from './node-specs';
import { listEvents } from './events';
import { AppLockedError, isLocked, sealText } from './app-password';
import { lockApp, removeAppPassword, securityStatus, setAppPassword, unlockApp } from './security';
import { assertWalletScope, otherNodes, ownNodes, payoutAddress, requireWalletNode, scopedNodeIds, walletRead, withWalletScope } from './wallet-scope';
import { exportUsageCsv, readUsageMonths, readUsageNodes, readUsageSessions, readUsageSummary, readUsageUsers, usageExport, usageKnowsNode, usageQuery } from './usage';
import type { UsageQuery } from '../../shared/usage';
import { exportEarningsTable } from './earnings-export';
import { paymentsQuery, readPayments } from './payments';
import { verifyReceipts } from './receipt-verification';
import { readSubscriptions } from './subscriptions';
import { earningsExport, earningsQuery, earningsRange, readEarnings, readEarningsMonths, readEarningsNodes, readPayouts, readReceiptFees } from './earnings';
import { getSettings, redactSettings, updateSettings } from './settings';
import { rpcUsageToday } from './background';
import { pollReset, pollRun, pollSet, pollShow, pollWatch } from './poll-commands';
import { POLL_JOB_NAMES, TIMER_JOBS } from '../../shared/poll';
import { maskRpcUrl } from '../../shared/rpc-url';
import {
  startDockerDesktop,
  resetDockerClient,
  pruneDangling,
  readDockerDiskSpace,
  quitDockerDesktop,
  forceQuitDockerDesktop,
} from './docker';
import { buildLocalSystemReport } from './system-report';
import { checkNodeAddress, checkOwnPort, networkStatus } from './network-check';
import { nodeNetwork } from './node-network';
import { reachForNewNode } from './server-reach';
import { closeRouterPorts, openRouterPorts } from './router-ports';
import { DEFAULT_RANGE, checkRelayServer, readRelayStatus, recheckRelay, relayLogin, removeRelay, repairRelay, setupRelay, useRelayFor } from './relay';
import { parseRanges, type PortRange } from '../../shared/network';
import { healthAll } from './solana-client';
import { readStore, writeStore } from './store';
import { inspectDir, inspectState } from './inspect/server';

// ─── argv handling lives in cli-args.ts (pure, unit-tested) ────────────────
import {
  boolFlag,
  checkArgs,
  amountFlag, numberFlag,
  optionalFlag,
  jsonFlag,
  refuseOrphanSsh,
  parseArgs,
  readArgFile,
  requireFlag,
  requirePositional,
  tokenize,
  type CliArgSpec,
  type ParsedArgs,
} from './cli-args';
export { parseArgs, tokenize, type ParsedArgs } from './cli-args';

const SERVICE_LIST = PROTOCOLS.map((x) => x.type).join('|');
const isVpnServiceType = (s: string): s is VpnServiceType => PROTOCOLS.some((x) => x.type === s);
/** For commands that would answer an unknown id with "nothing": a typo must not look like a zero. */
async function requireKnownNode(id: string): Promise<void> {
  if (scopedNodeIds()?.has(id) || (await ownNodes()).some((n) => n.id === id)) return;
  throw new Error('Node not found in the connected wallet.'); // the words of every node command
}
const isMetricsWindow = (s: string): s is MetricsWindow =>
  s === '1h' || s === '24h' || s === '7d' || s === '30d';

// ─── helpers needed for main-side execution ──────────────────────────────────

async function reportLocalSystem(includeMemoryHardware = false): Promise<LocalSystemReport> {
  return buildLocalSystemReport(includeMemoryHardware);
}

/**
 * A new folder of its own for each export, readable by this user only (mkdtemp makes it 0700): a fixed name in a shared
 * /tmp could be made first by another user of the computer, who could then read or swap the file.
 */
export const exportDir = (name: string): Promise<string> => fs.mkdtemp(path.join(os.tmpdir(), `${name}-`));
/** Only this user reads an export: it names nodes, addresses and earnings. */
const EXPORT_FILE = { encoding: 'utf8', mode: 0o600 } as const;

async function exportDiagnosticsToTmp(): Promise<{ ok: boolean; path?: string; error?: string }> {
  const wallet = (await readStore()).wallet;
  // Headless variant of the GUI export: same bundle (sanitized store, redacted
  // settings, meta, logs), written to the OS temp dir instead of a chosen path.
  const tmpDir = await exportDir('sentinel-dvpn-diagnostics');
  const stamp = new Date().toISOString().split('T')[0];
  const target = path.join(tmpDir, `sentinel-dvpn-diagnostics-${stamp}.zip`);
  try {
    await writeDiagnosticsZip(target, wallet);
    return { ok: true, path: target };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

async function exportNodeLogsHeadless(
  req: NodeLogExportRequest,
): Promise<NodeLogExportResult> {
  const node = await getNode(req.nodeId);
  const moniker = node?.moniker?.replace(/[^A-Za-z0-9_.-]/g, '_') ?? req.nodeId;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const ext = req.format === 'json' ? 'json' : req.format === 'log' ? 'log' : 'txt';
  await assertWalletScope();
  const target = path.join(await exportDir('sentinel-dvpn-logs'), `${moniker}-logs-${stamp}.${ext}`);
  await fs.writeFile(target, renderLogExport(req, node?.moniker ?? null), EXPORT_FILE);
  return { ok: true, path: target };
}

/** Commands that only read data of the wallet. */
const ANSWERS_ONLY = /^(events|earnings|usage)\.|^(security\.status|wallet\.(get|refreshBalance|qrSvg)|deploy\.status|docker\.overview|relay\.status|logins\.list|nodes\.(list|get|status|logs|exportLogs|history|chain|leases|inspect|daemon|sessions|session|positions|redemptions|specs|discovered|recoveryServers|watched|revealMnemonic|sshStatus|testEscrow|otherLocal))$/;

/** The shared flags of the usage commands as a checked query. A node that is neither managed nor on record is refused. */
async function usageArgs(p: ParsedArgs): Promise<UsageQuery> {
  const list = (name: string): string[] | undefined => optionalFlag(p, name)?.split(',').map((x) => x.trim()).filter(Boolean);
  const nodeId = optionalFlag(p, 'nodeId');
  const q = usageQuery({
    range: optionalFlag(p, 'range'),
    split: optionalFlag(p, 'split'),
    measure: optionalFlag(p, 'measure'),
    filter: {
      paidBy: list('payment'),
      protocol: list('protocol')?.map((x) => (x === 'unknown' ? '' : x)),
      hosting: list('hosting'),
      country: list('country'),
      nodeId: nodeId ? [nodeId] : undefined,
    },
  });
  if (nodeId && !(await usageKnowsNode(nodeId))) await requireKnownNode(nodeId);
  return q;
}

// ─── command registry ────────────────────────────────────────────────────────

export type MainCliArg = CliArgSpec;

export interface MainCliCommand {
  name: string;
  group:
    | 'system'
    | 'docker'
    | 'settings'
    | 'security'
    | 'wallet'
    | 'events'
    | 'earnings'
    | 'usage'
    | 'updater'
    | 'ssh'
    | 'network'
    | 'verify'
    | 'relay'
    | 'deploy'
    | 'nodes'
    | 'cli';
  summary: string;
  usage: string;
  args: MainCliArg[];
  exec: (parsed: ParsedArgs) => Promise<unknown>;
}

// ─── Relay and port arguments ───

const RELAY_LOGIN_ARGS: MainCliArg[] = [
  { name: 'ssh-host', kind: 'flag', required: true, describe: 'Server address.' },
  { name: 'ssh-user', kind: 'flag', describe: 'User (default root).' },
  { name: 'ssh-port', kind: 'flag', describe: 'SSH port (default 22).' },
  { name: 'ssh-key-file', kind: 'flag', describe: 'Private key file; read by the app, never echoed.' },
  { name: 'ssh-password', kind: 'flag', describe: 'Password. Without key and password a saved login is used.' },
];
const RELAY_PORTS_ARG: MainCliArg = { name: 'ports', kind: 'flag', describe: 'Port ranges to relay, with commas (default 20000-20100).' };

const onePortRange = (p: ParsedArgs): PortRange => {
  const ranges = parseRanges(requireFlag(p, 'ports'));
  if (ranges.length !== 1) throw new Error('Give one port or one range, for example 20000-20004.');
  if (ranges[0].last - ranges[0].first > 30) throw new Error('Open 31 ports at most in one command.');
  return ranges[0];
};
const relayPorts = (p: ParsedArgs): PortRange[] | undefined => {
  const text = optionalFlag(p, 'ports');
  return text === undefined ? undefined : parseRanges(text);
};
async function relayLoginFlags(p: ParsedArgs): Promise<SSHCredentials> {
  const keyFile = optionalFlag(p, 'ssh-key-file');
  return relayLogin({
    host: requireFlag(p, 'ssh-host'),
    port: numberFlag(p, 'ssh-port') ?? 22,
    username: optionalFlag(p, 'ssh-user') ?? 'root',
    privateKey: keyFile ? await readArgFile('ssh-key-file', keyFile) : undefined,
    password: optionalFlag(p, 'ssh-password'),
  });
}
async function optionalRelayLogin(p: ParsedArgs): Promise<SSHCredentials | undefined> {
  if (optionalFlag(p, 'ssh-host')) return relayLoginFlags(p);
  refuseOrphanSsh(p);
  return undefined;
}

export const MAIN_COMMANDS: MainCliCommand[] = [
  // ── system ────────────────────────────────────────────────────────────────
  {
    name: 'system.report',
    group: 'system',
    summary: 'Local system + Docker reachability snapshot.',
    usage: 'system.report [--memory-hardware]',
    args: [{ name: 'memory-hardware', kind: 'bool', describe: 'Also read the memory modules (slower).' }],
    exec: (p) => reportLocalSystem(boolFlag(p, 'memory-hardware')),
  },
  {
    name: 'system.exportDiagnostics',
    group: 'system',
    summary: 'Bundle store + settings into a zip in the OS temp dir.',
    usage: 'system.exportDiagnostics',
    args: [],
    exec: () => exportDiagnosticsToTmp(),
  },

  // ── network ───────────────────────────────────────────────────────────────
  {
    name: 'network.status',
    group: 'network',
    summary: 'Read this network and say whether it can host a node.',
    usage: 'network.status [--fresh]',
    args: [{ name: 'fresh', kind: 'bool', describe: 'Read again instead of giving a reading under a minute old.' }],
    exec: (p) => networkStatus(boolFlag(p, 'fresh'), true),
  },
  {
    name: 'network.checkPort',
    group: 'network',
    summary: 'Ask computers elsewhere to connect to a TCP port here.',
    usage: 'network.checkPort --port 20000',
    args: [{ name: 'port', kind: 'flag', required: true, describe: 'Port to check, 1024 to 65535.' }],
    exec: (p) => checkOwnPort(numberFlag(p, 'port', true) as number),
  },
  {
    name: 'network.checkServer',
    group: 'network',
    summary: "Can users reach a node's ports on a server? Run it before a deploy; nothing is installed or paid.",
    usage: 'network.checkServer --ssh-host 1.2.3.4 --ssh-key-file ~/.ssh/id_ed25519 --ports 41000-41004 [--host node.example.com]',
    args: [
      ...RELAY_LOGIN_ARGS,
      { name: 'ports', kind: 'flag', required: true, describe: "The node's ports, for example 41000-41004." },
      { name: 'host', kind: 'flag', describe: 'Address the node will publish (default: the SSH host).' },
    ],
    exec: async (p) => {
      const range = onePortRange(p);
      return reachForNewNode(await relayLoginFlags(p), { address: optionalFlag(p, 'host'), first: range.first, count: range.last - range.first + 1 });
    },
  },
  {
    name: 'network.checkNode',
    group: 'network',
    summary: "Ask computers elsewhere to connect to a node's public address (TCP).",
    usage: 'network.checkNode <id>',
    args: [{ name: 'id', kind: 'positional', required: true, describe: 'Node id.' }],
    exec: async (p) => checkNodeAddress(await requireWalletNode(requirePositional(p, 0, 'id'))),
  },
  {
    name: 'network.node',
    group: 'network',
    summary: 'The network a node runs on: address, provider, adapter, DNS, IPv6, UDP and firewall. A server is read over SSH.',
    usage: 'network.node <id> [--fresh]',
    args: [
      { name: 'id', kind: 'positional', required: true, describe: 'Node id.' },
      { name: 'fresh', kind: 'bool', describe: 'Read again instead of the reading kept for ten minutes.' },
    ],
    // Options are checked before the node is looked up: a wrong --fresh value is named, not hidden behind "no such node".
    exec: async (p) => {
      const fresh = boolFlag(p, 'fresh');
      return nodeNetwork(await requireWalletNode(requirePositional(p, 0, 'id')), fresh);
    },
  },
  {
    name: 'network.openPorts',
    group: 'network',
    summary: 'Forward ports on the home router to this computer (UPnP), TCP and UDP.',
    usage: 'network.openPorts --ports 20000-20004',
    args: [{ name: 'ports', kind: 'flag', required: true, describe: 'One port or one range.' }],
    exec: (p) => openRouterPorts(onePortRange(p)),
  },
  {
    name: 'network.closePorts',
    group: 'network',
    summary: 'Remove the entries network.openPorts made on the router.',
    usage: 'network.closePorts --ports 20000-20004',
    args: [{ name: 'ports', kind: 'flag', required: true, describe: 'One port or one range.' }],
    exec: (p) => closeRouterPorts(onePortRange(p)),
  },

  // ── relay ─────────────────────────────────────────────────────────────────
  {
    name: 'relay.status',
    group: 'relay',
    summary: 'The relay of this computer: address, ports, tunnel state and the nodes that use it.',
    usage: 'relay.status',
    args: [],
    exec: () => readRelayStatus(),
  },
  {
    name: 'relay.checkServer',
    group: 'relay',
    summary: 'Log in to a server and check that it can be a relay. Changes nothing on it.',
    usage: 'relay.checkServer --ssh-host 203.0.113.7 [--ssh-user root] [--ssh-port 22] [--ssh-key-file <path> | --ssh-password <pw>] [--ports 20000-20100]',
    args: [...RELAY_LOGIN_ARGS, RELAY_PORTS_ARG],
    exec: async (p) => checkRelayServer(await relayLoginFlags(p), relayPorts(p) ?? [DEFAULT_RANGE]),
  },
  {
    name: 'relay.setup',
    group: 'relay',
    summary: 'Set up a relay on a server and connect this computer to it. Safe to run again.',
    usage: 'relay.setup --ssh-host 203.0.113.7 [--ssh-user root] [--ssh-port 22] [--ssh-key-file <path> | --ssh-password <pw>] [--ports 20000-20100] [--remember] [--replace]',
    args: [
      ...RELAY_LOGIN_ARGS,
      RELAY_PORTS_ARG,
      { name: 'remember', kind: 'bool', describe: 'Keep the login, encrypted by the operating system.' },
      { name: 'replace', kind: 'bool', describe: 'Take over a server that relays for another computer.' },
    ],
    exec: async (p) => {
      const opts = { ranges: relayPorts(p), remember: boolFlag(p, 'remember'), replace: boolFlag(p, 'replace') }; // options first
      return setupRelay(await relayLoginFlags(p), opts);
    },
  },
  {
    name: 'relay.recheck',
    group: 'relay',
    summary: 'Check the tunnel and the ports of the relay again, after a firewall change.',
    usage: 'relay.recheck [--ssh-host 203.0.113.7 [--ssh-user root] [--ssh-port 22] (--ssh-key-file <path> | --ssh-password <pw>)]',
    args: RELAY_LOGIN_ARGS.map((a) => ({ ...a, required: false })),
    exec: async (p) => recheckRelay(await optionalRelayLogin(p)),
  },
  {
    name: 'relay.repair',
    group: 'relay',
    summary: 'Run the relay setup again with the same server and ports.',
    usage: 'relay.repair [--ssh-host 203.0.113.7 [--ssh-user root] [--ssh-port 22] (--ssh-key-file <path> | --ssh-password <pw>)] [--replace]',
    args: [...RELAY_LOGIN_ARGS.map((a) => ({ ...a, required: false })), { name: 'replace', kind: 'bool', describe: 'Take the server over when it relays for another computer, or this computer lost its relay key.' }],
    exec: async (p) => {
      const opts = { replace: boolFlag(p, 'replace') }; // options first
      return repairRelay(await optionalRelayLogin(p), opts);
    },
  },
  {
    name: 'relay.useFor',
    group: 'relay',
    summary: 'Give a node on this computer the address of the relay. The node restarts.',
    usage: 'relay.useFor <nodeId>',
    args: [{ name: 'nodeId', kind: 'positional', required: true, describe: 'Node id.' }],
    exec: (p) => useRelayFor(requireNodeId(p, 0)),
  },
  {
    name: 'relay.remove',
    group: 'relay',
    summary: 'Take the relay down on the server and here; its nodes go back to the public address of this connection.',
    usage: 'relay.remove [--ssh-host 203.0.113.7 [--ssh-user root] [--ssh-port 22] (--ssh-key-file <path> | --ssh-password <pw>)] [--forget-server]',
    args: [
      ...RELAY_LOGIN_ARGS.map((a) => ({ ...a, required: false })),
      { name: 'forget-server', kind: 'bool', describe: 'Only clean this computer, for a server that is gone.' },
    ],
    exec: async (p) => removeRelay({
      login: await optionalRelayLogin(p),
      forgetServer: boolFlag(p, 'forget-server'),
      newHost: (await networkStatus()).facts.publicIp,
    }),
  },

  // ── docker ────────────────────────────────────────────────────────────────
  {
    name: 'docker.start',
    group: 'docker',
    summary: 'Spawn Docker Desktop (Windows / macOS only).',
    usage: 'docker.start',
    args: [],
    exec: async () => {
      const r = await startDockerDesktop();
      resetDockerClient();
      return r;
    },
  },
  {
    name: 'docker.overview',
    group: 'docker',
    summary: 'Daemon stats: containers, images, sentinel containers/images.',
    usage: 'docker.overview',
    args: [],
    exec: () => ownDockerOverview(),
  },
  {
    name: 'docker.diskSpace',
    group: 'docker',
    summary: 'Disk usage and reclaimable bytes by Docker resource.',
    usage: 'docker.diskSpace',
    args: [],
    exec: readDockerDiskSpace,
  },
  {
    name: 'docker.quit',
    group: 'docker',
    summary: 'Politely quit Docker Desktop.',
    usage: 'docker.quit',
    args: [],
    exec: async () => {
      const r = await quitDockerDesktop();
      resetDockerClient();
      return r;
    },
  },
  {
    name: 'docker.forceQuit',
    group: 'docker',
    summary: 'Force-kill Docker Desktop process tree.',
    usage: 'docker.forceQuit',
    args: [],
    exec: async () => {
      const r = await forceQuitDockerDesktop();
      resetDockerClient();
      return r;
    },
  },
  {
    name: 'docker.stopAllSentinel',
    group: 'docker',
    summary: 'Stop every running Sentinel container managed by this app.',
    usage: 'docker.stopAllSentinel',
    args: [],
    exec: () => stopAllSentinel(),
  },
  {
    name: 'docker.prune',
    group: 'docker',
    summary: 'Prune dangling Docker images.',
    usage: 'docker.prune',
    args: [],
    exec: () => pruneDangling(),
  },

  // ── settings ──────────────────────────────────────────────────────────────
  {
    name: 'settings.get',
    group: 'settings',
    summary: 'Read the persisted app settings (RPC API keys redacted).',
    usage: 'settings.get',
    args: [],
    exec: async () => redactSettings(await getSettings()),
  },
  {
    name: 'inspect.state',
    group: 'settings',
    summary: 'Screen inspection: on or off, its port, and the file that holds the token.',
    usage: 'inspect.state',
    args: [],
    // The token is never printed: a script reads it from port.json on this computer.
    exec: async () => ({ ...inspectState(), portFile: path.join(inspectDir(), 'port.json'), turnOn: 'settings.set --json \'{"screenInspection":true}\'' }),
  },
  {
    name: 'settings.set',
    group: 'settings',
    summary: 'Patch one or more settings fields. Pass JSON via --json.',
    usage: 'settings.set --json \'{"minimizeToTrayOnClose":true}\'',
    args: [{ name: 'json', kind: 'flag', required: true, describe: 'JSON object to patch.' }],
    exec: async (p) => {
      const patch = jsonFlag('json', requireFlag(p, 'json')) as Partial<AppSettings>;
      const next = await updateSettings(patch);
      await primeDeploySettings();
      return redactSettings(next);
    },
  },
  {
    name: 'settings.chainHealth',
    group: 'settings',
    summary: 'Probe every configured Solana RPC (genesis = devnet, slot, latency).',
    usage: 'settings.chainHealth',
    args: [],
    exec: async () => (await healthAll()).map((h) => ({ ...h, rpcUrl: maskRpcUrl(h.rpcUrl) })),
  },
  {
    name: 'settings.nodesOnOldRpc',
    group: 'settings',
    summary: 'How many nodes still use an RPC server that is no longer in Settings.',
    usage: 'settings.nodesOnOldRpc',
    args: [],
    exec: () => walletRead(nodesOnOldRpc, () => ({ nodes: 0 })),
  },
  {
    name: 'settings.rpcUsage',
    group: 'settings',
    summary: 'Calls, refusals and credits per RPC server today, and what rests.',
    usage: 'settings.rpcUsage',
    args: [],
    exec: () => rpcUsageToday(),
  },

  // ── poll ──────────────────────────────────────────────────────────────────
  {
    name: 'poll.show',
    group: 'settings',
    summary: 'How often the app reads the chain in the background, with limits and calls per day.',
    usage: 'poll.show',
    args: [],
    exec: () => pollShow(),
  },
  {
    name: 'poll.set',
    group: 'settings',
    summary: `Change background refresh, in seconds. Jobs: ${POLL_JOB_NAMES.join(', ')}.`,
    usage: 'poll.set wallet=60 nodes=120',
    args: [{ name: 'job', kind: 'positional', required: true, many: true, describe: 'One or more pairs.' }],
    exec: (p) => pollSet(p.positional),
  },
  {
    name: 'poll.reset',
    group: 'settings',
    summary: 'Back to the default background refresh, for the named jobs or all.',
    usage: 'poll.reset [job]',
    args: [{ name: 'job', kind: 'positional', many: true, describe: 'Jobs to reset; none = all.' }],
    exec: (p) => pollReset(p.positional),
  },
  {
    name: 'poll.run',
    group: 'settings',
    summary: `Run a background timer now (${TIMER_JOBS.join(', ')}).`,
    usage: 'poll.run [job]',
    args: [{ name: 'job', kind: 'positional', many: true, describe: 'Timers to run; none = all.' }],
    exec: (p) => pollRun(p.positional),
  },
  {
    name: 'poll.watch',
    group: 'settings',
    summary: 'Watch the background timers and fail if one breaks its pace.',
    usage: 'poll.watch --seconds 150 [--hidden]',
    args: [
      { name: 'seconds', kind: 'flag', describe: 'How long to watch, 10 to 3600 (default 150).' },
      { name: 'hidden', kind: 'bool', describe: 'Behave as with a hidden window meanwhile.' },
    ],
    exec: (p) => pollWatch(Number(optionalFlag(p, 'seconds') ?? 150), boolFlag(p, 'hidden')),
  },

  // ── wallet ────────────────────────────────────────────────────────────────
  {
    name: 'security.status',
    group: 'security',
    summary: 'Whether the app has a password, and whether it is locked.',
    usage: 'security.status',
    args: [],
    exec: async () => securityStatus(),
  },
  {
    name: 'security.unlock',
    group: 'security',
    summary: 'Unlock the app with its password.',
    usage: 'security.unlock --password "..."',
    args: [{ name: 'password', kind: 'flag', required: true, describe: 'The app password.' }],
    exec: (p) => unlockApp(requireFlag(p, 'password')),
  },
  {
    name: 'security.lock',
    group: 'security',
    summary: 'Lock the app until its password is entered.',
    usage: 'security.lock',
    args: [],
    exec: () => lockApp(),
  },
  {
    name: 'security.setPassword',
    group: 'security',
    summary: 'Set or change the app password.',
    usage: 'security.setPassword --password "..." [--current-password "..."]',
    args: [
      { name: 'password', kind: 'flag', required: true, describe: 'The new password, at least 8 characters.' },
      { name: 'current-password', kind: 'flag', describe: 'The present password, when there is one.' },
    ],
    exec: (p) => setAppPassword(requireFlag(p, 'password'), optionalFlag(p, 'current-password')),
  },
  {
    name: 'security.removePassword',
    group: 'security',
    summary: 'Take the app password off.',
    usage: 'security.removePassword --password "..."',
    args: [{ name: 'password', kind: 'flag', required: true, describe: 'The present password.' }],
    exec: (p) => removeAppPassword(requireFlag(p, 'password')),
  },
  {
    name: 'wallet.get',
    group: 'wallet',
    summary: 'Current wallet (address, balance, hasMnemonic).',
    usage: 'wallet.get',
    args: [],
    exec: () => getWallet(),
  },
  {
    name: 'wallet.create',
    group: 'wallet',
    summary: 'Generate a new wallet. Returns the mnemonic ONCE.',
    usage: 'wallet.create',
    args: [],
    exec: (p) => createWallet(p.walletAddress, { replace: false }),
  },
  {
    name: 'wallet.restore',
    group: 'wallet',
    summary: 'Restore a wallet from a BIP-39 mnemonic.',
    usage: 'wallet.restore --mnemonic "word1 word2 ... word24" [--path "m/44\'/501\'/0\'"]',
    args: [
      { name: 'mnemonic', kind: 'flag', required: true, describe: 'BIP-39 mnemonic.' },
      { name: 'path', kind: 'flag', describe: 'Another address of the phrase (other wallets make other addresses).' },
    ],
    exec: (p) => restoreWallet(requireFlag(p, 'mnemonic'), p.walletAddress, { replace: false, path: optionalFlag(p, 'path') }),
  },
  {
    name: 'wallet.refreshBalance',
    group: 'wallet',
    summary: 'Re-query the chain for the wallet balance.',
    usage: 'wallet.refreshBalance',
    args: [],
    // Asked for by name, like the Refresh button: an old balance must not pass for a fresh one.
    exec: () => refreshWalletBalance({ strict: true }),
  },
  {
    name: 'wallet.send',
    group: 'wallet',
    summary: 'Send tDVPN and/or SOL from the app wallet (one transaction).',
    usage: 'wallet.send --to <base58> --amount 1.5 [--sol 0.01] [--memo "hello"]',
    args: [
      { name: 'to', kind: 'flag', required: true, describe: 'Recipient Solana address.' },
      { name: 'amount', kind: 'flag', required: true, describe: 'tDVPN amount (0 allowed with --sol).' },
      { name: 'sol', kind: 'flag', describe: 'SOL to send in the same transaction.' },
      { name: 'memo', kind: 'flag', describe: 'Optional memo.' },
    ],
    exec: async (p) => {
      const req: SendTxRequest = {
        from: p.walletAddress ?? undefined,
        to: requireFlag(p, 'to'),
        amountDVPN: amountFlag(p, 'amount', 6, true) as number,
        amountSOL: amountFlag(p, 'sol', 9),
        memo: optionalFlag(p, 'memo'),
      };
      if (req.amountDVPN === 0 && !req.amountSOL) throw new Error('Nothing to send: --amount and --sol are both 0.');
      const r = await sendTokens(req);
      // The raw reason is a page of Solana simulation text.
      return r.errorCode === 'insufficient-funds' ? { ...r, error: 'The wallet does not hold enough for this: check the tDVPN and SOL balance (every transaction also needs a little SOL for its fee).' } : r;
    },
  },
  {
    name: 'wallet.qrSvg',
    group: 'wallet',
    summary: 'Render an SVG QR code for any text.',
    usage: 'wallet.qrSvg --text <address>',
    args: [{ name: 'text', kind: 'flag', required: true, describe: 'String to encode.' }],
    exec: (p) =>
      QRCode.toString(requireFlag(p, 'text'), {
        type: 'svg',
        errorCorrectionLevel: 'M',
        margin: 1,
        color: { dark: '#0B1020', light: '#FFFFFF' },
      }),
  },
  {
    name: 'wallet.importKey',
    group: 'wallet',
    summary: 'Import a solana-keygen key file (64-byte JSON) as the app wallet.',
    usage: 'wallet.importKey --file <path-to-key.json>',
    args: [{ name: 'file', kind: 'flag', required: true, describe: 'Path to the key file.' }],
    exec: async (p) => importKeyFile(await readArgFile('file', requireFlag(p, 'file')), p.walletAddress, { replace: false }),
  },
  {
    name: 'wallet.logout',
    group: 'wallet',
    summary: 'Wipe the app wallet from disk. (Destructive.)',
    usage: 'wallet.logout',
    args: [],
    exec: (p) => logoutWallet(p.walletAddress),
  },

  // ── events ────────────────────────────────────────────────────────────────
  {
    name: 'events.list',
    group: 'events',
    summary: 'Most recent app events.',
    usage: 'events.list [--limit 50]',
    args: [{ name: 'limit', kind: 'flag', describe: 'Max events.' }],
    exec: async (p) => {
      const limit = numberFlag(p, 'limit');
      if (limit !== undefined && limit < 1) throw new Error('--limit must be 1 or more');
      return listEvents(clampEventLimit(limit));
    },
  },

  // ── earnings ──────────────────────────────────────────────────────────────
  {
    name: 'earnings.summary',
    group: 'earnings',
    summary: 'What the nodes earned in a range (tDVPN, net of the protocol fee), with chart bars, payouts and the lifetime total.',
    usage: 'earnings.summary [--range 24h|7d|30d|90d|all] [--split payment|hosting|country|none] [--payment p2p|subscription] [--nodeId <id>]',
    args: [
      { name: 'range', kind: 'flag', describe: '24h | 7d | 30d | 90d | all (default 30d).' },
      { name: 'split', kind: 'flag', describe: 'payment | hosting | country | none (default hosting).' },
      { name: 'payment', kind: 'flag', describe: 'Only one payment type: p2p | subscription.' },
      { name: 'nodeId', kind: 'flag', describe: 'Only this node.' },
    ],
    exec: async (p) => {
      const nodeId = optionalFlag(p, 'nodeId');
      const r = await readEarnings(earningsQuery({ range: optionalFlag(p, 'range') ?? '30d', split: optionalFlag(p, 'split'), payment: optionalFlag(p, 'payment'), nodeId }));
      // A removed node keeps its earnings; an id with neither a node nor earnings is a typo, not a zero.
      if (nodeId && !r.lifetime) await requireKnownNode(nodeId);
      return r;
    },
  },
  {
    name: 'earnings.nodes',
    group: 'earnings',
    summary: 'Earnings per node in a range, removed nodes included.',
    usage: 'earnings.nodes [--range 24h|7d|30d|90d|all] [--nodeId <id>]',
    args: [{ name: 'range', kind: 'flag', describe: '24h | 7d | 30d | 90d | all (default 30d).' }, { name: 'nodeId', kind: 'flag', describe: 'Only this node, removed nodes included.' }],
    exec: (p) => readEarningsNodes(earningsRange(optionalFlag(p, 'range') ?? '30d'), Date.now(), earningsQuery({ range: 'all', nodeId: optionalFlag(p, 'nodeId') }).nodeId),
  },
  {
    name: 'earnings.payouts',
    group: 'earnings',
    summary: 'Earnings paid out of the nodes (withdrawals and removal sweeps), newest first.',
    usage: 'earnings.payouts [--range 24h|7d|30d|90d|all] [--nodeId <id>]',
    args: [{ name: 'range', kind: 'flag', describe: '24h | 7d | 30d | 90d | all (default all).' }, { name: 'nodeId', kind: 'flag', describe: 'Only this node, removed nodes included.' }],
    exec: (p) => readPayouts(earningsRange(optionalFlag(p, 'range') ?? 'all'), earningsQuery({ range: 'all', nodeId: optionalFlag(p, 'nodeId') }).nodeId),
  },
  {
    name: 'earnings.payments',
    group: 'earnings',
    summary: 'Payments collected on chain, newest first: from users (p2p) or from subscription providers (subscription).',
    usage: 'earnings.payments [--type p2p|subscription] [--range 24h|7d|30d|90d|all] [--nodeId <id>]',
    args: [
      { name: 'type', kind: 'flag', describe: 'p2p | subscription (default p2p).' },
      { name: 'range', kind: 'flag', describe: '24h | 7d | 30d | 90d | all (default 30d).' },
      { name: 'nodeId', kind: 'flag', describe: 'Only this node.' },
    ],
    exec: async (p) => {
      const q = paymentsQuery({ type: optionalFlag(p, 'type') ?? 'p2p', range: optionalFlag(p, 'range') ?? '30d', nodeId: optionalFlag(p, 'nodeId') });
      const r = await readPayments(q);
      if (q.nodeId && !r.total) await requireKnownNode(q.nodeId);
      return r;
    },
  },
  {
    name: 'earnings.fees',
    group: 'earnings',
    summary: 'Recorded protocol fees by payment type, node and time for the connected wallet.',
    usage: 'earnings.fees [--range 24h|7d|30d|90d|all] [--nodeId <id>]',
    args: [
      { name: 'range', kind: 'flag', describe: '24h | 7d | 30d | 90d | all (default 30d).' },
      { name: 'nodeId', kind: 'flag', describe: 'Only this node, including recorded earnings for an archived node.' },
    ],
    exec: async (p) => readReceiptFees(earningsQuery({ range: optionalFlag(p, 'range') ?? '30d', nodeId: optionalFlag(p, 'nodeId') })),
  },
  {
    name: 'earnings.verifyReceipts',
    group: 'earnings',
    summary: 'Compare the connected wallet’s recorded receipts with the devnet history returned for its nodes.',
    usage: 'earnings.verifyReceipts [--range 24h|7d|30d|90d|all] [--nodeId <id>]',
    args: [
      { name: 'range', kind: 'flag', describe: '24h | 7d | 30d | 90d | all (default 30d).' },
      { name: 'nodeId', kind: 'flag', describe: 'Only this node, including a verified archived node.' },
    ],
    exec: (p) => verifyReceipts(earningsQuery({ range: optionalFlag(p, 'range') ?? '30d', nodeId: optionalFlag(p, 'nodeId') })),
  },
  {
    name: 'earnings.subscriptions',
    group: 'earnings',
    summary: 'Which subscription plans have which of your nodes, what their providers pay, and the income to expect.',
    usage: 'earnings.subscriptions',
    args: [],
    exec: () => readSubscriptions(true),
  },
  {
    name: 'earnings.months',
    group: 'earnings',
    summary: 'The whole earnings record by calendar month: earned, data sold, withdrawn, nodes that earned.',
    usage: 'earnings.months [--nodeId <id>]',
    args: [{ name: 'nodeId', kind: 'flag', describe: 'Only this node, removed nodes included.' }],
    exec: (p) => readEarningsMonths(earningsQuery({ range: 'all', nodeId: optionalFlag(p, 'nodeId') }).nodeId),
  },
  {
    name: 'earnings.export',
    group: 'earnings',
    summary: 'Write earnings per node per day, the payouts or the monthly statement to a CSV file and return its path.',
    usage: 'earnings.export [--range 24h|7d|30d|90d|all] [--what earnings|payouts|months|p2p|subscription|leases] [--nodeId <id>]',
    args: [
      { name: 'range', kind: 'flag', describe: '24h | 7d | 30d | 90d | all (default all).' },
      { name: 'what', kind: 'flag', describe: 'earnings | payouts | months | p2p | subscription | leases (default earnings).' },
      { name: 'nodeId', kind: 'flag', describe: 'Only this node, removed nodes included.' },
    ],
    exec: async (p) => {
      const range = earningsRange(optionalFlag(p, 'range') ?? 'all');
      const what = earningsExport(optionalFlag(p, 'what') ?? 'earnings');
      const csv = await exportEarningsTable(what, range, earningsQuery({ range: 'all', nodeId: optionalFlag(p, 'nodeId') }).nodeId);
      await assertWalletScope();
      const target = path.join(await exportDir('sentinel-dvpn-earnings'), `sentinel-${what}-${range}-${new Date().toISOString().replace(/[:.]/g, '-')}.csv`);
      await fs.writeFile(target, csv, EXPORT_FILE);
      return { ok: true, path: target };
    },
  },

  // ── usage ─────────────────────────────────────────────────────────────────
  {
    name: 'usage.summary',
    group: 'usage',
    summary: 'Data served and connected time in a range, split by how it is paid, with chart bars and leased time.',
    usage: 'usage.summary [--range 24h|7d|30d|90d|all] [--split payment|protocol|node|hosting|country|direction|none] [--measure data|time] [--payment subscription,gb,hour,unknown] [--protocol wireguard,xray] [--hosting cloud|local] [--country FR,IN] [--nodeId <id>]',
    args: [
      { name: 'range', kind: 'flag', describe: '24h | 7d | 30d | 90d | all (default 30d).' },
      { name: 'split', kind: 'flag', describe: 'payment | protocol | node | hosting | country | direction | none (default payment).' },
      { name: 'measure', kind: 'flag', describe: 'data (bytes) | time (seconds). Default data.' },
      { name: 'payment', kind: 'flag', describe: 'Only these payment types, separated by commas: subscription, gb, hour, unknown.' },
      { name: 'protocol', kind: 'flag', describe: 'Only these protocols, separated by commas; unknown = not reported by the node.' },
      { name: 'hosting', kind: 'flag', describe: 'cloud | local.' },
      { name: 'country', kind: 'flag', describe: 'Only nodes in these countries, two-letter codes separated by commas.' },
      { name: 'nodeId', kind: 'flag', describe: 'Only this node.' },
    ],
    exec: async (p) => readUsageSummary(await usageArgs(p)),
  },
  {
    name: 'usage.nodes',
    group: 'usage',
    summary: 'Usage per node in a range, removed nodes included.',
    usage: 'usage.nodes [--range 24h|7d|30d|90d|all] [--payment subscription,gb,hour,unknown] [--protocol wireguard,xray] [--hosting cloud|local] [--country FR,IN] [--nodeId <id>]',
    args: [
      { name: 'range', kind: 'flag', describe: '24h | 7d | 30d | 90d | all (default 30d).' },
      { name: 'payment', kind: 'flag', describe: 'Only these payment types, separated by commas: subscription, gb, hour, unknown.' },
      { name: 'protocol', kind: 'flag', describe: 'Only these protocols, separated by commas; unknown = not reported by the node.' },
      { name: 'hosting', kind: 'flag', describe: 'cloud | local.' },
      { name: 'country', kind: 'flag', describe: 'Only nodes in these countries, two-letter codes separated by commas.' },
      { name: 'nodeId', kind: 'flag', describe: 'Only this node.' },
    ],
    exec: async (p) => readUsageNodes(await usageArgs(p)),
  },
  {
    name: 'usage.users',
    group: 'usage',
    summary: 'The users of a range: one row per wallet, with its data, time, sessions, nodes and payment types.',
    usage: 'usage.users [--range 24h|7d|30d|90d|all] [--payment subscription,gb,hour,unknown] [--protocol wireguard,xray] [--hosting cloud|local] [--country FR,IN] [--nodeId <id>] [--sort data|time|sessions|nodes|first|last] [--up] [--search <text>] [--limit 50] [--offset 0]',
    args: [
      { name: 'range', kind: 'flag', describe: '24h | 7d | 30d | 90d | all (default 30d).' },
      { name: 'payment', kind: 'flag', describe: 'Only these payment types, separated by commas: subscription, gb, hour, unknown.' },
      { name: 'protocol', kind: 'flag', describe: 'Only these protocols, separated by commas; unknown = not reported by the node.' },
      { name: 'hosting', kind: 'flag', describe: 'cloud | local.' },
      { name: 'country', kind: 'flag', describe: 'Only nodes in these countries, two-letter codes separated by commas.' },
      { name: 'nodeId', kind: 'flag', describe: 'Only this node.' },
      { name: 'sort', kind: 'flag', describe: 'data | time | sessions | nodes | first | last (default data, largest first).' },
      { name: 'up', kind: 'bool', describe: 'Smallest or oldest first.' },
      { name: 'search', kind: 'flag', describe: 'Only wallets whose address contains this text.' },
      { name: 'limit', kind: 'flag', describe: 'How many to list, 1 to 500 (default 50).' },
      { name: 'offset', kind: 'flag', describe: 'How many to skip (default 0).' },
    ],
    exec: async (p) => readUsageUsers(await usageArgs(p), {
      limit: numberFlag(p, 'limit'), offset: numberFlag(p, 'offset'), sort: optionalFlag(p, 'sort'), search: optionalFlag(p, 'search'),
      up: boolFlag(p, 'up'),
    }),
  },
  {
    name: 'usage.sessions',
    group: 'usage',
    summary: 'Sessions that were open in a range, newest first, with their totals.',
    usage: 'usage.sessions [--range 24h|7d|30d|90d|all] [--payment subscription,gb,hour,unknown] [--protocol wireguard,xray] [--hosting cloud|local] [--country FR,IN] [--nodeId <id>] [--user <wallet>] [--limit 50] [--offset 0]',
    args: [
      { name: 'range', kind: 'flag', describe: '24h | 7d | 30d | 90d | all (default 30d).' },
      { name: 'payment', kind: 'flag', describe: 'Only these payment types, separated by commas: subscription, gb, hour, unknown.' },
      { name: 'protocol', kind: 'flag', describe: 'Only these protocols, separated by commas; unknown = not reported by the node.' },
      { name: 'hosting', kind: 'flag', describe: 'cloud | local.' },
      { name: 'country', kind: 'flag', describe: 'Only nodes in these countries, two-letter codes separated by commas.' },
      { name: 'nodeId', kind: 'flag', describe: 'Only this node.' },
      { name: 'user', kind: 'flag', describe: 'Only sessions of this wallet.' },
      { name: 'limit', kind: 'flag', describe: 'How many to list, 1 to 500 (default 50).' },
      { name: 'offset', kind: 'flag', describe: 'How many to skip (default 0).' },
    ],
    exec: async (p) => readUsageSessions(await usageArgs(p), { limit: numberFlag(p, 'limit'), offset: numberFlag(p, 'offset'), user: optionalFlag(p, 'user') }),
  },
  {
    name: 'usage.months',
    group: 'usage',
    summary: 'The whole usage record by calendar month.',
    usage: 'usage.months [--payment subscription,gb,hour,unknown] [--protocol wireguard,xray] [--hosting cloud|local] [--country FR,IN] [--nodeId <id>]',
    args: [
      { name: 'payment', kind: 'flag', describe: 'Only these payment types, separated by commas: subscription, gb, hour, unknown.' },
      { name: 'protocol', kind: 'flag', describe: 'Only these protocols, separated by commas; unknown = not reported by the node.' },
      { name: 'hosting', kind: 'flag', describe: 'cloud | local.' },
      { name: 'country', kind: 'flag', describe: 'Only nodes in these countries, two-letter codes separated by commas.' },
      { name: 'nodeId', kind: 'flag', describe: 'Only this node.' },
    ],
    exec: async (p) => readUsageMonths(await usageArgs(p)),
  },
  {
    name: 'usage.export',
    group: 'usage',
    summary: 'Write usage per node per day, the users, the sessions or the months to a CSV file and return its path.',
    usage: 'usage.export [--what usage|users|sessions|months] [--range 24h|7d|30d|90d|all] [--payment subscription,gb,hour,unknown] [--protocol wireguard,xray] [--hosting cloud|local] [--country FR,IN] [--nodeId <id>]',
    args: [
      { name: 'what', kind: 'flag', describe: 'usage | users | sessions | months (default usage).' },
      { name: 'range', kind: 'flag', describe: '24h | 7d | 30d | 90d | all (default 30d).' },
      { name: 'payment', kind: 'flag', describe: 'Only these payment types, separated by commas: subscription, gb, hour, unknown.' },
      { name: 'protocol', kind: 'flag', describe: 'Only these protocols, separated by commas; unknown = not reported by the node.' },
      { name: 'hosting', kind: 'flag', describe: 'cloud | local.' },
      { name: 'country', kind: 'flag', describe: 'Only nodes in these countries, two-letter codes separated by commas.' },
      { name: 'nodeId', kind: 'flag', describe: 'Only this node.' },
    ],
    exec: async (p) => {
      const what = usageExport(optionalFlag(p, 'what') ?? 'usage');
      const q = await usageArgs(p);
      const csv = await exportUsageCsv(what, q);
      await assertWalletScope();
      const file = path.join(await exportDir('sentinel-dvpn-usage'), `usage-${what}-${Date.now()}.csv`);
      await fs.writeFile(file, csv, EXPORT_FILE);
      return { ok: true, path: file };
    },
  },

  // ── ssh ───────────────────────────────────────────────────────────────────
  {
    name: 'ssh.test',
    group: 'ssh',
    summary: 'Probe SSH credentials.',
    usage:
      'ssh.test --host 1.2.3.4 --port 22 --username root [--password ...] [--privateKey ...]',
    args: [
      { name: 'host', kind: 'flag', required: true, describe: 'IP or hostname.' },
      { name: 'port', kind: 'flag', describe: 'SSH port (default 22).' },
      { name: 'username', kind: 'flag', required: true, describe: 'SSH user.' },
      { name: 'password', kind: 'flag', describe: 'Password.' },
      { name: 'privateKey', kind: 'flag', describe: 'PEM key contents (single line only — prefer --key-file).' },
      { name: 'key-file', kind: 'flag', describe: 'Path to a private key file; read by the app, never echoed.' },
      { name: 'passphrase', kind: 'flag', describe: 'Key passphrase.' },
    ],
    exec: async (p) => {
      const keyFile = optionalFlag(p, 'key-file');
      const creds = validateSSHCredentials({
        host: requireFlag(p, 'host'),
        port: numberFlag(p, 'port') ?? 22,
        username: requireFlag(p, 'username'),
        password: optionalFlag(p, 'password'),
        privateKey: keyFile ? await readArgFile('key-file', keyFile) : optionalFlag(p, 'privateKey'),
        passphrase: optionalFlag(p, 'passphrase'),
      });
      return testSSHConnection(creds, false, true);
    },
  },
  {
    name: 'ssh.forgetHostKey',
    group: 'ssh',
    summary: 'Drop a TOFU-pinned SSH host key (for ephemeral hosts / e2e mocks).',
    usage: 'ssh.forgetHostKey --host 1.2.3.4 --port 22',
    args: [
      { name: 'host', kind: 'flag', required: true, describe: 'IP or hostname.' },
      { name: 'port', kind: 'flag', describe: 'SSH port (default 22).' },
    ],
    exec: async (p) => {
      const { host, port } = validateHostPort(requireFlag(p, 'host'), numberFlag(p, 'port') ?? 22);
      await forgetHostKey(host, port);
      return { ok: true, host, port };
    },
  },

  // ── deploy ────────────────────────────────────────────────────────────────
  {
    name: 'deploy.start',
    group: 'deploy',
    summary: 'Kick off a deploy. Returns {jobId, nodeId} immediately.',
    usage:
      `deploy.start --target local|remote --moniker foo --gb 0.002 --hr 0.001 [--lease 0.001] (--service ${SERVICE_LIST} | --protocols wireguard,v2ray) --port 20000 [--host 1.2.3.4] [--country US] [--hns] [--node-key separate|wallet] [--skip-port-check] [--remember] [--ssh '{...}']`,
    args: [
      { name: 'target', kind: 'flag', required: true, describe: '"local" or "remote".' },
      { name: 'moniker', kind: 'flag', required: true, describe: 'Public node name.' },
      { name: 'gb', kind: 'flag', required: true, describe: 'Per GB price.' },
      { name: 'hr', kind: 'flag', required: true, describe: 'Per hour price.' },
      { name: 'lease', kind: 'flag', describe: 'Lease price per hour (default = --hr).' },
      { name: 'service', kind: 'flag', describe: `One protocol: ${SERVICE_LIST}.` },
      { name: 'protocols', kind: 'flag', describe: 'Several protocols at once, comma separated, primary first (multi-protocol node image).' },
      { name: 'port', kind: 'flag', required: true, describe: "First port of the node's block (5 ports for one protocol)." },
      { name: 'host', kind: 'flag', describe: 'Public IP or domain name users connect to (default: LAN IP or SSH host).' },
      { name: 'remoteUrl', kind: 'flag', describe: 'Alias of --host.' },
      { name: 'country', kind: 'flag', describe: 'Two-letter country (default: geoip).' },
      { name: 'hns', kind: 'bool', describe: 'Run the HNS resolver (hnsd) with the node.' },
      { name: 'node-key', kind: 'flag', describe: '"separate" (default): a new key with its own 24 words. "wallet": the next key of the wallet phrase.' },
      { name: 'skip-port-check', kind: 'bool', describe: 'Deploy although users cannot get in yet: closed ports on a server, or a blocked connection here.' },
      { name: 'remember', kind: 'bool', describe: 'Remote: keep the SSH login on this computer, encrypted, so the node is manageable after a restart.' },
      { name: 'ssh', kind: 'flag', describe: 'JSON SSHCredentials (remote target; no multi-line keys — use --ssh-key-file).' },
      { name: 'ssh-host', kind: 'flag', describe: 'Remote host (alternative to --ssh).' },
      { name: 'ssh-user', kind: 'flag', describe: 'Remote user (default root).' },
      { name: 'ssh-port', kind: 'flag', describe: 'SSH port (default 22).' },
      { name: 'ssh-key-file', kind: 'flag', describe: 'Path to a private key file; read by the app, never echoed.' },
      { name: 'ssh-password', kind: 'flag', describe: 'Remote password (alternative to a key file).' },
    ],
    exec: async (p) => {
      const target = requireFlag(p, 'target');
      if (target !== 'local' && target !== 'remote')
        throw new Error('--target must be "local" or "remote"');
      const serviceRaw = optionalFlag(p, 'service');
      const protocolsRaw = optionalFlag(p, 'protocols');
      if (!serviceRaw === !protocolsRaw) throw new Error('Pass exactly one of --service or --protocols.');
      if (serviceRaw && !isVpnServiceType(serviceRaw)) throw new Error(`--service must be one of ${SERVICE_LIST}`);
      const serviceTypes: VpnServiceType[] = protocolsRaw ? parseProtocolList(protocolsRaw) : [serviceRaw as VpnServiceType];
      const service = serviceTypes[0];
      const sshRaw = optionalFlag(p, 'ssh');
      // Flag form: the private key is read from disk here, because a PEM key
      // cannot survive the line tokenizer inside a JSON string.
      let ssh: SSHCredentials | undefined = sshRaw ? (jsonFlag('ssh', sshRaw) as SSHCredentials) : undefined;
      const sshHost = optionalFlag(p, 'ssh-host');
      if (sshHost && sshRaw) throw new Error('Pass either --ssh (JSON) or --ssh-host/--ssh-user/..., not both.');
      if (sshHost) {
        const keyFile = optionalFlag(p, 'ssh-key-file');
        ssh = {
          host: sshHost,
          port: numberFlag(p, 'ssh-port') ?? 22,
          username: optionalFlag(p, 'ssh-user') ?? 'root',
          privateKey: keyFile ? await readArgFile('ssh-key-file', keyFile) : undefined,
          password: optionalFlag(p, 'ssh-password'),
        };
      } else if (['ssh-user', 'ssh-port', 'ssh-key-file', 'ssh-password'].some((f) => p.flags[f] !== undefined)) {
        throw new Error('--ssh-user/--ssh-port/--ssh-key-file/--ssh-password need --ssh-host.');
      }
      if (target === 'remote' && !ssh) throw new Error('A remote deploy needs --ssh-host (+ --ssh-key-file or --ssh-password) or --ssh.');
      if (ssh) ssh = validateSSHCredentials(ssh);
      const nodeKey = optionalFlag(p, 'node-key');
      if (nodeKey !== undefined && nodeKey !== 'separate' && nodeKey !== 'wallet') throw new Error('--node-key must be "separate" or "wallet"');
      const req: DeployRequest = {
        target,
        walletAddress: p.walletAddress ?? undefined,
        moniker: requireFlag(p, 'moniker'),
        gigabytePriceDVPN: amountFlag(p, 'gb', 6, true) as number,
        hourlyPriceDVPN: amountFlag(p, 'hr', 6, true) as number,
        leaseHourlyPriceDVPN: amountFlag(p, 'lease', 6),
        serviceType: service,
        ...(serviceTypes.length > 1 ? { serviceTypes } : {}),
        port: numberFlag(p, 'port', true) as number,
        remoteUrl: optionalFlag(p, 'host') ?? optionalFlag(p, 'remoteUrl'),
        country: optionalFlag(p, 'country'),
        ssh,
        handshakeDns: boolFlag(p, 'hns'),
        skipPortCheck: boolFlag(p, 'skip-port-check'),
        rememberLogin: boolFlag(p, 'remember'),
        ...(nodeKey ? { nodeKey } : {}),
      };
      await primeDeploySettings();
      return startDeploy(req, () => {
        // Deploy progress is broadcast over IPC to the renderer; CLI clients
        // can poll nodes.list / nodes.status to follow up.
      });
    },
  },
  {
    name: 'deploy.cancel',
    group: 'deploy',
    summary: 'Cancel an in-flight deploy by jobId.',
    usage: 'deploy.cancel <jobId>',
    args: [{ name: 'jobId', kind: 'positional', required: true, describe: 'Job id.' }],
    exec: (p) => walletRead((address) => {
      const id = requirePositional(p, 0, 'jobId');
      return getDeployProgress(id)?.wallet === address ? cancelDeploy(id) : false;
    }, () => false),
  },
  {
    name: 'deploy.capabilities',
    group: 'deploy',
    summary: 'What the node image of this version can do.',
    usage: 'deploy.capabilities',
    args: [],
    exec: () => deployCapabilities(),
  },
  {
    name: 'deploy.status',
    group: 'deploy',
    summary: 'Latest progress frame for a deploy in this wallet. Omit jobId to list its deploys.',
    usage: 'deploy.status [<jobId>]',
    args: [{ name: 'jobId', kind: 'positional', describe: 'Optional job id.' }],
    // The recovery phrase is always redacted from this endpoint. The
    // previous `--reveal` flag exposed the operator mnemonic to anyone
    // with CLI pipe access; reveal must go through the renderer's gated
    // flow (with confirm) instead.
    exec: (p) => walletRead<DeployProgress | Array<DeployProgress | null> | null>((address) => {
      const jobId = p.positional[0];
      const redact = (frame: DeployProgress | null): DeployProgress | null => {
        if (frame?.wallet !== address) return null;
        if (frame.mnemonicForBackup === undefined) return frame;
        return { ...frame, mnemonicForBackup: '[redacted — use the in-app reveal flow]' };
      };
      return jobId ? redact(getDeployProgress(jobId)) : listDeployProgress().filter((f) => f.wallet === address).map(redact);
    }, () => p.positional[0] ? null : []),
  },

  // ── updater ───────────────────────────────────────────────────────────────
  {
    name: 'verify.status',
    group: 'verify',
    summary: 'The last check of this app against its public source on GitHub.',
    usage: 'verify.status',
    args: [],
    exec: () => verifyStatus(),
  },
  {
    name: 'verify.run',
    group: 'verify',
    summary: 'Check this app against its public source and releases on GitHub.',
    usage: 'verify.run [--force]',
    args: [{ name: 'force', kind: 'bool', describe: 'Read GitHub again even when the last check is under 10 minutes old.' }],
    exec: (p) => verifyRun(boolFlag(p, 'force')),
  },
  {
    name: 'updater.status',
    group: 'updater',
    summary: 'Current auto-updater state.',
    usage: 'updater.status',
    args: [],
    exec: () => Promise.resolve(getUpdaterState()),
  },
  {
    name: 'updater.check',
    group: 'updater',
    summary: 'Force a check for app updates.',
    usage: 'updater.check',
    args: [],
    exec: () => checkForUpdatesNow(),
  },
  {
    name: 'updater.install',
    group: 'updater',
    summary: 'Install a downloaded update and relaunch the app.',
    usage: 'updater.install',
    args: [],
    exec: () => Promise.resolve(installPendingUpdate()),
  },

  // ── nodes ─────────────────────────────────────────────────────────────────
  {
    name: 'nodes.list',
    group: 'nodes',
    summary: 'List the nodes of the connected wallet.',
    usage: 'nodes.list',
    args: [],
    exec: () => ownNodes(),
  },
  {
    name: 'nodes.get',
    group: 'nodes',
    summary: 'Fetch a single node by id.',
    usage: 'nodes.get <nodeId>',
    args: [{ name: 'nodeId', kind: 'positional', required: true, describe: 'Node id.' }],
    exec: (p) => Promise.resolve(getNode(requireNodeId(p, 0))),
  },
  {
    name: 'nodes.start',
    group: 'nodes',
    summary: 'Start a stopped node.',
    usage: 'nodes.start <nodeId>',
    args: [{ name: 'nodeId', kind: 'positional', required: true, describe: 'Node id.' }],
    exec: (p) => startNode(requireNodeId(p, 0)),
  },
  {
    name: 'nodes.restart',
    group: 'nodes',
    summary: 'Restart a node.',
    usage: 'nodes.restart <nodeId>',
    args: [{ name: 'nodeId', kind: 'positional', required: true, describe: 'Node id.' }],
    exec: (p) => restartNode(requireNodeId(p, 0)),
  },
  {
    name: 'nodes.stop',
    group: 'nodes',
    summary: 'Stop a running node.',
    usage: 'nodes.stop <nodeId>',
    args: [{ name: 'nodeId', kind: 'positional', required: true, describe: 'Node id.' }],
    exec: (p) => stopNode(requireNodeId(p, 0)),
  },
  {
    name: 'nodes.remove',
    group: 'nodes',
    summary: 'Remove a node: redeem, stop, close (bond unbonds), withdraw bond, sweep key to wallet.',
    usage: 'nodes.remove <nodeId>',
    args: [{ name: 'nodeId', kind: 'positional', required: true, describe: 'Node id.' }],
    exec: (p) => removeNode(requireNodeId(p, 0)),
  },
  {
    name: 'nodes.logs',
    group: 'nodes',
    summary: 'Tail recent log lines for a node.',
    usage: 'nodes.logs <nodeId>',
    args: [{ name: 'nodeId', kind: 'positional', required: true, describe: 'Node id.' }],
    exec: (p) => recentLogs(requireNodeId(p, 0)),
  },
  {
    name: 'nodes.exportLogs',
    group: 'nodes',
    summary: "Save the node's recent container logs (or a given buffer) to the OS temp dir.",
    usage: 'nodes.exportLogs <nodeId> --format txt|log|json [--lines \'["line1"]\']',
    args: [
      { name: 'nodeId', kind: 'positional', required: true, describe: 'Node id.' },
      { name: 'format', kind: 'flag', required: true, describe: 'txt | log | json.' },
      { name: 'lines', kind: 'flag', describe: 'JSON array of lines (default: the last 200 container log lines).' },
    ],
    exec: async (p) => {
      const fmt = requireFlag(p, 'format');
      if (fmt !== 'txt' && fmt !== 'log' && fmt !== 'json')
        throw new Error('--format must be txt | log | json');
      const nodeId = requireNodeId(p, 0);
      const raw = optionalFlag(p, 'lines');
      let lines: string[];
      if (raw !== undefined) {
        const parsed = jsonFlag('lines', raw);
        if (!Array.isArray(parsed)) throw new Error('--lines must be a JSON array');
        lines = parsed.map(String);
      } else {
        lines = await recentLogs(nodeId);
      }
      return exportNodeLogsHeadless({ nodeId, format: fmt, lines });
    },
  },
  {
    name: 'nodes.status',
    group: 'nodes',
    summary: 'Live status for a node. `health` is what the app shows (Online, Server off, ...).',
    usage: 'nodes.status <nodeId>',
    args: [{ name: 'nodeId', kind: 'positional', required: true, describe: 'Node id.' }],
    exec: async (p) => {
      const id = requireNodeId(p, 0);
      const live = await nodeStatus(id, true);
      const node = await getNode(id); // after the check: it may have changed the node's state
      return { health: node ? nodeHealth(node, live) : undefined, ...live };
    },
  },
  {
    name: 'nodes.history',
    group: 'nodes',
    summary: 'Historical metrics samples for a node.',
    usage: 'nodes.history <nodeId> --window 1h|24h|7d|30d',
    args: [
      { name: 'nodeId', kind: 'positional', required: true, describe: 'Node id (or --nodeId).' },
      { name: 'nodeId', kind: 'flag', describe: 'Node id (alternative to the positional).' },
      { name: 'window', kind: 'flag', required: true, describe: '1h | 24h | 7d | 30d' },
    ],
    exec: async (p) => {
      const w = requireFlag(p, 'window');
      if (!isMetricsWindow(w)) throw new Error('--window must be 1h | 24h | 7d | 30d');
      const id = requireNodeId(p, 0, 'nodeId');
      const samples = nodeHistory(id, w);
      if (!samples.length) await requireKnownNode(id);
      return samples;
    },
  },
  {
    name: 'nodes.withdraw',
    group: 'nodes',
    summary: 'Withdraw node revenue (withdraw_node_revenue) and send it to the wallet.',
    usage: 'nodes.withdraw --nodeId <id> [--amount 1.5] [--to <base58>]',
    args: [
      { name: 'nodeId', kind: 'flag', required: true, describe: 'Node id.' },
      { name: 'amount', kind: 'flag', describe: 'tDVPN amount (default: everything).' },
      { name: 'to', kind: 'flag', describe: 'Defaults to app wallet.' },
    ],
    exec: async (p) => {
      const req: NodeWithdrawRequest = {
        nodeId: requireNodeId(p, -1, 'nodeId'),
        amountDVPN: amountFlag(p, 'amount', 6),
        to: optionalFlag(p, 'to'),
      };
      const store = await readStore();
      const wallet = store.wallet;
      if (!wallet || wallet.address !== p.walletAddress) throw new Error('The connected wallet changed. Check the wallet and try again.');
      await requireWalletNode(req.nodeId);
      const to = req.to ?? (await payoutAddress(req.nodeId)) ?? wallet.address;
      if (!to) return { ok: false, error: 'No destination: app wallet not set up.' };
      return withdrawFromNode(req.nodeId, to, req.amountDVPN, wallet);
    },
  },
  {
    name: 'nodes.updatePricing',
    group: 'nodes',
    summary: 'Set the three node prices; the daemon pushes them on chain (update_node) on restart.',
    usage: 'nodes.updatePricing --nodeId <id> --gb 0.002 --hr 0.001 [--lease 0.001]',
    args: [
      { name: 'nodeId', kind: 'flag', required: true, describe: 'Node id.' },
      { name: 'gb', kind: 'flag', required: true, describe: 'tDVPN per GB (channel).' },
      { name: 'hr', kind: 'flag', required: true, describe: 'tDVPN per hour (channel).' },
      { name: 'lease', kind: 'flag', describe: 'tDVPN per hour (lease). Defaults to the current value.' },
    ],
    exec: (p) => {
      const req: UpdateNodePricingRequest = {
        nodeId: requireNodeId(p, -1, 'nodeId'),
        gigabytePriceDVPN: amountFlag(p, 'gb', 6, true) as number,
        hourlyPriceDVPN: amountFlag(p, 'hr', 6, true) as number,
        leaseHourlyPriceDVPN: amountFlag(p, 'lease', 6),
      };
      return updateNodePricing(req.nodeId, req.gigabytePriceDVPN, req.hourlyPriceDVPN, {
        leaseHourlyPriceDVPN: req.leaseHourlyPriceDVPN,
      });
    },
  },
  {
    name: 'nodes.setProtocol',
    group: 'nodes',
    summary: 'Switch the one protocol a node serves; waits until the on-chain bit follows.',
    usage: `nodes.setProtocol <nodeId> --service ${SERVICE_LIST}`,
    args: [
      { name: 'nodeId', kind: 'positional', required: true, describe: 'Node id.' },
      { name: 'service', kind: 'flag', required: true, describe: SERVICE_LIST },
    ],
    exec: (p) => {
      const service = requireFlag(p, 'service');
      if (!isVpnServiceType(service)) throw new Error(`--service must be one of ${SERVICE_LIST}`);
      return setNodeProtocol(requireNodeId(p, 0), service);
    },
  },
  {
    name: 'nodes.setProtocols',
    group: 'nodes',
    summary: 'Set every protocol a node serves, primary first (multi-protocol node image); waits until the on-chain mask follows.',
    usage: 'nodes.setProtocols <nodeId> --protocols wireguard,v2ray',
    args: [
      { name: 'nodeId', kind: 'positional', required: true, describe: 'Node id.' },
      { name: 'protocols', kind: 'flag', required: true, describe: `Comma separated, primary first: ${SERVICE_LIST}.` },
    ],
    exec: (p) => setNodeProtocols(requireNodeId(p, 0), parseProtocolList(requireFlag(p, 'protocols'))),
  },
  {
    name: 'nodes.chainHost',
    group: 'nodes',
    summary: 'Use a server for chain commands when this computer has no Docker (fix A). No flags = show; --off = forget.',
    usage: 'nodes.chainHost [--ssh-host 1.2.3.4 [--ssh-user root] [--ssh-port 22] (--ssh-key-file <path> | --ssh-password <pw>)] [--off]',
    args: [
      { name: 'ssh-host', kind: 'flag', describe: 'Server address.' },
      { name: 'ssh-user', kind: 'flag', describe: 'User (default root).' },
      { name: 'ssh-port', kind: 'flag', describe: 'SSH port (default 22).' },
      { name: 'ssh-key-file', kind: 'flag', describe: 'Private key file; read by the app, never echoed.' },
      { name: 'ssh-password', kind: 'flag', describe: 'Password (alternative to a key file).' },
      { name: 'off', kind: 'bool', describe: 'Forget the chain-call server.' },
    ],
    exec: async (p) => {
      if (boolFlag(p, 'off')) return useChainHost(null);
      const host = optionalFlag(p, 'ssh-host');
      if (!host) {
        refuseOrphanSsh(p);
        return { label: await chainHostLabel() };
      }
      const keyFile = optionalFlag(p, 'ssh-key-file');
      return useChainHost(
        validateSSHCredentials({
          host,
          port: numberFlag(p, 'ssh-port') ?? 22,
          username: optionalFlag(p, 'ssh-user') ?? 'root',
          privateKey: keyFile ? await readArgFile('ssh-key-file', keyFile) : undefined,
          password: optionalFlag(p, 'ssh-password'),
        }),
      );
    },
  },
  {
    name: 'nodes.setHns',
    group: 'nodes',
    summary: 'Turn the HNS resolver (hnsd) on or off; restarts the daemon and checks hnsd followed.',
    usage: 'nodes.setHns <nodeId> on|off',
    args: [
      { name: 'nodeId', kind: 'positional', required: true, describe: 'Node id.' },
      { name: 'state', kind: 'positional', required: true, describe: '"on" or "off".' },
    ],
    exec: (p) => {
      const state = p.positional[1];
      if (state !== 'on' && state !== 'off') throw new Error('state must be "on" or "off"');
      return setNodeHandshakeDns(requireNodeId(p, 0), state === 'on');
    },
  },
  {
    name: 'nodes.setHost',
    group: 'nodes',
    summary: 'Change the public address users connect to (new home IP, domain name or relay); restarts the daemon and waits until the chain shows it.',
    usage: 'nodes.setHost <nodeId> --host <public ip or name>',
    args: [
      { name: 'nodeId', kind: 'positional', required: true, describe: 'Node id.' },
      { name: 'host', kind: 'flag', required: true, describe: 'Public IP address or domain name. The port stays the same.' },
    ],
    exec: (p) => setNodeHost(requireNodeId(p, 0), stripToHost(requireFlag(p, 'host'))),
  },
  {
    name: 'nodes.redeem',
    group: 'nodes',
    summary: 'Ask the node daemon to redeem user vouchers on chain now.',
    usage: 'nodes.redeem <nodeId>',
    args: [{ name: 'nodeId', kind: 'positional', required: true, describe: 'Node id.' }],
    exec: (p) => redeemNow(requireNodeId(p, 0)),
  },
  {
    name: 'nodes.relist',
    group: 'nodes',
    summary: 'Re-list the node now (daemon heartbeat, or list_node if the daemon is down).',
    usage: 'nodes.relist <nodeId>',
    args: [{ name: 'nodeId', kind: 'positional', required: true, describe: 'Node id.' }],
    exec: (p) => relistNow(requireNodeId(p, 0)),
  },
  {
    name: 'nodes.chain',
    group: 'nodes',
    summary: "The node's on-chain account as the program stores it (any node: this app's id or a chain address).",
    usage: 'nodes.chain <nodeId|nodeAddress>',
    args: [{ name: 'node', kind: 'positional', required: true, describe: "This app's node id, or any node's on-chain address." }],
    exec: (p) => chainNodeByRef(requireNodeRef(p, 0, 'node')),
  },
  {
    name: 'nodes.watch',
    group: 'nodes',
    summary: 'Follow a node this app did not deploy, read-only (its chain state; no key, no host).',
    usage: 'nodes.watch <nodeAddress> [--label <text>]',
    args: [
      { name: 'nodeAddress', kind: 'positional', required: true, describe: "The node's on-chain address." },
      { name: 'label', kind: 'flag', describe: 'A name for it (64 chars max).' },
    ],
    exec: (p) => watchNode(requireNodeRef(p, 0, 'nodeAddress'), optionalFlag(p, 'label')),
  },
  {
    name: 'nodes.unwatch',
    group: 'nodes',
    summary: 'Stop following a watched node.',
    usage: 'nodes.unwatch <nodeAddress>',
    args: [{ name: 'nodeAddress', kind: 'positional', required: true, describe: "The node's on-chain address." }],
    exec: (p) => unwatchNode(requireNodeRef(p, 0, 'nodeAddress')),
  },
  {
    name: 'nodes.watched',
    group: 'nodes',
    summary: 'Watched nodes (not deployed by this app) with their current chain state.',
    usage: 'nodes.watched',
    args: [],
    exec: () => watchedNodes(),
  },
  {
    name: 'nodes.test',
    group: 'nodes',
    summary: 'Run a real paid session against the node from a throwaway client container (wallet pays).',
    usage: `nodes.test <nodeId> [--client host|here] [--hns-probe] [--service ${SERVICE_LIST}] [--mode voucher|stream]`,
    args: [
      { name: 'nodeId', kind: 'positional', required: true, describe: 'Node id.' },
      { name: 'client', kind: 'flag', describe: "Where the paying client runs: 'host' (the node's host, default) or 'here' (this machine — a real outside client for a remote node)." },
      { name: 'hns-probe', kind: 'bool', describe: 'Also resolve an HNS name and an ICANN name through the tunnel with the HNS resolver off (with it on, the check always runs).' },
      { name: 'service', kind: 'flag', describe: 'Protocol to test on a node serving several (default: its primary).' },
      { name: 'mode', kind: 'flag', describe: 'How the test channel pays: voucher (per GB, default) or stream (per hour).' },
    ],
    exec: (p) => {
      const c = optionalFlag(p, 'client') ?? 'host';
      if (c !== 'host' && c !== 'here') throw new Error('--client must be host or here');
      const service = optionalFlag(p, 'service');
      if (service !== undefined && !isVpnServiceType(service)) throw new Error(`--service must be one of ${SERVICE_LIST}`);
      const mode = optionalFlag(p, 'mode');
      if (mode !== undefined && mode !== 'voucher' && mode !== 'stream') throw new Error('--mode must be voucher or stream');
      return testNodeSession(requireNodeId(p, 0), { clientOn: c, hnsProbe: boolFlag(p, 'hns-probe'), service, wallet: p.walletAddress, mode });
    },
  },
  {
    name: 'nodes.sweepTestChannels',
    group: 'nodes',
    summary: 'Start-close / close test channels and withdraw their refunds to the wallet.',
    usage: 'nodes.sweepTestChannels [--dry-run]',
    args: [{ name: 'dry-run', kind: 'bool', describe: 'Report what would be sent; send nothing.' }],
    exec: (p) => sweepTestChannels({ dryRun: boolFlag(p, 'dry-run') }),
  },
  {
    name: 'nodes.testEscrow',
    group: 'nodes',
    summary: 'What test payments still hold of this wallet (--reclaim gets back what is due now).',
    usage: 'nodes.testEscrow [--reclaim]',
    args: [{ name: 'reclaim', kind: 'bool', describe: 'Ask for the money back now instead of waiting for the timer.' }],
    exec: async (p) => {
      if (boolFlag(p, 'reclaim')) await autoSweepTestChannels({ force: true });
      return walletRead(testEscrowStatus, () => ({ channels: 0, open: 0, refundPending: false }));
    },
  },
  {
    name: 'nodes.leases',
    group: 'nodes',
    summary: 'Leases on this node as the program stores them (providers pre-paying the node per hour).',
    usage: 'nodes.leases <nodeId|nodeAddress>',
    args: [{ name: 'node', kind: 'positional', required: true, describe: "This app's node id, or any node's on-chain address." }],
    exec: (p) => nodeLeasesByRef(requireNodeRef(p, 0, 'node')),
  },
  {
    name: 'nodes.withdrawBond',
    group: 'nodes',
    summary: 'Finish a removal: withdraw the bond once unbonding has elapsed, then sweep the node key.',
    usage: 'nodes.withdrawBond <nodeId>',
    args: [{ name: 'nodeId', kind: 'positional', required: true, describe: 'Node id.' }],
    exec: (p) => withdrawBondNow(requireNodeId(p, 0)),
  },
  {
    name: 'nodes.retryRemoval',
    group: 'nodes',
    summary: 'Go on with a removal that stopped, now instead of at the next timer.',
    usage: 'nodes.retryRemoval <nodeId>',
    args: [{ name: 'nodeId', kind: 'positional', required: true, describe: 'Node id.' }],
    exec: async (p) => retryRemovalNow(await requireWalletNode(requireNodeId(p, 0))),
  },
  {
    name: 'nodes.reapStuck',
    group: 'nodes',
    summary: 'Go on with every removal that stopped.',
    usage: 'nodes.reapStuck',
    args: [],
    exec: () => reapStuckNow(),
  },
  {
    name: 'nodes.sshStatus',
    group: 'nodes',
    summary: "Whether the app holds a login for the node's server in this session.",
    usage: 'nodes.sshStatus <nodeId>',
    args: [{ name: 'nodeId', kind: 'positional', required: true, describe: 'Node id.' }],
    exec: async (p) => ({ connected: await hasSSH(await requireWalletNode(requireNodeId(p, 0))) }),
  },
  {
    name: 'nodes.otherLocal',
    group: 'nodes',
    summary: 'Ports that nodes of other wallets use on this computer.',
    usage: 'nodes.otherLocal',
    args: [],
    exec: () => walletRead(async () => (await otherNodes()).filter((n) => n.target === 'local').map((n) => ({ port: n.port, portCount: n.portCount, removalStage: n.removalStage })), () => []),
  },
  {
    name: 'nodes.network',
    group: 'nodes',
    summary: 'Every node listed on the network, by country (the map on Home).',
    usage: 'nodes.network [--force]',
    args: [{ name: 'force', kind: 'bool', describe: 'Read again, at most every 30 seconds.' }],
    exec: (p) => networkNodes({ force: boolFlag(p, 'force') }),
  },
  {
    name: 'nodes.exportKey',
    group: 'nodes',
    summary: "Write a node's key to a Solana key file.",
    usage: 'nodes.exportKey <nodeId> --file <path>',
    args: [{ name: 'nodeId', kind: 'positional', required: true, describe: 'Node id.' }, { name: 'file', kind: 'flag', required: true, describe: 'New file; an existing one is never replaced.' }],
    exec: async (p) => {
      const id = await requireWalletNode(requireNodeId(p, 0));
      const file = path.resolve(requireFlag(p, 'file'));
      const blob = (await readStore()).nodeBackups[id];
      if (!blob) throw new Error('This computer holds no key for this node.');
      await fs.writeFile(file, keypairToJson(keypairFromBackup(blob)), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      return { ok: true, path: file };
    },
  },
  {
    name: 'nodes.forgetServer',
    group: 'nodes',
    summary: "Go on with a removal whose server no longer exists, at any stage: the node is closed and the bond and funds come back without the server. The server's firewall rules and node directory are not cleaned.",
    usage: 'nodes.forgetServer <nodeId>',
    args: [{ name: 'nodeId', kind: 'positional', required: true, describe: 'Node id.' }],
    exec: (p) => forgetServerNow(requireNodeId(p, 0)),
  },
  {
    name: 'nodes.specs',
    group: 'nodes',
    summary: 'Read back the latest specs:v1 memo the node key published on chain.',
    usage: 'nodes.specs <nodeId>',
    args: [{ name: 'nodeId', kind: 'positional', required: true, describe: 'Node id.' }],
    exec: async (p) => {
      await requireKnownNode(requireNodeId(p, 0));
      return readPublishedSpecs(requireNodeId(p, 0));
    },
  },

  {
    name: 'nodes.publishSpecs',
    group: 'nodes',
    summary:
      'Publish on-chain hardware specs (specs:v1 SPL Memo signed by the node key). Idempotent by default — pass --force for a fresh attestation.',
    usage: 'nodes.publishSpecs <nodeId> [--force]',
    args: [
      { name: 'nodeId', kind: 'positional', required: true, describe: 'Node id.' },
      {
        name: 'force',
        kind: 'bool',
        required: false,
        describe: 'Bypass the idempotency short-circuit and post a fresh on-chain attestation.',
      },
    ],
    exec: (p) => publishNodeSpecs(requireNodeId(p, 0), { force: boolFlag(p, 'force') }),
  },
  {
    name: 'nodes.sessions',
    group: 'nodes',
    summary: 'Open sessions of the node.',
    usage: 'nodes.sessions <nodeId>',
    args: [{ name: 'nodeId', kind: 'positional', required: true, describe: 'Node id.' }],
    exec: (p) => nodeSessions(requireNodeId(p, 0)),
  },
  {
    name: 'nodes.session',
    group: 'nodes',
    summary: 'One session the node is serving.',
    usage: 'nodes.session <nodeId> --id <sessionId>',
    args: [
      { name: 'nodeId', kind: 'positional', required: true, describe: 'Node id.' },
      { name: 'id', kind: 'flag', required: true, describe: 'Session id.' },
    ],
    exec: (p) => nodeSession(requireNodeId(p, 0), requireFlag(p, 'id')),
  },
  {
    name: 'nodes.closeSession',
    group: 'nodes',
    summary: 'Close a session (also frees the place a lost connection still holds, peer_limit_reached).',
    usage: 'nodes.closeSession <nodeId> --id <sessionId>',
    args: [
      { name: 'nodeId', kind: 'positional', required: true, describe: 'Node id.' },
      { name: 'id', kind: 'flag', required: true, describe: 'Session id.' },
    ],
    exec: (p) => closeNodeSession(requireNodeId(p, 0), requireFlag(p, 'id')),
  },
  {
    name: 'nodes.positions',
    group: 'nodes',
    summary: 'Channels and leases the node daemon is watching (what it can redeem).',
    usage: 'nodes.positions <nodeId>',
    args: [{ name: 'nodeId', kind: 'positional', required: true, describe: 'Node id.' }],
    exec: (p) => nodePositions(requireNodeId(p, 0)),
  },
  {
    name: 'nodes.redemptions',
    group: 'nodes',
    summary: 'Past voucher redemptions (earnings history from the daemon).',
    usage: 'nodes.redemptions <nodeId>',
    args: [{ name: 'nodeId', kind: 'positional', required: true, describe: 'Node id.' }],
    exec: (p) => nodeRedemptions(requireNodeId(p, 0)),
  },
  {
    name: 'nodes.inspect',
    group: 'nodes',
    summary: "Verify the node's signed metadata + TLS pin like a client does, and that it is discoverable.",
    usage: 'nodes.inspect <nodeId>',
    args: [{ name: 'nodeId', kind: 'positional', required: true, describe: 'Node id.' }],
    exec: (p) => inspectNodeTrust(requireNodeId(p, 0)),
  },
  {
    name: 'nodes.daemon',
    group: 'nodes',
    summary: "The node daemon's own status and version (control socket).",
    usage: 'nodes.daemon <nodeId>',
    args: [{ name: 'nodeId', kind: 'positional', required: true, describe: 'Node id.' }],
    exec: (p) => nodeDaemonInfo(requireNodeId(p, 0)),
  },
  {
    name: 'program.status',
    group: 'system',
    summary: 'dvpn program parameters and pause mask (devnet).',
    usage: 'program.status',
    args: [],
    exec: () => programOverview(),
  },
  {
    name: 'nodes.reconnect',
    group: 'nodes',
    summary: 'Re-attach SSH credentials to every node on a host after an app restart (--remember keeps them, encrypted).',
    usage: 'nodes.reconnect --ssh-host 1.2.3.4 --ssh-user root [--ssh-port 22] (--ssh-key-file <path> | --ssh-password <pw>) [--remember]',
    args: [
      { name: 'ssh-host', kind: 'flag', required: true, describe: 'Host.' },
      { name: 'ssh-user', kind: 'flag', describe: 'User (default root).' },
      { name: 'ssh-port', kind: 'flag', describe: 'Port (default 22).' },
      { name: 'ssh-key-file', kind: 'flag', describe: 'Private key file path.' },
      { name: 'ssh-password', kind: 'flag', describe: 'Password.' },
      { name: 'remember', kind: 'bool', describe: 'Keep this login on this computer (OS-keychain encrypted) so nodes reconnect after a restart.' },
    ],
    exec: async (p) => {
      const keyFile = optionalFlag(p, 'ssh-key-file');
      return reconnectHost(
        validateSSHCredentials({
          host: requireFlag(p, 'ssh-host'),
          port: numberFlag(p, 'ssh-port') ?? 22,
          username: optionalFlag(p, 'ssh-user') ?? 'root',
          privateKey: keyFile ? await readArgFile('ssh-key-file', keyFile) : undefined,
          password: optionalFlag(p, 'ssh-password'),
        }),
        { remember: boolFlag(p, 'remember') },
      );
    },
  },
  {
    name: 'nodes.discover',
    group: 'nodes',
    summary: 'Recover nodes: from the wallet phrase (back in the list, with their key) and from the wallet payments (view only). No Docker needed.',
    usage: 'nodes.discover [--wallet <base58>] [--from-start]',
    args: [{ name: 'wallet', kind: 'flag', describe: 'Scan this address instead, read only: needs no key and saves nothing (support, tests).' },
      { name: 'from-start', kind: 'bool', describe: 'Read every payment again instead of using what was read before.' }],
    exec: async (p) => {
      const wallet = optionalFlag(p, 'wallet');
      if (wallet !== undefined && !isSolanaAddress(wallet)) throw new Error('--wallet must be a Solana address');
      return discoverNodes({ wallet, fromStart: boolFlag(p, 'from-start') });
    },
  },
  {
    name: 'nodes.discovered',
    group: 'nodes',
    summary: 'Nodes found by nodes.discover that are not in the list yet (view only).',
    usage: 'nodes.discovered',
    args: [],
    exec: () => discoveredNodes(),
  },
  {
    name: 'nodes.recoveryServers',
    group: 'nodes',
    summary: 'Servers the Reconnect window offers (known hosts, hosts of found nodes, hosts waiting for a login).',
    usage: 'nodes.recoveryServers',
    args: [],
    exec: () => recoveryServers(),
  },
  {
    name: 'nodes.adopt',
    group: 'nodes',
    summary: 'Reconnect a server: attach the login and recover every node it runs that the list is missing.',
    usage: 'nodes.adopt --ssh-host 1.2.3.4 --ssh-user root [--ssh-port 22] (--ssh-key-file <path> | --ssh-password <pw>) [--remember]',
    args: [
      { name: 'ssh-host', kind: 'flag', required: true, describe: 'Host.' },
      { name: 'ssh-user', kind: 'flag', describe: 'User (default root).' },
      { name: 'ssh-port', kind: 'flag', describe: 'Port (default 22).' },
      { name: 'ssh-key-file', kind: 'flag', describe: 'Private key file path.' },
      { name: 'ssh-password', kind: 'flag', describe: 'Password.' },
      { name: 'remember', kind: 'bool', describe: 'Keep this login on this computer (OS-keychain encrypted).' },
    ],
    exec: async (p) => {
      const keyFile = optionalFlag(p, 'ssh-key-file');
      return adoptHost(
        validateSSHCredentials({
          host: requireFlag(p, 'ssh-host'),
          port: numberFlag(p, 'ssh-port') ?? 22,
          username: optionalFlag(p, 'ssh-user') ?? 'root',
          privateKey: keyFile ? await readArgFile('ssh-key-file', keyFile) : undefined,
          password: optionalFlag(p, 'ssh-password'),
        }),
        { remember: boolFlag(p, 'remember') },
      );
    },
  },
  {
    name: 'logins.list',
    group: 'nodes',
    summary: 'Server logins saved on this computer (never shows the secret).',
    usage: 'logins.list',
    args: [],
    exec: () => listSavedLogins(),
  },
  {
    name: 'logins.forget',
    group: 'nodes',
    summary: 'Forget a saved server login.',
    usage: 'logins.forget --ssh-host 1.2.3.4 [--ssh-port 22]',
    args: [
      { name: 'ssh-host', kind: 'flag', required: true, describe: 'Host.' },
      { name: 'ssh-port', kind: 'flag', describe: 'Port (default 22).' },
    ],
    exec: (p) => forgetLogin(requireFlag(p, 'ssh-host'), numberFlag(p, 'ssh-port') ?? 22),
  },
  {
    name: 'nodes.cleanHostLeftovers',
    group: 'nodes',
    summary: 'Delete node directories a host still holds for nodes the app no longer tracks.',
    usage: 'nodes.cleanHostLeftovers [--dry-run] [--ssh-host 1.2.3.4 --ssh-user root [--ssh-port 22] (--ssh-key-file <path> | --ssh-password <pw>)]',
    args: [
      { name: 'dry-run', kind: 'bool', describe: 'Only report what would be deleted.' },
      { name: 'ssh-host', kind: 'flag', describe: 'Remote host (omit for this machine).' },
      { name: 'ssh-user', kind: 'flag', describe: 'User (default root).' },
      { name: 'ssh-port', kind: 'flag', describe: 'Port (default 22).' },
      { name: 'ssh-key-file', kind: 'flag', describe: 'Private key file path.' },
      { name: 'ssh-password', kind: 'flag', describe: 'Password.' },
    ],
    exec: async (p) => {
      const host = optionalFlag(p, 'ssh-host');
      if (!host) refuseOrphanSsh(p);
      const keyFile = optionalFlag(p, 'ssh-key-file');
      const creds = host
        ? validateSSHCredentials({
            host,
            port: numberFlag(p, 'ssh-port') ?? 22,
            username: optionalFlag(p, 'ssh-user') ?? 'root',
            privateKey: keyFile ? await readArgFile('ssh-key-file', keyFile) : undefined,
            password: optionalFlag(p, 'ssh-password'),
          })
        : undefined;
      return cleanHostLeftovers(creds, { dryRun: boolFlag(p, 'dry-run') });
    },
  },
  {
    name: 'nodes.backupMnemonic',
    group: 'nodes',
    summary: "Encrypt + store a node operator's mnemonic with the OS keychain.",
    usage: 'nodes.backupMnemonic <nodeId> --mnemonic "word1 ..."',
    args: [
      { name: 'nodeId', kind: 'positional', required: true, describe: 'Node id.' },
      { name: 'mnemonic', kind: 'flag', required: true, describe: 'BIP-39 mnemonic.' },
    ],
    exec: async (p) => {
      const nodeId = requireNodeId(p, 0);
      const node = await getNode(nodeId);
      if (!node) throw new Error('Node not found');
      const mnemonic = requireFlag(p, 'mnemonic');
      if (mnemonic.length > 1024 || !isValidMnemonic(mnemonic)) throw new Error('That is not a valid BIP-39 phrase.');
      // The backup is the key removal and withdrawals sign with: only this node's own phrase may replace it (audit 2026-12-16).
      if (!node.operatorAddress || signerFromMnemonic(mnemonic).publicKey.toBase58() !== node.operatorAddress) {
        return { ok: false, error: 'That phrase is not the key of this node.' };
      }
      if (!safeStorage.isEncryptionAvailable()) {
        return { ok: false, error: 'OS keychain unavailable — cannot back up.' };
      }
      const store = await readStore();
      store.nodeBackups[nodeId] = sealText(mnemonic).toString('base64');
      await writeStore(store);
      return { ok: true };
    },
  },
  {
    name: 'nodes.revealMnemonic',
    group: 'nodes',
    summary: 'Decrypt a previously stored node-operator mnemonic.',
    usage: 'nodes.revealMnemonic <nodeId>',
    args: [{ name: 'nodeId', kind: 'positional', required: true, describe: 'Node id.' }],
    exec: async (p) => {
      const nodeId = requireNodeId(p, 0);
      const store = await readStore();
      const blob = store.nodeBackups[nodeId];
      if (!blob) return { ok: false, error: 'No mnemonic backup is stored for this node.' };
      if (!safeStorage.isEncryptionAvailable())
        return { ok: false, error: 'OS keychain unavailable.' };
      try {
        const d = decodeBackup(blob);
        if (d.kind === 'keypair') return { ok: false, error: noPhraseMessage(nodeId, (await getNode(nodeId))?.keySource) };
        return { ok: true, mnemonic: d.mnemonic };
      } catch (err) {
        return { ok: false, error: `Failed to decrypt: ${(err as Error).message}` };
      }
    },
  },
];

const BY_NAME: Record<string, MainCliCommand> = Object.fromEntries(
  MAIN_COMMANDS.map((c) => [c.name, c]),
);

export interface RunResult {
  ok: boolean;
  text: string;
  error?: string;
}

const helpText = (): string => {
  const lines = ['Available commands:'];
  for (const c of MAIN_COMMANDS) {
    lines.push(`  ${c.name.padEnd(28)} ${c.summary}`);
  }
  lines.push('');
  lines.push('Built-in:');
  lines.push('  help [command]               Print this help, or one command in detail.');
  lines.push('  exit / quit                  Disconnect (CLI clients only).');
  return lines.join('\n');
};

// ─── Pace of commands that pay or sign ───
// The window paces these per channel (ipc.ts); the command line only had its 5-a-second line pace, so a script or a
// compromised window through CLI_EXEC could send ten payments a second. Same numbers as the window. `wait`: a turn is
// waited for (batches), else refused.

export const COMMAND_PACE: Record<string, { burst: number; perSecond: number; wait?: boolean }> = {
  'wallet.send': { burst: 5, perSecond: 0.5 },
  'nodes.withdraw': { burst: 5, perSecond: 0.5, wait: true },
  'deploy.start': { burst: 5, perSecond: 2, wait: true },
  'nodes.updatePricing': { burst: 5, perSecond: 0.5 },
  'nodes.setProtocol': { burst: 3, perSecond: 0.2 },
  'nodes.setProtocols': { burst: 3, perSecond: 0.2 },
  'nodes.setHost': { burst: 3, perSecond: 0.1 },
  'nodes.setHns': { burst: 3, perSecond: 0.2 },
  'nodes.redeem': { burst: 3, perSecond: 0.1 },
  'nodes.relist': { burst: 3, perSecond: 0.1 },
  'nodes.withdrawBond': { burst: 3, perSecond: 0.1 },
  'nodes.retryRemoval': { burst: 5, perSecond: 0.2 },
  'nodes.forgetServer': { burst: 3, perSecond: 0.1 },
  'nodes.test': { burst: 2, perSecond: 0.05 },
  'nodes.sweepTestChannels': { burst: 3, perSecond: 0.05 },
  'nodes.publishSpecs': { burst: 3, perSecond: 0.2 },
};

const paceTokens = new Map<string, { tokens: number; at: number }>();

// Monotonic time: on the wall clock a clock set back 1 h left every paced command refused, or waiting, for the hour
// (A16-3, CI chaos46 51374059557: nodes.test "run too often" for every try after the clock went back).
export function paceTurn(name: string, pace: { burst: number; perSecond: number }, now = performance.now()): boolean {
  const b = paceTokens.get(name) ?? { tokens: pace.burst, at: now };
  b.tokens = Math.min(pace.burst, b.tokens + ((now - b.at) / 1000) * pace.perSecond);
  b.at = now;
  paceTokens.set(name, b);
  if (b.tokens < 1) return false;
  b.tokens -= 1;
  return true;
}

async function paceCommand(name: string): Promise<void> {
  const pace = COMMAND_PACE[name];
  if (!pace) return;
  while (!paceTurn(name, pace)) {
    if (!pace.wait) throw new Error(`${name} was run too often. Wait a few seconds and try again.`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

export async function runCommand(line: string, expectedWallet?: string | null): Promise<RunResult> {
  const trimmed = line.trim();
  if (!trimmed) return { ok: true, text: '' };
  if (trimmed === 'help') return { ok: true, text: helpText() };
  if (trimmed === 'exit' || trimmed === 'quit') return { ok: true, text: '(the in-app prompt has nothing to disconnect; CLI clients handle exit themselves)' };

  let tokens: string[];
  try {
    tokens = tokenize(trimmed);
  } catch (err) {
    return { ok: false, text: '', error: (err as Error).message };
  }
  if (tokens[0] === 'help' && tokens[1]) {
    const c = BY_NAME[tokens[1]];
    if (!c) return { ok: false, text: '', error: `Unknown command: ${tokens[1]}` };
    const args = c.args.length ? c.args.map((a) => `  ${a.kind === 'positional' ? `<${a.name}>` : `--${a.name}`}${a.required ? '' : ' (optional)'}  ${a.describe}`).join('\n') : '  (no arguments)';
    return { ok: true, text: `${c.name} — ${c.summary}\nUsage: ${c.usage}\n${args}` };
  }
  const cmd = BY_NAME[tokens[0]];
  if (!cmd) {
    return {
      ok: false,
      text: '',
      error: `Unknown command: ${tokens[0]}. Type 'help' to see every command.`,
    };
  }
  try {
    if (isLocked() && !cmd.name.startsWith('security.')) throw new AppLockedError();
    const parsed = parseArgs(tokens.slice(1), new Set(cmd.args.filter((a) => a.kind === 'bool').map((a) => a.name)));
    checkArgs(cmd.name, cmd.usage, cmd.args, parsed);
    await paceCommand(cmd.name);
    const wallet = (await readStore()).wallet;
    const address = wallet?.address ?? null;
    if (expectedWallet !== undefined && expectedWallet !== address) throw new Error('The connected wallet changed. Check the wallet and try again.');
    parsed.walletAddress = address;
    if (!address && (cmd.name === 'wallet.send' || cmd.name === 'deploy.start')) throw new Error('No wallet yet.');
    if (cmd.name.startsWith('nodes.')) {
      const position = cmd.args.filter((arg) => arg.kind === 'positional').findIndex((arg) => arg.name === 'nodeId');
      const flag = cmd.args.some((arg) => arg.kind === 'flag' && arg.name === 'nodeId');
      if (position >= 0 || flag) await requireWalletNode(requireNodeId(parsed, position, flag ? 'nodeId' : undefined));
    }
    const result = ANSWERS_ONLY.test(cmd.name) ? await withWalletScope(() => cmd.exec(parsed), wallet) : await cmd.exec(parsed);
    // What was read for the wallet before is not shown to the next one. A command that did something always
    // reports it: called a failure, a payment that went through would be made again.
    if (ANSWERS_ONLY.test(cmd.name) && (await readStore()).wallet !== wallet) throw new Error('The connected wallet changed. Check the wallet and try again.');
    const text =
      result === undefined
        ? '(ok — no value)'
        : typeof result === 'string'
          ? result
          : JSON.stringify(result, null, 2);
    return { ok: true, text };
  } catch (err) {
    return { ok: false, text: '', error: (err as Error).message };
  }
}

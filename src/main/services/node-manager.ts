import { networkViewOf } from '../../shared/network-view';
import { assertPrices } from '../../shared/price';
import { sessionIsOpen } from '../../shared/usage';
import { ATA_RENT_LAMPORTS } from '../../shared/sol-reserve';
import { BrowserWindow, safeStorage } from 'electron';
import { hostProbeMeansDown } from './ssh-failure';
import { DEPLOY_VERIFICATION_MS, STARTING_GRACE_MS, keepDeployVerification, listingState, nodeHealth, pollChainAgeMs } from '../../shared/node-health';
import { usersBlockedAt } from './network-check';
import { readRelay, relayDownFor } from './relay-state';
import { HOST_PROBE_TIMEOUT_MS, errorProvesInternet, hostDownNow, internetSeenRecently, noteHostDown, noteHostUp, nodePageLoads, noteInternetSeen, probeStatusPort, provesNotLive, runHostProbe, serverLooksGone, withTimeout } from './host-liveness';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { ComputeBudgetProgram, Keypair, PublicKey, SystemProgram, Transaction } from '@solana/web3.js';
import { TOKEN_2022_PROGRAM_ID, createAssociatedTokenAccountIdempotentInstruction, createCloseAccountInstruction } from '@solana/spl-token';
import {
  CTL_HOME,
  isRunning,
  containerName,
  removeContainer as removeLocalContainer,
  localCtlImageTag,
  withDockerTimeout,
} from './docker';
import { readStore, writeStore } from './store';
import {
  READ_CTL_HOME_ID,
  chainCtlPlace,
  chainWaitTimeoutMessage,
  keyedSerial,
  keyedExclusive,
  statusWhileRemoving,
  remoteFallbackError,
  firstRemovalStage,
  hostCleanupMustBeRetried,
  isReservedRuntimeHome,
  leftoverVerdict,
  shouldRetryHostCleanup,
  forgetServerStep,
  withdrawBondBlocker,
  portsHeldByOthers,
  chainHelperCandidates,
  noChainHostMessage,
  isDockerUnavailable,
  isOlderPrebuiltTag,
  shouldLogRepeat,
  nodeBusyMessage,
  limitConcurrency,
  keyedLimit,
  keyedShare,
  withdrawRefusal,
  nodeUri,
  publicHostProblem,
  rpcHostOf,
} from './validate';
import { PREBUILT_IMAGE_TAG } from './prebuilt-image';
import { addEvent } from './events';
import { assertWalletScope, markNode, nodeBelongsTo, nodeWallet, ownNodes, payoutAddress, scopedNodeIds, withWalletScope } from './wallet-scope';
import { recordSample, purgeNode, history, lastRevenue } from './metrics';
import { inWriteBatch } from './write-batch';
import { lifetimeEarned, markRemoved, noteFeeRate, prepareEarnings, recordPayout, recordReading, recordTraffic, recordWithdrawal, unpaidEarned } from './earnings';
import { observedTransfer, type TrafficReading } from './traffic-sample';
import { checkPayments, resumePayments } from './payments';
import { closeUsage, leaseInputs, prepareUsage, readSessions, recordLeases, recordUsers, connectedUsers, noteSessionsRead, settleLeaseEnds } from './usage';
import {
  MINT,
  multiProtocolBlocker,
  NODE_BOND_BASE,
  PORT_BLOCK_SIZE,
  PROTOCOLS,
  baseToDisplay,
  lamportsToSol,
  blockSizeFor,
  blocksOverlap,
  displayToBase,
  explorerTx,
  nodeBlockSize,
  nodeProtocols,
  normalizeProtocols,
  protocolInfo,
  protocolsFromBits,
  protocolMask,
} from './chain';
import { classifyErr, fetchBalances, sendFrom, tokenAccount, appKeypair, transferInstructions, refreshWalletBalance } from './wallet';
import { keypairToJson } from './keys';
import { sweptBeyondBond } from '../../shared/swept';
import { rpcIsThisComputer } from '../../shared/rpc-url';
import { forgetAccounts, readAccount, readAccounts } from './account-cache';
import { noteLanded } from './rpc-gateway';
import { openLeaseCount } from './lease-guard';
import { bondLockedAt, configUsable, steadyFromWall, steadyNow } from './node-checks';
import { chainClockOffset, chainSecondsAsLocal, readAllNodeAccounts, readNetworkNodeAccounts, readChainTime, readLease, readNodeAccount, readProgramParams, readUnbonding } from './chain-read';
import { chainAgeMs, everyMs, isHidden, paceMs, registerJob, stopScheduler, viewAgeMs } from './scheduler';
import { noticeLeases } from './subscriptions';
import { sendTx, connection, withRetry, withRpcTimeout, pickRPC, RPC_QUERY_TIMEOUT_MS } from './solana-client';
import { getSettings } from './settings';
import { openRuntime, localNodeDir, type NodeRuntime } from './node-runtime';
import { isChainAddress, resolveNodeRef } from './node-ref';
import { FITTED, allocateServicePorts, blockPorts, fitTunnel, getKey, nodeConfigFacts, patchNodeConfig, patchTopConfig, pinServicePorts, rpcId } from './node-config';
import { homePathsFor } from './cli-layout';
import { cliLayoutOf } from './cli-probe';
import {
  closeNode,
  ctl,
  ctlVersion,
  decodeNode,
  daemonCloseSession,
  daemonInfo,
  daemonPositions,
  daemonRedemptions,
  daemonSession,
  inspectNode,
  ctlConfigToml,
  daemonRedeem,
  daemonSessions,
  daemonSessionHistory,
  liveSessions,
  listNode,
  logCtlFailure,
  nodeUnbondingPda,
  programParams,
  programStatus,
  searchLeases,
  showNode,
  showUnbonding,
  withdrawNodeBond,
  type ChainLease,
  type ChainNode,
  type ProgramParams,
  type Wrapped,
  ctlPriorityFee,
} from './dvpnctl';
import { discoverFromWallet, discoveredNodes, type DiscoverResult } from './recovery';
import { recoverNodesFromPhrase } from './node-keys';
import { log } from './logger';
import { saveLogin, savedLoginFor } from './ssh-vault';
import { keypairFromBackup } from './node-backup';
import { withdrawRevenueDirect } from './program-tx';
import { hnsdNotRunningMessage, hnsProbe, hnsSyncState, waitForHnsd } from './hnsd';
import { removePath } from './local-privileged';
import { closeRouterPortsIfOpened } from './router-ports';
import {
  IPC,
  type DeployedNode,
  type DeploymentVerification,
  type WalletState,
  type NodeDeployTarget,
  type MetricsSample,
  type MetricsWindow,
  type NetworkNode,
  type NetworkSnapshot,
  type NetworkView,
  type NodeLiveStatus,
  type NodePlanLink,
  type NodeWithdrawResult,
  type NodeSession,
  type NodeStatus,
  type RemovalStage,
  type SSHCredentials,
  type VpnServiceType,
} from '../../shared/types';

/**
 * Node lifecycle + monitoring on the Solana program.
 *
 *   Host operations (start/stop/restart/logs/config edits) go through the
 *   node's runtime — this machine's Docker, or SSH for remote nodes.
 *
 *   Chain operations (show, list/delist, close, withdraw revenue/bond) go
 *   through `chainRuntime()`: dvpnctl in a one-shot container on THIS machine,
 *   signing with the node key decrypted from the app's backup. They therefore
 *   work for remote nodes without an SSH session.
 *
 *   Removal is a persisted stage machine (DeployedNode.removalStage) so an
 *   interrupted removal resumes on the next start, and the poller completes
 *   it once the unbonding period has passed.
 */

const sshKeyring = new Map<string, SSHCredentials>();
/**
 * When each node was started, on a clock that only moves forward (performance.now()): the computer's clock set back
 * 3 h kept a dead node "starting" for 3 h, set forward it called a node that just started down (round 3, T5).
 */
const startedAt = new Map<string, number>();

function broadcast(channel: string, payload: unknown): void {
  for (const win of BrowserWindow.getAllWindows()) win.webContents.send(channel, payload);
}

// ─── Inventory ───

export function nodeDataDir(nodeId: string): string {
  return localNodeDir(nodeId);
}

export async function listNodes(): Promise<DeployedNode[]> {
  return (await readStore()).nodes;
}

export async function getNode(id: string): Promise<DeployedNode | null> {
  return (await readStore()).nodes.find((n) => n.id === id) ?? null;
}

async function mustGet(id: string): Promise<DeployedNode> {
  const n = await getNode(id);
  if (!n) throw new Error(`Node ${id} not found.`);
  return n;
}

export function rememberSSH(nodeId: string, creds: SSHCredentials): void {
  sshKeyring.set(nodeId, creds);
}

export function getSSH(nodeId: string): SSHCredentials | undefined {
  return sshKeyring.get(nodeId);
}

export async function ensureNodePersisted(node: DeployedNode, owner: string): Promise<void> {
  const store = await readStore();
  const idx = store.nodes.findIndex((n) => n.id === node.id);
  if (idx === -1) {
    store.nodes.push(node);
    markNode(store, node.id, node.keySource?.wallet ?? owner);
  } else store.nodes[idx] = { ...store.nodes[idx], ...node };
  await writeStore(store);
  broadcast(IPC.NODES_CHANGED, null);
}

export async function updateNode(id: string, patch: Partial<DeployedNode>): Promise<void> {
  const store = await readStore();
  const n = store.nodes.find((x) => x.id === id);
  if (!n) return;
  Object.assign(n, patch);
  await writeStore(store);
  broadcast(IPC.NODES_CHANGED, null);
}

/**
 * When a value was last read, with the value itself unchanged: kept in the store in memory, saved with the next real
 * change. store.json is written whole (every node, up to 5,000 events, fsync) on each save, and the window reloads the
 * node list after each NODES_CHANGED; for a time shown in one column that was 2 saves per node every 10 minutes.
 */
async function noteReadAt(id: string, patch: Pick<Partial<DeployedNode>, 'keyBalanceReadAt' | 'chainRevenueAt'>): Promise<void> {
  const n = (await readStore()).nodes.find((x) => x.id === id);
  if (n) Object.assign(n, patch);
}

export async function transition(id: string, status: NodeStatus): Promise<void> {
  // A poll that read the node before its removal began must not mark it online again (Q0328).
  const node = await getNode(id);
  await updateNode(id, { status: statusWhileRemoving(node?.removalStage, status) });
}

// ─── Keys ───

/**
 * The node's key (its on-chain owner), from the encrypted backup: the recovery phrase of a node
 * this app deployed, or (NM032) the key file of a node recovered from its server.
 */
export async function nodeKeypair(nodeId: string): Promise<Keypair> {
  const store = await readStore();
  const blob = store.nodeBackups[nodeId];
  if (!blob) throw new Error('This node has no key backup in the app, so it cannot sign. Reconnect its server (Nodes → Reconnect servers) to recover it.');
  if (!safeStorage.isEncryptionAvailable()) throw new Error('The OS keychain is unavailable; the node key backup cannot be decrypted.');
  return keypairFromBackup(blob);
}

/**
 * The runtime a node's chain commands run in (see chainCtlPlace): a remote node's own
 * host when it answers and holds the node image (it already has the key), else this
 * computer's Docker with home = userData/nodes/<id> (for a local node that IS its home).
 */
const noCredsLogged = new Set<string>();
const waitReconnectLogged = new Map<string, { message: string; at: number }>();
async function openChainCtl(node: DeployedNode, serverFailed?: string): Promise<NodeRuntime> {
  let remoteWhy = '';
  // Tried a moment ago and no use: not tried again below. Its address alone is no reason: a reinstalled server, or
  // a new one on the old address, may be the only server there is.
  let ownServerFailed = Boolean(serverFailed);
  if (node.target === 'remote' && (node.serverGone || serverFailed)) {
    remoteWhy = serverFailed ? `it could not run them (${serverFailed.slice(0, 160)})` : 'it no longer exists';
  } else if (node.target === 'remote') {
    const creds = getSSH(node.id);
    let remoteImage: 'ready' | 'missing' | 'unreachable' = 'unreachable';
    let remote: NodeRuntime | undefined;
    if (!creds) {
      // SSH credentials live in memory only, so every app restart lands here (FLX2, Q0409).
      remoteWhy = 'the app has no SSH connection to it (it is lost at every app restart)';
      // Once per node per app run: the poller lands here every minute until Reconnect (T4 log hygiene).
      if (!noCredsLogged.has(node.id)) {
        noCredsLogged.add(node.id);
        log.warn('no SSH credentials for the node host; chain commands run on this computer until Reconnect', { id: node.id, host: node.host });
      }
    } else if (hostDownNow(node.host)) {
      // Q0598: known down a moment ago; don't spend three SSH attempts on it again.
      noCredsLogged.delete(node.id);
      remoteWhy = `it did not answer (${hostDownNow(node.host)?.message.slice(0, 160)})`;
    } else {
      noCredsLogged.delete(node.id);
      try {
        remote = await openRuntime(node, creds);
        if (node.host) noteHostUp(node.host);
        remoteImage = (await remote.imageReady()) ? 'ready' : 'missing';
      } catch (err) {
        const message = (err as Error).message;
        remoteWhy = `it did not answer (${message.slice(0, 160)})`;
        ownServerFailed = true;
        log.warn('node host unreachable for chain commands; using this computer', { id: node.id, err: message });
        if (node.host && hostProbeMeansDown('remote', message)) noteHostDown(node.host, message);
      }
    }
    if (remote && chainCtlPlace({ target: 'remote', hasCreds: Boolean(creds), remoteImage }) === 'node-host') return remote;
    if (remote) {
      log.info('node host lacks its image; chain commands run on this computer', { id: node.id, imageTag: node.imageTag });
      await remote.close().catch((err: unknown) => log.warn('remote runtime close failed', { id: node.id, err: (err as Error).message }));
    }
  }
  // The node's own image when this machine has it; else the current source's image
  // (built here once) — see localCtlImageTag.
  try {
    const imageTag = await localCtlImageTag(node.imageTag);
    return await openRuntime({ id: node.id, target: 'local', runtimeId: undefined, host: undefined, imageTag });
  } catch (err) {
    // Fix A (0.3.1): this computer cannot run it (Docker off, missing, or no image). Any other
    // server the app holds SSH credentials for can sign instead: the node key is written into a
    // per-node ctl home there for the one call and removed after (runChainCtl).
    const helper = await openChainHelper(node, ownServerFailed);
    if (helper) return helper;
    // "Reconnect to its server" is no way out when that server is gone: name the two that are.
    if (node.serverGone || (remoteWhy && !serverFailed && node.removalStage && (await serverIsGone(node)))) {
      throw new Error(noChainHostMessage((err as Error).message));
    }
    if (remoteWhy) {
      // T4: every poll lands here until Reconnect; once per hour per node (NM-C9 soak 2026-11-12).
      if (!getSSH(node.id) && shouldLogRepeat(waitReconnectLogged.get(node.id), (err as Error).message, Date.now())) {
        waitReconnectLogged.set(node.id, { message: (err as Error).message, at: Date.now() });
        log.info('chain command waits for Reconnect; this computer could not run it', { id: node.id, err: (err as Error).message });
      }
      throw new Error(remoteFallbackError(node.host ?? 'its server', remoteWhy, (err as Error).message, !getSSH(node.id)));
    }
    throw new Error(noChainHostMessage((err as Error).message));
  }
}

// ─── Chain-call server (fix A) ───

/** SSH credentials of the server the user named for chain calls. Memory only, like all SSH creds. */
const chainHosts = new Map<string, SSHCredentials>();
/** Runtimes opened on a helper server (not the node's own host): their ctl home is removed after use. */
const helperRuntimes = new WeakSet<NodeRuntime>();

/**
 * Use `creds` as the chain-call server (null forgets it). The server is proven first (SSH,
 * Docker, prebuilt image); then every parked removal is nudged so it finishes right away.
 */
export async function useChainHost(creds: SSHCredentials | null): Promise<{ ok: boolean; error?: string; label: string | null }> {
  const owner = (await readStore()).wallet?.address;
  if (!owner) return { ok: false, error: 'No wallet yet', label: null };
  if (!creds) {
    chainHosts.delete(owner);
    log.info('chain-call server forgotten');
    return { ok: true, label: null };
  }
  const t = await testChainHost(creds);
  if ((await readStore()).wallet?.address !== owner) return { ok: false, error: 'The wallet was changed during the connection test.', label: null };
  if (!t.ok) return { ok: false, error: t.error, label: await chainHostLabel() };
  chainHosts.set(owner, creds);
  noteHostUp(creds.host);
  const label = await chainHostLabel();
  log.info('chain-call server set', { server: label });
  for (const n of await ownNodes()) {
    if (n.removalStage) void advanceRemoval(n.id, { force: true }).catch((err: unknown) => log.warn('resume removal after chain-call server set failed', { id: n.id, err: (err as Error).message }));
  }
  return { ok: true, label };
}

export async function chainHostLabel(): Promise<string | null> {
  const wallet = (await readStore()).wallet?.address;
  const creds = wallet ? chainHosts.get(wallet) : undefined;
  return creds ? `${creds.username}@${creds.host}:${creds.port}` : null;
}

/** Check a chain-call server answers, has Docker and holds (or can download) the prebuilt image. */
export async function testChainHost(creds: SSHCredentials): Promise<{ ok: boolean; error?: string }> {
  try {
    const rt = await openRuntime({ id: READ_CTL_HOME_ID, target: 'remote', host: creds.host, runtimeId: undefined, imageTag: PREBUILT_IMAGE_TAG }, creds);
    try {
      if (!(await rt.imageReady())) await rt.buildImage((l) => log.debug('chain host image', { line: l }));
      return { ok: true };
    } finally {
      await rt.close();
    }
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

/**
 * A ctl runtime for wallet-level chain calls (test channels): this computer's Docker, else a
 * helper server (fix A). The caller removes its home and closes it, as before.
 */
export async function openWalletCtl(id: string, imageTag?: string): Promise<NodeRuntime> {
  try {
    return await openRuntime({ id, target: 'local', runtimeId: undefined, host: undefined, imageTag: await localCtlImageTag(imageTag) });
  } catch (err) {
    const helper = await openChainHelper({ id, target: 'local' } as DeployedNode);
    if (helper) return helper;
    throw new Error(noChainHostMessage((err as Error).message));
  }
}

async function openChainHelper(node: DeployedNode, ownServerFailed = false): Promise<NodeRuntime | null> {
  const store = await readStore();
  const owner = store.nodes.some((item) => item.id === node.id)
    ? node.keySource?.wallet ?? await payoutAddress(node.id)
    : store.wallet?.address;
  const chainHostCreds = owner ? chainHosts.get(owner) : undefined;
  const connected = owner ? store.nodes.flatMap((item) => {
    const creds = sshKeyring.get(item.id);
    return creds && !(item.id === node.id && node.serverGone) && nodeBelongsTo(item, owner, store) ? [creds] : [];
  }) : [];
  const byKey = new Map<string, SSHCredentials>();
  const key = (c: { host: string; port: number; username: string }) => `${c.host}:${c.port}:${c.username}`;
  if (chainHostCreds) byKey.set(key(chainHostCreds), chainHostCreds);
  for (const c of connected) if (!byKey.has(key(c))) byKey.set(key(c), c);
  const order = chainHelperCandidates({
    nodeHost: node.target === 'remote' && ownServerFailed ? node.host : undefined,
    chainHost: chainHostCreds,
    connected,
  });
  for (const cand of order) {
    const creds = byKey.get(key(cand));
    // One that did not answer a moment ago is not asked again: 41 s for each dead server kept the reason off the card for minutes.
    if (!creds || hostDownNow(cand.host)) continue;
    try {
      // Prebuilt image only: a helper never builds from source (that uploads the whole tree).
      const rt = await openRuntime({ id: node.id, target: 'remote', host: creds.host, runtimeId: undefined, imageTag: PREBUILT_IMAGE_TAG }, creds);
      try {
        if (!(await rt.imageReady())) await rt.buildImage((l) => log.debug('chain helper image', { line: l }));
      } catch (err) {
        await rt.close().catch((e: unknown) => log.warn('helper runtime close failed', { err: (e as Error).message }));
        throw err;
      }
      // The same server can hide behind another name (a DNS name vs the node's IP). If this node's
      // home already exists there it IS the node's home: sign there, but never remove it after.
      const preexisting = (await rt.listHomes()).includes(node.id);
      if (!preexisting) helperRuntimes.add(rt);
      log.info('chain commands run on another server (this computer cannot)', { id: node.id, server: cand.host, source: cand.source, nodeHomeThere: preexisting });
      return rt;
    } catch (err) {
      const message = (err as Error).message;
      if (hostProbeMeansDown('remote', message)) noteHostDown(cand.host, message);
      log.warn('chain helper server unusable', { id: node.id, server: cand.host, err: message });
    }
  }
  return null;
}

/**
 * One chain call per node at a time: they share the node's ctl home and its key file (Q0410).
 * A callback must never call withChainCtl for the same node (it would wait on itself).
 */
const chainCtlQueue = keyedSerial();
// T7: one config change (price, protocol, HNS, restart) per node at a time; the second is refused.
const configChange = keyedExclusive();
/** Nodes whose change is done on the server and only waits for the chain: start, stop and remove need not wait for that. */
const waitingOnChain = new Set<string>();
export const configChangeRunning = (id: string): string | undefined => configChange.current(id);

/**
 * A runtime for a node's chain operations (openChainCtl). The dvpnctl home is
 * (re)written with the node key and current RPC before use.
 */
function withChainCtl<T>(node: DeployedNode, fn: (rt: NodeRuntime) => Promise<T>): Promise<T> {
  return chainCtlQueue(node.id, () => runChainCtl(node, fn));
}

async function runChainCtl<T>(node: DeployedNode, fn: (rt: NodeRuntime) => Promise<T>): Promise<T> {
  const rt = await openChainCtl(node);
  let started = false;
  try {
    return await useChainCtl(node, rt, (ready) => {
      started = true;
      return fn(ready);
    });
  } catch (err) {
    // The server answers but cannot even take the files (full or read-only disk). Nothing was sent
    // yet, so the same call is safe somewhere else; before, a removal waited on such a server for good.
    if (started || rt.kind !== 'remote' || helperRuntimes.has(rt)) throw err;
    const message = (err as Error).message;
    log.warn('node host cannot run chain commands; using another place', { id: node.id, err: message });
    return useChainCtl(node, await openChainCtl(node, message), fn);
  }
}

async function useChainCtl<T>(node: DeployedNode, rt: NodeRuntime, fn: (rt: NodeRuntime) => Promise<T>): Promise<T> {
  try {
    await rt.prepare();
    const kp = await nodeKeypair(node.id);
    await rt.writeFile('ctl/keys/owner.json', keypairToJson(kp), 0o600);
    await rt.writeFile('ctl/config.toml', ctlConfigToml(await pickRPC({ forRemoteHost: rt.kind === 'remote' }), undefined, (await getSettings()).priorityFeeMicroLamports), 0o600);
    return await fn(rt);
  } finally {
    // dvpnctl may have sent a transaction: what is remembered of this node's accounts is out of date.
    forgetAccounts(nodeAccounts(node));
    // The plaintext key copy exists only for the duration of the call. For a
    // local node the daemon has its own copy under node/keys/.
    const helper = helperRuntimes.has(rt);
    await rt.removeFile('ctl/keys/owner.json').then(async () => {
      if (helper) await clearNodeError(node.id, 'Key cleanup on helper server');
    }, async (err: unknown) => {
      log.warn('ctl key cleanup failed', { id: node.id, err: (err as Error).message });
      // A node key left on someone else's server must be visible, not only logged (fix F).
      if (helper) await noteNodeError(node.id, 'Key cleanup on helper server', `${(err as Error).message}. Delete ctl/keys/owner.json under the node's folder on that server.`);
    });
    // On a helper server the whole per-node home was made for this call: leave nothing behind.
    if (helper) {
      await rt.removeHome().catch((err: unknown) => log.warn('helper ctl home cleanup failed', { id: node.id, err: (err as Error).message }));
    }
    await rt.close();
  }
}

// ─── Deploy ↔ removal coordination ───
// deploy.ts marks a node while its job runs; removal / reaping must not touch
// the key underneath an in-flight open_node.
const deploying = new Set<string>();
const verifiedDeployments = new Map<string, DeploymentVerification>();
export function markDeploying(nodeId: string, on: boolean): void {
  if (on) deploying.add(nodeId);
  else deploying.delete(nodeId);
}
export function isDeploying(nodeId: string): boolean {
  return deploying.has(nodeId);
}

export function finishDeployment(nodeId: string, verification: DeploymentVerification, host?: string): void {
  if (host) noteHostUp(host);
  verifiedDeployments.set(nodeId, verification);
  markDeploying(nodeId, false);
  setTimeout(() => {
    if (verifiedDeployments.get(nodeId) === verification) verifiedDeployments.delete(nodeId);
  }, DEPLOY_VERIFICATION_MS).unref?.();
}

/** Lamports below which a node key cannot pay for its next signed instruction. */
const NODE_GAS_FLOOR_LAMPORTS = 2_000_000; // 0.002 SOL
const NODE_GAS_TOPUP_SOL = 0.005;
/**
 * close_node creates the 153-byte unbonding account with the node key as payer before the node account's rent comes
 * back, so the key must hold that rent on top of the fees: (153 + 128) × 6,960 lamports.
 */
export const UNBONDING_RENT_LAMPORTS = 1_955_760;
/** What the key needs before close_node: before, 0.002 SOL passed the floor and left ~44,000 lamports for fees. */
export const CLOSE_GAS_FLOOR_LAMPORTS = NODE_GAS_FLOOR_LAMPORTS + UNBONDING_RENT_LAMPORTS;
/** What the key needs before a sweep that has to create the wallet's tDVPN account (a wallet that closed its own). */
export const SWEEP_NEW_ACCOUNT_GAS_FLOOR_LAMPORTS = NODE_GAS_FLOOR_LAMPORTS + ATA_RENT_LAMPORTS;

async function nodeFundingWallet(nodeId: string): Promise<Keypair> {
  const payer = await payoutAddress(nodeId);
  if (!payer) throw new Error('The wallet that funded this node could not be confirmed.');
  return appKeypair(payer);
}

/** Solana's own words for an empty wallet ("Transaction simulation failed…") do not say what to do about it. */
function feeError(err: unknown, payer: Keypair): Error {
  if (classifyErr((err as Error).message) !== 'insufficient-funds') return err as Error;
  return new Error(`Your wallet has too little SOL for the network fees. Send some devnet SOL to ${payer.publicKey.toBase58()} and the removal goes on.`);
}

/**
 * Every node-signed instruction (delist, close, withdraw, sweep) pays its fee
 * from the SOL seeded at deploy. Top it up from the app wallet when it runs low
 * so a removal can never stall on an empty key; the final sweep returns it.
 */
/** One top-up at a time per node key: calls side by side (relist, removal, CLI and window) each read "low" and each paid. */
const gasTurns = new Map<string, Promise<void>>();

export function ensureNodeKeyGas(node: DeployedNode, floorLamports = NODE_GAS_FLOOR_LAMPORTS): Promise<void> {
  const key = node.operatorAddress;
  const before = gasTurns.get(key) ?? Promise.resolve();
  // The one after reads the balance again, from a server that has the top-up (sendTx notes its slot).
  const mine = before.then(() => topUpNodeKey(node, floorLamports), () => topUpNodeKey(node, floorLamports));
  gasTurns.set(key, mine);
  void mine.then(
    () => { if (gasTurns.get(key) === mine) gasTurns.delete(key); },
    (err: unknown) => {
      if (gasTurns.get(key) === mine) gasTurns.delete(key);
      log.debug('node key top-up failed; the caller reports it', { id: node.id, err: (err as Error).message });
    },
  );
  return mine;
}

async function topUpNodeKey(node: DeployedNode, floorLamports: number): Promise<void> {
  const bal = await fetchBalances(node.operatorAddress);
  if (bal.lamports >= floorLamports) return;
  const app = await nodeFundingWallet(node.id);
  const r = await sendFrom(app, node.operatorAddress, 0, NODE_GAS_TOPUP_SOL, `gas top-up ${node.moniker}`.slice(0, 60), {
    title: `Fee top-up for ${node.moniker}`,
    subtitle: `${NODE_GAS_TOPUP_SOL} SOL to the node key (returned at removal)`,
    amountDVPN: 0,
    relatedNodeId: node.id,
  }).catch((err: unknown) => {
    throw feeError(err, app);
  });
  log.info('node key topped up for fees', { id: node.id, lamportsBefore: bal.lamports, sig: r.txHash });
}

/**
 * Closing a node and withdrawing its bond need the key's tDVPN account, and a sweep closes that
 * account. Create it again when it is gone; the final sweep returns its rent.
 */
async function ensureNodeTokenAccount(node: DeployedNode): Promise<void> {
  if ((await fetchBalances(node.operatorAddress)).hasTokenAccount) return;
  const app = await nodeFundingWallet(node.id);
  const owner = new PublicKey(node.operatorAddress);
  const r = await sendTx(
    [createAssociatedTokenAccountIdempotentInstruction(app.publicKey, tokenAccount(owner), owner, new PublicKey(MINT), TOKEN_2022_PROGRAM_ID)],
    app,
    [],
    'node token account',
  ).catch((err: unknown) => {
    throw feeError(err, app);
  });
  log.info('token account of the node key created again', { id: node.id, sig: r.signature });
  // The rent it took, read from the account itself. It is created already: a history line that cannot be written must not stop the removal.
  await readAccount(tokenAccount(owner).toBase58())
    .then(({ info }) =>
      addEvent({
        kind: 'withdraw-sent',
        title: `Fee top-up for ${node.moniker}`,
        subtitle: `${lamportsToSol(info?.lamports ?? 0)} SOL to the node key (returned at removal)`,
        amountDVPN: 0,
        relatedNodeId: node.id,
        txHash: r.signature,
      }),
    )
    .catch((err: unknown) => log.warn('rent of the token account not entered in the history', { id: node.id, sig: r.signature, err: (err as Error).message }));
}

/**
 * A transaction dvpnctl sent (close_node, withdraw_node_bond) changed these accounts. Reads after it must not come from
 * a server that has not seen it yet: the sweep after withdraw_node_bond read the key without its bond on a lagging
 * server and sent a transfer that failed (audit 17). Its slot is asked for once; without it the cached reads are only dropped.
 */
export async function noteSentElsewhere(signature: string | undefined, accounts: readonly string[]): Promise<void> {
  let slot = 0;
  // No signature to ask about (dvpnctl always returns one; stand-ins in tests may not): the accounts are still noted.
  if (!signature) {
    noteLanded(accounts, slot);
    return;
  }
  try {
    const st = await withRetry(async () => {
      const conn = await connection();
      return withRpcTimeout(() => conn.getSignatureStatus(signature), RPC_QUERY_TIMEOUT_MS, 'sigStatus');
    }, 'sigStatus', 3);
    if (st.value && !st.value.err) slot = st.value.slot ?? st.context.slot;
  } catch (err) {
    log.debug('slot of a transaction sent by dvpnctl not read', { signature, err: (err as Error).message });
  }
  noteLanded(accounts, slot);
}

/** The accounts a node's page shows: the node, its key and the key's token account. */
function nodeAccounts(node: Pick<DeployedNode, 'nodePda' | 'operatorAddress'>): string[] {
  return [...(node.nodePda ? [node.nodePda] : []), node.operatorAddress, tokenAccount(node.operatorAddress).toBase58()];
}

/** True when the key holds nothing worth sweeping (rent dust aside). */
async function keyIsEmpty(address: string): Promise<boolean> {
  const bal = await fetchBalances(address);
  return bal.dvpnBase === 0n && !bal.hasTokenAccount && bal.lamports <= 10_000;
}

/** Host runtime (container + files) for a node. */
async function withHost<T>(node: DeployedNode, fn: (rt: NodeRuntime) => Promise<T>, signal?: AbortSignal, opts: { reuse?: boolean } = {}): Promise<T> {
  const rt = await openRuntime(node, getSSH(node.id), signal, opts);
  try {
    signal?.throwIfAborted();
    return await fn(rt);
  } finally {
    await rt.close();
  }
}

/**
 * Does the node account exist on chain? A plain RPC read: no Docker, no image, so it
 * answers for a remote node too. 'unknown' only when no RPC answered.
 */
export async function nodeAccountState(nodePdaAddr: string): Promise<'exists' | 'missing' | 'unknown'> {
  try {
    return (await readAccount(nodePdaAddr)).info ? 'exists' : 'missing';
  } catch (err) {
    log.warn('node account read failed', { nodePda: nodePdaAddr, err: (err as Error).message });
    return 'unknown';
  }
}

/** Read the node's on-chain account (null when closed / not opened). */
export async function chainNode(node: DeployedNode): Promise<ChainNode | null> {
  if (!node.nodePda) return null;
  return withChainCtl(node, (rt) => showNode(rt, node.nodePda!));
}

// ─── Nodes this app did not deploy (Q0169 / NM11) ───

/** Runtime id for chain reads that belong to no node record. */
const READ_CTL_ID = READ_CTL_HOME_ID;

/**
 * A dvpnctl for reads of any account: this computer's Docker, else a connected server (fix A; a
 * Windows-containers-only Docker refused nodes.leases of a watched node, lane 15 Windows, 2026-12-21).
 * It signs nothing, so it holds a throwaway key, never the app wallet or a node key.
 */
async function withReadCtl<T>(fn: (rt: NodeRuntime) => Promise<T>): Promise<T> {
  const rt = await openWalletCtl(READ_CTL_ID);
  try {
    await rt.prepare();
    await rt.writeFile('ctl/keys/owner.json', keypairToJson(Keypair.generate()), 0o600);
    await rt.writeFile('ctl/config.toml', ctlConfigToml(await pickRPC({ forRemoteHost: rt.kind === 'remote' })), 0o600);
    return await fn(rt);
  } finally {
    await rt.removeFile('ctl/keys/owner.json').catch((err: unknown) => log.warn('read ctl key cleanup failed', { err: (err as Error).message }));
    await rt.close();
  }
}

/**
 * NM032 "Find my nodes": scan the wallet's funding history (recovery.ts) and match each key with its
 * node account (address, listing, advertised host). RPC only, so Docker can be off. If the accounts
 * cannot be read the scan still runs, without those details.
 */
export async function discoverNodes(opts: { wallet?: string; fromStart?: boolean } = {}, expected?: WalletState): Promise<DiscoverResult> {
  const session = (await readStore()).wallet;
  if (expected && session !== expected) throw new Error('The wallet was changed during the search.');
  if (!session?.address && opts.wallet === undefined) throw new Error('Set up or import the app wallet first: nodes are found from the wallet that funded them.');
  const byOwner = await readAllNodeAccounts().then(
    ({ nodes }) => new Map(nodes.map((n) => [n.owner, n])),
    (err: unknown) => {
      log.warn('find my nodes: node accounts could not be read', { err: (err as Error).message });
      return undefined;
    },
  );
  const fromPayments = discoverFromWallet(byOwner && (async (operator) => {
    const n = byOwner.get(operator);
    if (!n) return null;
    let host: string | undefined;
    try {
      host = n.uri ? new URL(n.uri.includes('://') ? n.uri : `https://${n.uri}`).hostname : undefined;
    } catch (err) {
      log.debug('find my nodes: node uri not a URL', { uri: n.uri, err: (err as Error).message });
    }
    return { nodePda: n.address, nodeIdHex: n.nodeIdHex, status: n.status, host, country: n.country };
  }), opts, opts.wallet === undefined ? session ?? undefined : undefined);
  if (opts.wallet !== undefined || !session?.address || session.secretKind === 'keyfile') return fromPayments;

  // Two ways to the same nodes: the payments first (they name nodes), then the keys of the phrase.
  // One of them failing never hides what the other found, and is always reported.
  const problems: string[] = [];
  const paid = await fromPayments.catch((err: unknown) => {
    problems.push((err as Error).message);
    return undefined;
  });
  const keys = await recoverNodesFromPhrase(session).catch((err: unknown) => {
    problems.push((err as Error).message);
    return undefined;
  });
  const found = await discoveredNodes();
  if ((await readStore()).wallet !== session) throw new Error('The wallet was changed during the search.');
  if (!paid && !keys) throw new Error(`The search did not finish, so nodes may be missing. Try again. Details: ${problems[0]}`);
  if (problems.length) log.warn('find my nodes: one of the two searches failed', { problems });
  if (keys?.recovered.length || keys?.finishing.length) {
    broadcast(IPC.NODES_CHANGED, null);
    const names = [...keys.recovered, ...keys.finishing];
    await addEvent({
      kind: 'nodes-recovered',
      wallet: session.address,
      title: `Recovered ${names.length} node${names.length === 1 ? '' : 's'} with your wallet phrase`,
      subtitle: names.join(', ').slice(0, 200),
    });
  }
  return {
    found,
    fundedOnly: paid?.fundedOnly ?? 0,
    alreadyManaged: paid?.alreadyManaged ?? 0,
    scannedTxs: paid?.scannedTxs ?? 0,
    recovered: keys?.recovered ?? [],
    finishing: keys?.finishing ?? [],
    ...(problems.length ? { incomplete: problems[0] } : {}),
  };
}

// ─── Whole network (homepage globe) ───

/** A forced refresh inside this window still returns the cached read (one container per read). */
const NETWORK_MIN_GAP_MS = 30_000;
let networkCache: NetworkSnapshot | undefined;
let networkInFlight: Promise<NetworkSnapshot> | undefined;

/**
 * Every node account of the program, for the homepage globe: one RPC call, no Docker. The caller
 * shows the user's own nodes alone when it throws.
 */
export async function networkNodes(opts: { force?: boolean } = {}): Promise<NetworkSnapshot> {
  const age = networkCache ? Date.now() - networkCache.fetchedAt : Infinity;
  if (networkCache && age < (opts.force ? NETWORK_MIN_GAP_MS : everyMs('network'))) return networkCache;
  networkInFlight ??= (async () => {
    const [{ nodes: rows, unreadable }, params] = await Promise.all([readNetworkNodeAccounts(), readProgramParams()]);
    // A dead node keeps its 'listed' flag on chain; clients drop it once the listing is older than this.
    const now = Date.now() / 1000;
    const nodes: NetworkNode[] = rows.map((n) => ({
      address: n.address, owner: n.owner, country: n.country.trim().toUpperCase(), listed: n.status === 1 && n.listedAt + params.nodeListingTtlSeconds > now, protocols: n.protocols,
    }));
    networkCache = { nodes, fetchedAt: Date.now() };
    log.info('network nodes read', { total: nodes.length, listed: nodes.filter((n) => n.listed).length, unreadable });
    return networkCache;
  })().finally(() => {
    networkInFlight = undefined;
  });
  return networkInFlight;
}

/** The window's share of the snapshot (the CLI answers the full one). */
export async function networkView(opts: { force?: boolean } = {}): Promise<NetworkView> {
  return networkViewOf(await networkNodes(opts), await ownNodes());
}

/** On-chain account of a node named by this app's id or by its chain address. */
export async function chainNodeByRef(ref: string): Promise<ChainNode | null> {
  const r = resolveNodeRef(ref, await ownNodes());
  if (r.kind === 'managed') return chainNode(r.node);
  return (await readNodeAccount(r.address)).node;
}

/** Leases on a node named by this app's id or by its chain address. */
export async function nodeLeasesByRef(ref: string): Promise<NodePlanLink[]> {
  const r = resolveNodeRef(ref, await ownNodes());
  if (r.kind === 'managed') return nodeLeases(r.node.id);
  return (await withReadCtl((rt) => searchLeases(rt, r.address))).map(leaseLink);
}

export interface WatchedNode {
  address: string;
  label?: string;
  addedAt: string;
  /** The account now; null when it is closed or the read failed (see error). */
  chain: ChainNode | null;
  error?: string;
}

/**
 * Follow a node this app did not deploy, read-only. The address must hold a
 * node account now, so a typo is refused instead of watched forever.
 */
export async function watchNode(address: string, label?: string): Promise<WatchedNode> {
  if (!isChainAddress(address)) throw new Error('Invalid node address: expected an on-chain node address (base58)');
  const store = await readStore();
  const connected = store.wallet;
  const wallet = connected?.address;
  if (!wallet) throw new Error('No wallet yet');
  if ((await ownNodes()).some((n) => n.nodePda === address)) throw new Error('This node is already managed by the app; it is in nodes.list.');
  const { node: chain } = await readNodeAccount(address);
  if (!chain) throw new Error(`No node account at ${address} on this network.`);
  const latest = await readStore();
  if (latest.wallet !== connected) throw new Error('The wallet was changed during the lookup.');
  const watched = latest.watchedNodes ?? [];
  const existing = watched.find((w) => w.address === address && w.wallet === wallet);
  const entry = existing ?? { address, wallet, label: label?.slice(0, 64), addedAt: new Date().toISOString() };
  if (!existing) await writeStore({ ...latest, watchedNodes: [...watched, entry] });
  return { ...entry, chain };
}

export async function unwatchNode(address: string): Promise<{ removed: boolean }> {
  const store = await readStore();
  const wallet = store.wallet?.address;
  if (!wallet) return { removed: false };
  const watched = store.watchedNodes ?? [];
  const next = watched.filter((w) => w.address !== address || w.wallet !== wallet);
  if (next.length !== watched.length) await writeStore({ ...store, watchedNodes: next });
  return { removed: next.length !== watched.length };
}

/** Watched nodes with their current chain state. */
export async function watchedNodes(): Promise<WatchedNode[]> {
  const store = await readStore();
  const wallet = store.wallet?.address;
  if (!wallet) return [];
  const watched = (store.watchedNodes ?? []).filter((w) => w.wallet === wallet);
  const result = await Promise.all(watched.map(async (w) => {
    try {
      return { ...w, chain: (await readNodeAccount(w.address, { maxAgeMs: viewAgeMs('nodes') })).node };
    } catch (err) {
      log.warn('reading watched node failed', { address: w.address, err: (err as Error).message });
      return { ...w, chain: null, error: (err as Error).message };
    }
  }));
  return (await readStore()).wallet?.address === wallet ? result : [];
}

/**
 * Program parameters, cached for 10 minutes: they change only by governance,
 * and every read is a container run. `rt` must already have a dvpnctl config.
 */
let paramsCache: { at: number; value: ProgramParams } | null = null;
const PARAMS_TTL_MS = 10 * 60_000;
let paramsInFlight: Promise<ProgramParams> | null = null;
async function cachedParams(rt: NodeRuntime): Promise<ProgramParams> {
  if (paramsCache && Date.now() - paramsCache.at < PARAMS_TTL_MS) return paramsCache.value;
  if (!paramsInFlight) {
    paramsInFlight = programParams(rt)
      .then((value) => {
        paramsCache = { at: Date.now(), value };
        return value;
      })
      .finally(() => {
        paramsInFlight = null;
      });
  }
  return paramsInFlight;
}

// ─── Container lifecycle ───

export function nodePorts(node: DeployedNode): number[] {
  const b = blockPorts(node.port, nodeBlockSize(node));
  return [b.api, ...b.service];
}

/**
 * The ports to close at `node`'s removal. A ufw rule covers the whole block as one range, so
 * when another node on this host still holds any of these ports the rule stays: [] is returned.
 */
export async function portsToClose(node: DeployedNode, ports: number[]): Promise<number[]> {
  const held = portsHeldByOthers(node, await listNodes(), nodePorts);
  const shared = ports.filter((p) => held.has(p));
  if (!shared.length) return ports;
  log.info('firewall rule kept: another node on this host uses these ports', { node: node.id, ports: shared });
  return [];
}

/**
 * Starts the container, marked as starting beforehand: when the connection goes with the command, the node may
 * run or not, and "Stopped" would stay on screen for good. The next status rounds then find out.
 */
async function startOnHost<T>(node: DeployedNode, rt: NodeRuntime, start: () => Promise<T>): Promise<T> {
  const { id, status } = node;
  startedAt.set(id, steadyNow());
  await updateNode(id, { status: 'loading' });
  try {
    return await start();
  } catch (err) {
    const running = await rt.isRunning(true).catch((readErr: unknown) => {
      log.debug('not known whether the node started', { id, err: (readErr as Error).message });
      return undefined;
    });
    if (running === false) await updateNode(id, { status });
    throw err;
  }
}

export async function startNode(id: string): Promise<void> {
  // Never in the middle of a change that rewrites the config and recreates the container.
  return waitingOnChain.has(id) ? startNodeNow(id) : configChange.run(id, 'A start', () => startNodeNow(id));
}

async function startNodeNow(id: string): Promise<void> {
  const node = await mustGet(id);
  if (node.removalStage) throw new Error('This node is being removed; it cannot be started.');
  await withHost(node, async (rt) => {
    const rpc = await followRpc(node, rt);
    if (rpc !== node.rpcId) await updateNode(node.id, { rpcId: rpc });
    const runtimeId = await startOnHost(node, rt, () => rt.startContainer(nodePorts(node)));
    const now = new Date().toISOString();
    startedAt.set(id, steadyNow());
    await updateNode(id, { runtimeId, startedAt: now, status: 'loading' });
  });
  await addEvent({ kind: 'node-started', title: `Node ${node.moniker} started`, subtitle: node.region ?? '', relatedNodeId: id });
}

/** `anyway`: the app is closing, so a change still running cannot finish either. */
export async function stopNode(id: string, opts: { anyway?: boolean } = {}): Promise<void> {
  return opts.anyway || waitingOnChain.has(id) ? stopNodeNow(id) : configChange.run(id, 'A stop', () => stopNodeNow(id));
}

async function stopNodeNow(id: string): Promise<void> {
  const node = await mustGet(id);
  if (node.removalStage) throw new Error('This node is being removed; the removal stops it.');
  await withHost(node, (rt) => rt.stopContainer()); // throws unless stopped or already gone
  await transition(id, 'offline');
  await addEvent({
    kind: 'node-stopped',
    title: `Node ${node.moniker} stopped`,
    subtitle: 'Still listed until its 24 h listing expires — remove it to delist now',
    relatedNodeId: id,
  });
}

export async function restartNode(id: string): Promise<void> {
  return configChange.run(id, 'A restart', () => restartNodeNow(id));
}

async function restartNodeNow(id: string): Promise<void> {
  const node = await mustGet(id);
  if (node.removalStage) throw new Error('This node is being removed; it cannot be restarted.');
  // Restart is how a node on an older image gets the current one (config unchanged).
  if (nodeImageOutdated(node)) {
    await patchAndRestart(node, (t) => t, { recreate: true });
    await addEvent({ kind: 'node-restarted', title: `Node ${node.moniker} restarted on node image ${PREBUILT_IMAGE_TAG.replace(/^.*prebuilt-/, '')}`, subtitle: 'Updated to the current node image', relatedNodeId: id });
    return;
  }
  const runtimeId = await withHost(node, async (rt) => {
    const id = await followRpc(node, rt);
    if (id !== node.rpcId) await updateNode(node.id, { rpcId: id });
    if (await rt.isRunning()) {
      await startOnHost(node, rt, () => rt.restartContainer());
      return node.runtimeId;
    }
    return startOnHost(node, rt, () => rt.startContainer(nodePorts(node))); // a new container: its id must be persisted
  });
  startedAt.set(id, steadyNow());
  await updateNode(id, { runtimeId, startedAt: new Date().toISOString(), status: 'loading' });
  await addEvent({ kind: 'node-restarted', title: `Node ${node.moniker} restarted`, subtitle: node.region ?? '', relatedNodeId: id });
}

export async function recentLogs(id: string): Promise<string[]> {
  const node = await mustGet(id);
  return withHost(node, (rt) => rt.logs(200));
}

// ─── Config-driven changes (prices, protocol): edit config, restart, chain follows ───

/**
 * A node on an older prebuilt image. Restart and every config change move it to the current one:
 * 0.3.9 fixes vouchers that stayed unredeemed when the RPC rate limits the node, HNS or not.
 */
export function nodeImageOutdated(node: Pick<DeployedNode, 'imageTag'>): boolean {
  return isOlderPrebuiltTag(node.imageTag, PREBUILT_IMAGE_TAG);
}

/**
 * NM-C9-4: an HNS node on an older prebuilt image (the 0.3.x images differ only in the HNS layer:
 * 0.3.7 fixes HNS names over Hysteria2, 0.3.6 the sync status and hnsd memory). Without this a
 * protocol switch or restart kept e.g. prebuilt-0.3.5, and HNS names failed over Hysteria2.
 */
export function hnsImageOutdated(node: Pick<DeployedNode, 'handshakeDns' | 'imageTag'>): boolean {
  return !!node.handshakeDns && nodeImageOutdated(node);
}

/**
 * The node uses the RPC server and priority fee it was given until it restarts. Writes those of Settings into its config;
 * when none answers now the config stays as it is, and the node still restarts.
 */
async function followRpc(node: DeployedNode, rt: NodeRuntime): Promise<string | undefined> {
  try {
    const { topConfig } = homePathsFor(await cliLayoutOf(rt));
    const toml = await rt.readFile(topConfig);
    const now = String(getKey(toml, 'rpc', 'url') ?? '');
    const { rpcUrls, priorityFeeMicroLamports } = await getSettings();
    const url = now && now === rpcUrls[0] && !rpcIsThisComputer(now) ? now : await pickRPC({ forRemoteHost: rt.kind === 'remote' });
    const next = patchTopConfig(toml, url, ctlPriorityFee(priorityFeeMicroLamports));
    if (next !== toml) {
      await rt.writeFile(topConfig, next, 0o600);
      log.info('node takes the RPC server and priority fee of Settings', { id: node.id, host: rpcHostOf(url) });
    }
    return rpcId(url);
  } catch (err) {
    log.warn('node keeps its RPC server', { id: node.id, err: (err as Error).message });
    return node.rpcId;
  }
}

/** How many nodes still use an RPC address that is no longer in Settings. */
export async function nodesOnOldRpc(): Promise<{ nodes: number }> {
  const known = new Set((await getSettings()).rpcUrls.map(rpcId));
  const nodes = (await ownNodes()).filter((n) => n.registeredOnChain && !n.removalStage);
  await Promise.all(nodes.filter((n) => !n.rpcId && n.target === 'local').map(async (n) => {
    // Deployed before this was kept: its config on this computer says it.
    try {
      const url = await withHost(n, async (rt) => getKey(await rt.readFile(homePathsFor(await cliLayoutOf(rt)).topConfig), 'rpc', 'url'));
      if (url) await updateNode(n.id, { rpcId: (n.rpcId = rpcId(String(url))) });
    } catch (err) {
      log.debug('node config not read for its RPC address', { id: n.id, err: (err as Error).message });
    }
  }));
  return { nodes: nodes.filter((n) => n.rpcId && !known.has(n.rpcId)).length };
}

/** Nodes whose running change is the only one not seen through: when it works, nothing is open any more. */
const onlyChange = new Set<string>();
const seenThrough = (id: string): Partial<DeployedNode> => (onlyChange.delete(id) ? { changePending: undefined } : {});

/** `files`: more files of the node folder that must change together with the config. */
/**
 * The node's config as it is on the server, or the copy kept at the last write when that one is empty or damaged.
 * A full disk once left it empty: every later change patched the empty file and the node never started again,
 * while the message blamed the chain (live, round 3, W4).
 */
async function usableConfig(node: DeployedNode, rt: NodeRuntime, rel: string): Promise<string> {
  const now = await rt.readFile(rel);
  if (configUsable(now)) return now;
  const kept = await rt.readFile(`${rel}.snm-old`).catch((err: unknown) => {
    log.debug('no earlier node config kept', { id: node.id, err: (err as Error).message });
    return '';
  });
  if (configUsable(kept)) {
    log.warn('node config on the server was damaged; the copy kept at the last change is used', { id: node.id, bytes: now.length });
    return kept;
  }
  throw new Error(`The node's settings file on ${node.host ?? 'this computer'} is empty or damaged, and no earlier copy is kept. Remove the node and deploy it again: its bond comes back.`);
}

async function patchAndRestart(
  node: DeployedNode,
  mutate: (toml: string) => string,
  opts: { recreate?: boolean; files?: (rt: NodeRuntime) => Promise<Record<string, string>> } = {},
): Promise<void> {
  if (node.removalStage) throw new Error('This node is being removed; its configuration can no longer change.');
  // Any config change (protocol, prices) of a node on an older image moves it to the current one.
  if (nodeImageOutdated(node)) opts = { ...opts, recreate: true };
  const { runtimeId, imageTag } = await withHost(node, async (rt) => {
    let imageTag = node.imageTag;
    // Recreate (HNS toggle): an older prebuilt image moves to the current one (same daemon
    // binaries, plus the 0.3.1 DNS routing layer), and the container gets today's run options
    // (log cap). `docker restart` would keep both as they were.
    if (opts.recreate && isOlderPrebuiltTag(node.imageTag, PREBUILT_IMAGE_TAG)) {
      rt.imageTag = PREBUILT_IMAGE_TAG;
      if (!(await rt.imageReady())) await rt.buildImage((line) => log.debug('node image', { id: node.id, line }));
      imageTag = PREBUILT_IMAGE_TAG;
      log.info('node image updated for a config change', { id: node.id, from: node.imageTag, to: imageTag });
    }
    const { nodeConfig, serviceConfig } = homePathsFor(await cliLayoutOf(rt));
    const before = await usableConfig(node, rt, nodeConfig);
    const after = mutate(before);
    const files: Record<string, string> = { ...(await opts.files?.(rt)), [nodeConfig]: after };
    // Only a node on this computer can be behind the relay, or have left it.
    const relayed = node.target === 'local' && !!node.remoteUrl && (await readRelay())?.publicIp === node.remoteUrl;
    for (const t of node.target === 'local' ? FITTED : []) {
      const rel = serviceConfig(t);
      const now = files[rel] ?? (await rt.readFile(rel));
      const fit = fitTunnel(t, now, relayed);
      if (fit !== now) files[rel] = fit;
    }
    // On record before the server is touched: whatever is cut from here on, the next status round settles it.
    if (after !== before && !node.changePending) onlyChange.add(node.id);
    else onlyChange.delete(node.id);
    if (after !== before) await updateNode(node.id, { changePending: true });
    await rt.writeFiles(files);
    try {
      const rpc = await followRpc(node, rt); // after the change: both can be in one file
      if (rpc !== node.rpcId) await updateNode(node.id, { rpcId: rpc });
      if (!opts.recreate && (await rt.isRunning())) {
        await startOnHost(node, rt, () => rt.restartContainer());
        return { runtimeId: node.runtimeId, imageTag };
      }
      const runtimeId = await startOnHost(node, rt, () => rt.startContainer(nodePorts(node)));
      // The node left its old image: it stayed on the server for good, one full image an update (DB11).
      if (node.imageTag && imageTag !== node.imageTag) {
        await rt.removeImage?.(node.imageTag).catch((err: unknown) => log.info('superseded node image not removed', { id: node.id, tag: node.imageTag, err: (err as Error).message }));
      }
      return { runtimeId, imageTag };
    } catch (err) {
      if (after === before) throw err;
      throw new Error(`${(err as Error).message.replace(/\.?$/, '.')} The new settings are already saved on the server. The node uses them from its next start.`);
    }
  });
  startedAt.set(node.id, steadyNow());
  await updateNode(node.id, { runtimeId, imageTag, startedAt: new Date().toISOString(), status: 'loading' });
}

/**
 * After a config change the daemon restarts and re-syncs the node on chain (re-list, prices,
 * protocol) one transaction at a time. On a small server (2 vCPU arm64, e2e 11-10) that took over
 * 180 s although it landed, so the app reported a failed change that had succeeded.
 */
const CHAIN_SYNC_WAIT_MS = 360_000;

/** False when the account clearly does not show `pred` yet. True also when it cannot be told: dvpnctl answers then. */
export async function mayBeThere(address: string | undefined, pred: (c: ChainNode) => boolean): Promise<boolean> {
  if (!address) return true;
  try {
    const { node } = await readNodeAccount(address);
    return node !== null && pred(node);
  } catch (err) {
    log.debug('node account not read while waiting', { address, err: (err as Error).message });
    return true;
  }
}

/** Wait until the chain shows `pred` for this node (the daemon's start-up sync landed). */
async function waitForChain(node: DeployedNode, pred: (c: ChainNode) => boolean, what: string, timeoutMs = CHAIN_SYNC_WAIT_MS): Promise<ChainNode> {
  waitingOnChain.add(node.id);
  try {
    return await untilOnChain(node, pred, what, timeoutMs);
  } finally {
    waitingOnChain.delete(node.id);
  }
}

async function untilOnChain(node: DeployedNode, pred: (c: ChainNode) => boolean, what: string, timeoutMs: number): Promise<ChainNode> {
  const deadline = Date.now() + timeoutMs;
  let last: ChainNode | null = null;
  let readError: string | undefined;
  while (Date.now() < deadline) {
    const now = await getNode(node.id);
    if (!now || now.removalStage) throw new Error('This node is being removed; its configuration can no longer change.');
    if (now.status === 'offline') throw new Error(`The node was stopped before ${what} reached the chain. The new settings are already saved on the server. The node uses them from its next start.`);
    // Looked at over plain RPC, then read once through dvpnctl: that one decides.
    if (!(await mayBeThere(node.nodePda, pred))) {
      await new Promise((r) => setTimeout(r, 5_000));
      continue;
    }
    last = await chainNode(node).then(
      (c) => {
        readError = undefined;
        return c;
      },
      (err: unknown) => {
        readError = (err as Error).message;
        log.debug('waitForChain read failed', { err: readError });
        return null;
      },
    );
    if (last && pred(last)) return last;
    await new Promise((r) => setTimeout(r, 8_000));
  }
  throw new Error(chainWaitTimeoutMessage(what, timeoutMs, readError));
}

export async function updateNodePricing(
  id: string,
  gigabytePriceDVPN: number,
  hourlyPriceDVPN: number,
  opts: { leaseHourlyPriceDVPN?: number } = {},
): Promise<{ ok: boolean; error?: string }> {
  try {
    return await configChange.run(id, 'A price change', () => updateNodePricingNow(id, gigabytePriceDVPN, hourlyPriceDVPN, opts));
  } catch (err) {
    log.error('updateNodePricing failed', { id, err: (err as Error).message });
    return { ok: false, error: (err as Error).message };
  }
}

async function updateNodePricingNow(
  id: string,
  gigabytePriceDVPN: number,
  hourlyPriceDVPN: number,
  opts: { leaseHourlyPriceDVPN?: number },
): Promise<{ ok: boolean; error?: string }> {
  {
    const node = await mustGet(id);
    assertPrices([gigabytePriceDVPN, hourlyPriceDVPN, opts.leaseHourlyPriceDVPN ?? node.leaseHourlyPriceDVPN ?? hourlyPriceDVPN]);
    const prices = {
      perGb: Number(displayToBase(gigabytePriceDVPN)),
      perHour: Number(displayToBase(hourlyPriceDVPN)),
      leasePerHour: Number(displayToBase(opts.leaseHourlyPriceDVPN ?? node.leaseHourlyPriceDVPN ?? hourlyPriceDVPN)),
    };
    await patchAndRestart(node, (t) => patchNodeConfig(t, { prices }));
    await waitForChain(
      node,
      (c) => c.prices.perGb === prices.perGb && c.prices.perHour === prices.perHour && c.prices.leasePerHour === prices.leasePerHour,
      'the new prices',
    );
    await updateNode(id, {
      gigabytePriceDVPN,
      hourlyPriceDVPN,
      leaseHourlyPriceDVPN: baseToDisplay(prices.leasePerHour),
      ...seenThrough(id),
    });
    await addEvent({
      kind: 'node-repriced',
      title: `Prices updated on ${node.moniker}`,
      subtitle: `${gigabytePriceDVPN} /GB, ${hourlyPriceDVPN} /h, lease ${baseToDisplay(prices.leasePerHour)} /h`,
      relatedNodeId: id,
    });
    return { ok: true };
  }
}

/** Switch the one protocol this node serves. Ports were pinned for all six at deploy. */
export async function setNodeProtocol(id: string, serviceType: VpnServiceType): Promise<{ ok: boolean; error?: string }> {
  try {
    return await configChange.run(id, 'A protocol switch', () => setNodeProtocolNow(id, serviceType));
  } catch (err) {
    log.error('setNodeProtocol failed', { id, err: (err as Error).message });
    return { ok: false, error: (err as Error).message };
  }
}

async function setNodeProtocolNow(id: string, serviceType: VpnServiceType): Promise<{ ok: boolean; error?: string }> {
  {
    const node = await mustGet(id);
    // A node serving several has its listeners pinned per protocol: patching only `service` left the
    // others on chain and the call timed out after 6 minutes (CLI test 2026-12-13).
    if (nodeProtocols(node).length > 1) return setNodeProtocolsNow(id, [serviceType]);
    const bit = protocolInfo(serviceType).bit;
    // An earlier change to several protocols was cut off: the server has their ports already, the record not yet.
    const several = node.changePending && (await withHost(node, async (rt) => nodeConfigFacts(await rt.readFile(homePathsFor(await cliLayoutOf(rt)).nodeConfig)))).services.length > 1;
    if (several) return setNodeProtocolsNow(id, [serviceType], true);
    await patchAndRestart(node, (t) => patchNodeConfig(t, { service: serviceType }));
    await waitForChain(node, (c) => c.protocols === bit, `protocol ${serviceType}`);
    await updateNode(id, { serviceType, ...seenThrough(id) });
    await addEvent({ kind: 'node-protocol-changed', title: `${node.moniker} now serves ${serviceType}`, subtitle: `on-chain protocol bit ${bit}`, relatedNodeId: id });
    return { ok: true };
  }
}

/**
 * Change the set of protocols a node serves, primary first (needs the multi-protocol node image).
 * One protocol to one protocol is the plain switch above. Otherwise the node keeps its first port,
 * its block is resized for the new set (growing only into ports no other node on the host holds),
 * each protocol's listener is re-pinned, the container is recreated with the new ports published,
 * and the call waits until the on-chain protocol mask matches.
 */
export async function setNodeProtocols(id: string, serviceTypes: VpnServiceType[]): Promise<{ ok: boolean; error?: string }> {
  try {
    return await configChange.run(id, 'A protocol change', () => setNodeProtocolsNow(id, serviceTypes));
  } catch (err) {
    log.error('setNodeProtocols failed', { id, err: (err as Error).message });
    return { ok: false, error: (err as Error).message };
  }
}

async function setNodeProtocolsNow(id: string, requested: VpnServiceType[], repin = false): Promise<{ ok: boolean; error?: string }> {
  const node = await mustGet(id);
  const protocols = normalizeProtocols(requested);
  if (protocols.length > 1) {
    const blocker = multiProtocolBlocker(node);
    if (blocker) throw new Error(blocker);
  }
  if (!repin && protocols.length === 1 && nodeProtocols(node).length === 1) return setNodeProtocolNow(id, protocols[0]);

  const oldSize = nodeBlockSize(node);
  const size = blockSizeFor(protocols);
  if (node.port + size - 1 > 65535) throw new Error(`The node needs ${size} ports from ${node.port}, past the last port (65535).`);
  if (size > oldSize) {
    const store = await readStore();
    const clash = store.nodes.find(
      (n) =>
        n.id !== node.id &&
        !n.removalStage &&
        n.target === node.target &&
        (node.target === 'local' || n.host === node.host) &&
        blocksOverlap(node.port, size, n.port, nodeBlockSize(n)),
    );
    if (clash) {
      throw new Error(`These protocols need ports ${node.port}–${node.port + size - 1}, which overlap node "${clash.moniker}". Remove a protocol or that node first.`);
    }
  }

  const { api, byType } = allocateServicePorts(node.port, protocols, size);
  const updated: DeployedNode = {
    ...node,
    serviceType: protocols[0],
    serviceTypes: protocols.length > 1 ? protocols : undefined,
    portCount: size === PORT_BLOCK_SIZE ? undefined : size,
  };
  const newPorts = [api, ...blockPorts(node.port, size).service];
  await withHost(node, async (rt) => {
    const added = newPorts.filter((p) => p >= node.port + oldSize);
    if (added.length) {
      const busy = await rt.busyPorts(added);
      if (busy.length) throw new Error(`Port(s) ${busy.join(', ')} are in use on ${rt.label}. Remove a protocol, or free those ports.`);
      if (node.firewallOpened) await rt.openPorts(added);
    }
  });
  // The ports first, the protocols only when the chain has them: whatever is cut in between, a start
  // publishes every port the config on the server can ask for, and the app never names a protocol too many.
  if (size > oldSize) await updateNode(id, { portCount: updated.portCount });
  // Re-pin listeners: one protocol shares the service ports across all six (switchable in place);
  // several get their own slices. Written with the config, in one step.
  const files = async (rt: NodeRuntime): Promise<Record<string, string>> => {
    const paths = homePathsFor(await cliLayoutOf(rt));
    const out: Record<string, string> = {};
    for (const t of protocols.length === 1 ? PROTOCOLS.map((p) => p.type) : protocols) {
      const rel = paths.serviceConfig(t);
      const ports = protocols.length === 1 ? (byType.get(protocols[0]) ?? []) : (byType.get(t) ?? []);
      out[rel] = pinServicePorts(t, await rt.readFile(rel), ports).toml;
    }
    return out;
  };
  await patchAndRestart(updated, (t) => patchNodeConfig(t, { services: protocols }), { recreate: true, files });
  if (size < oldSize && node.firewallOpened) {
    const freed = [...Array(oldSize - size)].map((_, i) => node.port + size + i);
    await withHost(node, async (rt) => rt.closePorts(await portsToClose(updated, freed))).catch((err: unknown) =>
      log.warn('firewall rule removal skipped', { id, err: (err as Error).message }),
    );
  }
  const mask = protocolMask(protocols);
  await waitForChain(updated, (c) => c.protocols === mask, `protocols ${protocols.join(', ')}`);
  await updateNode(id, { serviceType: updated.serviceType, serviceTypes: updated.serviceTypes, portCount: updated.portCount, ...seenThrough(id) });
  await addEvent({
    kind: 'node-protocol-changed',
    title: `${node.moniker} now serves ${protocols.join(', ')}`,
    subtitle: `on-chain protocol mask ${mask}`,
    relatedNodeId: id,
  });
  return { ok: true };
}

/**
 * Turn the node's HNS resolver on or off: set `[handshake_dns] enabled`, restart the
 * daemon (it starts or stops hnsd itself), then check the hnsd process followed.
 */
export async function setNodeHandshakeDns(id: string, enabled: boolean): Promise<{ ok: boolean; error?: string }> {
  try {
    if (typeof enabled !== 'boolean') throw new Error('enabled must be true or false');
    return await configChange.run(id, 'An HNS resolver switch', () => setNodeHandshakeDnsNow(id, enabled));
  } catch (err) {
    log.error('setNodeHandshakeDns failed', { id, enabled, err: (err as Error).message });
    return { ok: false, error: (err as Error).message };
  }
}

async function setNodeHandshakeDnsNow(id: string, enabled: boolean): Promise<{ ok: boolean; error?: string }> {
  {
    const node = await mustGet(id);
    await patchAndRestart(node, (t) => patchNodeConfig(t, { handshakeDns: enabled }), { recreate: true });
    await updateNode(id, { handshakeDns: enabled, hnsdError: undefined, ...seenThrough(id) });
    const followed = await withHost(node, (rt) => waitForHnsd(rt, enabled));
    if (!followed) {
      const why = enabled
        ? hnsdNotRunningMessage(await withHost(node, (rt) => rt.logs(200)))
        : 'The HNS resolver is off in the node config, but an hnsd process is still running in the node container.';
      await updateNode(id, { hnsdError: why });
      throw new Error(why);
    }
    log.info('HNS resolver switched', { id, enabled });
    await addEvent({
      kind: 'node-hns-changed',
      title: `${node.moniker}: HNS resolver ${enabled ? 'on' : 'off'}`,
      // Running is not resolving yet: hnsd first syncs Handshake block headers (round 3, R4).
      subtitle: enabled ? 'hnsd is running. It syncs the Handshake chain first: names resolve after a few minutes.' : 'hnsd stopped',
      relatedNodeId: id,
    });
    return { ok: true };
  }
}

/**
 * Change the address clients dial: after a home connection got a new public IP, or when a relay or
 * domain name now leads to this node. The daemon publishes it on chain when it restarts.
 */
export async function setNodeHost(id: string, host: string): Promise<{ ok: boolean; error?: string }> {
  try {
    return await configChange.run(id, 'An address change', () => setNodeHostNow(id, host));
  } catch (err) {
    log.error('setNodeHost failed', { id, host, err: (err as Error).message });
    return { ok: false, error: (err as Error).message };
  }
}

async function setNodeHostNow(id: string, host: string): Promise<{ ok: boolean; error?: string }> {
  const problem = publicHostProblem(host);
  if (problem) throw new Error(problem);
  const node = await mustGet(id);
  // Read now: the store may hand back the same object that updateNode changes below.
  const from = node.remoteUrl;
  // A node on this computer gets a new container: one made before the relay's segment rule would keep running without it.
  await patchAndRestart({ ...node, remoteUrl: host }, (t) => patchNodeConfig(t, { apiAddrs: [host] }), { recreate: node.target === 'local' });
  await updateNode(id, { remoteUrl: host });
  const uri = nodeUri(host, node.port);
  await waitForChain(node, (c) => c.uri === uri, `address ${uri}`);
  await updateNode(id, seenThrough(id));
  log.info('node address changed', { id, from, to: host });
  return { ok: true };
}

// ─── Daemon actions ───

export async function redeemNow(id: string): Promise<{ ok: boolean; result?: unknown; error?: string }> {
  try {
    const node = await mustGet(id);
    if (node.removalStage && node.removalStage !== 'redeem') throw new Error('This node is being removed; its final redeem already ran.');
    const result = await withHost(node, (rt) => daemonRedeem(rt));
    await addEvent({ kind: 'node-redeemed', title: `Redeemed vouchers on ${node.moniker}`, subtitle: 'User payments settled on chain', relatedNodeId: id });
    // The Earnings page shows it now, not at the next reading a minute later.
    forgetAccounts(nodeAccounts(node));
    void liveStatus(id).catch((err: unknown) => log.warn('status after redeem not read', { id, err: (err as Error).message }));
    return { ok: true, result };
  } catch (err) {
    const message = (err as Error).message;
    // Docker's own words for a stopped container: a status code and an id.
    if (/container \S+ is not running|container stopped\/paused/i.test(message)) return { ok: false, error: 'The node is stopped. Start it, then redeem.' };
    return { ok: false, error: message };
  }
}

export async function relistNow(id: string): Promise<{ ok: boolean; txHash?: string; error?: string }> {
  try {
    const node = await mustGet(id);
    if (!node.nodePda) throw new Error('This node is not on chain yet.');
    if (node.removalStage) throw new Error('This node is being removed; it cannot be re-listed.');
    // Always an explicit list_node: the daemon's heartbeat skips a still-fresh
    // listing, so it cannot be relied on to extend the listing on demand.
    await ensureNodeKeyGas(node);
    const sig = await withChainCtl(node, (rt) => listNode(rt, node.nodePda!));
    await addEvent({ kind: 'node-registered', title: `${node.moniker} re-listed`, subtitle: 'listing extended 24 h', relatedNodeId: id, txHash: sig });
    return { ok: true, txHash: sig };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

// ─── Withdraw revenue ───

/**
 * Move the node's on-chain revenue to its key's token account
 * (withdraw_node_revenue), then send it — plus any tDVPN already on the key —
 * to `to` (default: the app wallet).
 */
export async function withdrawFromNode(
  nodeId: string,
  to: string,
  amountDVPN?: number,
  expectedWallet?: WalletState,
): Promise<NodeWithdrawResult> {
  try {
    const node = await mustGet(nodeId);
    // A withdrawal sends all tDVPN on the node key. While a deploy runs the bond waits there for open_node, and during
    // a removal the returned bond waits there for the sweep: either would leave as "earnings", to any address.
    if (isDeploying(nodeId)) return { ok: false, error: 'This node is still being deployed. Withdraw once it is online.' };
    if (node.removalStage) return { ok: false, error: 'This node is being removed: its earnings and bond go back to the wallet that paid for it at the end of the removal.' };
    const kp = await nodeKeypair(nodeId);
    const store = await readStore();
    const own = store.wallet?.address;
    if (expectedWallet && (store.wallet !== expectedWallet || !own || !nodeBelongsTo(node, own, store))) {
      return { ok: false, error: 'The connected wallet changed. Check the wallet and try again.' };
    }
    const dest = to?.trim() || (await appKeypair()).publicKey.toBase58();
    // Checked before anything is sent: the first transaction below moves the revenue to the node key.
    // In whole base units from here on: what is sent, reported and recorded is then the same amount, and less than one unit is refused as nothing.
    const asked = amountDVPN === undefined || !Number.isFinite(amountDVPN) ? amountDVPN : baseToDisplay(displayToBase(amountDVPN));
    const refusal = withdrawRefusal(dest, asked);
    if (refusal) return { ok: false, error: refusal };
    const chain = node.nodePda ? (await readNodeAccount(node.nodePda)).node : null;
    if (chain && chain.revenue > 0) {
      if (expectedWallet && (await readStore()).wallet !== expectedWallet) {
        return { ok: false, error: 'The connected wallet changed. Check the wallet and try again.' };
      }
      // Filed before it leaves the node, so the ledger holds it even when no status check saw it.
      recordReading(node, Date.now(), chain.revenue, { raiseOnly: true });
      await ensureNodeKeyGas(node);
      // Signed here with the key this computer holds: no Docker, no server connection.
      const sig = await withdrawRevenueDirect(chain, kp);
      log.info('withdraw_node_revenue', { nodeId, sig, revenue: chain.revenue });
      // The revenue left the node account: the ledger's next reading starts from zero, and a view
      // of the chain from before this moment (a lagging RPC server) is no longer filed.
      const slot = await withRetry(async () => {
        const conn = await connection();
        return withRpcTimeout(() => conn.getSlot('confirmed'), RPC_QUERY_TIMEOUT_MS, 'getSlot');
      }, 'getSlot', 3)
        .catch((err: unknown) => {
          log.debug('slot after withdrawal not read', { nodeId, err: (err as Error).message });
          return undefined;
        });
      recordWithdrawal(node.id, slot);
    }
    const bal = await fetchBalances(node.operatorAddress);
    if (expectedWallet && !(chain && chain.revenue > 0) && (await readStore()).wallet !== expectedWallet) {
      return { ok: false, error: 'The connected wallet changed. Check the wallet and try again.' };
    }
    const amount = asked !== undefined ? Math.min(asked, bal.dvpn) : bal.dvpn;
    if (!(amount > 0)) return { ok: false, error: 'Nothing to withdraw yet — the node has no revenue.' };
    const res = await sendFrom(kp, dest, amount, 0, `withdraw ${node.moniker}`.slice(0, 60), {
      title: `Revenue withdrawn from ${node.moniker}`,
      subtitle: dest === own ? `to ${dest.slice(0, 6)}…${dest.slice(-6)}` : `${baseToDisplay(displayToBase(amount))} tDVPN to ${dest.slice(0, 6)}…${dest.slice(-6)}`,
      // Incoming to the app wallet. Sent to another address, nothing came in: the entry names no amount received.
      amountDVPN: dest === own ? amount : 0,
      nodeOutflowDVPN: amount,
      destination: dest,
      relatedNodeId: nodeId,
    });
    if (res.ok) recordEarningsPayout(node, amount, 'withdraw', res.txHash, dest);
    await updateNode(node.id, { chainRevenueDVPN: 0, chainRevenueAt: new Date().toISOString() });
    await refreshNodeBalances(node);
    return { ok: res.ok, txHash: res.txHash, error: res.error, amountDVPN: res.ok ? amount : undefined };
  } catch (err) {
    log.error('withdrawFromNode failed', { nodeId, err: (err as Error).message });
    return { ok: false, error: (err as Error).message };
  }
}

/**
 * A transfer out of a node, entered in the earnings ledger. Only what the ledger says was earned
 * and not yet paid counts: a node key can also hold funding that came back (a failed deploy), and
 * that is not earnings.
 */
function recordEarningsPayout(node: DeployedNode, amountDVPN: number, kind: 'withdraw' | 'sweep', txHash?: string, destination?: string): void {
  const unpaid = unpaidEarned(node.id);
  if (unpaid === undefined) return;
  const at = Date.now();
  recordPayout({ id: txHash ?? `${kind}-${node.id}-${at}`, node, at, amountDVPN: Math.min(amountDVPN, unpaid), txHash, kind, destination });
}

/**
 * Send everything on the node key back to the app wallet: all tDVPN, close
 * the (empty) token account to reclaim its rent, then all SOL minus the fee.
 */
export async function sweepNodeKey(nodeId: string): Promise<string | undefined> {
  const node = await mustGet(nodeId);
  const kp = await nodeKeypair(nodeId);
  // To the wallet that paid for the node, also when another one is signed in by now.
  const payout = await payoutAddress(nodeId);
  if (!payout) throw new Error('The wallet that funded this node could not be confirmed. The funds remain on the node.');
  const wallet = new PublicKey(payout);
  let bal = await fetchBalances(node.operatorAddress);
  // The key pays for the wallet's tDVPN account when the wallet closed its own: without the rent for it the sweep
  // failed on every retry and the removal never ended.
  if (bal.dvpnBase > 0n && bal.lamports < SWEEP_NEW_ACCOUNT_GAS_FLOOR_LAMPORTS && !(await readAccount(tokenAccount(wallet).toBase58())).info) {
    await ensureNodeKeyGas(node, SWEEP_NEW_ACCOUNT_GAS_FLOOR_LAMPORTS);
    bal = await fetchBalances(node.operatorAddress);
  }
  const ixs = [];
  if (bal.dvpnBase > 0n) ixs.push(...transferInstructions(kp.publicKey, wallet, bal.dvpnBase, 0));
  if (bal.hasTokenAccount) {
    ixs.push(createCloseAccountInstruction(tokenAccount(kp.publicKey), wallet, kp.publicKey, [], TOKEN_2022_PROGRAM_ID));
  }
  let tokenSig: string | undefined;
  if (ixs.length) {
    const tokens = await sendTx(ixs, kp, [], 'sweep tokens');
    tokenSig = tokens.signature;
    // Filed as soon as the tokens have moved, with the signature of that transfer: if the SOL step
    // below fails and is retried, the node key is already empty and nothing would be left to record.
    const earned = bal.dvpnBase > 0n ? sweptBeyondBond(bal.dvpn, nodeId, (await readStore()).events) : 0;
    if (earned) recordEarningsPayout(node, earned, 'sweep', tokens.signature, payout);
  }
  const { lamports } = await fetchBalances(node.operatorAddress);
  // Ask the cluster what THIS transaction costs (base fee + any priority fee
  // sendTx will prepend); a fixed 5000 would under-pay with a priority fee set
  // and leave the removal stuck at 'sweep' forever.
  const fee = await sweepFeeLamports(kp.publicKey, wallet);
  let sig: string | undefined;
  if (lamports > fee) {
    const r = await sendTx(
      [SystemProgram.transfer({ fromPubkey: kp.publicKey, toPubkey: wallet, lamports: lamports - fee })],
      kp,
      [],
      'sweep SOL',
    );
    sig = r.signature;
  }
  const beyondBond = sweptBeyondBond(bal.dvpn, nodeId, (await readStore()).events);
  await addEvent({
    kind: 'funds-swept',
    title: `Swept ${node.moniker}'s key back to the wallet`,
    // What was sent, after the fee.
    subtitle: `${bal.dvpn} tDVPN, ${Math.max(0, lamports - fee) / 1e9} SOL`,
    // The bond already has its own "+1" entry after a removal; the rest (earnings, or all of it after a
    // failed deploy) is only recorded here.
    amountDVPN: beyondBond,
    relatedNodeId: nodeId,
    // The token transfer when there was one: the same transaction the earnings ledger filed the payout under.
    txHash: tokenSig ?? sig,
  });
  // NM-C9 (c): the header kept the old balance until clicked after a background sweep.
  await refreshWalletBalance();
  return sig;
}

/** Fee of the SOL sweep as sendTx will build it (priority-fee instruction included). */
async function sweepFeeLamports(from: PublicKey, to: PublicKey): Promise<number> {
  const BASE_FEE = 5_000;
  try {
    const { priorityFeeMicroLamports } = await getSettings();
    const ixs = [SystemProgram.transfer({ fromPubkey: from, toPubkey: to, lamports: 1 })];
    if (priorityFeeMicroLamports > 0) ixs.unshift(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: priorityFeeMicroLamports }));
    const fee = await withRetry(async () => {
      const conn = await connection();
      const { blockhash } = await withRpcTimeout(() => conn.getLatestBlockhash('confirmed'), RPC_QUERY_TIMEOUT_MS, 'getLatestBlockhash');
      const msg = new Transaction({ feePayer: from, blockhash, lastValidBlockHeight: 0 }).add(...ixs).compileMessage();
      return withRpcTimeout(() => conn.getFeeForMessage(msg, 'confirmed'), RPC_QUERY_TIMEOUT_MS, 'getFeeForMessage');
    }, 'getFeeForMessage');
    return Math.max(BASE_FEE, fee.value ?? BASE_FEE);
  } catch (err) {
    log.warn('fee estimate failed; using the base fee', { err: (err as Error).message });
    return BASE_FEE;
  }
}

async function refreshNodeBalances(node: DeployedNode, maxAgeMs?: number): Promise<void> {
  try {
    const b = await fetchBalances(node.operatorAddress, { maxAgeMs });
    const stamp = b.dvpnReadAt;
    if (stamp !== undefined && (node.keyBalanceReadAt ?? 0) > stamp) return;
    const changed = b.dvpn !== node.balanceDVPN || b.sol !== node.balanceSOL;
    const refreshStamp = stamp !== undefined && stamp - (node.keyBalanceReadAt ?? 0) >= (node.removalStage ? 1 : 600_000);
    // A removal decides on these: saved at once. Otherwise only a change of the balance is worth a save.
    if (changed || (refreshStamp && node.removalStage)) await updateNode(node.id, { balanceDVPN: b.dvpn, balanceSOL: b.sol, keyBalanceReadAt: stamp });
    else if (refreshStamp) await noteReadAt(node.id, { keyBalanceReadAt: stamp });
  } catch (err) {
    log.debug('node balance refresh failed', { id: node.id, err: (err as Error).message });
  }
}

// ─── Removal (resumable) ───

const removalsInFlight = new Set<string>();

/**
 * How long to wait before re-attempting a remote host cleanup that already failed.
 * Chain and funds are settled by then; only the box still holds leftovers, and the
 * usual cause (SSH credentials lost on restart) cannot clear without a Reconnect —
 * which calls advanceRemoval directly and bypasses this delay.
 */
const HOST_CLEANUP_RETRY_MS = 10 * 60_000;

/** Start (or resume) removing a node. Returns immediately; progress is on the node record. */
export async function beginRemoval(id: string): Promise<void> {
  const node = await mustGet(id);
  if (isDeploying(id)) throw new Error('This node is still being deployed. Cancel the deploy instead; it reclaims the funds itself.');
  // T7: removal stops the container; a config change recreating it at the same time would undo that.
  const change = configChange.current(id);
  // Waiting for the chain or stopping the node does no harm to a removal, and on a dead server both can take minutes.
  if (change && change !== 'A stop' && !waitingOnChain.has(id) && !node.removalStage) throw new Error(nodeBusyMessage(change));
  // Not on chain yet (deploy failed or still running): nothing to redeem, but a
  // container may exist, the key may hold the funding, and an unconfirmed open_node
  // may still have bonded (delist reads the chain first).
  const first: RemovalStage = firstRemovalStage(node);
  if (!node.removalStage) await updateNode(id, { removalStage: first, status: 'loading' });
  void advanceRemoval(id).catch((err: unknown) => log.error('removal step failed — will retry on next poll', { id, err: (err as Error).message }));
}

/** Drop a node record (+ local data). `forget` skips every chain step. */
export async function removeNode(id: string, opts: { forget?: boolean } = {}): Promise<void> {
  if (!opts.forget) {
    await beginRemoval(id);
    return;
  }
  const store = await readStore();
  const dropped = store.nodes.find((n) => n.id === id);
  store.nodes = store.nodes.filter((n) => n.id !== id);
  delete store.logs[id];
  delete store.nodeBackups[id];
  // Keep the key OWNER (never a secret) after the record goes: a directory left on a
  // host outlives the record, and without this address it could never be proven empty
  // and so could never be safely deleted.
  if (dropped?.operatorAddress) {
    markNode(store, id, nodeWallet(dropped, store));
    store.retiredNodeOwners = { ...(store.retiredNodeOwners ?? {}), [id]: dropped.operatorAddress };
  }
  await writeStore(store);
  await removePath(localNodeDir(id), true).catch((err: unknown) =>
    log.warn('node dir cleanup failed', { id, err: (err as Error).message }),
  );
  // Ports this app opened on the home router for the node (Network page, UPnP, permanent) close with it: left
  // open they forward the internet to a port this computer no longer serves, or to whatever listens there next.
  if (dropped?.target === 'local' && Number.isInteger(dropped.port)) {
    const ports = nodePorts(dropped);
    void closeRouterPortsIfOpened({ first: Math.min(...ports), last: Math.max(...ports) })
      .then((r) => (r ? log.info('router ports of a removed node', { id, closed: r.closed, error: r.error }) : undefined))
      .catch((err: unknown) => log.warn('router ports of a removed node not closed', { id, err: (err as Error).message }));
  }
  purgeNode(id);
  markRemoved(dropped ?? id);
  if (dropped) checkPayments(dropped);
  closeUsage(id);
  previousTraffic.delete(id);
  sshKeyring.delete(id);
  startedAt.delete(id);
  broadcast(IPC.NODES_CHANGED, null);
}

/**
 * Advance the removal stage machine as far as possible right now.
 *   redeem → stop → close → unbonding (time-gated) → withdraw-bond → sweep → done
 */
export async function advanceRemoval(id: string, opts: { force?: boolean } = {}): Promise<void> {
  if (removalsInFlight.has(id)) return;
  removalsInFlight.add(id);
  try {
    let force = opts.force ?? false;
    for (;;) {
      const node = await getNode(id);
      if (!node?.removalStage) return;
      const stage = node.removalStage;
      const goneBefore = node.serverGone; // `node` is the live record: it changes while the step runs
      let next: RemovalStage;
      try {
        next = stage === 'done' ? 'done' : await runRemovalStage(node, stage, force);
      } catch (err) {
        // "Server is gone" was pressed while this step waited for the server: go on without it now.
        if (!goneBefore && (await getNode(id))?.serverGone) continue;
        // Persist the reason so the removal card shows it instead of "Working…".
        const message = (err as Error).message;
        if (node.removalError?.message !== message || node.removalError.stage !== stage) {
          await updateNode(id, { removalError: { stage, message, at: Date.now() } }).catch((e: unknown) =>
            log.warn('saving removal error failed', { id, err: (e as Error).message }),
          );
        }
        throw err;
      }
      // `force` is the user's one nudge: it must not make the loop ignore the backoff
      // again on a later pass, or a permanently unreachable host would spin.
      force = false;
      if (next !== stage) await updateNode(id, { removalStage: next, status: statusWhileRemoving(next, node.status), removalError: undefined });
      if (next === 'done') {
        // The key backup is deleted below; never do that while value is still on the key.
        if (!(await keyIsEmpty(node.operatorAddress))) {
          await sweepNodeKey(id);
          if (!(await keyIsEmpty(node.operatorAddress))) throw new Error('node key still holds funds after the sweep; keeping the record');
        }
        await addEvent({ kind: 'node-removed', title: `Node ${node.moniker} removed`, subtitle: 'Bond returned and node key swept to the wallet', relatedNodeId: id });
        await removeNode(id, { forget: true });
        return;
      }
      if (next === stage) {
        if (!goneBefore && (await getNode(id))?.serverGone) continue;
        return; // waiting (unbonding) — the poller resumes later
      }
    }
  } finally {
    removalsInFlight.delete(id);
  }
}

const LAST_USAGE_TIMEOUT_MS = 20_000;

/** How long a failing final redeem holds a removal before it goes on without it (audit 2026-12-16). */
const REDEEM_RETRY_MS = 15 * 60_000;
/** Node id → when its final redeem first failed in this run of the app. */
const redeemFailingSince = new Map<string, number>();

/**
 * The server is switched off or deleted, so the container is not running and closing is safe. Before, a node on a
 * deleted server waited forever for a login to a server that is gone, with its bond locked. The container is
 * removed at the sweep step if the server comes back.
 */
async function goneNow(node: DeployedNode, err: Error): Promise<boolean> {
  if (!node.host || !(await serverIsGone(node))) return false;
  log.info('the node server does not answer; removal continues without it', { id: node.id, host: node.host });
  noteHostDown(node.host, err.message); // the chain step right after this one skips it
  return true;
}

const hostNeeded = (node: DeployedNode, err: Error): Error =>
  node.target === 'remote' && !getSSH(node.id) ? new Error(`Reconnect over SSH to ${node.host} so the node container can be stopped before the node is closed.`) : err;

/**
 * "Nothing there" ends in deleting the only key to a bond, and a server that lags says it about an account that
 * exists. So a second, separate read has to agree before the removal goes on without one.
 */
async function mustBeGone(...accounts: string[]): Promise<void> {
  for (const account of accounts) {
    const state = await nodeAccountState(account);
    if (state !== 'missing') throw new Error(state === 'exists' ? 'the RPC servers do not agree whether the bond is still on chain; retrying' : 'the chain could not be read to make sure no bond is left; retrying');
  }
}

/** When a bond unlocks, by the chain's clock; this computer's only when the chain cannot be read. */
async function bondIsLocked(node: DeployedNode): Promise<boolean> {
  if (!node.unbondsAt && node.unbondsAtChain === undefined) return false;
  const now = await readChainTime().catch((err: unknown) => {
    log.debug('chain clock not read; using this computer\'s', { err: (err as Error).message });
    return Date.now();
  });
  return bondLockedAt(node, now);
}

async function runRemovalStage(node: DeployedNode, stage: RemovalStage, force = false): Promise<RemovalStage> {
  switch (stage) {
    case 'redeem': {
      if (node.serverGone) return 'close';
      // Settle outstanding vouchers so no earned revenue is lost; non-fatal.
      let running = false;
      try {
        running = await withHost(node, (rt) => rt.isRunning(true));
      } catch (err) {
        if (node.target === 'remote') {
          if (await goneNow(node, err as Error)) return 'close';
          // Not "skip": the step after this one deletes the container, and its unredeemed payments with it.
          throw hostNeeded(node, err as Error);
        }
        log.debug('redeem stage: isRunning failed, skipping redeem', { id: node.id, err: (err as Error).message });
      }
      if (running) {
        // The next step deletes the container and the vouchers in it: a redeem that failed (RPC busy, 429) is
        // tried again on the next pass instead of being dropped. A redeem that keeps failing must not hold the
        // bond for ever: after REDEEM_RETRY_MS, or when the person presses "finish removal", the removal goes on.
        const redeemed: true | Error = await withHost(node, (rt) => daemonRedeem(rt)).then((): true => true, (err: unknown) => {
          logCtlFailure('final redeem', err);
          return err instanceof Error ? err : new Error(String(err));
        });
        if (redeemed === true) redeemFailingSince.delete(node.id);
        else {
          const since = redeemFailingSince.get(node.id) ?? Date.now();
          redeemFailingSince.set(node.id, since);
          if (!force && Date.now() - since < REDEEM_RETRY_MS) {
            throw new Error(`The node's last payments could not be collected yet (${redeemed.message}); trying again so they are not lost.`);
          }
          redeemFailingSince.delete(node.id);
          log.warn('removal goes on without the final redeem', { id: node.id, failingForMs: Date.now() - since, forced: force });
        }
        // The sessions go with the container. Their last totals are read here; a failure never holds up the removal.
        await withTimeout(withHost(node, (rt) => readSessions(node.id, rt, Date.now() + LAST_USAGE_TIMEOUT_MS - 2_000)), LAST_USAGE_TIMEOUT_MS, node.host ?? 'the node')
          .catch((err: unknown) => log.warn('last usage reading before removal failed', { id: node.id, err: (err as Error).message }));
      }
      return 'stop';
    }
    case 'stop': {
      if (node.serverGone) return 'close';
      // The daemon would re-list on its next heartbeat, so it must stop first.
      await withHost(node, async (rt) => {
        await rt.removeContainer();
        if (await rt.isRunning()) throw new Error('the node container is still running after docker rm -f; retrying');
      }).catch(async (err: unknown) => {
        if (node.target === 'local' && isDockerUnavailable(err)) {
          // Fix G: with this computer's Docker down the container cannot be running, so
          // delisting is safe now. It is deleted when Docker is back (pruneStaleLocalContainers),
          // before its restart policy can keep a daemon around.
          await rememberStaleLocalContainer(node);
          log.info('local Docker is down; removal continues, the node container is deleted once Docker is back', { id: node.id });
          return;
        }
        if (node.target === 'remote' && (await goneNow(node, err as Error))) return;
        throw hostNeeded(node, err as Error);
      });
      return 'close';
    }
    // Closing takes a listed node as it is (checked on devnet 2026-12-14), so a delisting first only cost a second
    // transaction and half a minute. The stage stays for removals saved by an older version.
    case 'delist':
    case 'close': {
      if (!node.nodePda || !node.chainNodeId) return 'sweep'; // never opened: no bond, nothing to unbond
      const ubPda = nodeUnbondingPda(node.operatorAddress, node.chainNodeId);
      const { params, ub, c } = await withChainCtl(node, async (rt) => {
        const c = await showNode(rt, node.nodePda!);
        if (c) {
          // The last redeem may have added revenue no status check has seen: file it before the account closes.
          recordReading(node, Date.now(), c.revenue, { raiseOnly: true });
          await ensureNodeKeyGas(node, CLOSE_GAS_FLOOR_LAMPORTS);
          await ensureNodeTokenAccount(node);
        }
        const params = await cachedParams(rt);
        let closedNow = false;
        if (c) {
          const sig = await closeNode(rt, node.nodePda!, node.operatorAddress);
          closedNow = true;
          await noteSentElsewhere(sig, [node.nodePda!, ubPda, ...nodeAccounts(node)]);
          await addEvent({ kind: 'node-closed', title: `${node.moniker} closed, bond unbonding`, subtitle: `The bond can be withdrawn after ${params.unbondingSeconds / 60} min`, relatedNodeId: node.id, txHash: sig });
        }
        // Read the unbonding account by its derived address: a scan can come back
        // empty from a lagging RPC, and that must never be read as "no bond".
        const ub = await showUnbonding(rt, ubPda);
        if (!ub && closedNow) throw new Error('close_node landed but the unbonding account is not visible yet; retrying');
        return { params, ub, c };
      });
      if (!ub && c) throw new Error('node account exists but no unbonding account was found; retrying');
      if (!ub) await mustBeGone(node.nodePda, ubPda);
      const unbondsAtChain = ub ? ub.closedAt + params.unbondingSeconds : undefined;
      const unbondsAt = unbondsAtChain !== undefined ? chainSecondsAsLocal(unbondsAtChain, await chainClockOffset({ maxAgeMs: CLOCK_AGE_MS })) : new Date().toISOString();
      await updateNode(node.id, { unbondingPda: ub?.address ?? ubPda, unbondsAt, unbondsAtChain });
      return ub ? 'unbonding' : 'sweep';
    }
    case 'unbonding': {
      return (await bondIsLocked(node)) ? 'unbonding' : 'withdraw-bond';
    }
    case 'withdraw-bond': {
      if (!node.chainNodeId) return 'sweep';
      await ensureNodeKeyGas(node);
      const ubPda = node.unbondingPda ?? nodeUnbondingPda(node.operatorAddress, node.chainNodeId);
      await withChainCtl(node, async (rt) => {
        const ub = await showUnbonding(rt, ubPda);
        if (!ub) return mustBeGone(ubPda); // already withdrawn (idempotent retry)
        await ensureNodeTokenAccount(node);
        const params = await cachedParams(rt);
        const sig = await withdrawNodeBond(rt, {
          unbonding: ub.address,
          owner: node.operatorAddress,
          ownerToken: tokenAccount(node.operatorAddress).toBase58(),
          vault: params.vault,
        });
        log.info('bond withdrawn', { id: node.id, amountBase: String(ub.amount), sig });
        // The sweep right after reads the key: from a server that has this transaction.
        await noteSentElsewhere(sig, [ub.address, ...nodeAccounts(node)]);
        await addEvent({ kind: 'bond-withdrawn', title: `Bond returned for ${node.moniker}`, subtitle: `${baseToDisplay(ub.amount)} tDVPN`, relatedNodeId: node.id, txHash: sig, amountDVPN: baseToDisplay(ub.amount) });
      });
      return 'sweep';
    }
    case 'sweep': {
      // A cleanup that already failed for want of credentials would fail identically on
      // every poll tick, so the POLLER retries it on a slow cadence. `force` is the user
      // asking for it now (Reconnect, or "finish removal"): making them wait out a
      // backoff after they just supplied the missing credentials is the stuck-looking
      // behaviour this whole fix exists to remove.
      if (
        !node.serverGone &&
        !shouldRetryHostCleanup({
          lastAttemptAt: node.pendingHostCleanup?.at,
          now: Date.now(),
          retryMs: HOST_CLEANUP_RETRY_MS,
          force,
        })
      ) {
        return 'sweep';
      }
      // On a retry the funds are already home: topping the key up again would only
      // bleed SOL into a key we are abandoning, so only touch it while it holds value.
      // No key backup and nothing on the key: the app was closed before this deploy paid anything. There is nothing to sign.
      const neverPaid = !(await readStore()).nodeBackups[node.id] && !node.nodePda && (await keyIsEmpty(node.operatorAddress));
      if (!neverPaid && (!node.pendingHostCleanup || !(await keyIsEmpty(node.operatorAddress)))) {
        await ensureNodeKeyGas(node);
        await sweepNodeKey(node.id);
      }
      if (node.serverGone) {
        log.warn('node removed without server cleanup (user: server is gone)', { id: node.id, host: node.host });
        return 'done';
      }
      // Host cleanup is the last thing left and it is NOT best-effort on a remote box:
      // the node record is the only place that knows which ufw rules and which home
      // directory are ours, so dropping it after a failed cleanup orphans them for good.
      // Both steps are attempted even if the first fails, so a permanently broken ufw
      // call can never stop the node directory from being deleted (and vice versa);
      // whatever did not land is what gets retried.
      let firewallStillOpen = Boolean(node.firewallOpened);
      const hostErr = await withHost(node, async (rt) => {
        const errs: string[] = [];
        // Normally gone since the stop step; still there when that step ran with the server switched off.
        if (node.target === 'remote') await rt.removeContainer().catch((err: unknown) => errs.push(`node container: ${(err as Error).message}`));
        if (firewallStillOpen) {
          await rt.closePorts(await portsToClose(node, nodePorts(node))).then(
            async () => {
              // Recorded immediately: a later removeHome failure must not make the app
              // re-close rules that are already gone.
              firewallStillOpen = false;
              await updateNode(node.id, { firewallOpened: false });
            },
            (err: unknown) => errs.push(`firewall rules: ${(err as Error).message}`),
          );
        }
        await rt.removeHome().catch((err: unknown) => errs.push(`node directory: ${(err as Error).message}`));
        return errs.length ? new Error(errs.join('; ')) : null;
      }).catch((err: unknown) => err as Error);
      if (!hostErr) {
        if (node.pendingHostCleanup) await updateNode(node.id, { pendingHostCleanup: undefined });
        return 'done';
      }
      if (!hostCleanupMustBeRetried(node.target)) {
        // Local host: nothing is hidden from the user and no remote box is left dirty.
        log.warn('node home cleanup skipped', { id: node.id, err: hostErr.message });
        return 'done';
      }
      // After a restart there is no login, and "Reconnect" to a deleted server would be wrong advice.
      const serverDown = await serverIsGone(node);
      await updateNode(node.id, {
        pendingHostCleanup: {
          reason: serverDown ? 'Server off' : hostErr.message,
          serverDown: serverDown || undefined,
          at: Date.now(),
          ports: firewallStillOpen ? nodePorts(node) : undefined,
        },
      });
      // T4 (soak 2026-11-12): this runs on every poll tick until Reconnect; 23×/h per node in app.log.
      if (shouldLogRepeat(hostCleanupLogged.get(node.id), hostErr.message, Date.now())) {
        hostCleanupLogged.set(node.id, { message: hostErr.message, at: Date.now() });
        log.warn('remote host cleanup pending; keeping the record so Reconnect can finish it', { id: node.id, err: hostErr.message });
      }
      return 'sweep';
    }
    case 'done':
      return 'done';
  }
}

// ─── Background errors the user must see (fix F) ───

/** Persist a background failure on the node so its page shows it (never only the log). */
export async function noteNodeError(id: string, what: string, err: unknown): Promise<void> {
  const message = (err instanceof Error ? err.message : String(err)).slice(0, 400);
  const node = await getNode(id);
  if (!node) return;
  if (node.lastError?.what === what && node.lastError.message === message) return;
  await updateNode(id, { lastError: { what, message, at: Date.now() } });
}

/** Clear the node's lastError once the same job succeeds again. */
export async function clearNodeError(id: string, what: string): Promise<void> {
  const node = await getNode(id);
  if (node?.lastError?.what === what) await updateNode(id, { lastError: undefined });
}

const pollFailures = new Map<string, number>();
/**
 * Node → rounds in a row its server did not answer (neither SSH nor the public port), and the last try. While the
 * window is hidden, such a node is tried at the hidden pace after 3 of them, not each round: 50 dead servers were
 * 50 SSH attempts and 50 port probes a minute while nobody looked. Shown again, or asked by a page or the command
 * line (liveStatus), it is tried at once. A dead server saves no sample, so nothing recorded changes.
 */
const silentRounds = new Map<string, { n: number; at: number }>();
const SILENT_ROUNDS_BEFORE_SLOWING = 3;
/** Last "remote host cleanup pending" warning per node (once per hour or on a new reason, T4). */
const hostCleanupLogged = new Map<string, { message: string; at: number }>();

// ─── Containers left behind while Docker was down (fix G) ───

async function rememberStaleLocalContainer(node: DeployedNode): Promise<void> {
  const s = await readStore();
  const list = s.staleLocalContainers ?? [];
  if (!list.some((c) => c.nodeId === node.id)) list.push({ nodeId: node.id, runtimeId: node.runtimeId, at: new Date().toISOString() });
  s.staleLocalContainers = list;
  await writeStore(s);
}

let lastStalePruneFailure = 0;

/** Delete containers of removed local nodes once Docker is reachable again. Quiet while it is down. */
export async function pruneStaleLocalContainers(): Promise<number> {
  const s = await readStore();
  const list = s.staleLocalContainers ?? [];
  if (!list.length) return 0;
  const left: typeof list = [];
  let removed = 0;
  for (const c of list) {
    try {
      // By name first (what node-runtime creates), then by the recorded id.
      await withDockerTimeout(() => removeLocalContainer(containerName(c.nodeId)), 60_000, 'removeContainer');
      if (c.runtimeId) await withDockerTimeout(() => removeLocalContainer(c.runtimeId!), 60_000, 'removeContainer');
      removed++;
      log.info('left-behind node container deleted', { id: c.nodeId });
    } catch (err) {
      left.push(c);
      if (!isDockerUnavailable(err) && Date.now() - lastStalePruneFailure > 3_600_000) {
        lastStalePruneFailure = Date.now();
        log.warn('could not delete a left-behind node container; retrying', { id: c.nodeId, err: (err as Error).message });
      }
    }
  }
  if (removed) {
    const fresh = await readStore();
    fresh.staleLocalContainers = (fresh.staleLocalContainers ?? []).filter((c) => left.some((l) => l.nodeId === c.nodeId));
    await writeStore(fresh);
  }
  return removed;
}

/** "Retry now" on the removal card (T1): run the current removal step immediately, skipping backoff. */
export async function retryRemovalNow(id: string): Promise<{ ok: boolean; error?: string }> {
  try {
    const node = await mustGet(id);
    if (!node.removalStage) throw new Error('This node is not being removed.');
    if (removalsInFlight.has(id)) throw new Error('The removal is running right now. Try again in a minute.');
    await advanceRemoval(id, { force: true });
    const after = await getNode(id);
    if (after?.removalError) return { ok: false, error: after.removalError.message };
    if (after?.pendingHostCleanup) return { ok: false, error: after.pendingHostCleanup.reason };
    return { ok: true };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

/** Manual "withdraw bond now" (same as letting the poller do it once due). */
export async function withdrawBondNow(id: string): Promise<{ ok: boolean; error?: string }> {
  try {
    const node = await mustGet(id);
    const blocked = withdrawBondBlocker(node.removalStage, Boolean(node.pendingHostCleanup));
    if (blocked) throw new Error(blocked);
    if (node.removalStage === 'unbonding' && (await bondIsLocked(node))) {
      throw new Error(`The bond unlocks at ${new Date(Date.parse(node.unbondsAt!) + 15_000).toLocaleTimeString()}.`);
    }
    if (removalsInFlight.has(id)) throw new Error('The removal is running right now. Try again in a minute.');
    await advanceRemoval(id, { force: true });
    const after = await getNode(id);
    if (after && !after.pendingHostCleanup) throw new Error(after.removalError?.message ?? 'The removal is running right now. Try again in a minute.');
    return { ok: true };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

/**
 * The user says the node's server no longer exists: the removal goes on without it from any stage
 * (`continues`), or ends here when only the server cleanup was left (forgetServerStep). The node
 * owner address stays in retiredNodeOwners, like any removed node.
 */
export async function forgetServerNow(id: string): Promise<{ ok: boolean; continues?: boolean; error?: string }> {
  try {
    const node = await mustGet(id);
    const waiting = node.removalStage === 'sweep' && Boolean(node.pendingHostCleanup) && !removalsInFlight.has(id);
    const step = forgetServerStep({
      target: node.target,
      removalStage: node.removalStage,
      pendingHostCleanup: waiting,
      keyEmpty: waiting && (await keyIsEmpty(node.operatorAddress)),
    });
    if (typeof step === 'object') throw new Error(step.refuse);
    if (step === 'continue') {
      // A daemon that still runs would keep serving a closed node. Only its own certificate counts:
      // the address may belong to someone else by now.
      if (node.host && node.tlsSha256 && (await nodePageLoads(node.host, node.port, undefined, node.tlsSha256))) {
        throw new Error(`The node is still responding at ${node.host}:${node.port}. Reconnect to the server to finish removal. If you are retiring the server, turn it off at your provider before trying again.`);
      }
      log.warn('removal continues without the server (user: server is gone)', { id, host: node.host, stage: node.removalStage });
      await updateNode(id, { serverGone: true, removalError: undefined });
      // A step that is running sees the mark when it ends (advanceRemoval).
      void advanceRemoval(id, { force: true }).catch((err: unknown) => log.error('removal step failed — will retry on next poll', { id, err: (err as Error).message }));
      return { ok: true, continues: true };
    }
    log.warn('node removed without server cleanup (user: server is gone)', { id, host: node.host, ports: node.pendingHostCleanup?.ports });
    await addEvent({
      kind: 'node-removed',
      title: `Node ${node.moniker} removed`,
      subtitle: `Funds were already returned to your wallet. Server cleanup was skipped (${node.host ?? 'server'})`,
      relatedNodeId: id,
    });
    await removeNode(id, { forget: true });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

// ─── Server liveness (Q0598) ───
// A status check for a node whose server is down cost ~80 s (three SSH attempts for the chain read,
// a chain read through another server, three more for the node probe), and the window, the poller
// and the CLI all ran it against the same dead server at once: a call waited 240 s+ and the node
// read 'online' from its chain listing the whole time (rc10 S4). A server that did not answer is now
// remembered for a minute: status answers 'not live' at once and chain commands skip it.

// ─── Live status ───

// ─── Status checks at scale ───
// A check holds an SSH session (and a chain read) for seconds; a dead server holds it up to 90 s.
// 1,000 nodes asked for at once (the Overview primes every node, the poller walks them all) would
// open 1,000 sessions. Checks for one node share the one in flight, and at most
// STATUS_CHECKS_AT_ONCE run together across the app.
// A server with many nodes also gets at most STATUS_CHECKS_PER_SERVER at once: sshd drops
// handshakes past its MaxStartups (10 by default), which would read as "server down".
export const STATUS_CHECKS_AT_ONCE = 16;
export const STATUS_CHECKS_PER_SERVER = 4;
const statusSlots = limitConcurrency(STATUS_CHECKS_AT_ONCE);
const serverSlots = keyedLimit(STATUS_CHECKS_PER_SERVER);
const statusShare = keyedShare();
const trafficReadings = new WeakMap<NodeLiveStatus, TrafficReading>();
const previousTraffic = new Map<string, TrafficReading>();

/** Chain values of the last round are good enough to look at. `fresh`: a person asked for them now. */
const FRESH_MS = 2_000;

/** Changes that invalidate a status read, including a replacement container at the same node ID. */
function statusTarget(node: DeployedNode | null): string | undefined {
  if (!node) return undefined;
  return JSON.stringify([node.target, node.host, node.sshPort, node.remoteUrl, node.port, node.tlsSha256, node.nodePda, node.operatorAddress,
    node.runtimeId, node.imageTag, node.startedAt, node.removalStage, node.status === 'offline']);
}

/** The node whose page is open in the window (NODES_VIEWING); null when none is. */
let viewedNode: string | null = null;

/**
 * The window says which node page it shows. A background round reads the container log tail only for that node:
 * it read 60 lines of every node's log each round, over Docker or SSH, and sent them with each status (Mac eff5:
 * ~27 KB a status, 50-65 KB a minute with 2 nodes, also while hidden). A page or command that asks reads it as before.
 */
export function setViewedNode(id: string | null): void {
  viewedNode = typeof id === 'string' && id ? id : null;
}

export async function liveStatus(id: string, opts: { fresh?: boolean; chainAgeMs?: number; background?: boolean } = {}): Promise<NodeLiveStatus> {
  // A refresh uses a fresh chain read when it starts the scan and joins any scan already in flight.
  return statusShare(id, async () => {
    const node = await getNode(id);
    const server = node?.target === 'remote' && node.host ? `remote:${node.host.toLowerCase()}` : 'local';
    return serverSlots(server, () =>
      statusSlots(async () => {
        const current = await mustGet(id);
        const target = statusTarget(current);
        const login = getSSH(id);
        const status = await liveStatusRaw({ ...current }, opts.fresh ? FRESH_MS : opts.chainAgeMs ?? viewAgeMs('nodes'), !opts.background || viewedNode === id);
        // An in-deploy placeholder is useful on screen only. It never updates readings or a verdict.
        if (status.deploying) return keepDeployVerification(status, verifiedDeployments.get(id));
        if (isDeploying(id) || statusTarget(await getNode(id)) !== target || login !== getSSH(id)) {
          return { nodeId: id, superseded: true, reachable: false, sessionsUnread: true, sessions: 0, bytesIn: 0, bytesOut: 0,
            uptimeMs: 0, logTail: [], activeSubscriptions: [], linkedPlans: [] };
        }
        // Only a value read now is filed: the remembered one would look freshly read.
        const readNow = status.revenueDVPN !== undefined && !status.revenueReadAt;
        const earned = readNow
          ? recordReading(current, Date.now(), Math.round(status.revenueDVPN! * 1_000_000), {
              slot: status.chainHeight,
              fees: status.feesAccruedDVPN === undefined ? undefined : Math.round(status.feesAccruedDVPN * 1_000_000),
            })
          : lifetimeEarned(id);
        if (readNow) checkPayments(current);
        if (earned !== undefined) status.earnedDVPN = earned / 1_000_000;
        // Shared views and the persisted verdict must use the same evidence, including the actual age of a cached listing.
        const visible = keepDeployVerification(status, verifiedDeployments.get(id));
        await settleCutChange(id, status).catch((err: unknown) => log.warn('a change that was cut off is not settled yet', { id, err: (err as Error).message }));
        await applyVerdict(id, visible, target, login).catch((err: unknown) => log.warn('saving the node verdict failed', { id, err: (err as Error).message }));
        if (!trafficReadings.has(status)) noteSessionsRead(id, false);
        const reading = trafficReadings.get(status);
        if (reading && visible !== status) trafficReadings.set(visible, reading);
        const store = await readStore();
        const wallet = store.wallet?.address;
        const latest = store.nodes.find((item) => item.id === id);
        if (wallet && latest && nodeBelongsTo(latest, wallet, store)) {
          broadcast(IPC.NODES_LIVE_STATUS, { wallet, nodeId: id, status: visible });
        }
        return visible;
      }),
    );
  });
}

/** Neither the node nor an SSH server answers at the node's address, while this computer is online. */
async function serverIsGone(node: DeployedNode): Promise<boolean> {
  if (!node.host || !(await thisComputerIsOnline())) return false;
  return serverLooksGone({ host: node.host, nodePort: node.port, sshPort: getSSH(node.id)?.port ?? node.sshPort, tlsSha256: node.tlsSha256 });
}

async function thisComputerIsOnline(): Promise<boolean> {
  if (internetSeenRecently()) return true;
  try {
    await withRetry(async () => {
      const conn = await connection();
      return withRpcTimeout(() => conn.getSlot(), RPC_QUERY_TIMEOUT_MS, 'getSlot');
    }, 'getSlot', 2);
    noteInternetSeen();
  } catch (err) {
    const message = (err as Error).message;
    if (errorProvesInternet(message)) noteInternetSeen();
    else log.debug('no answer from Solana; servers are not judged until this computer is online', { err: message });
  }
  return internetSeenRecently();
}

/**
 * A change that was cut off (connection lost, app closed, chain too slow) is neither done nor undone. What
 * clients get is what the chain has, so the record follows that; HNS is not on chain and follows the config
 * on the server. Settled when the config and the chain agree; until then a start can still bring the change.
 * A later change that works also brings in what this one left on the server, so it does not clear the mark.
 */
async function settleCutChange(id: string, status: NodeLiveStatus): Promise<void> {
  const node = await getNode(id);
  if (!node?.changePending || node.removalStage || configChange.current(id)) return;
  const patch: Partial<DeployedNode> = {};
  const { chainPrices: prices, chainProtocols: protocols, chainUri } = status;
  if (prices) Object.assign(patch, { gigabytePriceDVPN: prices.perGb, hourlyPriceDVPN: prices.perHour, leaseHourlyPriceDVPN: prices.leasePerHour });
  if (protocols?.length) {
    const primary = protocols.includes(node.serviceType) ? node.serviceType : protocols[0];
    Object.assign(patch, { serviceType: primary, serviceTypes: protocols.length > 1 ? [primary, ...protocols.filter((p) => p !== primary)] : undefined });
  }
  const address = chainUri ? new URL(chainUri).hostname.replace(/^\[|\]$/g, '') : undefined;
  if (address) patch.remoteUrl = address;
  if (status.answers !== undefined && prices && protocols && address) {
    const config = await withHost(node, async (rt) => nodeConfigFacts(await rt.readFile(homePathsFor(await cliLayoutOf(rt)).nodeConfig)));
    patch.handshakeDns = config.handshakeDns;
    const same =
      (['perGb', 'perHour', 'leasePerHour'] as const).every((k) => config.prices[k] === Number(displayToBase(prices[k]))) &&
      protocolMask(config.services as VpnServiceType[]) === protocolMask(protocols) &&
      config.address === address;
    if (same) patch.changePending = undefined;
  }
  if (configChange.current(id) || (await getNode(id))?.removalStage) return; // a new change began while this was read
  await updateNode(id, patch);
}

/** node-runtime's message for a server whose Docker is installed but stopped. */
const DOCKER_STOPPED_ON_SERVER = /^Docker is not running on /;

const verdictBusy = new Set<string>();

/**
 * Turn one status answer into the node's state: online, or not live with an Activity entry.
 * Q0598: this ran only in the background poller, which a dead server's slow checks starved (rc10: one
 * verdict after 16 min, rc11: none in 13 min) while the window and CLI got 'not live' answers in ms.
 * Now every caller applies it; one at a time per node so two callers can't add the event twice.
 */
async function applyVerdict(id: string, status: NodeLiveStatus, target: string | undefined, login: SSHCredentials | undefined): Promise<void> {
  if (verdictBusy.has(id)) return;
  verdictBusy.add(id);
  try {
    const node = (await readStore()).nodes.find((n) => n.id === id);
    if (!node || node.removalStage || isDeploying(id) || configChange.current(id) || statusTarget(node) !== target || getSSH(id) !== login) return;
    if (status.reachable && node.status !== 'online' && node.status !== 'offline') {
      log.info('node online', { id, moniker: node.moniker });
      await transition(id, 'online');
      await addEvent({ kind: 'node-online', title: `Node ${node.moniker} is online`, subtitle: status.chainStatus ? 'Listed on Solana devnet' : 'The node answers', relatedNodeId: id });
    } else if ((node.status === 'online' || (node.status === 'loading' && node.registeredOnChain)) && !status.configChange && provesNotLive(status)) {
      // 'loading' too: a node that never came up after a start read "Starting" forever.
      // A failed chain read (RPC 429, no SSH session: T9 h) is unknown, not 'not live' (Q0602);
      // a server just seen not answering is not live (Q0598).
      const began = startedAt.get(id) ?? steadyFromWall(node.startedAt ?? node.createdAt);
      const sinceStart = began === undefined ? Infinity : steadyNow() - began;
      if (sinceStart > (node.status === 'loading' ? STARTING_GRACE_MS : 120_000)) {
        const why = nodeHealth({ ...node, status: 'error' }, status).detail;
        log.info('node not live', { id, moniker: node.moniker, why });
        await transition(id, 'error');
        await addEvent({ kind: 'node-unreachable', title: `Node ${node.moniker} is down`, subtitle: why, relatedNodeId: id });
      }
    }
  } finally {
    verdictBusy.delete(id);
  }
}

/** The offset between the chain's clock and this one changes only when a clock is set: one read in 10 minutes. */
const CLOCK_AGE_MS = 10 * 60_000;

/**
 * Everything the chain says about this node, over plain RPC: no Docker, no SSH, so it is the same
 * for a server that is off or has no login. When no RPC answers, the last revenue read is shown with
 * its time, never 0.00.
 */
async function chainFacts(node: DeployedNode, status: NodeLiveStatus, maxAgeMs: number): Promise<void> {
  try {
    if (node.nodePda) {
      const [{ node: chain, slot, readAt }, params, clockOffset] = await Promise.all([
        readNodeAccount(node.nodePda, { maxAgeMs }),
        readProgramParams(),
        chainClockOffset({ maxAgeMs: Math.max(maxAgeMs, CLOCK_AGE_MS) }),
      ]);
      // A remembered answer says nothing about the connection now.
      if (Date.now() - readAt < 10_000) noteInternetSeen();
      noteFeeRate(params.feeBps);
      status.chainHeight = slot;
      status.chainCheckedAt = readAt;
      if (chain) {
        status.chainAddress = chain.address;
        status.chainStatus = chain.status === 1 ? 'listed' : 'delisted';
        // On this computer's clock, so every comparison with Date.now() (status, screens) is right when it is off.
        status.lastStatusAt = chainSecondsAsLocal(chain.listedAt, clockOffset);
        status.listingExpiresAt = chainSecondsAsLocal(chain.listedAt + params.nodeListingTtlSeconds, clockOffset);
        status.revenueDVPN = baseToDisplay(chain.revenue);
        status.feesAccruedDVPN = baseToDisplay(chain.feesAccrued);
        status.bondDVPN = baseToDisplay(chain.bond);
        status.protocolBits = chain.protocols;
        status.chainProtocols = protocolsFromBits(chain.protocols).map((p) => p.type);
        status.chainPrices = {
          perGb: baseToDisplay(chain.prices.perGb),
          perHour: baseToDisplay(chain.prices.perHour),
          leasePerHour: baseToDisplay(chain.prices.leasePerHour),
        };
        status.chainUri = chain.uri;
      } else {
        status.chainStatus = node.registeredOnChain ? 'not-found' : 'not-opened';
        // Closed and unbonding: the bond waits in its own account. Without it Overview read "1.00+" (round 3, R5).
        if (node.unbondingPda && (node.removalStage === 'close' || node.removalStage === 'unbonding' || node.removalStage === 'withdraw-bond')) {
          const unbonding = await readUnbonding(node.unbondingPda, { maxAgeMs }).catch((err: unknown) => {
            log.debug('returning bond not read', { id: node.id, err: (err as Error).message });
            return undefined;
          });
          if (unbonding) status.bondDVPN = baseToDisplay(unbonding.amount);
        }
      }
    } else {
      status.chainStatus = 'not-opened';
    }
  } catch (err) {
    log.warn('node chain read failed', { id: node.id, err: (err as Error).message });
    status.error = `Solana could not be read: ${(err as Error).message}`;
  }
  await refreshNodeBalances(node, maxAgeMs);
  if (status.revenueDVPN !== undefined) {
    if (node.chainRevenueDVPN !== status.revenueDVPN || !node.chainRevenueAt) {
      await updateNode(node.id, { chainRevenueDVPN: status.revenueDVPN, chainRevenueAt: new Date().toISOString() });
    } else if (Date.now() - Date.parse(node.chainRevenueAt) > 10 * 60_000) {
      await noteReadAt(node.id, { chainRevenueAt: new Date().toISOString() });
    }
  } else if (status.chainStatus === undefined && node.registeredOnChain) {
    const last = node.chainRevenueAt ? { dvpn: node.chainRevenueDVPN ?? 0, at: node.chainRevenueAt } : lastRevenue(node.id);
    if (last) {
      status.revenueDVPN = last.dvpn;
      status.revenueReadAt = last.at;
    }
  }
}

async function liveStatusRaw(node: DeployedNode, maxAgeMs: number, withLogs = true): Promise<NodeLiveStatus> {
  const id = node.id;
  const leases = openLeaseCount(id);
  const status: NodeLiveStatus = {
    nodeId: id,
    ...(leases > 0 ? { openLeases: leases } : {}),
    checkedAt: Date.now(),
    reachable: false,
    sessionsUnread: true,
    sessions: 0,
    bytesIn: 0,
    bytesOut: 0,
    // Set below from the container's own start time. 0 = not known (shown as a dash): the time the app
    // last started the node would count an outage in after a crash, a server reboot or a Docker restart.
    uptimeMs: 0,
    logTail: [],
    activeSubscriptions: [],
    linkedPlans: [],
    configChange: configChange.current(id),
    sshDisconnected: node.target === 'remote' && !hasSSH(id) ? true : undefined,
    hnsImageOutdated: hnsImageOutdated(node) || undefined,
  };
  // A deploy writes the node key to ctl/keys/owner.json and runs open_node with it outside the
  // chain queue. A chain read here would rewrite and then DELETE that key under the deploy
  // ("open_node: reading key file …/ctl/keys/owner.json: no such file"), which happened every
  // time the My Nodes page was open during a remote deploy. The deploy reports its own progress.
  if (isDeploying(id)) return { ...status, deploying: true, sessionsUnread: true };
  await chainFacts(node, status, maxAgeMs);
  if (!node.removalStage || node.removalStage === 'redeem') {
    try {
      // The rest of the check is read after a copy of the database: 25 s stay free for it.
      const copyBy = Date.now() + HOST_PROBE_TIMEOUT_MS - 25_000;
      await runHostProbe((signal) => withHost(node, async (rt) => {
        if (node.host) noteHostUp(node.host);
        const running = await rt.isRunning(true);
        signal.throwIfAborted();
        // Paused, or in a restart loop: Docker says running, the node serves nobody (P3-1).
        const held = running ? rt.heldAfterCheck?.() : undefined;
        status.answers = running && !held;
        if (held) status.error = held === 'paused' ? 'The node container is paused (docker pause). Unpause it, or restart the node.' : 'The node container keeps restarting. Its logs say why: see Container logs.';
        if (status.answers) {
          try {
            const since = await rt.startedAtMs();
            signal.throwIfAborted();
            if (since !== undefined) status.uptimeMs = Math.max(1, Date.now() - since);
          } catch (err) {
            log.debug('liveStatus: container start time not read', { id, err: (err as Error).message });
          }
          signal.throwIfAborted();
          const rows = await readSessions(id, rt, copyBy, signal).catch((err: unknown) => {
            signal.throwIfAborted();
            log.debug('sessions read failed', { id, err: (err as Error).message });
            return undefined;
          });
          signal.throwIfAborted();
          if (rows) {
            delete status.sessionsUnread;
            noteSessionsRead(id, true);
            const counters: TrafficReading['sessions'] = new Map();
            for (const row of rows) {
              const session = summarizeSession(row);
              if (!session) continue;
              const created = num(row.created_at ?? row.createdAt ?? row.started_at ?? row.startedAt);
              counters.set(session.id, { received: session.bytesIn, sent: session.bytesOut, createdMs: created > 1e12 ? created : created * 1000 });
              if (sessionIsOpen(row.status)) status.activeSubscriptions.push(session);
            }
            status.sessions = liveSessions(rows).length;
            trafficReadings.set(status, { ts: Date.now(), startedAt: node.startedAt, sessions: counters });
            for (const s of status.activeSubscriptions) {
              status.bytesIn += s.bytesIn;
              status.bytesOut += s.bytesOut;
            }
          }
          // Leases the daemon watches (providers pre-paying this node per hour).
          const positions = await daemonPositions(rt).catch((err: unknown) => {
            log.debug('positions read failed', { id, err: (err as Error).message });
            return undefined;
          });
          signal.throwIfAborted();
          if (positions) {
            status.uncollectedDVPN = baseToDisplay(uncollected(positions));
            status.uncollectedLeaseDVPN = baseToDisplay(uncollected(positions, 'lease'));
            status.vouchersReadAt = Date.now();
            status.payers = payers(positions);
            recordLeases(id, Date.now(), leaseInputs(positions));
            void settleLeaseEnds(id, (lease) => readLease(lease, { maxAgeMs: everyMs('settle') }));
            noticeLeases(positions);
            recordUsers(id, positions);
            status.linkedPlans = positions
              .map((p) => summarizeLease(p as Record<string, unknown>))
              .filter((l): l is NodePlanLink => !!l);
          }
          const connected = status.sessionsUnread ? undefined : connectedUsers(id);
          if (connected) {
            status.users = connected.users;
            status.unnamedSessions = connected.unnamed;
            for (const s of status.activeSubscriptions) s.user = connected.byId.get(s.id);
          }
          if (node.handshakeDns) {
            const probe = await hnsProbe(rt).catch((err: unknown) => {
              log.debug('hnsd probe failed', { id, err: (err as Error).message });
              return undefined;
            });
            signal.throwIfAborted();
            status.hnsdRunning = probe?.hnsd;
            status.hnsRouting = probe?.routing;
            if (probe) status.hnsSync = { ...hnsSyncState(probe.sync), height: probe.sync?.height, ageSec: probe.sync?.ageSec };
            // hnsd came up after all (slow first start): drop the stale "not running" reason.
            if (status.hnsdRunning && node.hnsdError) await updateNode(id, { hnsdError: undefined });
          }
        } else {
          delete status.sessionsUnread;
        }
        if (withLogs) {
          const logs = await rt.logs(60);
          signal.throwIfAborted();
          status.logTail = logs;
        }
        // A status read shares the server's kept SSH connection (node-runtime keptConnections).
      }, signal, { reuse: true }), node.host ?? 'the node server');
    } catch (err) {
      const message = (err as Error).message;
      status.error = status.error ?? message;
      if (status.answers !== undefined) {
        // isRunning answered; only a later read (sessions) failed.
        log.debug('node probe incomplete', { id, err: message });
      } else if (node.target === 'local' && isDockerUnavailable(err)) {
        status.dockerUnavailable = true;
      } else if (node.target === 'remote') {
        const host = node.remoteUrl || node.host;
        const verdict = host ? await probeStatusPort({ host, port: node.port, tlsSha256: node.tlsSha256 }).catch((error: unknown) => {
          log.debug('public node check failed', { id, err: (error as Error).message });
          return 'unknown' as const;
        }) : 'unknown';
        if (verdict === 'node-up') {
          status.answers = true;
          noteInternetSeen();
        } else if (verdict === 'node-down') {
          noteInternetSeen();
          status.publicEndpointDown = true;
          status.error = `The node's public port ${node.port} refused the connection.`;
        } else if (DOCKER_STOPPED_ON_SERVER.test(message)) {
          // The server answered and said its Docker is stopped, and the node's own port does not answer: the node is
          // not running (Docker's live-restore would have kept the port answering: node-up above). Its port alone is
          // often silent, not refused, as Docker's forwarding rules outlive it: the node read "online" for ever
          // (chaos engineOff, runs 50927196491 and 50936464241).
          status.answers = false;
        }
      }
    }
  }
  // Up means the node itself answered. The listing alone proved nothing: a deleted server's node
  // stays listed for 24 h. It can only take "reachable" away, when users cannot find the node.
  if (node.target === 'local' && status.answers) {
    const relayDown = await relayDownFor(node);
    status.relayDown = relayDown === true || undefined;
    status.relayUnknown = relayDown === undefined || undefined;
    status.usersBlocked = usersBlockedAt(node.remoteUrl, node.port) || undefined;
  }
  status.reachable = status.answers === true && listingState(status) !== 'not-listed' && !status.relayDown && !status.relayUnknown && !status.usersBlocked;
  return status;
}

function num(v: unknown): number {
  const n = typeof v === 'string' ? Number(v) : typeof v === 'number' ? v : 0;
  return Number.isFinite(n) ? n : 0;
}

function summarizeSession(raw: Record<string, unknown>): NodeSession | null {
  const id = String(raw.id ?? raw.ID ?? raw.session_id ?? '');
  if (!id) return null;
  const subscriber = String(raw.client ?? raw.peer ?? raw.owner ?? raw.channel ?? raw.position ?? '');
  const started = num(raw.started_at ?? raw.startedAt ?? raw.created_at ?? raw.createdAt);
  const usage = raw.usage && typeof raw.usage === 'object' ? raw.usage as Record<string, unknown> : {};
  const peerId = raw.peer_id ?? raw.peerId;
  return {
    id,
    protocol: typeof raw.protocol === 'string' ? raw.protocol : undefined,
    peerId: typeof peerId === 'string' ? peerId : undefined,
    position: typeof raw.subject === 'string' ? raw.subject : undefined,
    meteredSeconds: usage.seconds != null ? num(usage.seconds) : undefined,
    subscriber,
    subscriberShort: subscriber ? `${subscriber.slice(0, 6)}…${subscriber.slice(-4)}` : '—',
    bytesIn: num(usage.rx_bytes ?? usage.rxBytes ?? raw.rx ?? raw.rx_bytes ?? raw.download_bytes ?? raw.bytes_in),
    bytesOut: num(usage.tx_bytes ?? usage.txBytes ?? raw.tx ?? raw.tx_bytes ?? raw.upload_bytes ?? raw.bytes_out),
    durationSeconds: started ? Math.max(0, Math.floor(Date.now() / 1000 - (started > 1e12 ? started / 1000 : started))) : 0,
    status: raw.status !== undefined ? String(raw.status) : undefined,
  };
}

/**
 * Payments the daemon holds as vouchers and has not redeemed on chain yet, in base units and before
 * the protocol fee. A closed position is left out: what it did not redeem can no longer be collected.
 */
export function uncollected(positions: readonly unknown[], only?: 'lease'): number {
  let sum = 0;
  for (const p of positions) {
    const raw = (p ?? {}) as Record<string, unknown>;
    if (String(raw.status ?? raw.Status ?? '').toLowerCase() === 'closed') continue;
    if (only && String(raw.kind ?? raw.Kind ?? '').toLowerCase() !== only) continue;
    sum += Math.max(0, num(raw.cumulative ?? raw.Cumulative) - num(raw.redeemed ?? raw.Redeemed));
  }
  return sum;
}

/** The users (wallet addresses) with a payment channel open at the node. One user can have several channels: every reconnect may open one. */
export function payers(positions: readonly unknown[]): string[] {
  const users = new Set<string>();
  for (const p of positions) {
    const raw = (p ?? {}) as Record<string, unknown>;
    // A channel being closed is a user who has left: its deposit is on its way back.
    if (String(raw.status ?? raw.Status ?? '').toLowerCase() !== 'open') continue;
    if (String(raw.kind ?? raw.Kind ?? '').toLowerCase() === 'lease') continue;
    users.add(String(raw.owner ?? raw.Owner ?? raw.address ?? raw.Address ?? ''));
  }
  return [...users];
}

/** A daemon position of kind "lease" → the Leases card row (null for channels). */
function summarizeLease(raw: Record<string, unknown>): NodePlanLink | null {
  const kind = String(raw.kind ?? raw.Kind ?? '').toLowerCase();
  if (kind !== 'lease') return null;
  const id = String(raw.address ?? raw.Address ?? '');
  if (!id) return null;
  const escrow = num(raw.escrow ?? raw.Escrow);
  const redeemed = num(raw.redeemed ?? raw.Redeemed);
  const opened = num(raw.openedAt ?? raw.opened_at ?? raw.OpenedAt);
  const openedMs = opened > 1e12 ? opened : opened * 1000;
  const mode = raw.mode ?? raw.Mode;
  return {
    id,
    denom: 'tDVPN',
    price: baseToDisplay(Math.max(0, escrow - redeemed)),
    escrowDVPN: raw.escrow != null || raw.Escrow != null ? baseToDisplay(escrow) : undefined,
    redeemedDVPN: raw.redeemed != null || raw.Redeemed != null ? baseToDisplay(redeemed) : undefined,
    durationDays: opened ? Math.max(0, Math.floor((Date.now() - openedMs) / 86_400_000)) : 0,
    openedAtMs: openedMs > 0 ? openedMs : undefined,
    paymentMode: mode === 0 || mode === '0' ? 'Voucher' : mode === 1 || mode === '1' ? 'Stream' : undefined,
    owner: typeof raw.owner === 'string' ? raw.owner : undefined,
    provider: typeof raw.provider === 'string' ? raw.provider : undefined,
    status: raw.status !== undefined ? String(raw.status) : undefined,
  };
}

/** Leases on this node as the program stores them (`lease search --node`). */
export async function nodeLeases(id: string): Promise<NodePlanLink[]> {
  const node = await mustGet(id);
  if (!node.nodePda) throw new Error('This node is not on chain yet.');
  const leases = await withChainCtl(node, (rt) => searchLeases(rt, node.nodePda!));
  return leases.map(leaseLink);
}

export function leaseLink(l: ChainLease): NodePlanLink {
  const openedMs = l.openedAt ? (l.openedAt > 1e12 ? l.openedAt : l.openedAt * 1000) : 0;
  return {
    id: l.address,
    denom: 'tDVPN',
    price: baseToDisplay(Math.max(0, l.escrow - (l.redeemed ?? 0))),
    escrowDVPN: baseToDisplay(l.escrow),
    redeemedDVPN: l.redeemed === undefined ? undefined : baseToDisplay(l.redeemed),
    durationDays: openedMs ? Math.max(0, Math.floor((Date.now() - openedMs) / 86_400_000)) : 0,
    provider: l.provider,
    status: l.status !== undefined ? String(l.status) : undefined,
  };
}

export function historyFor(id: string, window: MetricsWindow): MetricsSample[] {
  return history(id, window);
}

// ─── Poller ───

let preparedPoller = false;

/** Servers whose removals move on at the same time. On one server they go one by one. */
const REMOVAL_SERVERS_AT_ONCE = 4;
const removalSlots = limitConcurrency(REMOVAL_SERVERS_AT_ONCE);
const removingOn = new Set<string>();

/** Move the removals on, by server. One dead server used to hold up the bonds of every other node. */
export function removalRound(steps: ReadonlyArray<readonly [server: string, step: () => Promise<unknown>]>): void {
  const byServer = new Map<string, Array<() => Promise<unknown>>>();
  for (const [server, step] of steps) byServer.set(server, [...(byServer.get(server) ?? []), step]);
  for (const [server, queue] of byServer) {
    if (removingOn.has(server)) continue; // its last round still runs
    removingOn.add(server);
    void removalSlots(async () => {
      for (const step of queue) await step();
    })
      .catch((err: unknown) => log.warn('removal round failed; the next poll goes on', { server, err: (err as Error).message }))
      .finally(() => removingOn.delete(server));
  }
}

/** Every account the node checks of one round look at, in one go: 1,000 nodes cost 30 calls. */
async function readRound(nodes: readonly DeployedNode[]): Promise<void> {
  const maxAgeMs = chainAgeMs();
  // One node with a damaged record must not cost the others their reading.
  const reads = await Promise.allSettled(nodes.filter((n) => n.registeredOnChain && !n.removalStage).map(async (n) => readAccounts(nodeAccounts(n), { maxAgeMs })));
  const failed = reads.filter((r) => r.status === 'rejected');
  if (failed.length) log.warn('node accounts not read this round', { nodes: failed.length, err: ((failed[0] as PromiseRejectedResult).reason as Error).message });
}

/** Register the node check with the scheduler, and pick up what the last run of the app left unfinished. */
export function startPoller(): void {
  if (preparedPoller) return;
  preparedPoller = true;
  void prepareEarnings();
  void resumePayments().catch((err: unknown) => log.warn('payments of removed nodes not resumed', { err: (err as Error).message }));
  void prepareUsage();
  void listNodes().then((nodes) => {
    for (const n of nodes) {
      const began = steadyFromWall(n.startedAt);
      if (began !== undefined) startedAt.set(n.id, began);
      if (n.removalStage) {
        // A record saved before the Q0328 fix can still say "online"; correct it now,
        // not only at the next stage advance (which may be an hour away while unbonding).
        const fixed = statusWhileRemoving(n.removalStage, n.status);
        const normalise = fixed === n.status ? Promise.resolve() : updateNode(n.id, { status: fixed });
        void normalise.catch((err: unknown) => log.warn('resume removal failed', { id: n.id, err: (err as Error).message }));
      }
    }
    removalRound(nodes.filter((n) => n.removalStage).map((n) => [n.target === 'remote' && n.host ? n.host : 'local', () => advanceRemoval(n.id).catch((err: unknown) => log.warn('resume removal failed', { id: n.id, err: (err as Error).message }))]));
  }).catch((err: unknown) => log.warn('nodes not read at start-up; the poll resumes removals', { err: (err as Error).message }));
  registerJob('nodes', pollNodesNow);
}

/** One round over all nodes: removals go on, the others are checked. */
export async function pollNodesNow(): Promise<void> {
  await pruneStaleLocalContainers().catch((err: unknown) => log.warn('stale container prune failed', { err: (err as Error).message }));
  const checkOne = async (node: DeployedNode): Promise<void> => {
    try {
      if (isDeploying(node.id)) return;
      if (node.removalStage) {
        await advanceRemoval(node.id);
        // NM-C9 (a): this branch skipped the clear below, so a removal step that failed while the
        // app had no SSH kept its red "Status check failed" banner an hour after it succeeded.
        pollFailures.delete(node.id);
        await clearNodeError(node.id, 'Status check'); // also one saved before a restart
        return;
      }
      if (!node.registeredOnChain) return await settleCutDeploy(node);
      const silent = silentRounds.get(node.id);
      if (silent && silent.n >= SILENT_ROUNDS_BEFORE_SLOWING && isHidden() && Date.now() - silent.at < paceMs('hidden')) return;
      const status = await liveStatus(node.id, { chainAgeMs: pollChainAgeMs(node.status, chainAgeMs()), background: true });
      if (status.superseded || status.deploying) return;
      if (node.target === 'remote' && status.answers === undefined && status.error) silentRounds.set(node.id, { n: (silent?.n ?? 0) + 1, at: Date.now() });
      else silentRounds.delete(node.id);
      const reading = trafficReadings.get(status);
      const transfer = reading && observedTransfer(previousTraffic.get(node.id), reading, everyMs('nodes') * 3);
      if (reading) previousTraffic.set(node.id, reading);
      else previousTraffic.delete(node.id);
      if (transfer) recordTraffic(node.id, reading?.ts ?? Date.now(), transfer.received + transfer.sent);
      // Only a read list, or a node that is down, says how many sessions are open: a 0 for anything else would be made up.
      if (reading || (status.answers === false && !status.sessionsUnread)) recordSample({
        nodeId: node.id,
        ts: reading?.ts ?? Date.now(),
        transfer,
        peers: status.sessions,
        bytesIn: status.bytesIn,
        bytesOut: status.bytesOut,
        // Only a value read now: saving the remembered one again would make it look freshly read.
        earningsUdvpn: status.revenueReadAt ? 0 : Math.round((status.revenueDVPN ?? 0) * 1_000_000),
        chainHeight: status.chainHeight,
        reachable: status.reachable,
      });
      // The online / not-live verdict is applied inside liveStatus (applyVerdict), for every caller.
      pollFailures.delete(node.id);
      await clearNodeError(node.id, 'Status check'); // also one saved before a restart
    } catch (err) {
      // One miss is noise; three in a row is something the user must see (fix F).
      const n = (pollFailures.get(node.id) ?? 0) + 1;
      pollFailures.set(node.id, n);
      log.debug('poll node failed', { id: node.id, n, err: (err as Error).message });
      // A failed removal step is on the removal card already; it is no status check.
      if (n === 3 && !node.removalStage) {
        log.warn('status check keeps failing', { id: node.id, err: (err as Error).message });
        await noteNodeError(node.id, 'Status check', err).catch((e: unknown) => log.warn('saving node error failed', { id: node.id, err: (e as Error).message }));
      }
    }
  };
  const nodes = await listNodes();
  await readRound(nodes);
  // Not waited for: a removal can take minutes (a dead server, an image to load), and the next status round must not.
  removalRound(nodes.filter((n) => n.removalStage).map((n) => [n.target === 'remote' && n.host ? n.host : 'local', () => checkOne(n)]));
  // Status checks run side by side: one at a time, 1,000 nodes took hours a pass (a dead server alone
  // holds a check up to 90 s). liveStatus caps them at STATUS_CHECKS_AT_ONCE app-wide, so this queues
  // rather than opening 1,000 sessions.
  // One write batch for the round (write-batch.ts): its writers share pages, each commit wrote them again.
  await inWriteBatch(() => Promise.all(nodes.filter((n) => !n.removalStage).map((n) => checkOne(n))));
}

export function stopPoller(): void {
  previousTraffic.clear();
  stopScheduler();
  preparedPoller = false;
}

// ─── Stuck-node housekeeping ───

/**
 * The app was closed in the middle of this deploy. Before, such a node on a server read "Starting" for good,
 * with the bond on its key or in the program. Opened on chain: it is a finished node that only has to be
 * started. Not opened: "Deploy failed", which says how to get the money back.
 */
async function settleCutDeploy(node: DeployedNode): Promise<void> {
  const account = node.nodePda ? await nodeAccountState(node.nodePda) : 'missing';
  if (account === 'unknown' || isDeploying(node.id)) return; // asked again at the next round
  if (account === 'exists') {
    log.info('a deploy that was cut off had opened its node', { id: node.id, nodePda: node.nodePda });
    await updateNode(node.id, { registeredOnChain: true, status: 'error' });
  } else if (node.status !== 'error') {
    await updateNode(node.id, { status: 'error' });
  }
}

/** The node of an unfinished deploy is on chain after all: remove it the normal way, which returns the bond. */
export async function removeIfOpened(node: DeployedNode): Promise<boolean> {
  if (!node.nodePda || (await nodeAccountState(node.nodePda)) !== 'exists') return false;
  log.info('unfinished deploy has a node on chain; removing it to return the bond', { id: node.id, nodePda: node.nodePda });
  await updateNode(node.id, { registeredOnChain: true });
  await beginRemoval(node.id);
  return true;
}

/**
 * Clear local nodes whose deploy never finished and whose container is not running. The record may say
 * "not on chain" although open_node landed (the app was killed in between), so the chain is asked: a node
 * that exists there goes through the normal removal, which returns its bond. Dropping it here deleted the
 * only key to that bond (devnet, 2026-12-13). Nothing is dropped while the chain cannot be read.
 */
export async function reapStuckNow(): Promise<number> {
  let dropped = 0;
  for (const n of await ownNodes()) {
    if (n.target !== 'local' || n.registeredOnChain || n.removalStage || isDeploying(n.id)) continue;
    const up = n.runtimeId
      ? await withDockerTimeout(() => isRunning(n.runtimeId!), 5_000, 'isRunning').catch((err: unknown) => {
          log.debug('reap: isRunning failed, treating as down', { id: n.id, err: (err as Error).message });
          return false;
        })
      : false;
    if (up) continue;
    if (await removeIfOpened(n)) {
      dropped++;
      continue;
    }
    // Never strand funds: the key is swept back first, and the record (with the
    // only key backup) is dropped only once the key is verifiably empty.
    try {
      if (n.nodePda && (await nodeAccountState(n.nodePda)) === 'unknown') throw new Error('the chain could not be read');
      if (!(await keyIsEmpty(n.operatorAddress))) await sweepNodeKey(n.id);
      if (!(await keyIsEmpty(n.operatorAddress))) throw new Error('key still holds funds after the sweep');
    } catch (err) {
      log.warn('reap: keeping node record, its key is not empty', { id: n.id, err: (err as Error).message });
      continue;
    }
    // An open_node still on its way may have landed before the sweep. With the key empty none can land any more.
    if (n.nodePda && (await nodeAccountState(n.nodePda)) !== 'missing') {
      if (await removeIfOpened(n)) dropped++;
      continue;
    }
    await removeNode(n.id, { forget: true });
    dropped++;
  }
  return dropped;
}

export interface HostLeftover {
  nodeId: string;
  /** Node key owner, when the node is still in the e2e/app records. */
  owner?: string;
  removed: boolean;
  /** Why it was left in place. */
  kept?: string;
}

/**
 * Find and (unless `dryRun`) delete node-home directories a host still holds for
 * nodes this app no longer tracks.
 *
 * Removal abandoned these whenever its host cleanup could not run, and because the
 * node record is the only thing that knows a directory is ours, nothing afterwards
 * could find them — six were sitting on the remote test host. A directory holds the
 * node key, so one is deleted ONLY when no app record claims it and its key is
 * verifiably empty on chain; anything else is reported and left alone.
 */
export async function cleanHostLeftovers(
  creds: SSHCredentials | undefined,
  opts: { dryRun?: boolean } = {},
): Promise<{ host: string; found: HostLeftover[] }> {
  return withWalletScope(() => cleanOwnedHostLeftovers(creds, opts));
}

async function cleanOwnedHostLeftovers(creds: SSHCredentials | undefined, opts: { dryRun?: boolean }): Promise<{ host: string; found: HostLeftover[] }> {
  await assertWalletScope();
  const owned = scopedNodeIds();
  const nodes = await listNodes();
  // Any record at all protects a directory, including one mid-removal or mid-deploy.
  const claimed = new Set(nodes.map((n) => n.id));
  // The target comes from what the CALLER asked for, never from whichever record
  // happens to be first: openRuntime dispatches on `target` alone, so borrowing a
  // local record while `creds` names a remote host would quietly scan — and delete
  // from — THIS machine while reporting the remote host's name.
  const target: NodeDeployTarget = creds ? 'remote' : 'local';
  // Only the shared home base is used below, but the runtime needs a node id for its
  // paths; any node on this same host does, else a placeholder that owns nothing.
  const anchor = nodes.find((n) => n.target === target && (target === 'local' || n.host === creds?.host));
  const rt = await openRuntime(
    {
      id: anchor?.id ?? '00000000-0000-0000-0000-000000000000',
      target,
      host: creds?.host,
      runtimeId: undefined,
    },
    creds,
  );
  try {
    const retired = (await readStore()).retiredNodeOwners ?? {};
    const found: HostLeftover[] = [];
    for (const nodeId of await rt.listHomes()) {
      // The app's own scratch runtimes live here too and are in active use.
      if (isReservedRuntimeHome(nodeId) || !owned?.has(nodeId)) continue;
      const owner = retired[nodeId];
      const claimedByRecord = claimed.has(nodeId);
      // The chain is only consulted once the cheap checks allow a deletion at all.
      const keyEmpty = !claimedByRecord && owner ? await keyIsEmpty(owner) : false;
      const verdict = leftoverVerdict({ claimedByRecord, owner, keyEmpty, dryRun: opts.dryRun });
      if (verdict.act === 'skip') continue;
      if (verdict.act === 'keep') {
        found.push({ nodeId, owner, removed: false, kept: verdict.reason });
        continue;
      }
      await assertWalletScope();
      if ((await readStore()).nodes.some((node) => node.id === nodeId)) continue;
      await rt.removeHomeById(nodeId);
      // Nothing of this node is left anywhere, so the tombstone has no more work to do.
      const s = await readStore();
      if (s.retiredNodeOwners?.[nodeId]) {
        delete s.retiredNodeOwners[nodeId];
        await writeStore(s);
      }
      found.push({ nodeId, owner, removed: true });
    }
    return { host: rt.label, found };
  } finally {
    await rt.close();
  }
}

// ─── Node-role reads (sessions, positions, redemptions, inspect, daemon) ───

async function withRunningDaemon<T>(id: string, fn: (rt: NodeRuntime) => Promise<T>): Promise<T> {
  const node = await mustGet(id);
  return withHost(node, async (rt) => {
    if (!(await rt.isRunning())) throw new Error('The node is not running; start it first.');
    return fn(rt);
  });
}

export const nodeSessions = (id: string) => withRunningDaemon(id, (rt) => daemonSessions(rt));
export const nodeSession = (id: string, sid: string) => withRunningDaemon(id, (rt) => daemonSession(rt, sid));
export const nodePositions = (id: string) => withRunningDaemon(id, (rt) => daemonPositions(rt));
export const nodeRedemptions = (id: string) => withRunningDaemon(id, (rt) => daemonRedemptions(rt));
export const nodeDaemonInfo = (id: string) => withRunningDaemon(id, (rt) => daemonInfo(rt));

/** Close a session the node is serving (also clears a stale peer slot → peer_limit_reached). */
export async function closeNodeSession(id: string, sid: string): Promise<{ ok: boolean; result?: unknown; error?: string }> {
  try {
    const result = await withRunningDaemon(id, (rt) => daemonCloseSession(rt, sid));
    return { ok: true, result };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

/** Verify the node's signed metadata + TLS pin the way a client does, and that it is discoverable. */
/** Does the node answer its own API on its host (inside the container)? Undefined when that cannot be checked. */
export async function nodeAnswersOnHost(node: DeployedNode): Promise<boolean | undefined> {
  try {
    return await withHost(node, async (rt) => {
      if (!(await rt.isRunning())) return false;
      const r = await rt.exec(['curl', '-sk', '-m', '5', '-o', '/dev/null', '-w', '%{http_code}', `https://127.0.0.1:${node.port}/v1/metadata`], 20_000);
      return r.exitCode === 0 && /^[1-5]\d\d$/.test(r.output.trim().slice(-3));
    });
  } catch (err) {
    log.debug('on-host self check unavailable', { id: node.id, err: (err as Error).message });
    return undefined;
  }
}

export async function inspectNodeTrust(id: string): Promise<{
  inspect?: unknown;
  reachable: boolean;
  tlsPinMatches?: boolean;
  discoverable: boolean;
  /** The node answers on its own host (checked only when unreachable from here). */
  answersOnHost?: boolean;
  /** Unreachable from here although the node works on its host and the host firewall is handled: upstream filter. */
  blockedUpstream?: boolean;
  error?: string;
  guidance?: string;
}> {
  const node = await mustGet(id);
  if (!node.nodePda) throw new Error('This node is not on chain yet.');
  // Run from THIS machine, like a client would: a node that is listed but cannot be
  // reached here is invisible to real users too.
  let inspect: unknown;
  let error: string | undefined;
  try {
    inspect = await withChainCtl(node, (rt) => inspectNode(rt, node.nodePda!));
  } catch (err) {
    error = (err as Error).message;
  }
  const reachable = inspect !== undefined;
  const text = JSON.stringify(inspect ?? {});
  const tlsPinMatches = reachable && node.tlsSha256 ? text.toLowerCase().includes(node.tlsSha256.toLowerCase()) : undefined;
  const found = await withChainCtl(node, (rt) =>
    ctl<Array<{ address: string }>>(rt, ['node', 'search', '--owner', node.operatorAddress, '--status', 'listed'], 'searching listed nodes'),
  );
  const answersOnHost = reachable ? undefined : await nodeAnswersOnHost(node);
  // Clients refuse private addresses before connecting, so no firewall change can help (CLI test 2026-12-13).
  const notPublic = !reachable && /address is not public/i.test(error ?? '');
  const blockedUpstream = !reachable && !notPublic && answersOnHost === true;
  const range = `${node.port}–${node.port + nodeBlockSize(node) - 1}`;
  const guidance = reachable
    ? undefined
    : notPublic
      ? `The node advertises ${node.remoteUrl}, which is not a public address, so clients refuse it. Remove it and deploy again with the public IP or domain name of its machine.`
    : blockedUpstream
      ? `The node works on its host (it answers https://127.0.0.1:${node.port} there${node.firewallOpened ? ' and the host ufw rules are in place' : ''}) but clients cannot reach https://${node.remoteUrl}:${node.port}: the block is upstream of the host. Open TCP+UDP ${range} in the cloud provider's firewall / security group (or the router in front of it). The app cannot change that.`
      : answersOnHost === false
        ? `The node does not answer on its own host — check the container logs (nodes.logs); this is not a firewall problem.`
        : `Clients cannot reach https://${node.remoteUrl}:${node.port}. Open TCP+UDP ${range} in your router, the host firewall and the cloud provider firewall.`;
  return { inspect, reachable, tlsPinMatches, discoverable: found.some((n) => n.address === node.nodePda), answersOnHost, blockedUpstream, error, guidance };
}

/**
 * Program parameters + pause mask + the node image's link-time identity,
 * read with a key-less dvpnctl home (read-only; nothing is signed). This computer's Docker,
 * else a connected server (fix A): a Windows-containers-only or stopped Docker refused it even
 * with a Linux server connected (lane 14 Windows, 2026-12-21).
 */
export async function programOverview(): Promise<{ params: unknown; status: unknown; image: unknown }> {
  const rt = await openWalletCtl('00000000-0000-4000-8000-0000000000a0');
  try {
    await rt.prepare();
    await rt.writeFile('ctl/config.toml', ctlConfigToml(await pickRPC({ forRemoteHost: rt.kind === 'remote' })), 0o600);
    const params = await cachedParams(rt);
    const status = await programStatus(rt);
    const image = await ctlVersion(rt);
    return { params, status, image };
  } finally {
    await rt.removeHome().catch((err: unknown) => log.debug('scratch ctl home cleanup failed', { err: (err as Error).message }));
    await rt.close();
  }
}

// ─── SSH reconnect (credentials are memory-only by design) ───

export function hasSSH(nodeId: string): boolean {
  return sshKeyring.has(nodeId);
}

/**
 * Re-attach SSH credentials after an app restart. Verifies them with a real
 * connection, then remembers them (in memory only) for every node on that host,
 * so stalled removals and host operations resume on the next poll.
 */
export async function reconnectHost(
  creds: SSHCredentials,
  opts: { remember?: boolean; keepUnlinked?: boolean } = {},
  expected?: WalletState,
): Promise<{ ok: boolean; nodes: string[]; error?: string; saved?: boolean; saveError?: string }> {
  const session = (await readStore()).wallet;
  if (!session?.address) return { ok: false, nodes: [], error: 'No wallet yet' };
  const changed = { ok: false, nodes: [], error: 'The wallet was changed during reconnect.' };
  if (expected && expected !== session) return changed;
  const hostKey = creds.host.trim().toLowerCase();
  const sameHost = (n: DeployedNode) => n.target === 'remote' && n.host?.trim().toLowerCase() === hostKey;
  // A node rebuilt from the wallet phrase has no login until its folder on the server was found (adopt.ts):
  // with a login but the wrong folder, a removal would leave the real container running.
  if (!opts.keepUnlinked && (await ownNodes()).some(n => sameHost(n) && n.needsServer && (!n.sshPort || n.sshPort === creds.port))) {
    const { adoptHost } = await import('./adopt');
    const a = await adoptHost(creds, opts, session);
    return { ok: a.outcome === 'reconnected', nodes: [...a.alreadyListed, ...a.adopted], error: a.outcome === 'reconnected' ? undefined : a.message, saved: a.saved, saveError: a.saveError };
  }
  const { testSSHConnection } = await import('./ssh');
  const t = await testSSHConnection(creds);
  if (!t.ok) return { ok: false, nodes: [], error: t.message };
  const nodes = (await ownNodes()).filter(n => sameHost(n) && (n.sshPort ?? 22) === creds.port && !n.needsServer);
  if ((await readStore()).wallet !== session) return changed;
  for (const n of nodes) {
    sshKeyring.set(n.id, creds);
    if (n.serverGone) await updateNode(n.id, { serverGone: undefined }); // it answers: clean it up after all
    // force: the user just supplied the credentials the cleanup was waiting for.
    if (n.removalStage) void advanceRemoval(n.id, { force: true }).catch((err: unknown) => log.warn('resume removal after reconnect failed', { id: n.id, err: (err as Error).message }));
  }
  // NM032: keep the login (encrypted) only when the user asked to, and only after it worked.
  let saved: boolean | undefined;
  let saveError: string | undefined;
  if (opts.remember) {
    try {
      await saveLogin(creds, session);
      saved = true;
    } catch (err) {
      saved = false;
      saveError = (err as Error).message;
      log.warn('could not save server login', { host: creds.host, err: saveError });
    }
  }
  broadcast(IPC.NODES_CHANGED, null);
  return { ok: true, nodes: nodes.map((n) => n.moniker), saved, saveError };
}

/**
 * NM032: at start-up, give every remote node the login its host has in the vault, so nodes
 * whose user ticked "Remember logins" are manageable without a Reconnect after a restart.
 * Never connects anything; the poller uses the logins on its next tick.
 */
export async function applySavedLogins(): Promise<number> {
  let applied = 0;
  for (const n of await listNodes()) {
    if (n.target !== 'remote' || !n.host || sshKeyring.has(n.id)) continue;
    if (n.needsServer) continue; // see reconnectHost
    const owner = n.keySource?.wallet ?? await payoutAddress(n.id);
    if (!owner) continue;
    const creds = await savedLoginFor(n.host, n.sshPort, owner);
    if (!creds) continue;
    sshKeyring.set(n.id, creds);
    applied += 1;
  }
  if (applied) log.info('saved server logins applied', { nodes: applied });
  return applied;
}

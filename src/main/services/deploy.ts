import { BrowserWindow, safeStorage } from 'electron';
import crypto from 'node:crypto';
import os from 'node:os';
import { PublicKey, type Keypair } from '@solana/web3.js';
import {
  MULTI_PROTOCOL_MIN_IMAGE,
  MULTI_PROTOCOL_READY,
  NODE_BOND_BASE,
  PROTOCOLS,
  baseToDisplay,
  blockSizeFor,
  blocksOverlap,
  displayToBase,
  explorerTx,
  nodeBlockSize,
  normalizeProtocols,
  protocolMask,
} from './chain';
import { CTL_HOME, NODE_HOME, dockerHealth, resolveImageTag } from './docker';
import { PREBUILT_IMAGE_TAG } from './prebuilt-image';
import { pickRPC } from './solana-client';
import { getSettings } from './settings';
import { readStore, writeStore } from './store';
import { addEvent } from './events';
import { appKeypair, fetchBalances, generateNodeKey, sendFrom, tokenAccount } from './wallet';
import { keypairToJson } from './keys';
import { sealText } from './app-password';
import { encodeKeypairBackup } from './node-backup';
import { KEY_TAKEN_MESSAGE, claimNodeKey, keyTakenByPayment, reserveNodeKey } from './node-keys';
import { recordReading } from './earnings';
import { ensureNodePersisted, rememberSSH, removeNode, updateNode, getNode, beginRemoval, markDeploying, finishDeployment, portsToClose } from './node-manager';
import { nodeBelongsTo } from './wallet-scope';
import { openRuntime, isRemoteRuntime, type NodeRuntime } from './node-runtime';
import { FITTED, allocateServicePorts, blockPorts, fitTunnel, patchNodeConfig, patchTopConfig, pinServicePorts, rpcId } from './node-config';
import { cliLayoutOf, ctlConfigToml, ctlPriorityFee, isRateLimited, nodePda, openNode, programParams, showNode, type ChainNode } from './dvpnctl';
import { binariesFor, homePathsFor, translateArgs } from './cli-layout';
import { failedDeployVerdict, isPublicIPv4, nodeUri, publicHostProblem, recoverFundedDeploy } from './validate';
import { captureLocalSpecs, publishNodeSpecs } from './node-specs';
import { resolveCountry, resolveOwnCountry, resolveOwnPublicIp } from './geoip';
import { log } from './logger';
import { saveLogin } from './ssh-vault';
import { nodePageLoads } from './host-liveness';
import { checkOwnPort, networkStatus } from './network-check';
import { checkFromOutside } from './outside-check';
import { relayForDeploy, relayHere } from './relay';
import { hnsdNotRunningMessage, waitForHnsd } from './hnsd';
import { chainClockOffset, chainSecondsAsLocal } from './chain-read';
import { networkBlocked, networkOpen } from '../../shared/network';
import { assertPrices } from '../../shared/price';
import { DEPLOY_PHASE_ORDER, IPC, type DeploymentVerification, type DeployPhase, type DeployProgress, type DeployRequest, type DeployedNode, type SSHCredentials } from '../../shared/types';

/**
 * Deploy orchestration — Sentinel dVPN node on the Solana program (devnet).
 *
 * One sequence for local (Docker Desktop) and remote (SSH + Docker) targets,
 * through NodeRuntime:
 *   1. preflight   app wallet holds ≥ SEED_SOL + fees and ≥ 1 tDVPN bond;
 *                  port block P..P+4 free; Docker reachable (remote: installed)
 *   2. image       build node-manager/dvpnd:devnet if missing
 *   3. fund        one tx: SOL + 1 tDVPN app wallet → node key (ATA created)
 *   4. init        `dvpnd init --role node` → node id, TLS pin; node key written
 *                  over the generated key (the node key IS the on-chain owner)
 *   5. configure   pin every protocol's public port into the block, strip
 *                  REALITY, RPC + redeem threshold, dvpnctl home
 *   6. open        `dvpnctl node open-node` (bond 1 tDVPN) signed by the node key
 *   7. start       container with the whole block published tcp+udp
 *   8. verify      daemon lists itself (Node.status = 1, fresh listedAt)
 * A failure after funding reclaims the funds (or, after open_node, starts
 * the resumable removal), so nothing is ever stranded.
 */

/** SOL sent to each node key: rent (node ≈0.0032, ATA ≈0.002) + fees for ~a year of hourly heartbeats. */
const NODE_SEED_SOL = 0.05;
/** Headroom the app wallet must keep for the funding tx itself. */
const DEPLOY_SOL_BUFFER = 0.01;
const VERIFY_TIMEOUT_MS = 180_000;

type ProgressFn = (p: DeployProgress) => void;
/** Every deploy frame also reaches the renderer, whichever entry (IPC, CLI) started the job. */
function broadcastProgress(p: DeployProgress): void {
  void readStore().then((store) => {
    if (!p.wallet || store.wallet?.address !== p.wallet) return;
    for (const win of BrowserWindow.getAllWindows()) win.webContents.send(IPC.DEPLOY_PROGRESS, p);
  }).catch((err: unknown) => log.warn('deploy progress could not be sent', { err: (err as Error).message }));
}
type PushFn = (phase: DeployPhase, percent: number, message: string, log: string, extras?: Partial<DeployProgress>) => void;

interface RunningJob {
  jobId: string;
  cancel: () => void;
  abort: AbortController;
  onProgress: ProgressFn;
  lockKey: string;
  /** Its result is known; only the clean-up (return of funds, history) still runs. */
  finished?: boolean;
  /** Resolves when the job is gone and its server is free. */
  released: Promise<void>;
}

const jobs = new Map<string, RunningJob>();
const starting = new Set<string>();

/** Also true while a finished deploy still returns money. */
export const deploysRunning = (): boolean => jobs.size > 0 || starting.size > 0;

// ─── Funding held for deploys that have not funded yet ───
// Deploys to different servers run side by side. Each one checked the wallet alone, so ten deploys
// against a wallet that covers six all passed and four failed later, half-built. A deploy now holds
// its share (one node's SOL + bond) from its balance check until it has funded its key or ended.
const unfundedDeploys = new Map<string, number>();

/** Hold one node's funding; the returned release is safe to call more than once. */
function holdFunding(wallet: string): () => void {
  unfundedDeploys.set(wallet, (unfundedDeploys.get(wallet) ?? 0) + 1);
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    const remaining = (unfundedDeploys.get(wallet) ?? 1) - 1;
    if (remaining) unfundedDeploys.set(wallet, remaining);
    else unfundedDeploys.delete(wallet);
  };
}

/** Whether the wallet covers `deploys` nodes (this one plus those still holding funding). */
export function walletCoversDeploys(bal: { sol: number; dvpn: number }, deploys: number, needSol: number, needDvpn: number): boolean {
  // In whole lamports and base units: in decimals 0.05 + 0.01 is a little more than 0.06, and a wallet with exactly 0.06 was refused.
  return Math.round(bal.sol * 1e9) >= Math.round(needSol * 1e9) * deploys && Math.round(bal.dvpn * 1e6) >= Math.round(needDvpn * 1e6) * deploys;
}
// Last DeployProgress per job, kept so CLI clients can poll `deploy.status`.
const lastProgress = new Map<string, DeployProgress>();
/** The balance read before a deploy: past this, the deploy is refused (H5b). */
const BALANCE_CHECK_MS = 30_000;

const TERMINAL_PHASES = new Set<DeployProgress['phase']>(['done', 'error', 'cancelled']);

export function getDeployProgress(jobId: string): DeployProgress | null {
  return lastProgress.get(jobId) ?? null;
}

export function listDeployProgress(): DeployProgress[] {
  return Array.from(lastProgress.values());
}

/** Kept for the startup hook; settings are read live now. */
export async function primeDeploySettings(): Promise<void> {
  await getSettings();
}

/** First non-internal IPv4 that is not a virtual adapter — the host clients dial for a local node. */
export function defaultLocalHost(): string {
  const ifaces = os.networkInterfaces();
  const candidates: string[] = [];
  for (const [name, addrs] of Object.entries(ifaces)) {
    if (/vEthernet|WSL|docker|Hyper-V|VirtualBox|VMware|Loopback|tailscale|ZeroTier/i.test(name)) continue;
    for (const a of addrs ?? []) {
      if (a.family === 'IPv4' && !a.internal) candidates.push(a.address);
    }
  }
  return candidates[0] ?? '127.0.0.1';
}

/** One server however its address was typed: the deploy lock and the port overlap check must agree (audit 19). */
export const sameServer = (a: string | undefined, b: string | undefined): boolean => !!a?.trim() && a.trim().toLowerCase() === b?.trim().toLowerCase();

/**
 * What a deploy started now can do. Several protocols need the multi-protocol node image, and one the app can check
 * (prebuilt): the deploy screens and the CLI offer exactly what startDeploy accepts. Before, a source-built image was
 * offered several protocols and every such deploy was refused.
 */
export async function deployCapabilities(): Promise<{ multiProtocol: boolean; imageTag: string; singleProtocolWhy?: string }> {
  if (!MULTI_PROTOCOL_READY) return { multiProtocol: false, imageTag: PREBUILT_IMAGE_TAG, singleProtocolWhy: 'This version runs one protocol per node.' };
  if (process.env.SNM_MULTI_PROTOCOL !== '1' && (await getSettings()).nodeImageSource === 'source') {
    return { multiProtocol: false, imageTag: PREBUILT_IMAGE_TAG, singleProtocolWhy: `Several protocols need the prebuilt node image ${MULTI_PROTOCOL_MIN_IMAGE} or later; Settings uses a source-built image.` };
  }
  return { multiProtocol: true, imageTag: PREBUILT_IMAGE_TAG };
}

export async function startDeploy(req: DeployRequest, onProgress: ProgressFn): Promise<{ jobId: string; nodeId: string }> {
  const lockKey = req.target === 'remote' ? `remote:${req.ssh?.host.trim().toLowerCase() ?? ''}` : 'local';
  if (starting.has(lockKey)) throw new Error('A deployment is already being prepared on this host.');
  // Any throw before the job is running gives back the funding it held at its balance check.
  const hold = { release: () => {} };
  starting.add(lockKey);
  try {
    const expected = req.walletAddress ?? (await readStore()).wallet?.address;
    return await startDeployHeld(req, onProgress, hold, expected, lockKey);
  } catch (err) {
    hold.release();
    throw err;
  } finally {
    starting.delete(lockKey);
  }
}

async function startDeployHeld(
  req: DeployRequest,
  onProgress: ProgressFn,
  hold: { release: () => void },
  expected: string | null | undefined,
  lockKey: string,
): Promise<{ jobId: string; nodeId: string }> {
  const jobId = crypto.randomUUID();
  const nodeId = crypto.randomUUID();

  // A batch starts the next node of a server as soon as the last one reported its result: let that job clean up first.
  const ending = [...jobs.values()].filter((j) => j.lockKey === lockKey && j.finished).map((j) => j.released);
  if (ending.length) await Promise.race([Promise.all(ending), new Promise((r) => setTimeout(r, 180_000).unref?.())]);
  for (const j of jobs.values()) {
    if (j.lockKey === lockKey) {
      throw new Error(
        req.target === 'remote'
          ? `A node is already being deployed to ${req.ssh?.host}. Please wait for it to finish, or cancel it from the bar at the top of the window.`
          : 'A node is already being deployed on this computer. Please wait for it to finish, or cancel it from the bar at the top of the window.',
      );
    }
  }

  const store = await readStore();
  if (!store.wallet?.address) {
    throw new Error('You need a wallet first. Create, restore or import a wallet before deploying a node.');
  }
  const deployWallet = store.wallet.address;
  if (deployWallet !== expected) throw new Error('The connected wallet changed. Check the wallet and try again.');
  // The protocols to serve, primary first. Several need the multi-protocol node image.
  const protocols = normalizeProtocols(req.serviceTypes?.length ? req.serviceTypes : [req.serviceType]);
  if (protocols[0] !== req.serviceType) throw new Error('The primary protocol must be the first one listed.');
  if (protocols.length > 1 && !MULTI_PROTOCOL_READY) {
    throw new Error('This version runs one protocol per node. Pick a single protocol.');
  }
  if (protocols.length > 1 && process.env.SNM_MULTI_PROTOCOL !== '1' && (await getSettings()).nodeImageSource === 'source') {
    throw new Error(`Several protocols need the prebuilt node image ${MULTI_PROTOCOL_MIN_IMAGE} or later; a source-built image cannot be checked. Switch Settings → Node image source to prebuilt, or pick a single protocol.`);
  }
  const blockSize = blockSizeFor(protocols);
  if (req.target === 'remote' && !req.ssh?.host?.trim()) throw new Error('SSH credentials (with a host) are required for a remote deploy.');
  if (!req.moniker?.trim()) throw new Error('A moniker (node name) is required.');
  if (req.nodeKey !== undefined && req.nodeKey !== 'separate' && req.nodeKey !== 'wallet') throw new Error('The node key must be "separate" or "wallet".');
  const prices = basePrices(req); // throws on zero / NaN before anything is spent
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error('This computer cannot encrypt the node key backup (no OS keychain). Deploy cancelled before any funds moved.');
  }

  if (!Number.isInteger(req.port) || req.port < 1024 || req.port + blockSize - 1 > 65535) {
    throw new Error(`The port must be a whole number between 1024 and ${65535 - blockSize + 1}. The node uses ${blockSize} ports starting there.`);
  }
  const MAX_LOCAL_NODES = 3;
  // Nodes being removed whose container is already gone (stage past 'stop')
  // no longer occupy the host: they hold neither a slot nor their port block.
  const occupiesHost = (n: DeployedNode) => !n.removalStage || n.removalStage === 'redeem' || n.removalStage === 'stop';
  const sameHost = store.nodes.filter(
    (n) =>
      occupiesHost(n) &&
      (req.target === 'local' ? n.target === 'local' : n.target === 'remote' && sameServer(n.host, req.ssh?.host)),
  );
  if (req.target === 'local' && sameHost.length >= MAX_LOCAL_NODES) {
    throw new Error(`This computer already has ${sameHost.length} nodes, which is the maximum (${MAX_LOCAL_NODES}). Remove one first.`);
  }
  const overlap = sameHost.find((n) => blocksOverlap(req.port, blockSize, n.port, nodeBlockSize(n)));
  if (overlap) {
    const theirs = nodeBlockSize(overlap);
    const label = nodeBelongsTo(overlap, deployWallet, store) ? `node "${overlap.moniker}"` : 'an existing node';
    throw new Error(
      `Ports ${req.port}–${req.port + blockSize - 1} overlap ${label} (${overlap.port}–${overlap.port + theirs - 1}). Pick a first port outside that range.`,
    );
  }

  // Balance preflight — fail before any work if the wallet cannot fund the node, counting what the
  // other running deploys still have to take (held before the await, so two starts can't both pass).
  const needSol = NODE_SEED_SOL + DEPLOY_SOL_BUFFER;
  const needDvpn = baseToDisplay(NODE_BOND_BASE);
  const releaseFunding = holdFunding(deployWallet);
  hold.release = releaseFunding;
  let bal;
  let balanceTimer: NodeJS.Timeout | undefined;
  try {
    // H5b (cli-os 50917465768, macOS with no way to devnet): this read had no deadline of its own and the first
    // deploy.start gave no answer for over 60 s. A deploy is refused within 30 s instead; nothing has been paid.
    bal = await Promise.race([
      fetchBalances(deployWallet),
      new Promise<never>((_, reject) => {
        balanceTimer = setTimeout(() => reject(new Error(`no RPC server answered within ${BALANCE_CHECK_MS / 1000} s`)), BALANCE_CHECK_MS);
      }),
    ]);
  } catch (err) {
    releaseFunding();
    throw new Error(`Could not check your wallet balance before deploying. Check your connection and try again. Details: ${(err as Error).message}`);
  } finally {
    clearTimeout(balanceTimer);
  }
  const reserved = unfundedDeploys.get(deployWallet) ?? 1;
  const othersWaiting = reserved - 1;
  if (othersWaiting > 0 && !walletCoversDeploys(bal, reserved, needSol, needDvpn) && walletCoversDeploys(bal, 1, needSol, needDvpn)) {
    releaseFunding();
    throw new Error(
      `Your wallet holds ${Number(bal.sol.toFixed(9))} SOL and ${Number(bal.dvpn.toFixed(6))} tDVPN, which the ${othersWaiting} deploy${othersWaiting === 1 ? '' : 's'} already running still need. ` +
        `Each node takes ${Number(needSol.toFixed(9))} SOL and ${needDvpn} tDVPN. Wait for them to finish or add funds.`,
    );
  }
  if (!walletCoversDeploys(bal, 1, needSol, needDvpn)) {
    releaseFunding();
    throw new Error(
      `Your wallet needs at least ${Number(needSol.toFixed(9))} SOL and ${needDvpn} tDVPN to start a node ` +
        `(${needDvpn} tDVPN is the node's bond, returned when you remove it; ${NODE_SEED_SOL} SOL pays its rent and fees). ` +
        `You have ${Number(bal.sol.toFixed(9))} SOL and ${Number(bal.dvpn.toFixed(6))} tDVPN.`,
    );
  }

  // From the wallet phrase there are no words to save: the wallet's own phrase gives this key back.
  const fromWallet = req.nodeKey === 'wallet' ? await reserveNodeKey() : undefined;
  if (fromWallet) {
    hold.release = () => {
      releaseFunding();
      fromWallet.release();
    };
  }
  const { mnemonic: nodeMnemonic, address: operatorAddress, keypair: nodeKp } = fromWallet ? { ...fromWallet, mnemonic: undefined } : await generateNodeKey();
  // The address clients dial: an explicit public host/DNS wins (a VPS behind a
  // load balancer or with a DNS name), else the SSH host, else this machine's public IP.
  const explicitHost = stripToHost(req.remoteUrl ?? '');
  // The host is written into TOML and into the on-chain URI: hostnames / IP literals only.
  // A typed private address (192.168.x.x, localhost) is refused here, before anything is paid:
  // the node would be funded and opened, and no client could use it.
  const hostProblem = explicitHost ? publicHostProblem(explicitHost) : undefined;
  if (hostProblem) throw new Error(hostProblem);
  // Local: the public IP, because clients refuse a node whose address is not public. The LAN
  // IP is only a last resort (no lookup answered) and is logged as unreachable from outside.
  let host = explicitHost || (req.target === 'remote' ? req.ssh!.host : '');
  if (!host) {
    // A working relay is used by itself, unless users are known to get in without it.
    const relay = await relayHere();
    if (relay?.working && !(await usersGetIn())) host = relay.publicIp;
  }
  if (!host) {
    const lan = defaultLocalHost();
    host = isPublicIPv4(lan) ? lan : (await resolveOwnPublicIp()) ?? lan;
    if (!isPublicIPv4(host)) log.warn('local deploy: no public IP found; clients will refuse this node until --host is set', { host });
  }

  const node: DeployedNode = {
    id: nodeId,
    name: req.moniker,
    moniker: req.moniker,
    target: req.target,
    host: req.ssh?.host,
    sshPort: req.ssh?.port,
    sshUser: req.ssh?.username,
    status: 'loading',
    region: req.target === 'remote' ? req.ssh?.host ?? 'Remote' : 'This device',
    createdAt: new Date().toISOString(),
    operatorAddress,
    balanceDVPN: 0,
    balanceSOL: 0,
    port: req.port,
    gigabytePriceDVPN: req.gigabytePriceDVPN,
    hourlyPriceDVPN: req.hourlyPriceDVPN,
    leaseHourlyPriceDVPN: req.leaseHourlyPriceDVPN ?? req.hourlyPriceDVPN,
    priceMode: 'flat',
    serviceType: req.serviceType,
    // Single-protocol records stay exactly as before (no list, the default five-port block).
    ...(protocols.length > 1 ? { serviceTypes: protocols, portCount: blockSize } : {}),
    registeredOnChain: false,
    remoteUrl: stripToHost(host),
    handshakeDns: req.handshakeDns === true,
    ...(fromWallet ? { keySource: fromWallet.source } : {}),
  };
  if ((await readStore()).wallet?.address !== deployWallet) throw new Error('The wallet was changed during deployment.');
  // Encrypted backup of the node key so withdrawals / removal work without SSH. In the same save as the
  // record: an app closed between two saves left a node that could never be removed.
  const backup = nodeMnemonic ? sealText(nodeMnemonic).toString('base64') : encodeKeypairBackup(keypairToJson(nodeKp));
  (await readStore()).nodeBackups[nodeId] = backup;
  await ensureNodePersisted(node, deployWallet);
  // The backup rode on the store object of the moment (audit 18). Nothing is paid unless the store holds it now: a
  // funded key without its backup could never be swept or removed.
  if ((await readStore()).nodeBackups[nodeId] !== backup) {
    await removeNode(nodeId, { forget: true });
    throw new Error('The node key backup could not be saved. Deploy cancelled before any funds moved.');
  }
  markDeploying(nodeId, true);
  if (req.target === 'remote' && req.ssh) rememberSSH(nodeId, req.ssh);
  // Saved before the deploy runs: an app closed mid-deploy then still has the login its cleanup needs after restart.
  if (req.target === 'remote' && req.ssh && req.rememberLogin) {
    try {
      await saveLogin(req.ssh);
    } catch (err) {
      log.warn('could not save server login; it is used for this session only', { host: req.ssh.host, err: (err as Error).message });
    }
  }

  await addEvent({
    kind: 'deploy-started',
    wallet: deployWallet,
    title: `Deploying ${req.moniker}`,
    subtitle: req.target === 'remote' ? `Remote, ${req.ssh?.host}` : 'Local device',
    relatedNodeId: nodeId,
  });

  let cancelled = false;
  const abort = new AbortController();
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  jobs.set(jobId, {
    jobId,
    cancel: () => {
      cancelled = true;
      abort.abort();
    },
    abort,
    onProgress,
    lockKey,
    released,
  });

  // The phrase rides only the first non-error frame (modal opens at once) and
  // the terminal 'done' frame — never every frame.
  let mnemonicEmitted = false;
  let confirmedPercent = 0;
  const push: PushFn = (phase, percent, message, logLine, extras = {}) => {
    if (cancelled) return;
    const previous = lastProgress.get(jobId);
    if (previous && TERMINAL_PHASES.has(previous.phase) && phase !== previous.phase) return;
    if (previous && !TERMINAL_PHASES.has(phase) && DEPLOY_PHASE_ORDER.indexOf(phase) < DEPLOY_PHASE_ORDER.indexOf(previous.phase)) {
      phase = previous.phase;
      message = previous.message;
    }
    const carry = nodeMnemonic !== undefined && phase !== 'error' && phase !== 'cancelled' && (!mnemonicEmitted || phase === 'done');
    if (carry) mnemonicEmitted = true;
    confirmedPercent = phase === 'done' ? 100 : Math.max(confirmedPercent, Math.min(99, percent));
    const progress: DeployProgress = {
      jobId,
      nodeId,
      wallet: deployWallet,
      phase,
      percent: confirmedPercent,
      message,
      log: scrubLog(logLine),
      ...(carry ? { mnemonicForBackup: nodeMnemonic, operatorAddress } : {}),
      ...extras,
    };
    lastProgress.set(jobId, progress);
    const job = jobs.get(jobId);
    if (job && TERMINAL_PHASES.has(phase)) job.finished = true;
    if (TERMINAL_PHASES.has(phase)) {
      setTimeout(() => {
        if (lastProgress.get(jobId) === progress) lastProgress.delete(jobId);
      }, 60_000).unref?.();
    }
    broadcastProgress(progress);
    try {
      onProgress(progress);
    } catch (err) {
      log.warn('deploy progress callback failed', { jobId, err: (err as Error).message });
    }
  };

  void (async () => {
    let stage: 'pre-fund' | 'funded' | 'opened' = 'pre-fund';
    try {
      const verification = await runDeploy(req, node, nodeKp, deployWallet, host, prices, push, () => cancelled, abort.signal, (s) => {
        stage = s;
        if (s !== 'pre-fund') releaseFunding(); // its funds have left the wallet: the balance shows it now
      });
      if (cancelled) throw new Error('cancelled');
      finishDeployment(nodeId, verification, node.target === 'remote' ? node.host : undefined);
      const unreachable = verification.publicReachable === false;
      const doneTitle = unreachable ? 'Listed, but users cannot connect' : verification.publicReachable ? 'Node is online' : 'Node is listed';
      const outcome = { unreachable, verification };
      push('done', 100, doneTitle, `[${ts()}] ${node.moniker} is listed on Solana devnet (${protocols.join(', ')}).${unreachable ? ` Its address ${host} does not answer. Open Network to see why.` : ''}`, outcome);
      const logEventError = (err: unknown) => log.warn('deployment activity could not be recorded', { nodeId, err: (err as Error).message });
      await addEvent({
        kind: 'deploy-succeeded',
        title: unreachable ? `Node ${node.moniker} is listed, but users cannot connect` : verification.publicReachable ? `Node ${node.moniker} is online` : `Node ${node.moniker} is listed`,
        subtitle: req.target === 'remote' ? `Remote, ${req.ssh?.host}` : 'Local device',
        relatedNodeId: nodeId,
      }).catch(logEventError);
      await addEvent({ kind: 'node-started', title: `Node ${node.moniker} started`, subtitle: node.region ?? '', relatedNodeId: nodeId }).catch(logEventError);
      void publishNodeSpecs(nodeId, { force: true })
        .then((r) => (r.ok ? push('done', 100, doneTitle, `[${ts()}] Specs memo published, ${r.txHash}`, outcome) : log.warn('specs publish skipped', { nodeId, err: r.error })))
        .catch((err: unknown) => log.warn('specs publish threw', { nodeId, err: (err as Error).message }));
    } catch (err) {
      const msg = cancelled ? 'Deploy cancelled.' : ((err as Error).message ?? 'Unknown error');
      log.error('deploy failed', { id: nodeId, stage, err: msg });
      if (!cancelled) push('error', 0, 'Deployment failed', `[${ts()}] ${msg}`);
      await addEvent({ kind: 'deploy-failed', title: `Deployment failed: ${node.moniker}`, subtitle: msg.slice(0, 180), relatedNodeId: nodeId });
      await recoverFailedDeploy(nodeId, stage, req.ssh).catch((rerr: unknown) =>
        log.error('failed-deploy recovery errored — node kept for manual removal', { nodeId, err: (rerr as Error).message }),
      );
    } finally {
      releaseFunding();
      fromWallet?.release();
      jobs.delete(jobId);
      markDeploying(nodeId, false);
      release();
    }
  })();

  return { jobId, nodeId };
}

/**
 * Nothing may be stranded by a failed deploy:
 *   pre-fund → drop the node record;
 *   funded   → sweep the node key's SOL + tDVPN back to the app wallet, drop the record;
 *   opened   → the node exists on chain with a bond: start the normal
 *              (resumable) removal, which delists, closes, unbonds and sweeps.
 */
async function recoverFailedDeploy(nodeId: string, stage: 'pre-fund' | 'funded' | 'opened', creds?: SSHCredentials): Promise<void> {
  markDeploying(nodeId, false);
  const node = await getNode(nodeId);
  if (!node) return;
  const mgr = await import('./node-manager');
  if (stage === 'funded' && node.nodePda) {
    // open_node may have LANDED even though dvpnctl did not return (cancelled or
    // timed out mid-confirm). The chain decides, not the stage variable, read over
    // plain RPC: dvpnctl runs on local Docker, where a remote node's image is absent.
    const verdict = failedDeployVerdict(await mgr.nodeAccountState(node.nodePda));
    if (verdict === 'keep') {
      await updateNode(nodeId, { status: 'error' });
      throw new Error('could not read the chain to tell whether the node was opened; the record and node key are kept — remove the node later to reclaim the funds');
    }
    if (verdict === 'opened') stage = 'opened';
  }
  if (stage === 'opened') {
    await updateNode(nodeId, { registeredOnChain: true });
    await beginRemoval(nodeId); // resumable: delist → close → unbond → withdraw → sweep
    return;
  }
  const cleanup = (): Promise<void> =>
    removeContainerAndHome(node, creds).catch(async (err: unknown) => {
      log.warn('failed-deploy container cleanup failed', { nodeId, err: (err as Error).message });
      // The record may be dropped below; the event is the user's only trace of a leftover (fix F).
      await addEvent({
        kind: 'deploy-failed',
        title: `Cleanup after the failed deploy of ${node.moniker} did not finish`,
        subtitle: `${node.target === 'remote' ? `On ${node.host}: ` : ''}${(err as Error).message}`.slice(0, 180),
        relatedNodeId: nodeId,
      });
    });
  if (stage === 'funded') {
    // The key is swept before the folder goes: open_node may still land until the key is empty (validate.ts).
    const keep = async <T>(p: Promise<T>): Promise<T> => {
      try {
        return await p;
      } catch (err) {
        await updateNode(nodeId, { status: 'error' }); // the record and its key backup keep the funds reachable
        throw err;
      }
    };
    const outcome = await keep(recoverFundedDeploy({
      sweep: async () => {
        // 'funded' is set just before the payment, so the key may be empty (payment refused): nothing to sweep then.
        const before = await fetchBalances(node.operatorAddress);
        if (before.dvpnBase > 0n || before.hasTokenAccount || before.lamports > 0) await mgr.sweepNodeKey(nodeId);
      },
      keyEmpty: async () => {
        const bal = await fetchBalances(node.operatorAddress);
        return !(bal.dvpnBase > 0n || bal.hasTokenAccount || bal.lamports > 10_000);
      },
      removeIfOpened: () => mgr.removeIfOpened(node),
      nodeState: async () => (node.nodePda ? mgr.nodeAccountState(node.nodePda) : 'missing'),
      removeHome: cleanup,
    }));
    if (outcome === 'removal') return;
  } else {
    await cleanup();
  }
  await removeNode(nodeId, { forget: true });
}

async function removeContainerAndHome(node: DeployedNode, creds?: SSHCredentials): Promise<void> {
  const rt = await openRuntime(node, creds);
  try {
    await rt.removeContainer();
    if (node.firewallOpened) await rt.closePorts(await portsToClose(node, [...Array(nodeBlockSize(node))].map((_, i) => node.port + i))).catch((err: unknown) => log.warn('firewall rule removal skipped', { id: node.id, err: (err as Error).message }));
    await rt.removeHome();
  } finally {
    await rt.close();
  }
}

async function runDeploy(
  req: DeployRequest,
  node: DeployedNode,
  nodeKp: Keypair,
  deployWallet: string,
  host: string,
  prices: { perGb: number; perHour: number; leasePerHour: number },
  push: PushFn,
  isCancelled: () => boolean,
  signal: AbortSignal,
  setStage: (s: 'pre-fund' | 'funded' | 'opened') => void,
): Promise<DeploymentVerification> {
  const cancelCheck = () => {
    if (isCancelled()) throw new Error('cancelled');
  };
  const protocols = normalizeProtocols(req.serviceTypes?.length ? req.serviceTypes : [req.serviceType]);
  const blockSize = blockSizeFor(protocols);
  const ports = blockPorts(req.port, blockSize);
  const allPorts = [ports.api, ...ports.service];
  const servicePorts = allocateServicePorts(req.port, protocols, blockSize).byType;

  // ── 1. preflight ──
  if (req.target === 'local') {
    push('docker-check', 4, 'Checking Docker', `[${ts()}] Checking that Docker is running…`);
    const health = await dockerHealth();
    if (!health.reachable) {
      throw new Error(`Docker is not running. Open Docker Desktop, wait for it to start, then try again. Details: ${health.error}.`);
    }
    push('docker-check', 6, 'Docker is running', `[${ts()}] Docker ${health.version}`);
    captureLocalSpecs()
      .then((specs) => updateNode(node.id, { specs }))
      .catch((err: unknown) => log.warn('local spec capture failed', { id: node.id, err: (err as Error).message }));
  } else {
    push('connecting', 4, 'Opening secure shell', `[${ts()}] ${req.ssh!.host}:${req.ssh!.port}`);
  }

  const rt = await openRuntime(node, req.ssh);
  try {
    if (isRemoteRuntime(rt)) {
      // Saved before anything is written there: removal finds this folder whichever login it gets later.
      await updateNode(node.id, { homeOnHost: rt.homeOnHost, homeHost: req.ssh!.host });
      push('preflight', 8, 'Checking remote host', `[${ts()}] ${rt.label}, node home ${rt.homeOnHost}`);
      await rt.ensureDocker((l) => push('preflight', 10, 'Installing Docker', l));
    }
    const busy = await rt.busyPorts(allPorts);
    if (busy.length) {
      throw new Error(`Port(s) ${busy.join(', ')} are already in use on ${rt.label}. Pick another starting port (the node uses ${allPorts[0]}–${allPorts[allPorts.length - 1]}).`);
    }
    let carried: string | undefined;
    if (req.target === 'local') {
      carried = await relayForDeploy(node.remoteUrl ?? '', { first: allPorts[0], last: allPorts[allPorts.length - 1] }, req.skipPortCheck);
      if (carried) push('preflight', 10, 'Relay ready', `[${ts()}] ${carried}`);
    }
    // The same gate as for a server below: no bond for a node nobody can reach.
    if (req.target === 'local' && !carried) {
      push('preflight', 10, 'Checking how users connect', `[${ts()}] ${host}`);
      const blocked = await usersBlocked(host, allPorts[0]);
      if (blocked && !req.skipPortCheck) {
        const relay = await relayHere();
        if (relay?.working) throw new Error('Users cannot reach this address. Use the address of your relay instead, then deploy again. Nothing was paid.');
        throw new Error(relay
          ? 'Your relay is not connected, so users cannot reach this node. Repair it on the Network page, then deploy again. Nothing was paid.'
          : 'Users cannot reach a node on this connection. Set up a relay on the Network page, or deploy on a server. Nothing was paid.');
      }
      push('preflight', 10, 'Checking how users connect', `[${ts()}] ${blocked ? `public port unreachable at ${host}, deploying anyway` : `directly at ${host}, no relay`}`);
      cancelCheck();
    }
    const fw = await rt.openPorts(allPorts);
    if (fw.opened) await updateNode(node.id, { firewallOpened: true });
    // Behind a relay nothing has to be opened here; the hint to forward ports would send the user the wrong way.
    if (!carried) push('preflight', 11, 'Host firewall', `[${ts()}] ${fw.detail}`);
    cancelCheck();
    // The provider's own firewall: without this the bond is paid for a node nobody can reach.
    if (isRemoteRuntime(rt) && !req.skipPortCheck) {
      push('preflight', 11, 'Testing public TCP and UDP ports', `[${ts()}] ${host}, TCP and UDP ${allPorts[0]}-${allPorts[allPorts.length - 1]}`);
      const reach = await rt.reach(host, allPorts);
      if (!reach.ok) throw new Error(`${reach.message} Nothing was paid.`);
      push('preflight', 11, 'Ports checked', `[${ts()}] ${reach.unproven ?? 'TCP and UDP get through'}`);
    }
    cancelCheck();

    // ── 2. image ──
    // The tag covers the source tree too, so a newer Settings.upstreamDir builds a
    // new image instead of reusing one with an older dvpnd under the same name.
    rt.imageTag = await resolveImageTag();
    await updateNode(node.id, { imageTag: rt.imageTag });
    if (await rt.imageReady()) {
      push('image-build', 30, 'Node image ready', `[${ts()}] ${rt.imageTag} present on ${rt.label}`);
    } else if (rt.imageTag === PREBUILT_IMAGE_TAG) {
      push('image-build', 12, 'Downloading node image', `[${ts()}] ${rt.imageTag}: one-time download, checksum-checked (a few minutes)`);
      await rt.buildImage((line) => push('image-build', 20, 'Downloading node image', line), signal);
      push('image-build', 30, 'Node image ready', `[${ts()}] image ready`);
    } else {
      push('image-build', 12, 'Building node image', `[${ts()}] ${rt.imageTag}: compiles dvpnd + dvpnctl + protocol binaries (10–20 min)`);
      await rt.buildImage((line) => push('image-build', 20, 'Building node image', line), signal);
      push('image-build', 30, 'Node image built', `[${ts()}] image ready`);
    }
    // Say which daemon this node will run, so a wrong build shows up in the log.
    const layout = await cliLayoutOf(rt, signal);
    const bins = binariesFor(layout);
    const paths = homePathsFor(layout);
    const ver = await rt.runOnce([bins.daemon], ['version'], { timeoutMs: 60_000, signal });
    const verLine = ver.output.trim().split(/\r?\n/).filter(Boolean).pop() ?? '';
    push('image-build', 31, 'Node image ready', `[${ts()}] ${bins.daemon} version: ${ver.exitCode === 0 && verLine ? verLine : `unknown (exit ${ver.exitCode})`}`);
    cancelCheck();

    // ── 3. program parameters, then fund ──
    // Params and the pause mask are read BEFORE any money moves: a paused program
    // or a raised minimum bond must fail here, not after the funding transaction.
    await rt.prepare();
    const rpcUrl = await pickRPC({ forRemoteHost: isRemoteRuntime(rt) });
    await rt.writeFile('ctl/config.toml', ctlConfigToml(rpcUrl, undefined, (await getSettings()).priorityFeeMicroLamports), 0o600);
    const params = await programParams(rt, { signal });
    if (params.paused) {
      throw new Error(`The dvpn program is paused (mask ${params.paused}); node instructions are blocked by the program authority. Nothing was funded or opened.`);
    }
    const bondBase = Math.max(NODE_BOND_BASE, params.minNodeBond);
    const owner = nodeKp.publicKey.toBase58();
    const app = await appKeypair();
    if (app.publicKey.toBase58() !== deployWallet) throw new Error('The wallet was changed during deployment.');
    const walletNow = await fetchBalances(deployWallet);
    if (walletNow.dvpnBase < BigInt(bondBase)) {
      throw new Error(`The node bond is ${baseToDisplay(bondBase)} tDVPN but the wallet holds ${walletNow.dvpn} tDVPN. Nothing was funded.`);
    }
    push('fund', 34, 'Funding the node key', `[${ts()}] ${NODE_SEED_SOL} SOL + ${baseToDisplay(bondBase)} tDVPN → ${owner}`);
    if ((await readStore()).wallet?.address !== deployWallet) throw new Error('The wallet was changed during deployment.');
    // Nothing is paid yet: a key another computer used meanwhile stops the deploy here.
    if (node.keySource) await claimNodeKey(node.keySource, owner);
    // Set BEFORE the payment: if it lands and the call still throws (answer lost, event not
    // written), recovery must treat the key as funded, which sweeps it and keeps the record while
    // money is left. Left at 'pre-fund' it would delete the only key to the bond.
    setStage('funded');
    const fund = await sendFrom(app, owner, baseToDisplay(bondBase), NODE_SEED_SOL, `fund node ${node.moniker}`.slice(0, 60), {
      title: `Funded node key for ${node.moniker}`,
      subtitle: `${baseToDisplay(bondBase)} tDVPN bond + ${NODE_SEED_SOL} SOL (returned at removal)`,
      amountDVPN: -baseToDisplay(bondBase),
      relatedNodeId: node.id,
    }, node.keySource && nodeKp).catch((err: unknown) => {
      if (!node.keySource || !keyTakenByPayment(err)) throw err;
      // Refused as a whole, so what is on this key belongs to the other computer: it must not be swept.
      setStage('pre-fund');
      throw new Error(KEY_TAKEN_MESSAGE);
    });
    push('fund', 40, 'Node key funded', `[${ts()}] tx ${fund.txHash}, ${explorerTx(fund.txHash!)}`, { txSig: fund.txHash });
    cancelCheck();

    // ── 4. init ──
    const { country, countryName } = await pickCountry(req, host);
    push('keygen', 46, 'Initializing node', `[${ts()}] ${bins.daemon} init, ${req.serviceType}, ${country}`);
    // Older flag names; translateArgs rewrites them for a newer or cb33 daemon (cli-layout.ts).
    const init = await rt.runOnce(
      [bins.daemon],
      translateArgs('dvpnd', [
        'init', '--role', 'node', '--home', NODE_HOME, '--force',
        '--owner', owner,
        '--country', country,
        '--api-addrs', host,
        '--api-port', String(ports.api),
        '--prices.channel-price-per-gb', String(prices.perGb),
        '--prices.channel-price-per-hour', String(prices.perHour),
        '--prices.lease-price-per-hour', String(prices.leasePerHour),
        '--service', req.serviceType,
        '--plain-key',
      ], layout),
      { timeoutMs: 120_000, signal, onLog: (l) => push('keygen', 50, 'Initializing node', l) },
    );
    if (init.exitCode !== 0) {
      // P1: the node program's own words go to the log, not to the deploy screen and the activity list.
      log.warn('dvpnd init failed', { id: node.id, exitCode: init.exitCode, output: init.output.trim().slice(-800) });
      throw new Error("Setting up the node failed. The node program's own words are in the app's log. Try again; nothing was paid for this step.");
    }
    const initJson = parseInitJson(init.output);
    // The node id (and so the PDA) is known from here on. Persist it BEFORE
    // open_node so a crash or cancel mid-open can still find the account.
    const pda = nodePda(owner, initJson.id);
    await updateNode(node.id, { chainNodeId: initJson.id, nodePda: pda, tlsSha256: initJson.tls_sha256, country, countryName });
    cancelCheck();

    // Node key over the generated key → the daemon signs as the on-chain owner.
    // cb33 calls the generated key the operator key; an operator equal to the owner
    // needs no grant (sentinel-go-sdk auth.Authorize / program.GrantAddress).
    const keyJson = keypairToJson(nodeKp);
    await rt.writeFile(`${paths.keysDir}/${initJson.key}.json`, keyJson, 0o600);
    await rt.writeFile('ctl/keys/owner.json', keyJson, 0o600);

    // ── 5. configure ──
    if (protocols.length === 1) {
      // One protocol: pin all six to the shared service ports, so a later switch needs no re-pin.
      push('configure', 56, 'Configuring all six protocols', `[${ts()}] ports ${allPorts.join(', ')}, REALITY inbounds stripped`);
      for (const p of PROTOCOLS) {
        const rel = paths.serviceConfig(p.type);
        const pinned = pinServicePorts(p.type, await rt.readFile(rel), ports.service);
        await rt.writeFile(rel, pinned.toml, 0o600);
      }
    } else {
      // Several protocols listen at once: each gets its own ports in the block.
      const plan = protocols.map((t) => `${t} ${(servicePorts.get(t) ?? []).join('/')}`).join(', ');
      push('configure', 56, `Configuring ${protocols.length} protocols`, `[${ts()}] api ${ports.api}, ${plan}, REALITY inbounds stripped`);
      for (const t of protocols) {
        const rel = paths.serviceConfig(t);
        const pinned = pinServicePorts(t, await rt.readFile(rel), servicePorts.get(t) ?? []);
        await rt.writeFile(rel, pinned.toml, 0o600);
      }
    }
    if (carried) {
      for (const t of FITTED) {
        const rel = paths.serviceConfig(t);
        await rt.writeFile(rel, fitTunnel(t, await rt.readFile(rel), true), 0o600);
      }
    }
    // In cb33 both patches land in the one config.toml; patch it in sequence.
    await rt.writeFile(
      paths.nodeConfig,
      patchNodeConfig(await rt.readFile(paths.nodeConfig), {
        redeemThreshold: 1,
        ...(protocols.length > 1 ? { services: protocols } : {}),
        apiPort: ports.api,
        apiAddrs: [host],
        handshakeDns: req.handshakeDns === true,
      }),
      0o600,
    );
    await rt.writeFile(paths.topConfig, patchTopConfig(await rt.readFile(paths.topConfig), rpcUrl, ctlPriorityFee((await getSettings()).priorityFeeMicroLamports)), 0o600);
    await updateNode(node.id, { rpcId: rpcId(rpcUrl) });
    cancelCheck();

    // ── 6. open on chain ──
    const uri = nodeUri(host, ports.api); // brackets for an IPv6 address
    push('configure', 64, 'Opening the node on chain', `[${ts()}] open_node, bond ${baseToDisplay(params.minNodeBond)} tDVPN, ${uri}`);
    const openSig = await openNode(
      rt,
      {
        nodeIdHex: initJson.id,
        owner,
        ownerToken: tokenAccount(new PublicKey(owner)).toBase58(),
        vault: params.vault,
        bondBase,
        country,
        protocols: protocolMask(protocols),
        uri,
        prices,
      },
      { signal },
    );
    setStage('opened');
    await updateNode(node.id, { registeredOnChain: true, openTx: openSig });
    // The account was opened by this transaction, so its revenue is zero now: with that on record the
    // node's first earnings are dated like any other, not shown as earned before the app was reading.
    recordReading(node, Date.now(), 0, { raiseOnly: true });
    push('configure', 74, 'Node opened on chain', `[${ts()}] open_node ${openSig}, node ${pda}`, { txSig: openSig });
    cancelCheck();

    // ── 7. start ──
    push('starting', 80, 'Starting node daemon', `[${ts()}] docker run ${allPorts.map((p) => `${p}/tcp+udp`).join(' ')}`);
    const runtimeId = await rt.startContainer(allPorts);
    await updateNode(node.id, { runtimeId, startedAt: new Date().toISOString() });

    // ── 8. verify: daemon running, node listed with a fresh listedAt ──
    push('verifying', 86, 'Waiting for the node to list itself', `[${ts()}] polling ${pda}`);
    const mgr = await import('./node-manager');
    const deadline = Date.now() + VERIFY_TIMEOUT_MS;
    let listed: ChainNode | undefined;
    while (Date.now() < deadline) {
      cancelCheck();
      if (!(await rt.isRunning())) {
        const tail = (await rt.logs(60)).join('\n');
        log.warn('node daemon exited during start-up', { id: node.id, logs: tail.slice(-1500) || '(no output)' });
        throw new Error("The node program stopped during start-up. Its last lines are in the app's log and under Container logs on the node. Start the node again, or remove it.");
      }
      // Looked at over plain RPC; dvpnctl (a container run each time) only confirms what that shows.
      // The account is minutes old, so any listing is this daemon's. Comparing with this computer's clock failed a paid deploy when it ran ahead.
      const isListed = (c: ChainNode): boolean => c.status === 1 && c.listedAt > 0;
      const chain = (await mgr.mayBeThere(pda, isListed))
        ? await showNode(rt, pda).catch((err: unknown) => {
            log.debug('verify showNode failed', { err: (err as Error).message });
            return null;
          })
        : null;
      if (chain && isListed(chain)) {
        listed = chain;
        push('verifying', 97, 'Node is listed', `[${ts()}] listed at ${new Date(chain.listedAt * 1000).toISOString()}, ${chain.uri}`);
        break;
      }
      const lastLog = (await rt.logs(1))[0];
      if (lastLog) push('verifying', 90, 'Waiting for the node to list itself', lastLog);
      await new Promise((r) => setTimeout(r, 8_000));
    }
    if (!listed) {
      const tail = (await rt.logs(40)).join('\n');
      const why = isRateLimited(tail)
        ? 'The Solana RPC answered the node with "too many requests" (429), so the node could not list itself. Set an RPC URL of your own in Settings and deploy again.'
        : `The node started but did not list itself within ${VERIFY_TIMEOUT_MS / 1000}s.`;
      throw new Error(`${why} Last logs:\n${tail.slice(-1500)}`);
    }

    // ── 9. HNS resolver: the daemon starts hnsd itself; prove it is running ──
    // Not fatal: the node is open, bonded and listed, and failing the deploy now would
    // send it through removal. The record keeps the reason and the node page shows it.
    if (req.handshakeDns) {
      push('verifying', 98, 'Checking the HNS resolver', `[${ts()}] waiting for hnsd in the node container`);
      if (await waitForHnsd(rt, true)) {
        await updateNode(node.id, { hnsdError: undefined });
        push('verifying', 99, 'HNS resolver running', `[${ts()}] hnsd is running (127.0.0.1:5350 in the node container)`);
      } else {
        const why = hnsdNotRunningMessage(await rt.logs(200));
        await updateNode(node.id, { hnsdError: why });
        log.warn('deploy: hnsd not running', { id: node.id });
        push('verifying', 99, 'HNS resolver did not start', `[${ts()}] ${why}`);
      }
    }
    // ── 10. listed is not reachable: ask the public address itself ──
    push('verifying', 99, 'Checking that users can connect', `[${ts()}] ${uri}`);
    const publicReachable = carried
      ? await answersThroughRelay(host, ports.api, initJson.tls_sha256, cancelCheck)
      : await publicAddressAnswers(req.target === 'remote', host, ports.api, initJson.tls_sha256);
    cancelCheck();
    const clockOffset = await chainClockOffset({ maxAgeMs: 10 * 60_000 });
    const verification = {
      publicReachable, checkedAt: Date.now(), listedAt: chainSecondsAsLocal(listed.listedAt, clockOffset),
      listingExpiresAt: chainSecondsAsLocal(listed.listedAt + params.nodeListingTtlSeconds, clockOffset),
    };
    await updateNode(node.id, { status: 'online' });
    return verification;
  } finally {
    await rt.close().catch((err: unknown) => log.warn('deployment runtime could not close', { id: node.id, err: (err as Error).message }));
  }
}

/** False as well when it is not known: a relay that works is then the better address. */
const usersGetIn = (): Promise<boolean> =>
  networkStatus().then(networkOpen, (err: unknown) => {
    log.warn('network not read before the deploy', { err: (err as Error).message });
    return false;
  });

/** Whether this connection lets nobody in. Another address than its own is not judged here. */
async function usersBlocked(host: string, port: number): Promise<boolean> {
  try {
    const status = await networkStatus();
    if (host !== status.facts.publicIp) return false;
    // Nobody asked yet: somebody with a relay most likely needs it, so going past it is checked first.
    const relay = await relayHere();
    const unasked = !status.outside && !networkOpen(status) && !!relay;
    if (!networkBlocked(status, null) && !unasked) return false;
    if (status.verdict.code === 'carrier') return true;
    // Another port was closed, maybe before the router was set right: ask for the one this node gets.
    const asked = await checkOwnPort(port);
    // Without a node on the port "nobody got through" stays unproven, yet it is reason enough not to go past a relay that works.
    return asked.state === 'closed' || (!!relay?.working && asked.state === 'unknown' && asked.tried.length > 0);
  } catch (err) {
    log.warn('network not read before the deploy', { err: (err as Error).message });
    return false;
  }
}

/**
 * The relay looks for a new node in rounds and found one 20 s after its start, later than the listing. Until then it
 * refuses at once, and a good node was called unreachable (live, 2026-12-14).
 */
const RELAY_FINDS_NODE_MS = 60_000;

async function answersThroughRelay(host: string, port: number, tlsSha256: string | undefined, cancelCheck: () => void): Promise<boolean> {
  const until = Date.now() + RELAY_FINDS_NODE_MS;
  for (;;) {
    if (await nodePageLoads(host, port, undefined, tlsSha256)) return true;
    cancelCheck();
    if (Date.now() >= until) return false;
    await new Promise((resolve) => setTimeout(resolve, 3_000));
  }
}

/** Undefined = could not be asked. From here for a server; from elsewhere for this connection itself. */
async function publicAddressAnswers(fromHere: boolean, host: string, port: number, tlsSha256?: string): Promise<boolean | undefined> {
  try {
    if (fromHere) return (await nodePageLoads(host, port, undefined, tlsSha256)) || (await nodePageLoads(host, port, 15_000, tlsSha256));
    const own = host === (await networkStatus()).facts.publicIp;
    // A name or another address the user typed: the node runs by now, so it answers there or it does not.
    const outside = own ? await checkOwnPort(port) : await checkFromOutside(host, port, false);
    return outside.state === 'unknown' ? undefined : outside.state === 'open';
  } catch (err) {
    log.warn('node address not checked', { host, port, err: (err as Error).message });
    return undefined;
  }
}

function basePrices(req: Pick<DeployRequest, 'gigabytePriceDVPN' | 'hourlyPriceDVPN' | 'leaseHourlyPriceDVPN'>): {
  perGb: number;
  perHour: number;
  leasePerHour: number;
} {
  assertPrices([req.gigabytePriceDVPN, req.hourlyPriceDVPN, req.leaseHourlyPriceDVPN ?? req.hourlyPriceDVPN]);
  const perGb = Number(displayToBase(req.gigabytePriceDVPN));
  const perHour = Number(displayToBase(req.hourlyPriceDVPN));
  const leasePerHour = Number(displayToBase(req.leaseHourlyPriceDVPN ?? req.hourlyPriceDVPN));
  return { perGb, perHour, leasePerHour };
}

/**
 * The node's country, with its name when a lookup found it. Returned, not kept in the module: deploys to different
 * servers run side by side, and one deploy's lookup gave another node its country name.
 */
export async function pickCountry(req: Pick<DeployRequest, 'country'>, host: string): Promise<{ country: string; countryName?: string }> {
  if (req.country && /^[A-Za-z]{2}$/.test(req.country)) return { country: req.country.toUpperCase() };
  const geo = (await resolveCountry(host)) ?? (await resolveOwnCountry());
  return geo ? { country: geo.country, countryName: geo.countryName } : { country: 'US' };
}

export interface InitJson {
  id: string;
  /** Key file name under node/keys (older dvpnd prints `key`, newer `key_name`). */
  key: string;
  public_key: string;
  api_port: number;
  tls_sha256: string;
}

/** Parse `dvpnd init` JSON output (one line, among log lines). */
export function parseInitJson(output: string): InitJson {
  for (const line of output.split(/\r?\n/).reverse()) {
    const t = line.trim();
    if (!t.startsWith('{') || !t.includes('"role"')) continue;
    const j = JSON.parse(t) as InitJson & { key_name?: string };
    if (!j.key && typeof j.key_name === 'string') j.key = j.key_name;
    if (!/^[0-9a-f]{64}$/.test(j.id) || !j.key || !j.tls_sha256) {
      log.warn('dvpnd init result is missing fields', { line: t.slice(0, 300) });
      throw new Error("The node program did not report the new node's identity. Its output is in the app's log. Try again.");
    }
    return j;
  }
  log.warn('dvpnd init printed no result JSON', { output: output.trim().slice(-500) });
  throw new Error("The node program did not report the new node's identity. Its output is in the app's log. Try again.");
}

export function cancelDeploy(jobId: string): boolean {
  const job = jobs.get(jobId);
  if (!job || job.finished) return false;
  const onProgress = job.onProgress;
  job.finished = true;
  job.cancel();
  const prev = lastProgress.get(jobId);
  const cancelled: DeployProgress = prev
    ? { ...prev, phase: 'cancelled', message: 'Cancelled', log: `[${ts()}] Deploy cancelled by user.`, mnemonicForBackup: undefined }
    : { jobId, nodeId: '', phase: 'cancelled', percent: 0, message: 'Cancelled', log: `[${ts()}] Deploy cancelled by user.` };
  lastProgress.set(jobId, cancelled);
  setTimeout(() => lastProgress.delete(jobId), 60_000).unref?.();
  broadcastProgress(cancelled);
  try {
    onProgress(cancelled);
  } catch (e) {
    log.warn('cancel broadcast failed', { jobId, err: String(e) });
  }
  return true;
}

/** Normalize a URL / host:port / [v6]:port to the bare host. */
export function stripToHost(raw: string): string {
  let s = (raw ?? '').trim();
  s = s.replace(/^[a-z]+:\/\//i, '');
  s = s.replace(/\/+$/, '');
  const v6 = s.match(/^\[([^\]]+)\](?::\d+)?$/);
  if (v6) return v6[1];
  const hp = s.match(/^([^:/]+):\d+$/);
  if (hp) return hp[1];
  return s;
}

function ts(): string {
  return new Date().toISOString().split('T')[1]!.replace('Z', '');
}

const ANSI_WITH_ESC = /\x1B\[[0-?]*[ -/]*[@-~]|\x9B[0-?]*[ -/]*[@-~]/g;
const ANSI_WITHOUT_ESC = /\[\d{1,3}(?:;\d{1,3})*m/g;
function scrubLog(s: string | undefined): string {
  if (!s) return '';
  return s
    .replace(ANSI_WITH_ESC, '')
    .replace(ANSI_WITHOUT_ESC, '')
    .replace(/[\x00-\x08\x0B-\x0C\x0E-\x1F]/g, '')
    .trimEnd();
}

export const _internals = { CTL_HOME, NODE_SEED_SOL };
export type { NodeRuntime };

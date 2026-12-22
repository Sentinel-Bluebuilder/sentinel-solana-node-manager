// ─── Node health: the one answer to "is this node up?" ───
// Every screen, the CLI and the banner read this. Each used to decide for itself, so one node could
// read "Error" in My Nodes, "Offline" on Overview and "Not connected" on its own page.
import type { DeployedNode, DeploymentVerification, NodeLiveStatus, NodeStatus, RemovalStage } from './types';

export type NodeHealthState =
  | 'removing'
  | 'closed'
  | 'deploy-failed'
  | 'stopped'
  | 'starting'
  | 'online'
  | 'server-down'
  | 'node-down'
  | 'not-listed'
  | 'checking'
  | 'unknown';

export type NodeHealthTone = 'good' | 'busy' | 'bad' | 'neutral';

export interface NodeHealth {
  state: NodeHealthState;
  label: string;
  tone: NodeHealthTone;
  /** One or two plain sentences: what it means and what to do. */
  detail: string;
}

type HealthNode = Pick<DeployedNode, 'status' | 'removalStage' | 'registeredOnChain' | 'startedAt' | 'target' | 'host'> & Partial<Pick<DeployedNode, 'createdAt'>>;
type HealthLive = Pick<NodeLiveStatus, 'answers' | 'serverDown' | 'relayDown' | 'usersBlocked' | 'relayUnknown' | 'chainStatus' | 'listingExpiresAt' | 'error' | 'configChange' | 'deploying' | 'deploymentVerification' | 'publicEndpointDown' | 'dockerUnavailable'>;

/**
 * The status a node may hold while it is being removed (FLX2, Q0328): never 'online'. Before
 * the stop stage has run the container may still be up, so 'loading'; from delist on the
 * container is gone, so 'offline'. Returns the requested status when no removal runs.
 */
export function statusWhileRemoving(stage: RemovalStage | undefined, want: NodeStatus): NodeStatus {
  if (!stage) return want;
  if (stage === 'redeem' || stage === 'stop') return want === 'online' ? 'loading' : want;
  return 'offline';
}

export const DEPLOY_VERIFICATION_MS = 60_000;

/** Show what the deployment actually checked while the first full read is pending. */
export function verifiedDeployStatus(nodeId: string, verification: DeploymentVerification): NodeLiveStatus {
  return {
    nodeId, checkedAt: verification.checkedAt, deploymentVerification: verification,
    answers: true, reachable: verification.publicReachable === true, chainStatus: 'listed',
    lastStatusAt: verification.listedAt, listingExpiresAt: verification.listingExpiresAt,
    sessions: 0, sessionsUnread: true, bytesIn: 0, bytesOut: 0, uptimeMs: 0,
    logTail: [], activeSubscriptions: [], linkedPlans: [],
  };
}

export function keepDeployVerification(status: NodeLiveStatus, verification?: DeploymentVerification, now = Date.now()): NodeLiveStatus {
  if (!verification || now - verification.checkedAt >= DEPLOY_VERIFICATION_MS || status.configChange) return status;
  if (status.dockerUnavailable) return status;
  if ((status.checkedAt ?? 0) <= verification.checkedAt || status.deploying) return verifiedDeployStatus(status.nodeId, verification);
  const listingNewerThanDeploy = status.chainCheckedAt === undefined || status.chainCheckedAt >= verification.checkedAt;
  if (status.answers === false || status.serverDown || status.relayDown || status.usersBlocked || status.publicEndpointDown ||
      (listingNewerThanDeploy && listingState(status, now) === 'not-listed')) return status;
  if (status.answers === true && status.chainStatus === 'listed' && !status.relayUnknown && verification.publicReachable !== false) return status;
  return { ...status, deploymentVerification: verification, answers: true, reachable: verification.publicReachable === true,
    sessionsUnread: status.answers === undefined || status.sessionsUnread,
    chainStatus: 'listed', chainCheckedAt: verification.checkedAt, lastStatusAt: verification.listedAt, listingExpiresAt: verification.listingExpiresAt };
}

/** A node answers within about two minutes of starting; past five, "Starting" would mislead. */
export const STARTING_GRACE_MS = 5 * 60_000;

/**
 * How old a chain read the background node check may use. A node that is starting waits for its own listing, which the
 * daemon sends within seconds: a reused read still says "not listed" and kept it "loading" for one hidden period, 5 min
 * (phase 4b-A, A2). Those nodes are few and read the chain every round; the rest at the round pace plus a minute.
 */
export function pollChainAgeMs(status: string, roundAgeMs: number): number {
  return status === 'loading' ? 0 : roundAgeMs + 60_000;
}

function justStarted(startedAt: string | undefined, now: number): boolean {
  const t = startedAt ? Date.parse(startedAt) : NaN;
  return Number.isFinite(t) && now >= t && now - t < STARTING_GRACE_MS;
}

/**
 * What the chain says about the listing: 'listed', 'not-listed' (delisted, expired, closed), or
 * undefined when it was not read. A failed read is never "not listed".
 */
export function listingState(live: Pick<NodeLiveStatus, 'chainStatus' | 'listingExpiresAt'> | undefined, now = Date.now()): 'listed' | 'not-listed' | undefined {
  if (!live?.chainStatus) return undefined;
  if (live.chainStatus !== 'listed') return 'not-listed';
  if (live.listingExpiresAt && Date.parse(live.listingExpiresAt) <= now) return 'not-listed';
  return 'listed';
}

export function nodeHealth(node: HealthNode, live: HealthLive | undefined, now = Date.now()): NodeHealth {
  const h = (state: NodeHealthState, label: string, tone: NodeHealthTone, detail: string): NodeHealth => ({ state, label, tone, detail });
  const server = node.host ? `The server ${node.host}` : 'The server';
  const startupInGrace = node.status === 'loading' && justStarted(node.startedAt ?? node.createdAt, now);

  if (node.removalStage === 'done') return h('closed', 'Removed', 'neutral', 'Node removed');
  if (node.removalStage) return h('removing', 'Removing', 'busy', 'The node is being removed.');
  // Closed outside this app (or by an older version): the bond is gone from the program and Start cannot work.
  if (node.registeredOnChain && live?.chainStatus === 'not-found' && !justStarted(node.startedAt, now))
    return h('closed', 'Closed', 'neutral', 'This node was closed on chain, so it cannot run or earn any more. Remove it to clear it from your list.');
  if (node.status === 'error' && !node.registeredOnChain)
    return h('deploy-failed', 'Deploy failed', 'bad', 'This node was never finished. Remove it to get its funds back.');
  // A node on chain may have been closed outside this app; until the chain is read, "Stopped" (with Start) could be
  // wrong, so it reads as checking (screen audit 2026-12-16: a closed node showed Stopped for half a second).
  if (node.status === 'offline' && node.registeredOnChain && !live) return h('checking', 'Checking', 'neutral', 'Checking the node on chain.');
  if (node.status === 'offline') return h('stopped', 'Stopped', 'neutral', 'You stopped this node. Press Start to run it again.');
  if (live?.configChange) return h('starting', live.configChange === 'A restart' ? 'Restarting' : 'Starting', 'busy', `${live.configChange} is running. The node comes back by itself.`);
  if (live?.deploying) return h('starting', 'Starting', 'busy', 'The node is starting. This usually takes one to two minutes.');
  if (node.target === 'local' && live?.dockerUnavailable) return h('node-down', 'Waiting for Docker', 'neutral', 'Start Docker Desktop to check this node.');
  if (live?.publicEndpointDown) return h('node-down', 'Users cannot connect', 'bad', 'The node’s public port refused the connection. Restart the node, or check that its ports are open.');
  if (!live) {
    if (startupInGrace) return h('starting', 'Starting', 'busy', 'The node is starting. This usually takes one to two minutes.');
    if (node.status !== 'loading') return h('checking', 'Checking', 'neutral', 'Checking whether the node is up.');
    return h('unknown', "Can't check", 'neutral', 'The node could not be checked just now. The app tries again every minute.');
  }

  if (live.answers === true) {
    if (live.relayDown) return h('node-down', 'Relay not connected', 'bad', 'The node runs, but its relay is not connected, so users cannot reach it. Open Network to repair the relay.');
    if (live.usersBlocked) return h('node-down', 'Users cannot connect', 'bad', 'The node is running. Open Network to diagnose incoming connections or set up a relay.');
    if (listingState(live, now) !== 'not-listed') {
      const verification = live.deploymentVerification;
      const verifiedRecently = verification && now - verification.checkedAt < DEPLOY_VERIFICATION_MS;
      if (verifiedRecently) {
        if (verification.publicReachable === false) return h('node-down', 'Users cannot connect', 'bad', 'The node is listed, but its public address did not answer. Open Network to check its connection.');
        if (verification.publicReachable === undefined) return h('unknown', 'Listed', 'neutral', 'The node is listed. Its public address could not be checked.');
      }
      if (live.relayUnknown && !(verifiedRecently && verification.publicReachable)) return h('unknown', "Can't check", 'neutral', 'The relay handshake could not be read.');
      return h('online', 'Online', 'good', live.chainStatus ? 'The node is running and listed, so users can find it.' : 'The node is running. Its listing could not be read just now.');
    }
    if (justStarted(node.startedAt, now)) return h('starting', 'Starting', 'busy', 'The node is running and is being listed. This usually takes one to two minutes.');
    return h('not-listed', 'Not listed', 'busy', 'The node is running, but users cannot find it because its listing ended. Restart it to list it again.');
  }
  if (live.serverDown) return h('server-down', 'Server off', 'neutral', `${server} is unreachable. The node resumes once the server is online.`);
  if (live.answers === false) {
    if (justStarted(node.startedAt, now)) return h('starting', 'Starting', 'busy', 'The node just started. It usually answers within two minutes.');
    // Docker off on this computer: Restart cannot work, starting Docker does (the container restarts by itself).
    if (node.target === 'local' && live.error?.startsWith('Docker is not running'))
      return h('node-down', 'Waiting for Docker', 'neutral', 'Docker is not running on this computer, so the node is off. Start Docker and the node comes back by itself.');
    return node.target === 'local'
      ? h('node-down', 'Node down', 'bad', `${live.error ?? 'The node is not running on this computer.'} Press Restart to run it again.`)
      : h('node-down', 'Node down', 'bad', `${server} is on, but this node does not answer. Restart the node, or check that its ports are open.`);
  }
  if (startupInGrace) return h('starting', 'Starting', 'busy', 'The node is starting. This usually takes one to two minutes.');
  return h('unknown', "Can't check", 'neutral', live.error ?? 'The node could not be checked just now. The app tries again every minute.');
}

/** Servers behind a set of nodes, split by what the user can do about them. */
export interface ServerAttention<N> {
  /** Servers that answer, but the app has no login for: logging in again is the fix. */
  login: { endpoints: Array<{ host: string; port: number; nodes: number }>; nodes: number };
  /** Servers that do not answer: a login cannot help. */
  down: { hosts: string[]; nodes: N[] };
}

export function serverAttention<N extends HealthNode & { id: string }>(
  nodes: Array<N & Partial<Pick<DeployedNode, 'serverGone' | 'pendingHostCleanup' | 'sshPort'>>>,
  statuses: Record<string, (HealthLive & Pick<NodeLiveStatus, 'sshDisconnected'>) | undefined>,
): ServerAttention<N> {
  const login = new Map<string, { host: string; port: number; nodes: number }>();
  const down = new Set<string>();
  let loginNodes = 0;
  const downNodes: N[] = [];
  for (const n of nodes) {
    const live = statuses[n.id];
    if (n.target !== 'remote' || !n.host || !live) continue; // not checked yet: claim nothing
    // Closed and waiting for its bond, or its server is gone for good: there is nothing to log in for.
    if (n.serverGone || n.pendingHostCleanup?.serverDown || n.removalStage === 'unbonding' || n.removalStage === 'withdraw-bond') continue;
    const host = n.host.toLowerCase();
    if (live.serverDown) {
      // Stopped by the user, or already being removed: nothing new to tell.
      if (nodeHealth(n, live).state !== 'server-down') continue;
      down.add(host);
      downNodes.push(n);
    } else if (live.sshDisconnected) {
      const port = n.sshPort ?? 22;
      const key = JSON.stringify([host, port]);
      const endpoint = login.get(key) ?? { host, port, nodes: 0 };
      endpoint.nodes += 1;
      login.set(key, endpoint);
      loginNodes += 1;
    }
  }
  return { login: { endpoints: [...login.values()], nodes: loginNodes }, down: { hosts: [...down], nodes: downNodes } };
}

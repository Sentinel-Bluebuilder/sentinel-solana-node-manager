import { REMOVAL_SCENARIOS, type SimulationState } from '../../src/shared/simulation-states';
import { STARTING_GRACE_MS, statusWhileRemoving, verifiedDeployStatus } from '../../src/shared/node-health';
import type { DeployedNode, NodeLiveStatus, RemovalStage } from '../../src/shared/types';

/** Each selection starts from the seed so errors, balances and deadlines never leak between scenarios. */
export function sampleNodeState(base: DeployedNode, live: NodeLiveStatus, state: SimulationState, now: number) {
  const node: DeployedNode = { ...base, simulationState: state, status: 'online', startedAt: new Date(Math.min(Date.parse(base.createdAt) || now, now - STARTING_GRACE_MS)).toISOString() };
  const status: NodeLiveStatus = { ...live, checkedAt: now, reachable: true, answers: true, chainStatus: 'listed' };
  const remote = () => {
    node.target = 'remote';
    node.host ??= '192.0.2.80';
  };
  const local = () => { node.target = 'local'; delete node.host; };
  const noSessionRead = () => Object.assign(status, { sessions: 0, activeSubscriptions: [], users: undefined, payers: undefined,
    unnamedSessions: undefined, linkedPlans: [], bytesIn: 0, bytesOut: 0, sessionsUnread: true, uptimeMs: 0,
    uncollectedDVPN: undefined, uncollectedLeaseDVPN: undefined, vouchersReadAt: undefined });
  const down = () => {
    noSessionRead();
    Object.assign(status, { reachable: false, answers: false, sessionsUnread: false });
  };
  if (Object.hasOwn(REMOVAL_SCENARIOS, state)) node.removalStage = state as RemovalStage;
  switch (state) {
    case 'default': return { node: base, status: live };
    case 'stopped': down(); node.status = 'offline'; break;
    case 'starting': down(); status.deploying = true; node.status = 'loading'; break;
    case 'checking': down(); status.superseded = true; break;
    case 'unknown': down(); noSessionRead(); delete status.answers; delete status.chainStatus; break;
    case 'unlisted': status.chainStatus = 'delisted'; status.reachable = false; break;
    case 'closed': down(); status.chainStatus = 'not-found'; break;
    case 'deployFailed':
      down();
      node.registeredOnChain = false;
      node.status = 'error';
      delete node.openTx;
      delete node.specsTxHash;
      delete node.specsPublishedAt;
      status.chainStatus = 'not-opened';
      break;
    case 'listed': return { node, status: verifiedDeployStatus(node.id, { checkedAt: now, listedAt: new Date(now).toISOString() }) };
    case 'restarting': status.configChange = 'A restart'; break;
    case 'nodeDown': down(); break;
    case 'serverDown': remote(); down(); status.serverDown = true; status.sshDisconnected = true; break;
    case 'dockerOff': local(); down(); noSessionRead(); delete status.answers; status.dockerUnavailable = true; status.error = 'Docker is not running'; break;
    case 'blocked': local(); status.usersBlocked = true; status.reachable = false; break;
    case 'relayDown': local(); status.relayDown = true; status.reachable = false; break;
    case 'sshLogin': remote(); noSessionRead(); status.sshDisconnected = true; break;
    case 'bondReady': node.removalStage = 'unbonding'; break;
    case 'serverGone': remote(); node.serverGone = true; node.removalStage = 'close'; break;
    case 'retry':
    case 'dockerRetry':
      node.removalStage = 'close';
      if (state === 'dockerRetry') local();
      node.removalError = { stage: 'close', message: state === 'dockerRetry' ? 'Docker is not running' : 'Could not be read just now', at: now };
      break;
    case 'cleanupLogin':
    case 'cleanupDown':
    case 'cleanupRetry':
      remote();
      node.removalStage = 'sweep';
      status.serverDown = state === 'cleanupDown';
      status.sshDisconnected = state !== 'cleanupRetry';
      node.pendingHostCleanup = { reason: status.serverDown ? 'Server off' : status.sshDisconnected ? 'SSH login required' : 'Could not be read just now', at: now, serverDown: status.serverDown };
      break;
  }
  node.status = statusWhileRemoving(node.removalStage, node.status);
  if (node.removalStage && node.removalStage !== 'redeem') {
    down();
    if (node.removalStage !== 'stop') status.chainStatus = 'delisted';
    if (['unbonding', 'withdraw-bond', 'sweep', 'done'].includes(node.removalStage)) {
      status.chainStatus = 'not-found';
      if (node.removalStage === 'unbonding' || node.removalStage === 'withdraw-bond') {
        node.unbondsAt = new Date(now + (state === 'unbonding' ? 180_000 : -60_000)).toISOString();
      }
    }
    if (node.pendingHostCleanup || node.removalStage === 'done') {
      node.balanceDVPN = 0;
      node.balanceSOL = 0;
    }
  }
  // These readings come from the node account. A seed's open-account data cannot
  // describe a failed read or an account that does not exist in the selected state.
  if (!status.chainStatus || status.chainStatus === 'not-found' || status.chainStatus === 'not-opened') {
    for (const key of ['chainAddress', 'chainProtocols', 'protocolBits', 'chainPrices', 'chainUri',
      'lastStatusAt', 'listingExpiresAt', 'revenueDVPN', 'feesAccruedDVPN', 'bondDVPN'] as const) {
      delete status[key];
    }
  }
  return { node, status };
}

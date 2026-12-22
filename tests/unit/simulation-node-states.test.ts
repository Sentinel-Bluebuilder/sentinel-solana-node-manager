import { describe, expect, it } from 'vitest';
import { nodeHealth } from '../../src/shared/node-health';
import { HEALTH_SCENARIOS, RECOVERY_SCENARIOS, REMOVAL_SCENARIOS, type SimulationState } from '../../src/shared/simulation-states';
import type { DeployedNode, NodeLiveStatus } from '../../src/shared/types';
import { sampleNodeState } from '../../tools/report-simulation/node-state';

const now = Date.UTC(2026, 11, 16);
const node: DeployedNode = {
  id: 'sample', name: 'Sample', moniker: 'Sample', operatorAddress: 'operator', target: 'remote', host: '192.0.2.1',
  registeredOnChain: true, status: 'online', createdAt: new Date(now).toISOString(), port: 41000, serviceType: 'wireguard',
  balanceDVPN: 1, balanceSOL: 0.1, gigabytePriceDVPN: 1, hourlyPriceDVPN: 1,
};
const live: NodeLiveStatus = { nodeId: node.id, reachable: true, answers: true, chainStatus: 'listed',
  sessions: 3, bytesIn: 50, bytesOut: 60, uptimeMs: 1000, logTail: [], activeSubscriptions: [], linkedPlans: [],
  bondDVPN: 1, revenueDVPN: 75, chainUri: 'https://192.0.2.1:41000', chainProtocols: ['wireguard'] };
const read = (state: SimulationState) => sampleNodeState(node, live, state, now);

describe('the state selector uses production node health and removal fields', () => {
  it.each(Object.entries(HEALTH_SCENARIOS))('%s', (key, label) => {
    const { node: selected, status } = read(key as SimulationState);
    const result = nodeHealth(selected, status.superseded ? undefined : status, now);
    // SSH access is a management condition. The public node can still serve users.
    expect(result.label).toBe(key === 'sshLogin' ? 'Online' : label);
    if (key === 'sshLogin') expect(status).toMatchObject({ sshDisconnected: true, sessionsUnread: true, sessions: 0 });
    if (key === 'unlisted' || key === 'listed') expect(status.reachable).toBe(false);
    if (key === 'relayDown' || key === 'blocked') expect(selected.target).toBe('local');
    if (key === 'unknown') expect(status.sessionsUnread).toBe(true);
    if (['deployFailed', 'unknown', 'closed'].includes(key)) {
      expect(status.chainUri).toBeUndefined();
      expect(status.revenueDVPN).toBeUndefined();
      expect(status.bondDVPN).toBeUndefined();
    }
  });

  it.each(Object.keys(REMOVAL_SCENARIOS))('%s', key => {
    const { node: selected, status } = read(key as SimulationState);
    expect(selected.removalStage).toBe(key);
    expect(selected.status).toBe(['redeem', 'stop'].includes(key) ? 'loading' : 'offline');
    expect(nodeHealth(selected, status, now).label).toBe(key === 'done' ? 'Removed' : 'Removing');
    if (key === 'unbonding') expect(Date.parse(selected.unbondsAt!)).toBeGreaterThan(now);
    if (key === 'withdraw-bond') expect(Date.parse(selected.unbondsAt!)).toBeLessThanOrEqual(now);
  });

  it.each(Object.keys(RECOVERY_SCENARIOS))('%s', key => {
    const { node: selected, status } = read(key as SimulationState);
    expect(nodeHealth(selected, status, now).state).toBe('removing');
    if (key.startsWith('cleanup')) {
      expect(selected).toMatchObject({ removalStage: 'sweep', balanceDVPN: 0, balanceSOL: 0 });
      expect(selected.pendingHostCleanup?.serverDown).toBe(key === 'cleanupDown');
      expect(status.sshDisconnected).toBe(key !== 'cleanupRetry');
      expect(selected.unbondingPda).toBeUndefined();
    } else if (key === 'bondReady') {
      expect(selected.removalStage).toBe('unbonding');
      expect(Date.parse(selected.unbondsAt!)).toBeLessThan(now);
    } else if (key === 'serverGone') {
      expect(selected.serverGone).toBe(true);
    } else {
      expect(selected.removalError?.stage).toBe('close');
      if (key === 'dockerRetry') expect(selected.target).toBe('local');
    }
  });

  it('restores the original record and readings after a selection', () => {
    read('cleanupDown');
    expect(read('default')).toEqual({ node, status: live });
    expect(live.sessions).toBe(3);
    expect(node.removalStage).toBeUndefined();
  });
});

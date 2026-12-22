import { nodeHealth, type NodeHealth } from '../../../shared/node-health';
import type { DeployedNode, RemovalStage } from '../../../shared/types';

interface ReportStatusExample {
  health: NodeHealth;
  removalStage?: RemovalStage;
  unbondsAt?: string;
  pendingHostCleanup?: DeployedNode['pendingHostCleanup'];
}

/** One example per badge. The report still renders it through the normal health and badge rules. */
export function reportStatusExamples(now = Date.now()): ReportStatusExample[] {
  const managed = { target: 'remote', status: 'online', registeredOnChain: true } as const;
  const listed = { answers: true, chainStatus: 'listed' } as const;
  const health = (node: Partial<Parameters<typeof nodeHealth>[0]> = {}, live?: Parameters<typeof nodeHealth>[1]) =>
    nodeHealth({ ...managed, ...node }, live, now);
  const removal = (removalStage: RemovalStage): ReportStatusExample => ({
    health: health({ removalStage }),
    removalStage,
  });

  return [
    { health: health({}, listed) },
    { health: health({ status: 'offline' }, { answers: false, chainStatus: 'listed' }) },
    { health: health({ status: 'loading' }, { deploying: true }) },
    { health: health() },
    { health: health({}, {}) },
    { health: health({}, { ...listed, deploymentVerification: { checkedAt: now, listedAt: new Date(now).toISOString() } }) },
    { health: health({}, { answers: true, chainStatus: 'delisted' }) },
    { health: health({}, { answers: false }) },
    { health: health({}, { answers: false, serverDown: true }) },
    { health: health({ target: 'local' }, { answers: false, error: 'Docker is not running' }) },
    { health: health({}, { publicEndpointDown: true }) },
    { health: health({}, { ...listed, relayDown: true }) },
    { health: health({ status: 'error', registeredOnChain: false }) },
    { health: health({}, { chainStatus: 'not-found' }) },
    removal('redeem'),
    removal('stop'),
    removal('delist'),
    removal('close'),
    removal('unbonding'),
    { ...removal('unbonding'), unbondsAt: new Date(now + 25 * 60_000).toISOString() },
    { ...removal('unbonding'), unbondsAt: new Date(now - 60_000).toISOString() },
    removal('withdraw-bond'),
    removal('sweep'),
    { ...removal('sweep'), pendingHostCleanup: { reason: 'SSH login required', at: now } },
    removal('done'),
  ];
}

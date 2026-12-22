import type { RemovalStage } from './types';

export const HEALTH_SCENARIOS = {
  online: 'Online', stopped: 'Stopped', starting: 'Starting', checking: 'Checking',
  unknown: "Can't check", unlisted: 'Not listed', closed: 'Closed', deployFailed: 'Deploy failed',
  nodeDown: 'Node down', serverDown: 'Server off', dockerOff: 'Waiting for Docker',
  listed: 'Listed', restarting: 'Restarting', blocked: 'Users cannot connect', relayDown: 'Relay not connected', sshLogin: 'SSH login required',
} as const;

export const REMOVAL_SCENARIOS = {
  redeem: 'Collecting pending payments', stop: 'Stopping the node', delist: 'Delisting',
  close: 'Closing the node', unbonding: 'Bond unlocking', 'withdraw-bond': 'Withdrawing the bond',
  sweep: 'Returning funds to your wallet', done: 'Removed',
} as const satisfies Record<RemovalStage, string>;

export const RECOVERY_SCENARIOS = {
  bondReady: 'Withdraw bond', retry: 'Retry now', dockerRetry: 'Start Docker Desktop',
  cleanupLogin: 'SSH login required', cleanupDown: 'Server off', cleanupRetry: 'Retry cleanup',
  serverGone: 'Continuing removal without the server',
} as const;

export type SimulationState = 'default' | keyof typeof HEALTH_SCENARIOS | keyof typeof REMOVAL_SCENARIOS | keyof typeof RECOVERY_SCENARIOS;

export function isSimulationState(value: unknown): value is SimulationState {
  return typeof value === 'string' && (value === 'default' || Object.hasOwn(HEALTH_SCENARIOS, value) ||
    Object.hasOwn(REMOVAL_SCENARIOS, value) || Object.hasOwn(RECOVERY_SCENARIOS, value));
}

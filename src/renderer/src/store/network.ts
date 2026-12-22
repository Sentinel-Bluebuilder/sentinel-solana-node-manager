import { create } from 'zustand';
import { networkBlocked, type NetworkStatus, type OutsideCheck, type RelayStatus } from '../../../shared/network';

// ─── Can users get in? ───
// Shared by the Network page, Deploy locally and the sidebar, so the sign there always says what the page says.

interface NetworkState {
  status: NetworkStatus | null;
  relay: RelayStatus | null;
  /** The last outside check per node id: the Network page and the node's page show the same answer. */
  checks: Record<string, OutsideCheck>;
}

export const useNetwork = create<NetworkState>(() => ({ status: null, relay: null, checks: {} }));
let relayEpoch = 0;
const emptyRelay: RelayStatus = { relay: null, state: 'none', nodeIds: [], otherNodes: 0 };

export function resetRelayStatus(): void {
  relayEpoch++;
  useNetwork.setState({ relay: null });
}

export const useNetworkBlocked = (): boolean => useNetwork((s) => networkBlocked(s.status, s.relay));

export function noteCheck(id: string, check: OutsideCheck): void {
  useNetwork.setState((s) => ({ checks: { ...s.checks, [id]: check } }));
}

export async function checkNodeFromOutside(id: string): Promise<void> {
  noteCheck(id, await window.api.network.checkNode(id));
}

export async function readNetwork(fresh = false, full = false): Promise<NetworkStatus> {
  const status = await window.api.network.status(fresh, full);
  useNetwork.setState({ status });
  return status;
}

export async function readRelay(): Promise<RelayStatus> {
  const epoch = relayEpoch;
  const relay = await window.api.relay.status();
  if (relayEpoch !== epoch) return emptyRelay;
  useNetwork.setState({ relay });
  return relay;
}

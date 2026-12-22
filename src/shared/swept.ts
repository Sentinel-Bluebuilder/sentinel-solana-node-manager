import type { AppEvent } from './types';

/** tDVPN a key sweep brings home that no bond entry has recorded yet; undefined when there is none. */
export function sweptBeyondBond(swept: number, nodeId: string, events: readonly AppEvent[]): number | undefined {
  const bond = events.filter((e) => e.kind === 'bond-withdrawn' && e.relatedNodeId === nodeId).reduce((sum, e) => sum + (e.amountDVPN ?? 0), 0);
  const rest = Math.round((swept - bond) * 1e6) / 1e6;
  return rest > 0 ? rest : undefined;
}

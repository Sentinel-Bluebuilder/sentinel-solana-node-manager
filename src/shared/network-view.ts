import type { NetworkNode, NetworkSnapshot, NetworkView } from './types';

/**
 * The home page's share of the network snapshot: the listed nodes with their country, owner and address only on the
 * wallet's own (how the page tells them apart), and the number of accounts read. The full snapshot (every account,
 * every field) was ~150 KB a call at 1,100 nodes for a page that counts listed nodes by country. The CLI still
 * answers the full one.
 */
export function networkViewOf(
  snap: NetworkSnapshot,
  own: ReadonlyArray<{ operatorAddress?: string; nodePda?: string }>,
): NetworkView {
  const keys = new Set(own.map((n) => n.operatorAddress).filter((k): k is string => Boolean(k)));
  const pdas = new Set(own.map((n) => n.nodePda).filter((p): p is string => Boolean(p)));
  const mine = (n: NetworkNode) => keys.has(n.owner) || pdas.has(n.address);
  return {
    fetchedAt: snap.fetchedAt,
    accounts: snap.nodes.length,
    nodes: snap.nodes
      .filter((n) => n.listed)
      .map((n) => (mine(n) ? { address: n.address, owner: n.owner, country: n.country, listed: true } : { country: n.country, listed: true })),
  };
}

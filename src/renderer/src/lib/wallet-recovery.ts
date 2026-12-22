import type { DeployedNode, DiscoveredNodeView, RecoveryServerView } from '../../../shared/types';

export type WalletRecoveryTarget = { host: string; port: number; nodes: DiscoveredNodeView[] };
export type ReconnectNode = Pick<DiscoveredNodeView, 'operatorAddress' | 'moniker' | 'country'>;

export function endpointKey(server: { host: string; port: number }) {
  return server.host.trim().toLowerCase() + ':' + server.port;
}

export function displayEndpoint({ host, port }: { host: string; port: number }) {
  return port === 22 ? host : `${host.includes(':') ? `[${host}]` : host}:${port}`;
}

export function reconnectNodesByEndpoint(
  listed: readonly DeployedNode[],
  recovered: readonly WalletRecoveryTarget[],
): Map<string, ReconnectNode[]> {
  const groups = new Map<string, ReconnectNode[]>();
  for (const target of recovered) {
    if (target.host) groups.set(endpointKey(target), [...target.nodes]);
  }
  for (const node of listed) {
    if (node.target !== 'remote' || !node.host || node.serverGone) continue;
    const key = endpointKey({ host: node.host, port: node.sshPort ?? 22 });
    const group = groups.get(key) ?? [];
    if (node.operatorAddress && group.some(member => member.operatorAddress === node.operatorAddress)) continue;
    group.push({ operatorAddress: node.operatorAddress || node.id, moniker: node.moniker || node.name, country: node.country });
    groups.set(key, group);
  }
  return groups;
}

export function walletRecoveryTargets(nodes: readonly DiscoveredNodeView[], servers: readonly RecoveryServerView[]): WalletRecoveryTarget[] {
  const byHost = new Map(servers.filter(server => server.discovered > 0).map(server => [server.host.trim().toLowerCase(), server]));
  const groups = new Map<string, WalletRecoveryTarget>();
  for (const node of nodes) {
    const host = node.host?.trim() ?? '';
    const key = host.toLowerCase();
    const server = byHost.get(key);
    const group = groups.get(key) ?? { host: server?.host ?? host, port: server?.port ?? 22, nodes: [] };
    group.nodes.push(node);
    groups.set(key, group);
  }
  return [...groups.values()];
}

import { containerName, dockerOverview, stopAllSentinelContainers } from './docker';
import { log } from './logger';
import { stopNode } from './node-manager';
import { nodeBelongsTo, ownNodes } from './wallet-scope';
import { readStore } from './store';
import type { DockerOverview } from '../../shared/types';

/** Docker on this computer, without the containers of other wallets' nodes. Signed out, no container is listed. */
export async function ownDockerOverview(): Promise<DockerOverview> {
  const wallet = (await readStore()).wallet;
  const overview = await dockerOverview();
  const store = await readStore();
  const address = wallet?.address;
  if (!address || store.wallet !== wallet) return { ...overview, sentinelContainers: [] };
  const own = new Set(store.nodes.filter((node) => nodeBelongsTo(node, address, store)).map((node) => containerName(node.id)));
  return { ...overview, sentinelContainers: overview.sentinelContainers.filter((c) => own.has(c.name)) };
}

/**
 * "Stop all" on the Docker screen and `docker.stopAllSentinel`. Nodes of this app are stopped like with
 * their own Stop button, so they read "offline" at once. Retry their owned container directly if the
 * regular stop did not stop it. Unassigned containers and other wallets' containers keep running.
 */
export async function stopAllSentinel(): Promise<{ stopped: number; failed: number }> {
  let stopped = 0;
  const nodes = (await ownNodes()).filter((node) => node.target === 'local');
  for (const node of nodes) {
    if (node.target !== 'local' || node.removalStage || node.status === 'offline') continue;
    try {
      await stopNode(node.id);
      stopped += 1;
    } catch (err) {
      log.warn('stop all: a node did not stop, its container is tried next', { id: node.id, err: (err as Error).message });
    }
  }
  const rest = await stopAllSentinelContainers(new Set(nodes.map((n) => containerName(n.id))));
  return { stopped: stopped + rest.stopped, failed: rest.failed };
}

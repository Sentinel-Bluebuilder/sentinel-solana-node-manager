import { useCallback, useEffect, useMemo, useState } from 'react';
import { useApp } from '../store/app';
import type { DeployedNode, NodeLiveStatus } from '../../../shared/types';

// ─── Servers that are off ───
// A server the owner switched off stays off without nagging: its line on My Nodes can be dismissed for good. Kept per
// wallet and mode. A server whose node answers again leaves the list, so its next outage is said once more.

const PREFIX = 'nm-off-servers:';

function read(key: string): string[] {
  try {
    const value: unknown = JSON.parse(window.localStorage.getItem(key) ?? '[]');
    return Array.isArray(value) ? value.filter((host): host is string => typeof host === 'string') : [];
  } catch (err) {
    console.warn('[off servers] dismissed list not read', err);
    return [];
  }
}

function write(key: string, hosts: string[]): void {
  try {
    if (hosts.length) window.localStorage.setItem(key, JSON.stringify(hosts));
    else window.localStorage.removeItem(key);
  } catch (err) {
    console.warn('[off servers] dismissed list not saved', err);
  }
}

/** `down` = the servers that do not answer now (lower case). Returns the ones to tell about. */
export function useOffServers(
  down: readonly string[],
  nodes: ReadonlyArray<Pick<DeployedNode, 'id' | 'host'>>,
  statuses: Readonly<Record<string, Pick<NodeLiveStatus, 'answers'> | undefined>>,
): { hosts: string[]; dismiss: () => void } {
  const address = useApp((s) => s.wallet?.address ?? '');
  const key = `${PREFIX}${address}|${window.api?.simulation?.active ? 'sim' : 'live'}`;
  const [saved, setSaved] = useState(() => ({ key, hosts: read(key) }));
  const dismissed = useMemo(() => (saved.key === key ? saved.hosts : read(key)), [saved, key]);
  const save = useCallback((hosts: string[]) => {
    write(key, hosts);
    setSaved({ key, hosts });
  }, [key]);

  useEffect(() => {
    if (dismissed.length === 0) return;
    const back = new Set(nodes.filter((n) => n.host && statuses[n.id]?.answers === true).map((n) => n.host!.toLowerCase()));
    const still = dismissed.filter((host) => !back.has(host));
    if (still.length < dismissed.length) save(still);
  }, [dismissed, nodes, statuses, save]);

  return {
    hosts: down.filter((host) => !dismissed.includes(host)),
    dismiss: () => save([...new Set([...dismissed, ...down])]),
  };
}

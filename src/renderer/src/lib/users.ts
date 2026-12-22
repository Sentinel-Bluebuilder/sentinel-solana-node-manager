import type { DeployedNode, NodeLiveStatus } from '../../../shared/types';
import type { UsagePeople } from '../../../shared/usage';
import { t } from '../i18n';
import { atLeast, count } from './format';

// ─── Users and open sessions, in the same words on every screen ───
// User = one wallet. Open session = one connection at this moment. Both come from the usage ledger,
// also the ones in a node's live status. A session whose user the node did not name still has
// somebody behind it, so it turns the count into "at least".



export interface Connected {
  users: number;
  sessions: number;
  /** Open sessions that do not say who the user is. */
  unnamed: number;
}

/** "12", or "12+" when some sessions do not say who the user is. Somebody unnamed is at least one user. */
export const usersText = (users: number, unnamed: number): string =>
  (unnamed > 0 ? atLeast(count.format(Math.max(1, users))) : count.format(users));

export const unnamedText = (n: number): string =>
  (n === 1 ? t('{count} session does not say who the user is.', { count: 1 }) : t('{count} sessions do not say who the user is.', { count: count.format(n) }));

export const sessionsText = (n: number): string =>
  (n === 1 ? t('{count} open session', { count: 1 }) : t('{count} open sessions', { count: count.format(n) }));

/** Undefined when no node was read a short time ago. */
export const connectedOf = (p: UsagePeople): Connected | undefined => (p.nowNodes > 0 ? { users: p.now, sessions: p.nowSessions, unnamed: p.nowUnnamed } : undefined);

/** "2 connected now, 4 open sessions". */
export const nowText = (c: Connected | undefined): string =>
  (!c ? t('Not known who is connected now') : `${t('{count} connected now', { count: usersText(c.users, c.unnamed) })}${c.sessions > 0 ? `, ${sessionsText(c.sessions)}` : ''}`);

/** An older reading does not say who is connected now. The same limit as on the Usage page (NOW_LIMIT_MS in main/services/usage.ts). */
const NOW_LIMIT_MS = 10 * 60_000;

/** Who is connected to a node as last read; undefined when its sessions could not be read, or not lately. */
export const connectedTo = (s: NodeLiveStatus | null | undefined): Connected | undefined =>
  (s && (s.checkedAt === undefined || Math.abs(Date.now() - s.checkedAt) <= NOW_LIMIT_MS) && !s.sshDisconnected && !s.sessionsUnread && (s.answers ?? s.reachable) && s.users
    ? { users: s.users.length, sessions: s.sessions, unnamed: s.unnamedSessions ?? 0 }
    : undefined);

/** All nodes together: a wallet on two nodes is one user. Undefined when no node could be read. */
export function connectedToAll(nodes: readonly DeployedNode[], statuses: Record<string, NodeLiveStatus | undefined>): Connected | undefined {
  const users = new Set<string>();
  const sum: Connected = { users: 0, sessions: 0, unnamed: 0 };
  let read = 0;
  for (const n of nodes) {
    const s = statuses[n.id];
    const c = connectedTo(s);
    if (!s || !c) continue;
    read++;
    s.users?.forEach((u) => users.add(u));
    sum.sessions += c.sessions;
    sum.unnamed += c.unnamed;
  }
  return read > 0 ? { ...sum, users: users.size } : undefined;
}

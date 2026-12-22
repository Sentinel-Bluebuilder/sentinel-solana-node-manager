import type { DeployedNode, NodeLiveStatus } from '../../../shared/types';
import { useApp } from '../store/app';
import { atLeast, fmtSpendable } from './format';
import { t } from '../i18n';

// ─── Withdrawing earnings to the wallet (My Nodes and Earnings share this) ───

type Statuses = Record<string, NodeLiveStatus | undefined>;

/** tDVPN already on the node key plus revenue still held on chain (a withdrawal moves the revenue to the key first). */
export const withdrawable = (node: DeployedNode, statuses: Statuses): number => node.balanceDVPN + (statuses[node.id]?.revenueDVPN ?? 0);

/**
 * The revenue on chain of this node was never read, so `withdrawable` is only the part that is known.
 * A node that is not on chain (not opened yet, or closed) has none to read.
 */
export const revenueUnread = (node: DeployedNode, statuses: Statuses): boolean =>
  node.registeredOnChain && statuses[node.id]?.chainStatus !== 'not-found' && statuses[node.id]?.revenueDVPN === undefined;

/** What these nodes hold together: "5.99", "0.25+" when the revenue of some was not read, "—" when nothing is known. */
export function withdrawableText(nodes: readonly DeployedNode[], statuses: Statuses): string {
  const total = nodes.reduce((sum, n) => sum + withdrawable(n, statuses), 0);
  const unread = nodes.some((n) => revenueUnread(n, statuses));
  return unread && total < 0.000001 ? '—' : unread ? atLeast(fmtSpendable(total)) : fmtSpendable(total);
}

/** Why such a figure is "—" or ends in "+"; undefined when everything was read. */
export const unreadRevenueText = (nodes: readonly DeployedNode[], statuses: Statuses): string | undefined =>
  (nodes.some((n) => revenueUnread(n, statuses)) ? `${t('Revenue (unwithdrawn)')}: ${t('Could not be read just now')}` : undefined);

/**
 * Earnings can be withdrawn from a node that is registered and not on its way out: a node being
 * removed returns its funds (and its bond) through the removal, one still deploying holds its funding.
 */
export const canWithdraw = (node: DeployedNode): boolean => node.registeredOnChain && !node.removalStage;

export const hasWithdrawableAmount = (amount: number): boolean => Math.round(amount * 1_000_000) >= 1;

/** Nodes with something to withdraw. */
export const claimableNodes = (nodes: readonly DeployedNode[], statuses: Statuses): DeployedNode[] =>
  nodes.filter((n) => canWithdraw(n) && hasWithdrawableAmount(withdrawable(n, statuses)));

/**
 * Ask, then withdraw from each node in turn and report. One at a time: every withdrawal signs and
 * sends on the same RPC pool, and parallel sends would pile onto one RPC node.
 * Resolves false when the user declined or there was nothing to withdraw.
 */
export async function claimFrom(targets: readonly DeployedNode[]): Promise<boolean> {
  const { confirm, pushToast, dismissToast, refreshNodes, refreshStatus, liveStatuses, walletEpoch } = useApp.getState();
  const isCurrent = () => useApp.getState().walletEpoch === walletEpoch;
  if (targets.length === 0) return false;
  const total = withdrawableText(targets, liveStatuses);
  const ok = await confirm({
    title: targets.length === 1 ? t('Withdraw rewards from {claimable} node?', { claimable: targets.length }) : t('Withdraw rewards from {claimable} nodes?', { claimable: targets.length }),
    withdrawalAmount: total,
    body: t('SOL stays on each node for network fees.'),
    tone: 'info',
    confirmLabel: t('Withdraw'),
  });
  if (!ok || !isCurrent()) return false;

  const progressId = pushToast({
    title: targets.length === 1 ? t('Withdrawing from {claimable} node', { claimable: targets.length }) : t('Withdrawing from {claimable} nodes', { claimable: targets.length }),
    tone: 'info',
    durationMs: 120_000,
  });
  let claimed = 0;
  let claimedAmount = 0;
  const failures: { moniker: string; error: string }[] = [];
  for (const node of targets) {
    if (!isCurrent()) return false;
    try {
      const res = await window.api.nodes.withdraw({ nodeId: node.id });
      if (res.ok) {
        claimed += 1;
        claimedAmount += res.amountDVPN ?? 0;
      } else {
        failures.push({ moniker: node.moniker, error: res.error ?? 'unknown' });
      }
    } catch (err) {
      failures.push({ moniker: node.moniker, error: (err as Error).message });
    }
  }
  if (!isCurrent()) return false;
  dismissToast(progressId);
  if (failures.length === 0) {
    pushToast({
      title: claimed === 1 ? t('Withdrew {claimedAmount} tDVPN from {claimed} node', { claimedAmount: fmtSpendable(claimedAmount), claimed }) : t('Withdrew {claimedAmount} tDVPN from {claimed} nodes', { claimedAmount: fmtSpendable(claimedAmount), claimed }),
      tone: 'success',
    });
  } else {
    pushToast({
      title: t('Withdrew from {claimed}, {failures} failed', { claimed, failures: failures.length }),
      body: `${failures[0].moniker}: ${failures[0].error.slice(0, 140)}`,
      tone: claimed > 0 ? 'warn' : 'error',
    });
  }
  await refreshNodes();
  if (!isCurrent()) return false;
  // The on-chain revenue is read with the status: without this the row keeps the amount just withdrawn.
  await Promise.all(targets.map((n) => refreshStatus(n.id).catch((err: unknown) => console.warn('status refresh after withdrawal failed', n.id, err))));
  return true;
}

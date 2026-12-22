import type { DeployedNode } from '../../shared/types';

// ─── Small decisions of the node manager, kept apart so each can be checked on its own ───

/** A clock that only moves forward: the computer's clock set back or forward must not move a grace period. */
export const steadyNow = (): number => performance.now();

/**
 * A saved start time (ISO, this computer's clock) on the steady clock. One in the future (the clock went back) counts
 * as just now (round 3, T5).
 */
export const steadyFromWall = (iso: string | undefined): number | undefined => {
  const t = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(t) ? steadyNow() - Math.max(0, Date.now() - t) : undefined;
};

/**
 * A node config the daemon can start from. The daemon writes `owner` and the sessions section at init; a file the
 * app patched from empty has only the sections the app sets (prices, api, rpc), so those prove nothing (round 3, W4).
 */
export const configUsable = (toml: string): boolean =>
  /^owner\s*=/m.test(toml) && /^\[sessions\]/m.test(toml) && /^\[prices\]/m.test(toml);

/** A withdrawal sent right at the unlock can still be refused: it waits this much longer. */
export const UNLOCK_MARGIN_MS = 15_000;

/**
 * Whether a returning bond is still locked at `nowMs` (the chain's clock). Unlock time from the chain when known,
 * else the saved local time of an older record; no unlock time at all means nothing to wait for.
 */
export function bondLockedAt(node: Pick<DeployedNode, 'unbondsAt' | 'unbondsAtChain'>, nowMs: number): boolean {
  if (!node.unbondsAt && node.unbondsAtChain === undefined) return false;
  const unlocks = node.unbondsAtChain !== undefined ? node.unbondsAtChain * 1000 : Date.parse(node.unbondsAt!);
  return unlocks + UNLOCK_MARGIN_MS > nowMs;
}

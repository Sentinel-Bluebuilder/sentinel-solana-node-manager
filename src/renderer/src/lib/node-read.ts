// ─── After a node was read ───
// Figures from the records are read again as soon as a node's status arrives, so a figure from the
// record and the same figure from the live status change together on every screen.
// Nobody there (lib/presence.ts): the background still reads a running node about once a minute, but the screens wait
// and read once at the first movement (measure lane eff1: the Overview read its usage record 26 times in 25 minutes
// without input).

const SETTLE_MS = 1_000;

/** Calls `run` at most once a second while status updates (of one node, or of any) arrive. Returns the way to stop. */
export function onNodeRead(run: () => void, nodeId?: string): () => void {
  let timer: number | undefined;
  /** A node was read while nobody was there: `run` once on return. */
  let missed = false;
  const offBack = onBack(() => {
    if (!missed) return;
    missed = false;
    run();
  });
  const off = window.api.nodes.onLiveStatus((u) => {
    if (u.wallet !== useApp.getState().wallet?.address) return;
    if (nodeId && u.nodeId !== nodeId) return;
    // Not started again by the next message: with many nodes there is always a next one.
    timer ??= window.setTimeout(() => {
      timer = undefined;
      if (isAway()) missed = true;
      else run();
    }, SETTLE_MS);
  });
  return () => {
    window.clearTimeout(timer);
    off();
    offBack();
  };
}
import { useApp } from '../store/app';
import { isAway, onBack } from './presence';


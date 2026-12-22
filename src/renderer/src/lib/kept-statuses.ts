import { useApp } from '../store/app';
import { keepAnswer, keptAnswer } from './kept-answers';

// ─── Node statuses across a window reload ───
// Every screen reads node statuses from the store, which a reload empties: the node page said CHECKING, the home
// figures counted up 0 → 1 → 113 of 120 and status chips flipped, for ~1–2 s after every reload (screen audit
// 2026-12-16). The last statuses of this wallet and mode are kept for this window (kept-answers: session storage,
// gone when the app closes) and put back once after a reload, until the first fresh ones arrive; fresh answers
// replace them node by node as usual. Display only: every action reads the node again in the main process.

const KEY = 'store:liveStatuses';
let saveTimer: number | undefined;
let restoredFor: string | null = null;

function restore(): void {
  const { wallet, liveStatuses, nodes } = useApp.getState();
  const address = wallet?.address ?? null;
  if (!address || restoredFor === address) return;
  restoredFor = address;
  if (Object.keys(liveStatuses).length > 0) return;
  const kept = keptAnswer<Record<string, unknown>>(KEY);
  if (!kept) return;
  // Only nodes this wallet still has, once its list is in.
  const ids = nodes.length ? new Set(nodes.map((n) => n.id)) : null;
  const back = Object.fromEntries(Object.entries(kept).filter(([id]) => !ids || ids.has(id)));
  if (Object.keys(back).length) useApp.setState({ liveStatuses: back as typeof liveStatuses });
}

export function keepStatusesAcrossReload(): void {
  restore();
  useApp.subscribe((state, prev) => {
    if (state.wallet?.address !== prev.wallet?.address) {
      restoredFor = null;
      restore();
      return;
    }
    if (state.liveStatuses === prev.liveStatuses || Object.keys(state.liveStatuses).length === 0) return;
    window.clearTimeout(saveTimer);
    saveTimer = window.setTimeout(() => keepAnswer(KEY, useApp.getState().liveStatuses), 1000);
  });
}

// ─── Is anyone at this window? ───

const AWAY_MS = 300_000;
let lastInput = Date.now();
const back = new Set<() => void>();
let wasAway = false;

function seen(): void {
  lastInput = Date.now();
  if (!wasAway) return;
  wasAway = false;
  for (const fn of [...back]) fn();
}

for (const ev of ['pointermove', 'pointerdown', 'keydown', 'wheel', 'focus'] as const) {
  window.addEventListener(ev, seen, { capture: true, passive: true });
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) wasAway = true;
  else seen();
});

/** The window is hidden, or nobody has used it for 5 minutes: extra reads of a page can wait. */
export function isAway(): boolean {
  const away = document.hidden || Date.now() - lastInput >= AWAY_MS;
  if (away) wasAway = true;
  return away;
}

/** Called at the first input or when the window shows again after being away. */
export function onBack(fn: () => void): () => void {
  back.add(fn);
  return () => void back.delete(fn);
}

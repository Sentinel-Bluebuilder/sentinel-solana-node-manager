// ─── Tab stays inside the open window ───
// Every dialog of the app covers the page, but Tab walked on into the page behind it, where Enter then
// pressed a button nobody could see, and Escape no longer reached the dialog.

const DIALOGS = '[role="dialog"], [role="alertdialog"]';
const STOPS = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])';

/** How far in front an element is: the highest z-index on the way up. */
function level(el: Element): number {
  let top = 0;
  for (let e: Element | null = el; e; e = e.parentElement) top = Math.max(top, Number(getComputedStyle(e).zIndex) || 0);
  return top;
}

/** The dialog in front, or undefined when none is open. */
function frontDialog(): HTMLElement | undefined {
  return [...document.querySelectorAll<HTMLElement>(DIALOGS)]
    .map((el) => ({ el, z: level(el) }))
    .sort((a, b) => a.z - b.z)
    .pop()?.el;
}

function keepTabInside(e: KeyboardEvent): void {
  if (e.key !== 'Tab') return;
  const dialog = frontDialog();
  if (!dialog) return;
  const stops = [...dialog.querySelectorAll<HTMLElement>(STOPS)].filter((el) => getComputedStyle(el).visibility !== 'hidden' && getComputedStyle(el).display !== 'none');
  if (stops.length === 0) {
    e.preventDefault();
    return;
  }
  const at = document.activeElement;
  const inside = dialog.contains(at);
  const edge = e.shiftKey ? stops[0] : stops[stops.length - 1];
  if (inside && at !== edge && at !== dialog) return; // the browser's own step stays inside
  e.preventDefault();
  (e.shiftKey ? stops[stops.length - 1] : stops[0]).focus();
}

/** Once, at start. Returns the undo for tests. */
export function installDialogFocus(): () => void {
  window.addEventListener('keydown', keepTabInside, true);
  return () => window.removeEventListener('keydown', keepTabInside, true);
}

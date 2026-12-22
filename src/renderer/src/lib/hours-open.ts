import { useSyncExternalStore } from 'react';

// ─── Are the hours under the charts open? ───
// One answer for every chart card, so cards side by side always have the same plot. Kept between starts.

const KEY = 'reports.hoursOpen';
const listeners = new Set<() => void>();

function stored(): boolean {
  try {
    return window.localStorage.getItem(KEY) === '1';
  } catch (err) {
    console.warn('[hours-open] localStorage unavailable; the hours start closed', (err as Error).message);
    return false;
  }
}
let open: boolean | undefined;
const read = (): boolean => (open ??= stored());

export function setHoursOpen(next: boolean): void {
  open = next;
  try {
    window.localStorage.setItem(KEY, next ? '1' : '0');
  } catch (err) {
    console.warn('[hours-open] localStorage unavailable; the choice is not kept', (err as Error).message);
  }
  for (const listener of listeners) listener();
}

export function useHoursOpen(): boolean {
  return useSyncExternalStore(listener => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }, read);
}

import { clipboard } from 'electron';
import { log } from './logger';

export const CLEAR_AFTER_MS = 60_000;
/** Closing the app waits for the clipboard no longer than this. */
const READ_MAX_MS = 2_000;

let pending: { text: string; timer: NodeJS.Timeout } | null = null;

/** Empties the clipboard if the copied phrase is still on it; anything copied since stays. */
export async function clearSecretClipboard(): Promise<void> {
  if (!pending) return;
  const { text, timer } = pending;
  pending = null;
  clearTimeout(timer);
  let limit: NodeJS.Timeout | undefined;
  try {
    const late = new Promise<never>((_, reject) => {
      limit = setTimeout(() => reject(new Error('reading it took too long')), READ_MAX_MS);
    });
    if ((await Promise.race([clipboard.readText(), late])).trim() === text) clipboard.clear();
  } catch (err) {
    log.warn('the clipboard could not be emptied', { err: (err as Error).message });
  } finally {
    clearTimeout(limit);
  }
}

/** A recovery phrase was copied: take it off the clipboard after a minute, or when the app closes. */
export function forgetClipboardSoon(text: string, afterMs = CLEAR_AFTER_MS): void {
  if (pending) clearTimeout(pending.timer);
  pending = { text: text.trim(), timer: setTimeout(() => void clearSecretClipboard(), afterMs) };
}

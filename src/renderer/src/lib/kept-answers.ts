import { useCallback, useState } from 'react';
import { useApp } from '../store/app';

// The last answer of each read, so a tab opened again shows it at once and reads again underneath: Subscriptions
// showed loading boxes for 0.6–0.9 s on every switch, and for ~2 s after a window reload (screen audit 2026-12-16).
// Per wallet and mode, never shared. Kept in memory and in this window's session storage, which survives a reload
// and is gone when the app closes; an answer too big for it stays in memory only.
const lastAnswers = new Map<string, unknown>();
const STORE_PREFIX = 'nm-kept:';
// Session storage holds several MB per window; a full store is caught below and logged.
const STORE_MAX_CHARS = 2_000_000;
/** Drops every kept answer (tests: one test's figures must never show in the next). */
export function forgetKeptAnswers(): void {
  lastAnswers.clear();
  try {
    for (const k of Object.keys(window.sessionStorage)) if (k.startsWith(STORE_PREFIX)) window.sessionStorage.removeItem(k);
  } catch (e) {
    console.warn('[kept answers] session storage not cleared', e);
  }
}
// Tests clear it before each test (tests/setup-kept-answers.ts) without importing the store into node tests.
(globalThis as { __nmForgetKeptAnswers?: () => void }).__nmForgetKeptAnswers = forgetKeptAnswers;

function answerKey(key: string): string {
  return `${useApp.getState().wallet?.address ?? ''}|${window.api?.simulation?.active ? 'sim' : 'live'}|${key}`;
}
/** The last answer of `key` for this wallet and mode, if one was kept. */
export function keptAnswer<T>(key: string): T | undefined {
  const full = answerKey(key);
  if (lastAnswers.has(full)) return lastAnswers.get(full) as T;
  try {
    const raw = window.sessionStorage.getItem(STORE_PREFIX + full);
    if (raw === null) return undefined;
    const value = JSON.parse(raw) as T;
    lastAnswers.set(full, value);
    return value;
  } catch (e) {
    console.warn('[kept answers] not read back', key, e);
    return undefined;
  }
}
export function keepAnswer(key: string, value: unknown): void {
  const full = answerKey(key);
  lastAnswers.set(full, value);
  try {
    let raw = JSON.stringify(value);
    // A payments answer (up to 5,000 rows) is kept for a reload with its first rows only: its `total` stays, and the
    // table pages from the server while total > rows, so the counts on screen are the same.
    const rows = (value as { rows?: unknown })?.rows;
    if (raw.length > STORE_MAX_CHARS && Array.isArray(rows)) raw = JSON.stringify({ ...(value as object), rows: rows.slice(0, 200) });
    if (raw.length <= STORE_MAX_CHARS) window.sessionStorage.setItem(STORE_PREFIX + full, raw);
    else window.sessionStorage.removeItem(STORE_PREFIX + full);
  } catch (e) {
    console.warn('[kept answers] not stored for a reload', key, e);
  }
}

/**
 * `useState` that starts from the last value kept under `key` (this wallet and mode), and keeps every non-empty
 * value it is given. A page opened again, or reloaded, shows its last figures at once instead of empty loading
 * boxes, and replaces them when its read answers (screen audit 2026-12-16: most pages showed 1–2 s of empty boxes
 * after a reload). Never for money decisions: only for what a page shows while it reads.
 */
export function useKeptState<T>(key: string, initial: T): [T, (next: T | ((prev: T) => T)) => void] {
  const [value, setValue] = useState<T>(() => {
    const kept = keptAnswer<T>(key);
    return kept === undefined ? initial : kept;
  });
  const set = useCallback((next: T | ((prev: T) => T)) => {
    setValue((prev) => {
      const v = typeof next === 'function' ? (next as (p: T) => T)(prev) : next;
      if (v !== null && v !== undefined) keepAnswer(key, v);
      return v;
    });
  }, [key]);
  return [value, set];
}

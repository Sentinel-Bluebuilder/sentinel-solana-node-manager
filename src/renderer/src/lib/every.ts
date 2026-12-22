import { useEffect, useRef } from 'react';
import { POLL_JOBS } from '../../../shared/poll';
import { isAway, onBack } from './presence';

// ─── A page's own repeat read ───
// The only way a page reads again by itself (tests/unit/renderer-timers.test.ts holds every page to it).
// While somebody looks: every `ms`. Window hidden or nobody at the computer for 5 minutes: at the away pace of
// the background jobs (src/shared/poll.ts `hidden`), so an open page left overnight does not keep asking.
// The first movement after that reads at once when the last read is older than `ms`: nobody sees old figures.

/** The slowest a page reads while nobody looks. */
export const AWAY_PAGE_MS = POLL_JOBS.hidden.def * 1000;

/** Starts repeating `read` (not the first read). Returns the stop function. `restart` begins a new interval. */
export function every(read: () => void, ms: number): { stop: () => void; restart: () => void } {
  let last = Date.now();
  const run = (): void => {
    last = Date.now();
    read();
  };
  const tick = (): void => {
    const since = Date.now() - last;
    if (isAway() ? since >= Math.max(ms, AWAY_PAGE_MS) - 50 : since >= ms - 50) run();
  };
  let timer = window.setInterval(tick, Math.min(ms, 30_000));
  const offBack = onBack(() => {
    if (Date.now() - last >= ms) run();
  });
  return {
    stop: () => {
      window.clearInterval(timer);
      offBack();
    },
    restart: () => {
      last = Date.now();
      window.clearInterval(timer);
      timer = window.setInterval(tick, Math.min(ms, 30_000));
    },
  };
}

/** Reads now and then every `ms` while the component is shown (see `every`). */
export function useEvery(read: () => void, ms: number, enabled = true): void {
  const latest = useRef(read);
  latest.current = read;
  useEffect(() => {
    if (!enabled) return undefined;
    latest.current();
    const loop = every(() => latest.current(), ms);
    return loop.stop;
  }, [ms, enabled]);
}

// ─── Refresh feedback ───
// A Refresh button that keeps the old figures on screen gave no sign it had done anything (screen audit 2026-12-16).
// `start()` marks a refresh as running; it ends when `answer` changes (new data or an error), or after `capMs`.
import { useCallback, useEffect, useRef, useState } from 'react';

export function useRefreshing(answer: unknown, capMs = 15_000): [boolean, () => void] {
  const [refreshing, setRefreshing] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => {
    setRefreshing(false);
    window.clearTimeout(timer.current);
  }, [answer]);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const start = useCallback(() => {
    setRefreshing(true);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setRefreshing(false), capMs);
  }, [capMs]);
  return [refreshing, start];
}

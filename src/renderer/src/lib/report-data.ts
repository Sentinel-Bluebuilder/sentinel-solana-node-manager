import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { EarningsNodeRow, EarningsRange, EarningsSplit, EarningsSummary, Payout } from '../../../shared/types';
import type { UsageNodeRow, UsageQuery, UsageSummary } from '../../../shared/usage';
import { every } from './every';
import { keepAnswer, keptAnswer } from './kept-answers';
import { onNodeRead } from './node-read';
import { clean } from './usage-view';

// ─── The figures behind the Earnings and Usage reports ───
// The pages and the cards on a node's Overview read through these, under the same keys, so a card and its page
// always show the same answer and neither reads what the other has just read into view.

const EVERY_MS = 60_000;

/** Reads now, and again a minute after the last automatic read: a read set off by a status update restarts the minute.
 *  Nobody looking: at the away pace (lib/every.ts). */
function keepReading(reload: () => void, listen: (run: () => void) => () => void): () => void {
  const loop = every(reload, EVERY_MS);
  const run = () => {
    loop.restart();
    reload();
  };
  reload();
  const stop = listen(run);
  return () => {
    loop.stop();
    stop();
  };
}

// ─── Earnings ───

export interface EarningsData {
  summary: EarningsSummary | null;
  rows: EarningsNodeRow[];
  payouts: Payout[];
  requestKey?: string;
  error?: string;
  state: 'loading' | 'ready' | 'error';
  reload: () => void;
}
type EarningsAnswer = Omit<EarningsData, 'reload'>;
const NO_EARNINGS: EarningsAnswer = { summary: null, rows: [], payouts: [], state: 'loading' };

/** Keep a completed result during refresh only when its query still matches the controls. */
export function useEarningsData(range: EarningsRange, split: EarningsSplit, nodeId?: string): EarningsData {
  const requestKey = JSON.stringify([range, split, nodeId]);
  // The last answer of this query shows at once (a remount, a reload, a range seen before), and is read again underneath.
  const kept = useMemo(() => keptAnswer<EarningsAnswer>(`earnings:${requestKey}`), [requestKey]);
  const [data, setData] = useState<EarningsAnswer>(NO_EARNINGS);
  const request = useRef(0);
  const reload = useCallback(() => {
    const mine = ++request.current;
    async function read() {
      try {
        const summary = await window.api.earnings.summary({ range, split, ...(nodeId ? { nodeId } : {}) });
        if (mine !== request.current) return;
        // Use the ledger's cutoff for every part of this view, including subsequent exports.
        const [rows, payouts] = await Promise.all([
          nodeId ? window.api.earnings.nodes(range, summary.end, nodeId) : window.api.earnings.nodes(range, summary.end),
          window.api.earnings.payouts(range, nodeId, summary.end),
        ]);
        if (mine !== request.current) return;
        const next = { summary, rows: nodeId ? rows.filter(r => r.nodeId === nodeId) : rows, payouts, requestKey, state: 'ready' as const };
        keepAnswer(`earnings:${requestKey}`, next);
        setData(next);
      } catch (err) {
        console.warn('earnings: read failed', err);
        if (mine !== request.current) return;
        const error = err instanceof Error ? err.message : undefined;
        setData(previous => ({
          ...(previous.requestKey === requestKey ? previous : keptAnswer<EarningsAnswer>(`earnings:${requestKey}`) ?? NO_EARNINGS),
          requestKey, state: 'error', error,
        }));
      }
    }
    void read();
  }, [range, split, nodeId, requestKey]);
  useEffect(() => {
    const stop = keepReading(reload, (run) => {
      // A withdrawal or a removal changes the payouts at once.
      let soon: number | undefined;
      const offEvents = window.api.events.onChanged(() => {
        window.clearTimeout(soon);
        soon = window.setTimeout(run, 600);
      });
      // One node's report follows that node's readings, as its usage does, so both cards change together.
      const offNode = nodeId ? onNodeRead(run, nodeId) : undefined;
      return () => {
        window.clearTimeout(soon);
        offEvents();
        offNode?.();
      };
    });
    return () => {
      ++request.current;
      stop();
    };
  }, [reload, nodeId]);
  return { ...(data.requestKey === requestKey ? data : kept ?? NO_EARNINGS), reload };
}

// ─── Usage ───

export interface UsageData {
  error?: string;
  summary: UsageSummary | null;
  rows: UsageNodeRow[];
  state: 'loading' | 'ready' | 'error';
  /** The view the figures are for; another one while the next answer loads, or when it failed. */
  shown: UsageQuery | null;
  /** Goes up with every answer, so opened rows and the user list are read again as well. */
  loads: number;
  /** An answer (or a failure) for this view arrived since the page opened; false while the first one is read. */
  answered: boolean;
  reload: () => void;
}
type UsageAnswer = Omit<UsageData, 'reload' | 'answered'>;

/** One key per view, whatever order its parts were set in. */
export function usagePageKeys(preference: string, scope: unknown, selection: object) {
  const cacheKey = 'usage-page:' + preference + ':' + JSON.stringify(scope);
  return { cacheKey, selectionKey: JSON.stringify([cacheKey, selection]) };
}

export const usageAnswerKey = ({ range, split, measure, filter }: UsageQuery): string =>
  `usage:${JSON.stringify([range, split, measure, Object.entries(clean(filter)).sort(([a], [b]) => a.localeCompare(b))])}`;

/**
 * The ledger's answer for a view. The last answer stays while the next one loads, marked by `shown`: a card that has
 * no room to say so shows figures only when `shown` is its own view.
 */
export function useUsageData(q: UsageQuery): UsageData {
  const key = usageAnswerKey(q);
  const kept = useMemo(() => keptAnswer<UsageAnswer>(key), [key]);
  const [data, setData] = useState<UsageAnswer>(() => ({ summary: null, rows: [], state: 'loading', shown: null, loads: kept?.loads ?? 0 }));
  const request = useRef(0);
  const reload = useCallback(() => {
    const mine = ++request.current;
    async function read() {
      try {
        const summary = await window.api.usage.summary(q);
        if (mine !== request.current) return;
        const rows = await window.api.usage.nodes(q, summary.end);
        if (mine === request.current) setData(d => {
          const next = { summary, rows, state: 'ready' as const, shown: q, loads: d.loads + 1 };
          keepAnswer(usageAnswerKey(q), next);
          return next;
        });
      } catch (err) {
        console.warn('usage: read failed', err);
        if (mine !== request.current) return;
        const error = err instanceof Error ? err.message : undefined;
        setData(d => {
          const last = keptAnswer<UsageAnswer>(usageAnswerKey(q));
          return { ...(last ? { ...last, shown: q, loads: d.loads } : d), state: 'error', error };
        });
      }
    }
    void read();
  }, [q]);
  const onlyNode = q.filter.nodeId?.length === 1 ? q.filter.nodeId[0] : undefined;
  useEffect(() => {
    // A node was read: the other pages show the new figures at once, so this one does as well.
    const stop = keepReading(reload, (run) => onNodeRead(run, onlyNode));
    return () => {
      ++request.current;
      stop();
    };
  }, [reload, onlyNode]);
  const current = data.shown !== null && usageAnswerKey(data.shown) === key;
  return { ...(!current && kept ? { ...kept, shown: q, loads: data.loads } : data), answered: current, reload };
}

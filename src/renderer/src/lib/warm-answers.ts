import type { HistoryQuery } from '../../../shared/report-history';
import type { EarningsRange } from '../../../shared/types';
import type { UsageQuery } from '../../../shared/usage';
import { useApp } from '../store/app';
import { keepAnswer, keptAnswer } from './kept-answers';
import { usageAnswerKey, usagePageKeys } from './report-data';
import { savedView } from './usage-view';
import { savedPageSize, PAGE_SIZES } from '../components/TablePager';
import { savedRange } from '../screens/Earnings';

// ─── Read ahead ───
// Each page read its figures only when it was opened, so the first visit of every page showed empty loading cards
// for up to 1.3 s (owner, 2026-12-19). Right after start-up the first view of each page is read once, one after the
// other, into the kept answers; the page opens with its figures and reads them again underneath as before.
// The keys and values are the ones each page keeps itself: change them together (tests/renderer/warm-answers.test.ts).

const START_DELAY_MS = 400;

/** A reader that keeps each answer once, until `stop` is called or the wallet changes. */
function reader() {
  let stopped = false;
  const epoch = useApp.getState().walletEpoch;
  const current = (): boolean => !stopped && useApp.getState().walletEpoch === epoch;

  /** Keeps `read`'s answer under `key`, unless the page was already opened or the wallet changed meanwhile. */
  async function warm<T>(key: string, read: () => Promise<T> | undefined): Promise<T | undefined> {
    if (!current()) return undefined;
    const kept = keptAnswer<T>(key);
    if (kept !== undefined) return kept;
    try {
      const value = await read();
      if (!current() || value === undefined || value === null) return undefined;
      // The page may have kept its own, newer answer during this read.
      if (keptAnswer(key) === undefined) keepAnswer(key, value);
      return value;
    } catch (err) {
      console.warn('[read ahead] not read', key, err);
      return undefined;
    }
  }
  return { warm, epoch, stop: () => { stopped = true; } };
}

type Warm = ReturnType<typeof reader>['warm'];

function warmEarnings(warm: Warm, range: EarningsRange) {
  const api = window.api.earnings;
  const split = 'payment' as const;
  const requestKey = JSON.stringify([range, split, undefined]);
  return warm(`earnings:${requestKey}`, async () => {
    const summary = await api.summary({ range, split });
    const [rows, payouts] = await Promise.all([
      api.nodes(range, summary.end), api.payouts(range, undefined, summary.end),
    ]);
    return { summary, rows, payouts, requestKey, state: 'ready' as const };
  });
}

function warmUsage(warm: Warm, q: UsageQuery) {
  return warm(usageAnswerKey(q), async () => {
    const summary = await window.api.usage.summary(q);
    return { summary, rows: await window.api.usage.nodes(q, summary.end), state: 'ready' as const, shown: q, loads: 1 };
  });
}

/** Reads the first view of every page once. Returns a stop function. A failed read is left to its page, which says so. */
export function warmAnswers(): () => void {
  const { warm, epoch, stop } = reader();

  async function earnings(): Promise<void> {
    const api = window.api.earnings;
    const range = savedRange();
    const split = 'payment' as const;
    const page = await warmEarnings(warm, range);
    for (const type of ['p2p', 'subscription'] as const) {
      await warm(`summary:${type}:${range}::${split}`, () => api.summary({ range, split, payment: type }));
      await warm(`payments:${type}:${range}:`, async () => {
        const answer = await api.payments({ range, type });
        // An older simulation process leaves the lease totals out; the page adds them itself.
        return type === 'subscription' && !answer.leaseTotals && answer.rows.length < answer.total ? undefined : answer;
      });
    }
    await warm('subscriptions:', () => api.subscriptions(false));
    const summary = page?.summary;
    if (summary?.receipts && typeof api.fees === 'function') {
      const view = JSON.stringify([epoch, range, undefined]);
      await warm(`fees:${JSON.stringify([range, undefined])}`, async () => {
        const data = await api.fees({ range, nodeId: undefined }, summary.end);
        if (!data || data.amounts?.length !== data.bars.length) return undefined;
        return { key: JSON.stringify([view, summary.end, 0]), view, data, end: summary.end, failed: false };
      });
    }
    await history({ report: 'earnings', range, nodeId: undefined, filter: undefined, interval: intervalOf(range) });
  }

  async function usage(): Promise<void> {
    const api = window.api.usage;
    const q = savedView();
    const page = await warmUsage(warm, q);
    const end = page?.summary.end;
    if (end !== undefined) {
      const offset = 0;
      const userSelection = { sort: q.measure, up: false, search: undefined };
      const userPage = { offset, limit: savedPageSize('usage.users.pageSize', PAGE_SIZES) };
      const usersKey = usagePageKeys('usage.users.pageSize', q, userSelection);
      await warm(usersKey.cacheKey, async () => ({ ...userPage, key: usersKey.selectionKey,
        data: await api.users(q, { ...userPage, ...userSelection }, end),
      }));
      const sessionSelection = { search: undefined, sort: 'started' as const, up: false };
      const sessionPage = { offset, limit: savedPageSize('usage.sessions.pageSize', PAGE_SIZES) };
      const sessionsKey = usagePageKeys('usage.sessions.pageSize', [null, null, q], sessionSelection);
      await warm(sessionsKey.cacheKey, async () => ({ ...sessionPage, key: sessionsKey.selectionKey,
        data: await api.sessions(q, { ...sessionPage, ...sessionSelection }, end),
      }));
    }
    await history({ report: 'usage', range: q.range, nodeId: undefined, filter: q.filter, interval: intervalOf(q.range) });
  }

  const history = (request: HistoryQuery) => warm('history:' + JSON.stringify(request), () => window.api.history(request));

  async function computer(): Promise<void> {
    await warm('events:all', () => window.api.events.list(5000));
    await warm('cli:commands', () => window.api.cli?.commands());
    await warm('deploy:capabilities', () => window.api.deploy?.capabilities?.());
    // The last check only: checking again asks GitHub, which is the page's own work.
    await warm('verify:report', async () => (await window.api.verify.status()) ?? undefined);
    const docker = await warm('docker:overview', () => window.api.docker.overview());
    const report = await warm('system:report:fresh', () => window.api.system.report(true));
    if (docker) await warm('system:docker', async () => docker);
    if (report) await warm('specs:system', async () => ({ report, docker: docker ?? null }));
    if (docker?.reachable) await warm('docker:disk', () => window.api.docker.diskSpace());
  }

  const timer = window.setTimeout(() => {
    void (async () => {
      for (const part of [earnings, usage, computer]) {
        try {
          await part();
        } catch (err) {
          console.warn('[read ahead] stopped', part.name, err);
        }
      }
    })();
  }, START_DELAY_MS);
  return () => {
    stop();
    window.clearTimeout(timer);
  };
}

/** The grouping a history table opens with (components/ReportHistory.tsx). */
function intervalOf(range: HistoryQuery['range']): HistoryQuery['interval'] {
  return range === '24h' ? 'hour' : range === '7d' ? 'day' : range === 'all' ? 'month' : 'week';
}

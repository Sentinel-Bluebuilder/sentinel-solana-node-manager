import { useCallback, useEffect, useMemo, useState } from 'react';
import type { NetworkView } from '../../../shared/types';
import { useApp } from '../store/app';
import { usageBytes } from '../../../shared/usage';
import { nodeHealth } from '../../../shared/node-health';
import { relativeTime } from '../lib/format';
import type { HomeData } from './overview/shared';
import { Horizon } from './overview/horizon';
import { connectedToAll } from '../lib/users';
import { onNodeRead } from '../lib/node-read';
import { keepAnswer, keptAnswer } from '../lib/kept-answers';
import { t } from '../i18n';

export function Overview() {
  const {
    nodes,
    nodesRead,
    nodesReadFailed,
    events,
    wallet,
    navigate,
    refreshWallet,
    refreshNodes,
    refreshEvents,
    liveStatuses,
    refreshStatus,
  } = useApp();

  useEffect(() => {
    for (const n of nodes) {
      if (!liveStatuses[n.id]) void refreshStatus(n.id).catch((err: unknown) => console.warn('node status not read', err));
    }
    // Push updates via onLiveStatus keep liveStatuses fresh; we only prime
    // entries that have never been seen. Intentionally exclude liveStatuses
    // from deps — its identity changes on every push and would re-trigger.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nodes, refreshStatus]);

  const totals = useMemo(() => {
    let online = 0;
    let pending = 0;
    let earned: number | null = null;
    for (const n of nodes) {
      const s = liveStatuses[n.id];
      if (s && nodeHealth(n, s).state === 'online') {
        online++;
      }
      pending += s?.revenueDVPN ?? 0;
      if (s?.earnedDVPN !== undefined) earned = (earned ?? 0) + s.earnedDVPN;
    }
    const earnings = nodes.reduce((sum, n) => sum + n.balanceDVPN, 0);
    // Undefined when no node's sessions could be read: the count is unknown, not 0.
    const answered = nodes.filter((n) => liveStatuses[n.id]).length;
    return { connected: connectedToAll(nodes, liveStatuses), online, pending, earnings, earned, answered };
  }, [nodes, liveStatuses]);

  // Nodes online and Users now add up node answers as they arrive: after a reload they counted up 0 → 1 → 113 of
  // 120 (screen audit 2026-12-16). Until every node has answered (15 s at most) the last complete figures stay,
  // or "—" when there are none yet.
  const [waitedOut, setWaitedOut] = useState(false);
  useEffect(() => {
    const id = window.setTimeout(() => setWaitedOut(true), 15_000);
    return () => window.clearTimeout(id);
  }, []);
  // The list counts as in once it was read or holds nodes (a list read before this window opened).
  const listIn = nodesRead || nodes.length > 0;
  const complete = listIn && (totals.answered >= nodes.length || waitedOut);
  type Counts = { online: number; total: number; connected: typeof totals.connected };
  const live: Counts = { online: totals.online, total: nodes.length, connected: totals.connected };
  useEffect(() => {
    if (complete) keepAnswer('home:counts', live);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `live` is new each render; these are its parts
  }, [complete, totals.online, nodes.length, totals.connected]);
  const counts: Counts | null = complete ? live : keptAnswer<Counts>('home:counts') ?? null;

  // The figure on this page is the same as on Earnings: everything on record, nodes that were
  // removed included. The sum over the nodes still managed (above) would fall when a node is
  // removed; it is only the fallback while the record has not answered. Read again when it moves.
  const [recorded, setRecorded] = useState<number | null>(() => keptAnswer<number>('home:recorded') ?? null);
  const [recordFailed, setRecordFailed] = useState(false);
  useEffect(() => {
    // Read once the node list is in: read before it, the record answered 0 and the figure showed 0.00 before the
    // real sum (screen audit 2026-12-16).
    if (!listIn) return undefined;
    let stale = false;
    Promise.resolve()
      .then(() => window.api.earnings.summary({ range: 'all', split: 'none' }))
      .then(
        (sum) => {
          keepAnswer('home:recorded', sum.lifetime);
          if (!stale) {
            setRecorded(sum.lifetime);
            setRecordFailed(false);
          }
        },
        (err: unknown) => {
          console.warn('home: earnings record not read', err);
          if (!stale) setRecordFailed(true);
        },
      );
    return () => {
      stale = true;
    };
  }, [totals.earned, nodes.length, listIn]);
  // Data of the last 24 hours from the usage record, as on the Usage page; read again when a node was read.
  const [dayBytes, setDayBytes] = useState<Record<string, number> | undefined>(undefined);
  useEffect(() => {
    let stale = false;
    const load = () =>
      Promise.resolve()
        .then(() => window.api.usage.nodes({ range: '24h' }))
        .then(
          (rows) => {
            if (!stale) setDayBytes(Object.fromEntries(rows.map((r) => [r.nodeId, usageBytes(r)])));
          },
          (err: unknown) => console.warn('home: usage record not read', err),
        );
    void load();
    const stop = onNodeRead(() => void load());
    return () => {
      stale = true;
      stop();
    };
  }, [nodes.length]);

  // The record's own total (it includes removed nodes). The sum over node answers grows while they arrive, so it is
  // shown only when the record cannot be read (it showed 956K, then 125.71M, then 133.79M after a reload).
  const earnedShown = recorded !== null ? Math.max(recorded, totals.earned ?? 0) : recordFailed ? totals.earned : null;

  const [lastRefreshed, setLastRefreshed] = useState<number>(() => Date.now());
  const [now, setNow] = useState<number>(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(id);
  }, []);

  // The public network snapshot is kept only while this page is open.
  const [network, setNetwork] = useState<NetworkView | null>(null);
  const [networkState, setNetworkState] = useState<HomeData['networkState']>('loading');
  const loadNetwork = useCallback((force = false) => {
    window.api.nodes.network(force).then(
      (snap) => {
        setNetwork(snap);
        setNetworkState('ready');
      },
      (err: unknown) => {
        console.warn('home: network read failed', err);
        setNetworkState((prev) => (prev === 'ready' ? 'ready' : 'unavailable'));
      },
    );
  }, []);
  useEffect(() => {
    loadNetwork();
  }, [loadNetwork]);

  const data: HomeData = {
    nodes,
    events,
    wallet,
    statuses: liveStatuses,
    network: network?.nodes ?? null,
    networkAccounts: network?.accounts,
    networkAt: network?.fetchedAt ?? null,
    networkState,
    ...totals,
    online: counts?.online ?? null,
    listIn,
    connected: counts ? counts.connected : undefined,
    dayBytes,
    earned: earnedShown,
    total: counts?.total ?? nodes.length,
    hasNodes: nodes.length > 0,
    stale: Math.floor((now - lastRefreshed) / 1000) > 90,
    updated: relativeTime(new Date(lastRefreshed).toISOString()),
    refresh: () => {
      void refreshWallet();
      void refreshNodes();
      void refreshEvents();
      for (const n of nodes) void refreshStatus(n.id, true).catch((err: unknown) => console.warn('node status not read', err));
      loadNetwork(true);
      setLastRefreshed(Date.now());
    },
    go: navigate,
  };

  return (
    <div className="flex flex-col" style={{ gap: 16, minHeight: 'calc(100vh - var(--header-h) - 42px)' }}>
      {nodesReadFailed && <p className="er-stale" role="status">
        {t('The node list could not be read')} <button type="button" className="btn btn-ghost btn-sm" onClick={() => void refreshNodes()}>{t('Retry')}</button>
      </p>}
      <Horizon d={data} />
    </div>
  );
}

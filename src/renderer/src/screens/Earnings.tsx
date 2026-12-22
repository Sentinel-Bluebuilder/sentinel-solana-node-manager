import { ReportExport } from '../components/ReportExport';
import { ReportLeaders } from '../components/ReportLeaders';
import { NodeEarningsFacts } from '../components/NodeEarnings';
import { ReportHistory } from '../components/ReportHistory';
import type { Route, SubscriptionTableView } from '../store/app';
import { useRefreshing } from '../lib/use-refreshing';
import { useEffect, useId, useMemo, useState, type ReactNode } from 'react';
import {
  EARNINGS_RANGES,
  type DeployedNode,
  type EarningsExport,
  type EarningsNodeRow,
  type EarningsRange,
  type EarningsSplit,
  type EarningsSummary,
  type NodeLiveStatus,
  type Payout,
} from '../../../shared/types';
import { nodeHealth } from '../../../shared/node-health';
import { PageHeader } from '../components/PageHeader';
import { ClaimButton } from '../components/ClaimButton';
import { NodeReportLink } from '../components/NodeReportLink';
import { ReportShareRow } from '../components/ReportShareBar';
import { WithdrawIcon } from '../components/WithdrawIcon';
import { MIcon } from '../components/MIcon';
import { CountryFlag } from '../components/CountryFlag';
import { seriesColor } from '../components/EarningsChart';
import { PAID_BY_COLOR, PAID_BY_LABEL } from '../lib/usage-view';
import { DataViewport } from '../components/DataViewport';
import { TablePager, TablePagerPlaceholder, useInventoryScroll, usePager } from '../components/TablePager';
import { useApp } from '../store/app';
import { canWithdraw, claimFrom, hasWithdrawableAmount, claimableNodes, unreadRevenueText, withdrawable, withdrawableText } from '../lib/claim';
import { countryName } from '../lib/country-name';
import { fmtBytes, fmtDVPNExact, fmtTokenDetail, fmtShare, relativeTime, shortAddr, count as countFormat } from '../lib/format';
import { ReportNodeStatus } from './Nodes';
import { type Msg, dateFormat, msg, t } from '../i18n';
import { P2PTab, RecentDirectPayments } from './earnings-tabs/P2PTab';
import { SubscriptionsTab } from './earnings-tabs/SubscriptionsTab';
import { FeesExport, FeesTab, useReceiptFeeReport } from './earnings-tabs/FeesTab';
import { EarningsTrendCard, Figure, reportGrid, Segmented, Skeleton, TxLink } from './earnings-tabs/parts';
import { useEarningsData } from '../lib/report-data';
import { place, shares, type Share } from './earnings-tabs/node-groups';
import './nodes.css';
import './earnings.css';

/**
 * Earnings: what the nodes earned, where it came from and where the money is now.
 *
 * The page follows the money: users pay with vouchers the node holds (not collected yet), the node
 * collects them on chain (ready to withdraw), and a withdrawal moves them to the wallet (withdrawn).
 * History comes from the earnings ledger (main/services/earnings.ts), which also keeps removed nodes;
 * the two "now" figures come from the live status of each node.
 *
 * Direct payments and Subscriptions read their payment tables when opened. Fees uses the ledger
 * receipt summary and runs a separate Solana history check when requested.
 *
 * Design standard: capitals only on labels, figures in Outfit Light with the unit in the label,
 * no dot separators, one main action (Claim all).
 */

const TABS = ['all', 'nodes', 'p2p', 'subscriptions', 'fees', 'withdrawals', 'history'] as const;
type Tab = (typeof TABS)[number];
const FEES_LABEL = msg('Fees');
const TAB_KEY = 'earnings.tab';

function savedTab(): Tab {
  try {
    const v = window.localStorage.getItem(TAB_KEY) as Tab | 'details' | null;
    if (v === 'details') return 'fees';
    return v && TABS.includes(v) ? v : 'all';
  } catch (err) {
    console.warn('earnings: saved tab unavailable', err);
    return 'all';
  }
}

const RANGE_KEY = 'earnings.range';
const RANGE_LABEL: Record<EarningsRange, Msg> = { '24h': msg('24 hours'), '7d': msg('7 days'), '30d': msg('30 days'), '90d': msg('90 days'), all: msg('All time') };
const day = dateFormat({ day: 'numeric', month: 'short', year: 'numeric' });
const time = dateFormat({ hour: '2-digit', minute: '2-digit' });
const withdrawalCount = countFormat;

export function savedRange(): EarningsRange {
  try {
    const v = window.localStorage.getItem(RANGE_KEY) as EarningsRange | null;
    return v && EARNINGS_RANGES.includes(v) ? v : '30d';
  } catch (err) {
    console.warn('earnings: saved range unavailable', err);
    return '30d';
  }
}

// ─── Where it comes from ───

type BreakdownBy = 'payment' | 'hosting' | 'country' | 'server';

function typeShares(rows: readonly Row[], byType: EarningsSummary['byType']): Share[] {
  const amounts = { gb: 0, hour: 0, subscription: byType.subscription };
  for (const row of rows) {
    amounts.gb += row.directBilling?.gb ?? 0;
    amounts.hour += row.directBilling?.hour ?? 0;
  }
  return (['subscription', 'gb', 'hour'] as const).map(key => ({
    key, label: t(PAID_BY_LABEL[key]), amount: amounts[key], color: PAID_BY_COLOR[key],
  }));
}

function billingAmount(amount: number, partial: boolean): string {
  if (!partial) return fmtDVPNExact(amount);
  return amount > 0 ? fmtDVPNExact(amount) + '+' : '—';
}

function Breakdown({ rows, summary, by, setBy, direct }: { direct: boolean; rows: readonly Row[]; summary: EarningsSummary; by:BreakdownBy; setBy:(value:BreakdownBy)=>void }) {
  const list = useMemo(() => {
    if (by === 'payment') return typeShares(rows, summary.byType).filter(s => !direct || s.key !== 'subscription');
    return shares(direct ? rows.map(r => ({ ...r, earned: r.p2p })) : rows, by);
  }, [rows, by, summary, direct]);
  const contributors = useMemo(() => {
    if (by !== 'payment') return undefined;
    const counts = new Map<string, number>();
    for (const row of rows) {
      const gb = row.directBilling?.gb ?? 0;
      const hour = row.directBilling?.hour ?? 0;
      const amounts = { subscription: row.subscription, gb, hour };
      for (const [method, amount] of Object.entries(amounts)) {
        if (Math.round(amount * 1e6) > 0) counts.set(method, (counts.get(method) ?? 0) + 1);
      }
    }
    return counts;
  }, [by, rows]);
  function nodeDetail(key: string, amount: number) {
    if (!contributors) return undefined;
    const count = contributors.get(key) ?? 0;
    if (!count && amount > 0) return t('Not reported');
    return t(count === 1 ? 'On {count} node' : 'On {count} nodes', { count: withdrawalCount.format(count) });
  }
  const total = by === 'payment'
    ? (direct ? summary.byType.p2p : summary.earned)
    : list.reduce((sum, s) => sum + s.amount, 0);
  const directWithBasis = by === 'payment'
    ? list.reduce((sum, s) => s.key === 'gb' || s.key === 'hour' ? sum + s.amount : sum, 0)
    : 0;
  const directWithoutBasis = by === 'payment'
    ? Math.max(0, Math.round((summary.byType.p2p - directWithBasis) * 1e6)) / 1e6
    : 0;
  return (
    <section className="er-card" aria-labelledby="er-from-title">
      <header className="card-header er-card-h">
        <h2 className="card-title" id="er-from-title">{t(({payment:msg('Earnings by payment type'),hosting:msg('Earnings by hosting type'),country:msg('Earnings by country'),server:msg('Earnings by server')})[by])}</h2>
        <Segmented label={t('Group earnings by')} value={by} onChange={setBy}
          options={[['payment', t('Payment')], ['hosting', t('Hosting')], ['country', t('Country')], ['server', t('Server')]]} />
      </header>
      <div className="er-card-b">
        <table className={by === 'payment' ? 'er-shares er-payment-breakdown' : 'er-shares'} aria-labelledby="er-from-title">
          <thead>
            <tr>
              <th scope="col" className={by === 'country' ? 'node-flag-head' : undefined}>{t(({ payment: msg('Payment'), hosting: msg('Hosting'), country: msg('Country'), server: msg('Server') })[by])}</th>
              <th scope="col">{t('Earned')} <span className="er-unit">(tDVPN)</span></th>
              <th scope="col">{t('Share')}</th>
            </tr>
          </thead>
          <tbody>
          {(by === 'payment' || total > 0) && list.map((s, i) => {
            const missingAmount = directWithoutBasis > 0 && s.amount === 0 && (s.key === 'gb' || s.key === 'hour');
            return (
              <ReportShareRow detail={nodeDetail(s.key, s.amount)} key={s.key} amount={s.amount} total={total} color={s.color ?? seriesColor(i)}>
                <th scope="row">
                  <span className="er-share-name" title={s.label}>
                    {s.flag !== undefined ? <CountryFlag code={s.flag} />
                      // The colour of this row's bar and of its series in the chart, as on Usage.
                      : <i className="us-dot" aria-hidden="true" style={{ background: s.color ?? seriesColor(i) }} />}
                    <span className="row-text">{s.label}</span>
                  </span>
                </th>
                <td className="er-share-amount">{missingAmount ? '—' : fmtDVPNExact(s.amount)}</td>
                <td className="er-share-percent">{missingAmount ? '—' : fmtShare(s.amount, total)}</td>
              </ReportShareRow>
            );
          })}
          </tbody>
        </table>
        {directWithoutBasis > 0 && (
          <p className="er-payment-coverage">
            {t('Billing method not reported for {amount} tDVPN in direct payments.', { amount: fmtTokenDetail(directWithoutBasis) })}
          </p>
        )}
        {by === 'payment' && !direct && summary.byType.unsorted > 0 && (
          <p className="er-payment-coverage">
            {t('Payment types are known for {share} of earnings.', {
              share: fmtShare(summary.byType.p2p + summary.byType.subscription, total),
            })}
          </p>
        )}
        {by !== 'payment' && total === 0 && <p className="er-none">{t('Nothing was earned in this range.')}</p>}
      </div>
    </section>
  );
}

// ─── Earnings by node ───

interface Row extends EarningsNodeRow {
  /** The managed node; undefined once it is removed. */
  node?: DeployedNode;
  status?: NodeLiveStatus;
  /** Payments not collected yet, after the fee; undefined when the node could not be asked. */
  waiting?: number;
  ready: number;
  /** The same, as shown: "—" or "0.25+" when the revenue on chain was not read. */
  readyText: string;
  readyUnread?: string;
  /** tDVPN per GB sold in the range; undefined under 1 MB, where the rate means nothing. */
  perGb?: number;
}

function RemovalBalances({ nodes, statuses }: { nodes: readonly DeployedNode[]; statuses: Record<string, NodeLiveStatus> }) {
  const pager = usePager(nodes.length, 'earnings.removal.pageSize');
  const observed = (stamp?: number | string) => typeof stamp === 'string' ? Date.parse(stamp) : stamp;
  const when = (stamp?: number) => stamp && Number.isFinite(stamp) ? (
    <time className="tbl-sub" dateTime={new Date(stamp).toISOString()}>{day.format(stamp)}, {time.format(stamp)}</time>
  ) : <small className="tbl-sub">{t('Reading time unavailable')}</small>;
  return <details open className="card er-card er-removal">
    <summary>{t('Node balances in removal (excluding bond): {amount} tDVPN', { amount: withdrawableText(nodes, statuses) })}</summary>
    <div className="report-scroll">
      <table className="tbl er-table">
        <thead><tr><th scope="col">{t('Node')}</th><th scope="col" className="er-r">{t('On the node key')}</th>
          <th scope="col" className="er-r">{t('Revenue (unwithdrawn)')}</th></tr></thead>
        <tbody>{nodes.slice(pager.rowStart, pager.rowEnd).map((node) => {
          const status = statuses[node.id];
          const closed = status?.chainStatus === 'not-found';
          const revenue = closed ? 0 : status?.revenueDVPN;
          const revenueAt = observed(status?.revenueReadAt ?? status?.chainCheckedAt);
          return <tr key={node.id}>
            <th scope="row"><span className="node-name-label" dir="auto" title={node.moniker || node.name}>{node.moniker || node.name}</span></th>
            <td className="er-r">{fmtTokenDetail(node.balanceDVPN)} tDVPN{when(node.keyBalanceReadAt)}</td>
            <td className="er-r">{revenue === undefined ? '—' : <>{fmtTokenDetail(revenue)} tDVPN{when(revenueAt)}</>}</td>
          </tr>;
        })}</tbody>
      </table>
    </div>
    {nodes.length ? <TablePager pager={pager} /> : <p className="er-none er-none-pad">{t('None')}</p>}
  </details>;
}

type SortKey = 'moniker' | 'earned' | 'p2p' | 'subscription' | 'bytes' | 'perGb' | 'waiting' | 'ready';
type NodeFilter = 'all' | 'local' | 'cloud' | 'removed' | 'unknown' | 'idle';

/** A node that is up and earned nothing in the range: worth a look at its price or its place. */
const idle = (r: Row): boolean => Boolean(r.node && !r.node.removalStage && !(r.earned > 0) && nodeHealth(r.node, r.status).tone === 'good');

/** What a node earned across the range, as a small line. The numbers are in the other columns. */
function Trend({ values }: { values: readonly number[] }) {
  const top = Math.max(0, ...values);
  if (!(top > 0) || values.length < 2) return <span aria-hidden>—</span>;
  const W = 72;
  const H = 20;
  const points = values.map((v, i) => `${((i / (values.length - 1)) * W).toFixed(1)},${(H - 2 - (v / top) * (H - 4)).toFixed(1)}`).join(' ');
  return (
    <svg className="er-trend" width={W} height={H} viewBox={`0 0 ${W} ${H}`} aria-hidden>
      <polyline points={points} fill="none" stroke="var(--series-2)" strokeWidth={1.5} strokeLinejoin="round" strokeLinecap="round" />
    </svg>
  );
}

function buildRows(ledger: readonly EarningsNodeRow[], nodes: readonly DeployedNode[], statuses: Record<string, NodeLiveStatus>, keep: number): Row[] {
  const managed = new Map(nodes.map((n) => [n.id, n]));
  const seen = new Set<string>();
  const out: Row[] = [];
  const add = (base: EarningsNodeRow, node?: DeployedNode) => {
    const status = node ? statuses[node.id] : undefined;
    out.push({
      ...base,
      // The store is the newest word on a managed node; the ledger is all that is left of a removed one.
      moniker: node?.moniker || node?.name || base.moniker,
      country: (node?.country?.trim() || base.country)?.toUpperCase(),
      target: node?.target ?? base.target,
      host: node?.host ?? base.host,
      removedAt: node ? undefined : base.removedAt,
      node,
      status,
      waiting: status?.uncollectedDVPN === undefined ? undefined : status.uncollectedDVPN * keep,
      ready: node && canWithdraw(node) ? withdrawable(node, statuses) : 0,
      readyText: node && canWithdraw(node) ? withdrawableText([node], statuses) : '—',
      readyUnread: node && canWithdraw(node) ? unreadRevenueText([node], statuses) : undefined,
      perGb: base.bytes > 0 && base.earnedWithData !== undefined ? base.earnedWithData / (base.bytes / 1e9) : undefined,
    });
  };
  for (const r of ledger) {
    seen.add(r.nodeId);
    add(r, managed.get(r.nodeId));
  }
  // A node the ledger has no reading of yet (just deployed, or the ledger could not be opened).
  for (const n of nodes) {
    if (!seen.has(n.id)) add({ nodeId: n.id, moniker: n.moniker || n.name, earned: 0, p2p: 0, subscription: 0, bytes: 0, lifetime: 0, trend: [] }, n);
  }
  return out;
}

function NodesCard({ initial, rows, summary, busy, onWithdraw, onReport }: { initial?: EarningsRoute['list']; summary: EarningsSummary; rows: readonly Row[]; busy: boolean; onWithdraw: (n: DeployedNode) => void; onReport: (row: Row) => void }) {
  const { range } = summary;
  const [filter, setFilter] = useState<NodeFilter>(initial?.filter ?? 'all');
  const [search, setSearch] = useState(initial?.search ?? '');
  const [sort, setSort] = useState<{ key: SortKey; down: boolean }>(initial?.sort ?? { key: 'earned', down: true });
  const counts = useMemo(() => ({
    all: rows.length,
    local: rows.filter((r) => !r.removedAt && r.target === 'local').length,
    cloud: rows.filter((r) => !r.removedAt && r.target === 'remote').length,
    unknown: rows.filter(r=>r.target === undefined).length,
    removed: rows.filter((r) => r.removedAt).length,
  }), [rows]);
  const shown = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = rows.filter((r) => {
      if (filter === 'unknown' ? r.target !== undefined : filter === 'idle' ? !idle(r) : filter === 'removed' ? !r.removedAt : filter === 'local' ? r.removedAt || r.target !== 'local' : filter === 'cloud' ? r.removedAt || r.target !== 'remote' : false) return false;
      return !q || r.moniker.toLowerCase().includes(q) || (r.host ?? '').toLowerCase().includes(q) || (r.country ? countryName(r.country).toLowerCase().includes(q) : false);
    });
    const value = (r: Row): number | string => (sort.key === 'moniker' ? r.moniker.toLowerCase() : (r[sort.key] ?? -1));
    return list.sort((a, b) => {
      const x = value(a);
      const y = value(b);
      const order = typeof x === 'string' || typeof y === 'string' ? String(x).localeCompare(String(y)) : x - y;
      return (sort.down ? -order : order) || a.moniker.localeCompare(b.moniker);
    });
  }, [rows, filter, search, sort]);
  const idleCount = useMemo(() => rows.filter(idle).length, [rows]);
  const searchPlaceholder = t('Search node, server or country');
  const pager = usePager(shown.length, 'earnings.nodes.pageSize', initial?.page);
  const tableScroll = useInventoryScroll(pager, initial);
  const find = (text: string) => { setSearch(text); pager.setPage(0); };
  const selectHosting = (next: NodeFilter) => { setFilter(next); pager.setPage(0); };
  function rememberList() {
    const { route } = useApp.getState();
    const viewport = tableScroll.current;
    if (route.name !== 'earnings' || route.nodeId) return;
    useApp.setState({ route: {
      ...route, tab: 'nodes', range: route.range ?? range,
      list: { filter, search, sort, page: pager.page, scroll: viewport?.scrollTop ?? 0, pageScroll: viewport?.closest('main')?.scrollTop ?? 0 },
    } });
  }
  const exportNodes = () => ({
    columns: 'node_id node host country earned_tdvpn p2p_tdvpn subscriptions_tdvpn data_bytes tdvpn_per_gb waiting_tdvpn ready_to_withdraw_tdvpn lifetime_tdvpn ready_status hosting removed_at range from_utc through_exclusive_utc waiting_fee_basis waiting_observed_at_utc'.split(' '),
    rows: shown.map((r) => {
      const readyStatus = r.readyText === '—' ? 'unavailable' : r.readyUnread ? 'partial' : r.status?.revenueReadAt ? 'last_known' : 'known';
      const voucherAt = r.status?.vouchersReadAt ?? r.status?.checkedAt;
      return [r.nodeId, r.moniker, r.host ?? '', r.country ?? '', r.earned, r.p2p, r.subscription, r.bytes, r.perGb ?? '',
        r.waiting ?? '', r.readyText === '—' ? '' : r.ready, r.lifetime, readyStatus,
        r.target === 'remote' ? 'cloud' : r.target ?? 'unknown', r.removedAt ? new Date(r.removedAt).toISOString() : '',
        range, new Date(range === 'all' ? 0 : summary.start).toISOString(), new Date(summary.end).toISOString(),
        r.waiting === undefined ? '' : summary.feeBps === undefined ? 'before_fees' : 'estimated_after_fee',
        r.waiting !== undefined && voucherAt ? new Date(voucherAt).toISOString() : ''];
    }),
  });
  const head = (key: SortKey, label: string, className = '') => (
    <th scope="col" className={className} aria-sort={sort.key === key ? (sort.down ? 'descending' : 'ascending') : 'none'}>
      <button type="button" className="er-sort" onClick={() => {
        setSort((s) => ({ key, down: s.key === key ? !s.down : key !== 'moniker' }));
        pager.setPage(0);
      }}>
        <span>{label}</span>
        {sort.key === key && <MIcon name={sort.down ? 'arrow_downward' : 'arrow_upward'} size={11} />}
      </button>
    </th>
  );
  return (
    <section className="card er-card er-inventory data-panel" aria-labelledby="er-nodes-title">
      <header className="card-header er-card-h">
        <div className="node-report-heading">
          <h2 className="card-title" id="er-nodes-title">{t('Earnings by node')}</h2>
          <p className="node-report-hint">{t('Click a node for its earnings breakdown.')}</p>
        </div>
        <div className="er-tools">
          <ReportExport disabled={!shown.length} name={'earnings-nodes-'+range} table={exportNodes} />
          <Segmented label={t('Filter by hosting')} value={filter} onChange={selectHosting}
            options={[['all', t('All'), counts.all], ['local', t('Local'), counts.local], ['cloud', t('Cloud'), counts.cloud], ['removed', t('Removed'), counts.removed], ...(counts.unknown ? [['unknown', t('Unknown'), counts.unknown] as ['unknown',string,number]] : [])]} />
          <div className="act-search er-search" data-placeholder={searchPlaceholder}>
            <span className="act-search-ic" aria-hidden><MIcon name="search" size={16} /></span>
            <input className="field-input" value={search} onChange={(e) => find(e.target.value)}
              placeholder={searchPlaceholder} aria-label={t('Search nodes')} />
            {search && (
              <button type="button" className="act-clear" onClick={() => find('')} title={t('Clear search')} aria-label={t('Clear search')}>
                <MIcon name="close" size={14} />
              </button>
            )}
          </div>
        </div>
      </header>
      {(idleCount > 0 || filter === 'idle') && (
        <p className="er-attention">
          <MIcon name="info" size={15} />
          <span>{idleCount === 1 ? t('{count} running node earned nothing in this range.', { count: idleCount }) : t('{count} running nodes earned nothing in this range.', { count: idleCount })}</span>
          <button type="button" className="er-link" onClick={() => selectHosting(filter === 'idle' ? 'all' : 'idle')}>
            {filter === 'idle' ? t('Show all nodes') : idleCount === 1 ? t('Show it') : t('Show them')}
          </button>
        </p>
      )}
      <DataViewport className="er-inventory-scroll" empty={shown.length === 0} fullPage={pager.fullPage} viewportRef={tableScroll} key={`${pager.page}-${pager.pageSize}`}>
      <table className="tbl er-table er-inventory-table">
        <thead>
          <tr>
            {head('moniker', t('Node'), 'er-l node-flag-head')}
            <th scope="col" className="er-node-status">{t('Status')}</th>
            {head('earned', t('Earned'), 'er-r')}
            {head('p2p', t('P2P'), 'er-r')}
            {head('subscription', t('Subscriptions'), 'er-r')}
            <th scope="col" className="er-l er-c-trend">{t('Trend')}</th>
            {head('bytes', t('Data sold'), 'er-r er-c-data')}
            {head('perGb', t('Per GB'), 'er-r er-c-rate')}
            {head('waiting', t('Not collected'), 'er-r er-c-waiting')}
            {head('ready', t('Ready to withdraw'), 'er-r')}
          </tr>
        </thead>
        <tbody>
          {shown.slice(pager.rowStart, pager.rowEnd).map((r) => {
            const where = [r.country ? countryName(r.country) : '', place(r)].filter(Boolean).join(', ');
            const open = () => {
              rememberList();
              onReport(r);
            };
            const openLabel = `${t('Earnings')}: ${r.moniker}`;
            return (
              <tr key={r.nodeId} onClick={open} className="er-open">
                <td className="er-l er-node">
                  <NodeReportLink name={r.moniker} label={openLabel} onOpen={open} country={r.country} detail={where} />
                </td>
                <td className="er-node-status">
                  <ReportNodeStatus node={r.node} status={r.status} removedAt={r.removedAt} />
                </td>
                <td className="er-r er-amount" title={r.lastEarnedAt ? t('Last payment collected {when}', { when: relativeTime(new Date(r.lastEarnedAt).toISOString()) }) : undefined}>
                  <span className="tbl-line">{fmtDVPNExact(r.earned)}</span>
                </td>
                <td className="er-r">{r.p2p > 0 ? fmtDVPNExact(r.p2p) : '—'}</td>
                <td className="er-r">{r.subscription > 0 ? fmtDVPNExact(r.subscription) : '—'}</td>
                <td className="er-l er-c-trend"><Trend values={r.trend} /></td>
                <td className="er-r er-c-data">{r.bytes > 0 ? fmtBytes(r.bytes) : '—'}</td>
                <td className="er-r er-c-rate">{r.perGb === undefined ? '—' : fmtTokenDetail(r.perGb)}</td>
                <td className="er-r er-c-waiting" title={r.node && r.waiting === undefined ? t('The node could not be asked. Log in to its server, or start it.') : undefined}>
                  {r.waiting === undefined ? '—' : fmtDVPNExact(r.waiting)}
                </td>
                <td className="er-r" title={r.status?.revenueReadAt ? t('Read {when}', { when: relativeTime(r.status.revenueReadAt) }) : r.readyUnread}>
                  <div className="er-inventory-ready">
                    <span>{r.readyText}</span>
                    {r.node && canWithdraw(r.node) && hasWithdrawableAmount(r.ready) && (
                      <button type="button" className="er-inventory-withdraw" disabled={busy}
                        aria-label={t('Withdraw {amount} tDVPN to your wallet', { amount: r.readyText })}
                        title={t('Withdraw {amount} tDVPN to your wallet', { amount: r.readyText })}
                        onClick={(e) => {
                          e.stopPropagation();
                          onWithdraw(r.node!);
                        }}>
                        <WithdrawIcon size={18} />
                      </button>
                    )}
                  </div>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {shown.length === 0 && <p className="er-none data-state" role="status">{rows.length === 0 ? t('No nodes yet.') : t('No nodes match.')}</p>}
      </DataViewport>
      <TablePager pager={pager} />
    </section>
  );
}

// ─── Payouts ───

function HistoryCard({ payouts, count, nodes, onExport }: {
  payouts: readonly Payout[];
  count: number;
  nodes: readonly DeployedNode[];
  onExport: (what: EarningsExport) => void;
}) {
  const countries = useMemo(() => new Map(nodes.map(node => [node.id, node.country])), [nodes]);
  const pager = usePager(payouts.length, 'earnings.payouts.pageSize');
  return (
    <section className="card er-card data-panel" aria-label={t('Withdrawals')}>
      <header className="card-header er-card-h">
        <h2 className="card-title er-withdrawals-title">
          {t('Withdrawals')} <span className="er-withdrawals-count">{withdrawalCount.format(count)}</span>
        </h2>
        <button type="button" className="btn btn-ghost btn-sm" onClick={()=>onExport('payouts')} disabled={!payouts.length}>
          <MIcon name="download" size={14} />{t('Export this table')}
        </button>
      </header>
      <DataViewport className="overflow-auto" empty={payouts.length === 0} fullPage={pager.fullPage}>
      <table className="tbl tbl-tall er-table er-payouts">
        <thead>
          <tr>
            <th scope="col" className="er-l">{t('Date & time')}</th>
            <th scope="col" className="node-flag-head">{t('Node')}</th>
            <th scope="col" className="er-l">{t('Kind')}</th>
            <th scope="col" className="er-r">{t('Amount')}</th>
            <th scope="col" className="er-l">{t('Transaction')}</th>
          </tr>
        </thead>
        <tbody>
          {payouts.slice(pager.rowStart, pager.rowEnd).map((p) => (
            <tr key={p.id}>
              <td className="er-l">
                <time dateTime={new Date(p.at).toISOString()}>
                  <span className="tbl-line">{day.format(p.at)}</span>
                  <span className="tbl-sub">{time.format(p.at)}</span>
                </time>
              </td>
              <td className="er-payout-node">
                <span className="er-where">
                  <CountryFlag code={p.country || countries.get(p.nodeId)} />
                  <span>
                    <span className="tbl-line er-name node-name-label" dir="auto" title={p.moniker}>{p.moniker}</span>
                    <small className="tbl-sub" title={p.destination}>
                      {p.destination ? t('To {address}', { address: shortAddr(p.destination, 6, 4) }) : t('Destination unrecorded')}
                    </small>
                  </span>
                </span>
              </td>
              <td className="er-l">{p.kind === 'sweep' ? t('Returned when the node was removed') : t('Withdrawal')}</td>
              <td className="er-r"><bdi dir="ltr">{fmtTokenDetail(p.amount)}</bdi> <small>tDVPN</small></td>
              <td className="er-l">
                {p.txHash ? <TxLink hash={p.txHash} /> : '—'}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {payouts.length === 0 && <p className="er-none data-state" role="status">{t('No earnings were withdrawn in this range.')}</p>}
      </DataViewport>
      <TablePager pager={pager} />
    </section>
  );
}

// ─── Page ───

type EarningsRoute=Extract<Route,{name:"earnings"}>;
export function Earnings({ report, onReportChange }: {
  report?: EarningsRoute;
  onReportChange?: (next: EarningsRoute) => void;
} = {}) {
  const nodeId = report?.nodeId;
  function updateReport(patch: Partial<EarningsRoute>) {
    if (!report) return;
    if (onReportChange) onReportChange({ ...report, ...patch });
    else {
      const current = useApp.getState().route;
      if (current.name === 'earnings' && current.nodeId === nodeId) useApp.setState({ route: { ...current, ...patch } });
    }
  }
  const [historyView, setHistoryView] = useState<import('../../../shared/report-history').HistoryView>(report?.historyView ?? {});
  function updateHistory(next: typeof historyView) {
    setHistoryView(next);
    updateReport({ historyView: next });
  }
  const { nodes:allNodes, liveStatuses, refreshStatus, refreshNodes, navigate, pushToast, wallet } = useApp();
  const nodes=useMemo(()=>nodeId?allNodes.filter(n=>n.id===nodeId):allNodes,[allNodes,nodeId]);
  const [range, setRangeState] = useState<EarningsRange>(()=>report?.range??savedRange());
  const [breakdown, setBreakdown] = useState<BreakdownBy>('payment');
  const [split, setSplitState] = useState<EarningsSplit>(report?.split ?? 'payment');
  const setSplit = (next: EarningsSplit) => {
    setSplitState(next);
    updateReport({ split: next });
  };
  const [tab, setTabState] = useState<Tab>(() => {
    const requested = report?.tab;
    if (requested === 'details') return 'fees';
    if (nodeId && (!requested || requested === 'nodes')) return 'all';
    return requested ?? savedTab();
  });
  const [subscriptionTable, setSubscriptionTable] = useState<SubscriptionTableView>(report?.subscriptionTable ?? 'provider');
  const [refreshes, setRefreshes] = useState(0);
  const [busy, setBusy] = useState(false);
  const { summary, rows: ledger, payouts, state, reload, error } = useEarningsData(range, split,nodeId);
  const [refreshing, startRefresh] = useRefreshing(state === 'error' ? error ?? state : summary);
  const feeReport = useReceiptFeeReport(tab === 'fees' ? summary : null, nodeId);
  const [checkOpen, setCheckOpen] = useState(false);
  const checkId = useId();

  const setTab = (next: Tab, initialSubscriptionTable: SubscriptionTableView = 'provider') => {
    if (next !== 'fees') setCheckOpen(false);
    const subscriptions = next === 'subscriptions' && tab !== 'subscriptions' ? initialSubscriptionTable : subscriptionTable;
    setSubscriptionTable(subscriptions);
    setTabState(next);
    updateReport({ tab: next, range, subscriptionTable: subscriptions });
    if(nodeId)return;
    try {
      window.localStorage.setItem(TAB_KEY, next);
    } catch (err) {
      console.warn('earnings: could not save the tab', err);
    }
  };
  const openNodeReport = (row: Pick<Row, 'nodeId' | 'moniker'>, next: Tab = 'all') => {
    navigate({ name: 'earnings', nodeId: row.nodeId, moniker: row.moniker, range: summary?.range ?? range, tab: next,
      ...(next === 'subscriptions' ? { subscriptionTable } : {}) });
  };
  const setRange = (next: EarningsRange) => {
    setRangeState(next);
    const nextHistory={...historyView,dates:undefined};
    setHistoryView(nextHistory);
    updateReport({ range: next, tab, historyView: nextHistory });
    if(nodeId)return;
    try {
      window.localStorage.setItem(RANGE_KEY, next);
    } catch (err) {
      console.warn('earnings: could not save the range', err);
    }
  };

  // The live status carries what is at the nodes now; it is pushed once a minute, and read here for
  // nodes this window has not seen yet.
  const ids = useMemo(() => nodes.map((n) => n.id).sort().join(','), [nodes]);
  useEffect(() => {
    const seen = useApp.getState().liveStatuses;
    for (const id of ids.split(',').filter(Boolean)) {
      if (!seen[id]) void refreshStatus(id).catch((err: unknown) => console.warn('earnings: status read failed', id, err));
    }
  }, [ids, refreshStatus]);

  /** The share of a payment the node keeps; 1 while the fee rate is unknown. */
  const keep = summary?.feeBps === undefined ? 1 : 1 - summary.feeBps / 10_000;
  const rows = useMemo(() => buildRows(ledger, nodes, liveStatuses, keep), [ledger, nodes, liveStatuses, keep]);
  const now = useMemo(() => {
    const active = nodes.filter((n) => n.registeredOnChain && !n.removalStage);
    const asked = active.filter((n) => liveStatuses[n.id]?.uncollectedDVPN !== undefined);
    return {
      active: active.length,
      asked: asked.length,
      payers: asked.length ? new Set(asked.flatMap((n) => liveStatuses[n.id]?.payers ?? [])).size : undefined,
      waiting: asked.reduce((sum, n) => sum + (liveStatuses[n.id]?.uncollectedDVPN ?? 0), 0) * keep,
      /** The part of `waiting` that providers pay, after the fee. */
      leases: asked.reduce((sum, n) => sum + (liveStatuses[n.id]?.uncollectedLeaseDVPN ?? 0), 0) * keep,
      ready: nodes.filter(canWithdraw).reduce((sum, n) => sum + withdrawable(n, liveStatuses), 0),
      readyText: withdrawableText(nodes.filter(canWithdraw), liveStatuses),
      unread: unreadRevenueText(nodes.filter(canWithdraw), liveStatuses),
      holding: nodes.filter((n) => canWithdraw(n) && hasWithdrawableAmount(withdrawable(n, liveStatuses))).length,
      remembered: nodes.filter(canWithdraw).some((n) => liveStatuses[n.id]?.revenueReadAt),
      observed: asked.flatMap((n) => {
        const at = liveStatuses[n.id]?.vouchersReadAt ?? liveStatuses[n.id]?.checkedAt;
        return at ? [at] : [];
      }),
    };
  }, [nodes, liveStatuses, keep]);
  const removing = nodes.filter(n => n.removalStage);
  const feeBasis = summary?.feeBps === undefined ? t('Before fees') : t('Estimated after fee');
  const reporting = t('{read} of {total} nodes reporting', {read:now.asked,total:now.active});
  const oldest = now.observed.length ? Math.min(...now.observed) : undefined;
  const latest = now.observed.length ? Math.max(...now.observed) : undefined;
  const stamp = (at: number) => time.format(at) + ', ' + day.format(at);
  const readingCoverage = oldest && latest
    ? reporting + ', ' + (oldest === latest ? t('Read {when}', { when: stamp(latest) })
      : t('Readings from {from} to {through}', { from: stamp(oldest), through: stamp(latest) }))
    : reporting;
  const voucherCaption = feeBasis + ', ' + readingCoverage;
  const withdrawableNote = now.remembered ? t('Solana could not be read, last known value')
    : now.unread ?? (now.holding === 0 ? t('Nothing to withdraw yet.')
      : now.holding === 1 ? t('On {count} node', { count: now.holding }) : t('On {count} nodes', { count: now.holding }));
  const claimable = useMemo(() => claimableNodes(nodes, liveStatuses), [nodes, liveStatuses]);
  const claimTotal = withdrawableText(claimable, liveStatuses);

  const withdraw = async (targets: readonly DeployedNode[]) => {
    setBusy(true);
    try {
      if (await claimFrom(targets)) reload();
    } finally {
      setBusy(false);
    }
  };

  const refresh = () => {
    startRefresh();
    reload();
    setRefreshes((n) => n + 1);
    void refreshNodes();
    for (const n of nodes) void refreshStatus(n.id, true).catch((err: unknown) => console.warn('earnings: status read failed', n.id, err));
  };

  const exportCsv = async (what: EarningsExport = 'earnings', selectedNode?: string, search?: string, endAt = summary?.end) => {
    if (!summary) return;
    if (!wallet?.address) {
      navigate({ name: 'wallet-setup' });
      return;
    }
    const { walletEpoch } = useApp.getState();
    try {
      const res = await window.api.earnings.exportCsv(range, what, nodeId ?? selectedNode, search, endAt);
      if (useApp.getState().walletEpoch !== walletEpoch) return;
      if (res.ok) pushToast({ title: t('Earnings exported'), body: res.path, tone: 'success' });
      else if (!res.cancelled) pushToast({ title: t('Could not export the earnings'), body: res.error, tone: 'error' });
    } catch (err) {
      if (useApp.getState().walletEpoch === walletEpoch) pushToast({ title: t('Could not export the earnings'), body: (err as Error).message, tone: 'error' });
    }
  };

  const checkButton = (
    <button type="button" className="btn btn-secondary" disabled={!summary} aria-expanded={checkOpen}
      aria-haspopup="dialog" aria-controls={summary ? checkId : undefined} onClick={() => setCheckOpen(true)} title={t('Check records against Solana')}>
      <MIcon name="fact_check" size={16} />{t('Check records against Solana')}
    </button>
  );
  const selectedRange = tab === 'history' && historyView.dates ? undefined : range;
  const rangeOptions = EARNINGS_RANGES.map(r => [r, t(RANGE_LABEL[r])] as const);
  const rangeTabs = <Segmented label={t('Time range')} value={selectedRange} onChange={setRange} options={rangeOptions} />;
  const header = (
    <PageHeader headingLevel={onReportChange ? 2 : 1} title={onReportChange ? t('Earnings') : nodeId?(nodes[0]?.moniker??report?.moniker??nodeId):t('Earnings')}
      titleAction={!onReportChange && nodeId && nodes.length > 0 ? {
        label: t('Open node'),
        onClick: () => navigate({ name: 'node-details', id: nodeId, reports: { range, earnings: { tab, historyView, subscriptionTable } } }),
      } : undefined}
      breadcrumb={nodeId && rows.some(r => r.nodeId === nodeId && r.removedAt) ? t('Removed') : undefined} right={<>
      {nodeId ? rangeTabs : (
        <div className="er-earnings-period">
          {rangeTabs}
          <select className="field-input" aria-label={t('Time range')} value={selectedRange ?? ''}
            onChange={event => setRange(event.target.value as EarningsRange)}>
            {!selectedRange && <option value="" disabled>{t('Custom')}</option>}
            {rangeOptions.map(([key, label]) => <option key={key} value={key}>{label}</option>)}
          </select>
        </div>
      )}
      <button type="button" className="btn btn-secondary" onClick={refresh} disabled={refreshing} aria-busy={refreshing || undefined} title={t('Read the nodes and the chain again')}>
        <MIcon name="refresh" size={15} className={refreshing ? 'ring-spin' : ''} />{t('Refresh')}
      </button>
      {tab === 'fees' ? <>
        {!nodeId && checkButton}
        <FeesExport summary={summary} nodeId={nodeId} totals={feeReport.current ? feeReport.data?.receipts : undefined} />
      </> : (
        <button type="button" className="btn btn-secondary" disabled={!summary} onClick={() => void exportCsv()} title={t('Save earnings per node per day as a CSV file')}>
          <MIcon name="download" size={15} />{t('Export CSV')}
        </button>
      )}
      {(!nodeId || nodes.length > 0) && (
        <ClaimButton amount={claimable.length > 0 ? claimTotal : undefined} busy={busy} disabled={claimable.length === 0}
          singleNode={!!nodeId} onClick={() => void withdraw(claimable)} title={claimable.length === 0 ? t('Nothing to withdraw yet.') : undefined} />
      )}
    </>} />
  );

  const tabs = (
    <nav className="workspace-nav report-nav" aria-label={t('Earnings')}>{TABS.filter(name=>!nodeId||name!=='nodes').map(name=><button key={name} aria-current={tab===name?'page':undefined} onClick={()=>setTab(name)}>{t(({all:'Overview',nodes:'Nodes',p2p:'Direct payments',subscriptions:'Subscriptions',fees:FEES_LABEL,withdrawals:'Withdrawals',history:'History'})[name])}</button>)}</nav>
  );
  const renderPage = (content: ReactNode, layoutClass?: string) => (
    <div className={`er-page er-earnings-page data-page${nodeId ? ' er-node-report' : ''}${tab === 'history' || tab === 'withdrawals' ? ' data-page-fit' : ''}${layoutClass ? ` ${layoutClass}` : ''}`}>
      <div className="er-page-heading">
        {header}
        {/* On a node's page the buttons of one tab stand at the end of the tab row, so the row above never changes. */}
        {nodeId ? <div className="us-report-toolbar">{tabs}<div className="us-view">{tab === 'fees' && checkButton}</div></div> : tabs}
      </div>
      {content}
    </div>
  );

  if (!summary) {
    const pageSizeKey = {
      all: undefined,
      nodes: 'earnings.nodes.pageSize',
      p2p: 'earnings.p2p.pageSize',
      subscriptions: subscriptionTable === 'payments' ? 'earnings.subscription.pageSize'
        : subscriptionTable === 'node' ? 'earnings.leasedNodes.pageSize'
          : subscriptionTable === 'unleased' ? 'earnings.unleased.pageSize' : 'earnings.providers.pageSize',
      fees: nodeId ? 'earnings.p2p.pageSize' : 'earnings.fees.pageSize',
      withdrawals: 'earnings.payouts.pageSize',
      history: 'earnings.history.pageSize',
    }[tab];
    return renderPage(
      <>
        <div className="card data-panel">
          {state === 'error' ? (
            <div className="empty-state data-state" role="alert">
              <MIcon name="error" size={24} />
              <div className="empty-state-title">{t('The earnings could not be read')}</div>
              {error && <div className="empty-state-body">{t(error)}</div>}
              <button type="button" className="btn btn-secondary" onClick={reload}>{t('Retry')}</button>
            </div>
          ) : <Skeleton height={320} />}
          {pageSizeKey && <TablePagerPlaceholder key={pageSizeKey} storageKey={pageSizeKey}
            status={state === 'error' ? 'unavailable' : 'loading'} />}
        </div>
        {nodeId && state === 'error' && <NodeEarningsFacts nodeId={nodeId} />}
      </>
    );
  }

  const firstDeployment = !nodeId && tab === 'all' && nodes.length === 0 && rows.length === 0 && payouts.length === 0 && !(summary.lifetime > 0);

  const stale = state === 'error' && (
    <p className="er-stale" role="status">
      <MIcon name="error" size={15} />
      <span>{summary.updatedAt ? t('The earnings could not be read again. These figures are from {when}.', { when: relativeTime(new Date(summary.updatedAt).toISOString()) }) : t('The earnings could not be read again. These figures may be old.')} {error && t(error)}</span>
      <button type="button" className="er-link" onClick={reload}>{t('Retry')}</button>
    </p>
  );
  if (tab === 'fees') {
    return renderPage(<>{stale}<FeesTab summary={summary} nodeId={nodeId} nodes={rows} report={feeReport} refresh={refreshes}
      checkId={checkId} checkOpen={checkOpen} onCloseCheck={() => setCheckOpen(false)}
      onExport={(what, node, search, endAt) => void exportCsv(what, node, search, endAt)} onPayment={next => setTab(next, 'payments')} /></>);
  }
  const figures = (
    <section className="er-strip report-summary" aria-label={t('Earnings summary')}>
      <Figure label={t('Earned')} value={fmtDVPNExact(summary.earned)} />
      <Figure label={t('Not collected yet')} value={now.asked > 0 ? fmtDVPNExact(now.waiting) : '—'} hint={voucherCaption} />
      <Figure label={t('Ready to withdraw')} value={nodes.length ? now.readyText + (now.remembered ? ' *' : '') : '—'} hint={withdrawableNote} />
      <Figure label={t('Withdrawn')} value={fmtDVPNExact(summary.paid)} />
    </section>
  );
  if (tab === 'withdrawals') {
    return renderPage(
      <>
        {stale}
        {nodeId && figures}
        <HistoryCard payouts={payouts} count={summary.payouts} nodes={nodes} onExport={what => void exportCsv(what)} />
        {removing.length > 0 && <RemovalBalances nodes={removing} statuses={liveStatuses} />}
      </>
    );
  }
  if (tab === 'history') {
    return renderPage(
      <>
        {stale}
        {/* These figures are of the page's range, not of dates picked in the table. */}
        {nodeId && !historyView.dates && figures}
        <ReportHistory exportMonthly={() => void exportCsv('months')} view={historyView} onChange={updateHistory}
          report="earnings" range={range} nodeId={nodeId} refresh={refreshes} />
      </>
    );
  }
  if (tab === 'nodes') {
    return renderPage(<>{stale}<NodesCard initial={report?.list} rows={rows} summary={summary} busy={busy}
      onWithdraw={n => void withdraw([n])} onReport={row => openNodeReport(row)} /></>, 'er-inventory-page');
  }
  const breakdownPanel = (direct: boolean) => (
    <div className="card report-overview-side">
      <Breakdown rows={rows} summary={summary} by={breakdown} setBy={setBreakdown} direct={direct} />
      {!nodeId && (
        <ReportLeaders direct={direct}
          title={t('Top nodes')}
          viewAll={() => setTab('nodes')}
          rows={rows.filter(r => !direct || r.p2p > 0).sort((a, b) => direct ? b.p2p - a.p2p : b.earned - a.earned).slice(0, 5).map(r => ({
            id: r.nodeId,
            name: r.moniker,
            country: r.country,
            place: [r.country && countryName(r.country), place(r)].filter(Boolean).join(', '),
            values: [
              fmtDVPNExact(direct ? r.p2p : r.earned),
              ...(['gb', 'hour'] as const).map(basis => {
                const value = r.directBilling?.[basis] ?? 0;
                const unmatched = Math.round((r.p2p - (r.directBilling?.gb ?? 0) - (r.directBilling?.hour ?? 0)) * 1e6) > 0;
                return billingAmount(value, unmatched);
              }),
              ...(direct ? [] : [fmtDVPNExact(r.subscription), r.readyText]),
            ],
            open: () => openNodeReport(r, direct ? 'p2p' : 'all'),
          }))}
        />
      )}
    </div>
  );
  if (tab !== 'all') {
    const asked = now.asked > 0;
    return renderPage(tab === 'p2p' ? (
      <P2PTab breakdown={breakdownPanel(true)} nodeId={nodeId} key={range} range={range} refresh={refreshes} now={{ waiting: asked ? Math.max(0, now.waiting - now.leases) : undefined, payers: now.payers, coverage: readingCoverage, voucherCaption }} onExport={(what, node, search, endAt) => void exportCsv(what, node, search, endAt)} />
    ) : (
      <SubscriptionsTab leaders={!nodeId && <ReportLeaders subscription title={t('Top nodes')} viewAll={() => setTab('nodes')}
        rows={rows.filter(row => row.subscription > 0).sort((a, b) => b.subscription - a.subscription).slice(0, 5).map(row => ({
          id: row.nodeId, name: row.moniker, country: row.country, place: place(row),
          values: [fmtDVPNExact(row.subscription), fmtShare(row.subscription, summary.byType.subscription)],
          open: () => openNodeReport(row, 'subscriptions'),
        }))} />} nodeId={nodeId} key={range} range={range} refresh={refreshes} waiting={asked ? now.leases : undefined}
        voucherCaption={voucherCaption}
        tableView={subscriptionTable} onTableViewChange={next => { setSubscriptionTable(next); updateReport({ subscriptionTable: next }); }}
        onNodeReport={nodeId ? undefined : (id, moniker) => openNodeReport({ nodeId: id, moniker }, 'subscriptions')}
        onExport={(what, node, search, endAt) => void exportCsv(what, node, search, endAt)} />
    ));
  }

  return renderPage(
    <>
      {stale}

      {figures}

      <div className={reportGrid(nodeId, 'er-grid report-overview-grid')}>
        <EarningsTrendCard summary={firstDeployment ? null : summary} split={split} onSplit={setSplit}
          pending={firstDeployment && (
            <div className="er-chart-empty report-start">
              <p>{wallet?.address ? t('No earnings yet') : t('No wallet yet')}</p>
              <button type="button" className="btn btn-primary" onClick={() => navigate({ name: wallet?.address ? 'deploy-local' : 'wallet-setup' })}>
                {wallet?.address ? t('Deploy node') : t('Create or restore a wallet')}
              </button>
            </div>
          )} />
        {breakdownPanel(false)}
      </div>

      {nodeId && <RecentDirectPayments key={range} nodeId={nodeId} range={range} refresh={refreshes} viewAll={() => setTab('p2p')} />}
    </>,
    'report-overview-page'
  );
}

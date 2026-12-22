import { DataViewport } from '../../components/DataViewport';
import { filterProviders, subscriptionsForNode } from '../../../../shared/payments';
import { Fragment, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { EarningsExport, EarningsRange, EarningsSplit, PaymentsAnswer } from '../../../../shared/types';
import type { LeaseRow, LeaseState, PlanRow, ProviderRow, SubscriptionsView } from '../../../../shared/payments';
import { nodeHealth } from '../../../../shared/node-health';
import { CountryFlag } from '../../components/CountryFlag';
import { TablePager, TablePagerPlaceholder, usePager } from '../../components/TablePager';
import { MIcon } from '../../components/MIcon';
import { useApp, type SubscriptionTableView } from '../../store/app';
import { fmtDVPNExact, fmtTokenDetail, relativeTime, shortAddr, count as countFormat } from '../../lib/format';
import { type Msg, dateFormat, msg, numberFormat, t } from '../../i18n';
import { seriesColor } from '../../components/EarningsChart';
import { ReportShareRow } from '../../components/ReportShareBar';
import { fmtShare } from '../../lib/format';
import { PaymentsCard, paymentsTitle } from './PaymentsCard';
import { Address, ChartCard, Figure, hoursComplete, ReadFailed, reportGrid, Segmented, Skeleton, StaleLine, useRead, useTypeSummary } from './parts';

/**
 * Subscriptions: which plans have which nodes, and what the providers behind them pay.
 *
 * Income belongs to the lease between a provider and a node, so a node that is in two plans of one
 * provider is paid once. Plans are listed with their nodes; amounts are only on the leases.
 */

const STATE: Record<LeaseState, { label: Msg; tone: string; why: Msg }> = {
  paying: { label: msg('Paying'), tone: 'chip-ok', why: msg('The provider pays this node by the hour.') },
  closing: { label: msg('Closing'), tone: 'chip-warn', why: msg('The provider is ending the lease, for example because the node was removed from its plans or its lease price went up. No more income is expected.') },
  unfunded: { label: msg('Out of funds'), tone: 'chip-warn', why: msg('The money in the lease is used up. It pays again when the provider adds more.') },
  'node-stopped': { label: msg('Node stopped'), tone: 'chip-muted', why: msg('You stopped this node, so it earns nothing. Start it to earn again.') },
  'node-removing': { label: msg('Removing'), tone: 'chip-muted', why: msg('This node is being removed, so no more income is expected.') },
  'node-down': { label: msg('Node not online'), tone: 'chip-danger', why: msg('No income is expected while this node is not online. Open the node to see why.') },
  ended: { label: msg('Ended'), tone: 'chip-muted', why: msg('The lease is closed. What it paid stays in your record.') },
};

const when = dateFormat({ day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const leaseDay = dateFormat({ year: 'numeric', month: 'short', day: 'numeric' });
const count = countFormat;

const inDays = numberFormat({ style: 'unit', unit: 'day', unitDisplay: 'long', minimumFractionDigits: 2, maximumFractionDigits: 2 });
const inHours = numberFormat({ style: 'unit', unit: 'hour', unitDisplay: 'long', minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** "30 days", or hours for a plan shorter than a day. */
const period = (seconds: number): string => (seconds >= 86_400 ? inDays.format(seconds / 86_400) : inHours.format(seconds / 3600));

function StateChip({ state, nodeId }: { state: LeaseState; nodeId: string }) {
  const node = useApp((s) => s.nodes.find((n) => n.id === nodeId));
  const live = useApp((s) => s.liveStatuses[nodeId]);
  // A node that is only off (its server, Docker) says so in the words of My Nodes, and is no failure.
  const health = state === 'node-down' && node ? nodeHealth(node, live) : undefined;
  const look = health?.tone === 'neutral' ? { label: health.label, tone: 'chip-muted', why: health.detail } : STATE[state];
  return <span className={`chip ${look.tone}`} title={t(look.why)}>{t(look.label)}</span>;
}

type OpenNodeReport = (id: string, moniker: string) => void;

function SubscriptionFlag({ id, country, className }: { id: string; country?: string; className?: string }) {
  const managedCountry = useApp((s) => s.nodes.find((node) => node.id === id)?.country);
  return <CountryFlag code={managedCountry || country} className={className} />;
}

function SubscriptionNode({ id, name, country, onNodeReport }: { id: string; name: string; country?: string; onNodeReport?: OpenNodeReport }) {
  return <span className="er-where">
    <SubscriptionFlag id={id} country={country} />
    {onNodeReport && id ? (
      <button type="button" className="tbl-line er-name er-name-open node-name-label" dir="auto" title={name}
        aria-label={t('Open {moniker}', { moniker: name })} onClick={() => onNodeReport(id, name)}>{name}</button>
    ) : <span className="tbl-line er-name node-name-label" dir="auto" title={name}>{name}</span>}
  </span>;
}

const expected = (l: LeaseRow, amount: number) => (l.state === 'paying' ? fmtDVPNExact(amount) : fmtDVPNExact(0));

// ─── By plan ───

function PlansTable({ plans, leases, names, onNodeReport }: { plans: readonly PlanRow[]; leases: readonly LeaseRow[]; names: ReadonlyMap<string, string>; onNodeReport?: OpenNodeReport }) {
  const pager=usePager(plans.length,'earnings.plans.pageSize');
  return (
    <><table className="tbl tbl-tall er-table">
      <thead>
        <tr>
          <th scope="col" className="er-l">{t('Plan')}</th>
          <th scope="col" className="er-l">{t('Subscribers pay the provider')}</th>
          <th scope="col" className="er-r">{t('Active subscribers')}</th>
          <th scope="col" className="er-l er-subscription-node node-flag-head">{t('Your nodes in this plan')}</th>
        </tr>
      </thead>
      <tbody>
        {plans.slice(pager.rowStart,pager.rowEnd).map((p: PlanRow) => (
          <tr key={p.address}>
            <td className="er-l">
              <Address address={p.address} />
              {!p.open && <span className="tbl-sub">{t('Closed to new subscribers')}</span>}
            </td>
            <td className="er-l">
              <span className="tbl-line">{fmtDVPNExact(p.price)} tDVPN</span>
              <span className="tbl-sub">{t('for {period}', { period: period(p.durationSeconds) })}{p.dataCapGb>0&&', '+p.dataCapGb+' GB'}</span>
            </td>
            <td className="er-r">{p.subscribers ?? '—'}</td>
            <td className="er-l er-nodes er-subscription-node">
              <ul className="er-tags">
                {p.nodeIds.map((id) => (
                  <li key={id}><SubscriptionNode id={id} name={names.get(id) ?? id.slice(0, 8)}
                    country={leases.find((lease) => lease.nodeId === id && lease.country)?.country} onNodeReport={onNodeReport} /></li>
                ))}
              </ul>
            </td>
          </tr>
        ))}
      </tbody>
    </table><TablePager pager={pager} compact /></>
  );
}

function LeasesTable({ leases, onNodeReport }: { leases: readonly LeaseRow[]; onNodeReport?: OpenNodeReport }) {
  const pager=usePager(leases.length,'earnings.leases.pageSize');
  return (
    <><table className="tbl tbl-tall er-table">
      <thead>
        <tr>
          <th scope="col" className="er-l er-subscription-node node-flag-head">{t('Node the provider pays')}</th>
          <th scope="col" className="er-l">{t('Status')}</th>
          <th scope="col" className="er-r">{t('Per hour')}</th>
          <th scope="col" className="er-r">{t('Earned so far')}</th>
          <th scope="col" className="er-r">{t('Expected a day')}</th>
          <th scope="col" className="er-r">{t('Expected in 30 days')}</th>
          <th scope="col" className="er-r">{t('Funded until')}</th>
        </tr>
      </thead>
      <tbody>
        {leases.slice(pager.rowStart,pager.rowEnd).map((l) => (
          <tr key={l.address}>
            <td className="er-l er-subscription-node"><SubscriptionNode id={l.nodeId} name={l.moniker} country={l.country} onNodeReport={onNodeReport} /></td>
            <td className="er-l"><details className="report-session"><summary><StateChip state={l.state} nodeId={l.nodeId}/></summary>
              <dl><div><dt>{t('Lease')}</dt><dd><Address address={l.address}/></dd></div>
              <div><dt>{t('Opened')}</dt><dd>{when.format(l.openedAt)}</dd></div>
              <div><dt>{t('Rate source')}</dt><dd>{l.rateSource === 'unknown' ? t('Unknown') : l.rateSource === 'contract' ? t('Lease contract') : l.measured ? t('Payment receipts') : t('First observed node price')}
                {l.rateObservedAt && <small className="tbl-sub"><time dateTime={new Date(l.rateObservedAt).toISOString()}>{when.format(l.rateObservedAt)}</time></small>}</dd></div>
              <div><dt>{t('Remaining lease funding')}</dt><dd>{fmtTokenDetail(l.funded)} tDVPN</dd></div></dl></details></td>
            <td className="er-r" title={l.rateSource === 'unknown' ? t('Unreported') : l.rateSource === 'contract' ? t('Rate stored in the lease') : l.measured ? t('Estimated from payment receipts') : t('Node price when first observed')}>{l.rateSource === 'unknown' ? '—' : fmtTokenDetail(l.perHour)}</td>
            <td className="er-r er-strong">{fmtTokenDetail(l.earned)}</td>
            <td className="er-r">{expected(l, l.perDay)}</td>
            <td className="er-r er-strong">{expected(l, l.next30Days)}</td>
            <td className="er-r">
              {l.fundedUntil === undefined || l.state === 'ended' ? '—' : (
                <>
                  <span className="tbl-line">{when.format(l.fundedUntil)}</span>
                  <span className="tbl-sub">{t('{amount} tDVPN left', { amount: fmtDVPNExact(l.funded) })}</span>
                </>
              )}
            </td>
          </tr>
        ))}
      </tbody>
    </table>{leases.length === 0 && <p className="er-none er-none-pad">{t('No provider leases')}</p>}
    <TablePager pager={pager} compact /></>
  );
}

function ProviderList({ providers, fullPage, names, emptyLabel, onIsolate, onNodeReport }: {
  providers: ProviderRow[];
  fullPage: boolean;
  emptyLabel: string;
  names: ReadonlyMap<string, string>;
  onIsolate?: (address: string) => void;
  onNodeReport?: OpenNodeReport;
}) {
  const [expanded, setExpanded] = useState<string | null>(null);
  const hasDetail = providers.some(provider => provider.address === expanded || provider.answered === false && provider.leases.some(lease => lease.state !== 'ended'));
  return <DataViewport className="report-scroll" empty={providers.length === 0} fullPage={fullPage && !hasDetail}><table className="er-provider-list">
    <colgroup><col className="er-provider-date-col"/><col className="er-provider-account-col"/><col/><col className="er-provider-amount-col"/>
      <col className="er-provider-amount-col"/><col className="er-provider-action-col"/></colgroup>
    <thead><tr>
      <th scope="col" className="er-provider-date">{t('First lease')}</th>
      <th scope="col"><span className="er-provider-account"><span className="er-provider-account-title">{t('Provider')}</span></span></th>
      <th scope="col"><span className="er-provider-node er-provider-node-title">{t('Your nodes')}</span></th>
      <th scope="col" className="er-provider-amount">{t('Earned so far')}&nbsp;<small>tDVPN</small></th>
      <th scope="col" className="er-provider-amount">{t('Expected in 30 days')}&nbsp;<small>tDVPN</small></th>
      <th scope="col"><span className="sr-only">{t('Details')}</span></th>
    </tr></thead>
    <tbody>
      {providers.length === 0 && <tr><td colSpan={6} className="er-none"><span role="status">{emptyLabel}</span></td></tr>}
      {providers.map(provider => {
      const open = expanded === provider.address;
      const memberIds = new Set([...provider.leases.map(lease => lease.nodeId), ...provider.plans.flatMap(plan => plan.nodeIds)]);
      const members = Array.from(memberIds, id => names.get(id) ?? id.slice(0, 8));
      const [firstMemberId] = memberIds;
      const firstMemberCountry = provider.leases.find(lease => lease.nodeId === firstMemberId && lease.country)?.country;
      const earned = provider.leases.reduce((sum, lease) => sum + lease.earned, 0);
      const firstLease = new Date(provider.leases.reduce((earliest, { openedAt }) =>
        openedAt > 0 && openedAt < earliest ? openedAt : earliest, Infinity));
      const seen = Math.max(0, ...provider.plans.map(plan => plan.confirmedAt ?? 0));
      const hasLease = provider.leases.some(lease => lease.state !== 'ended');
      return <Fragment key={provider.address}>
        <tr className="er-provider">
          <td className="er-provider-date">{Number.isFinite(firstLease.getTime())
            ? <time dateTime={firstLease.toISOString()}>{leaseDay.format(firstLease)}</time> : '—'}</td>
          <th scope="row"><span className="er-provider-account"><Address address={provider.address} />
            {onIsolate && <button type="button" className="er-provider-filter" aria-label={t('Only this provider')}
              title={t('Only this provider')} onClick={() => onIsolate(provider.address)}><MIcon name="filter_alt" size={15}/></button>}
          </span></th>
          <td>
            <div className="er-provider-node">
              <div className="er-provider-members" title={members.join(', ')}>
                {firstMemberId && <SubscriptionFlag id={firstMemberId} country={firstMemberCountry} className="er-provider-node-flag" />}
                <span className="node-name-label" dir="auto">{members[0] ?? '—'}</span>
                {members.length > 1 && <span className="er-provider-member-count">+{count.format(members.length - 1)}</span>}
              </div>
              {provider.leases.length === 1 ? <StateChip state={provider.leases[0].state} nodeId={provider.leases[0].nodeId} /> :
                <small className="tbl-sub">{t('Leases')}: {count.format(provider.leases.length)}</small>}
            </div>
          </td>
          <td className="er-provider-amount er-provider-earned">{fmtTokenDetail(earned)}</td>
          <td className="er-provider-amount">{fmtDVPNExact(provider.next30Days)}</td>
          <td><button type="button" className="er-link er-provider-details" aria-expanded={open}
            aria-controls={open ? 'er-provider-detail' : undefined} onClick={() => setExpanded(open ? null : provider.address)}>
            {t('Details')} <MIcon name={open ? 'expand_less' : 'expand_more'} size={15}/></button></td>
        </tr>
        {provider.answered === false && hasLease && <tr><td colSpan={6}><p className="er-attention">
          {seen ? t('The provider could not confirm its plans. They are shown as last seen {when}. The income is read from the chain.', { when: relativeTime(new Date(seen).toISOString()) })
            : t('The provider could not confirm its plans, so they are not shown. The income is read from the chain.')}
        </p></td></tr>}
        {open && <tr><td colSpan={6} id="er-provider-detail">
          <h3>{t('Leases')}</h3><LeasesTable leases={provider.leases} onNodeReport={onNodeReport} />
          {provider.plans.length > 0 && <><h3>{t('Plans')}</h3><PlansTable plans={provider.plans} leases={provider.leases} names={names} onNodeReport={onNodeReport} /></>}
          {provider.answered && !provider.plans.length && hasLease && <p className="er-attention">{t('The provider pays for your nodes but has them in no plan right now.')}</p>}
        </td></tr>}
      </Fragment>;
    })}</tbody>
  </table></DataViewport>;
}

// ─── By node ───

function ByNode({ providers, names, nodeId, emptyLabel, status, onNodeReport }: {
  nodeId?: string; providers: ProviderRow[]; names: ReadonlyMap<string, string>; emptyLabel: string;
  status?: 'loading' | 'unavailable'; onNodeReport?: OpenNodeReport;
}) {
  const rows = useMemo(() => {
    const out = new Map<string, { id: string; leases: LeaseRow[]; plans: PlanRow[] }>();
    for (const p of providers) {
      for (const l of p.leases) {
        const row = out.get(l.nodeId) ?? { id: l.nodeId, leases: [], plans: [] };
        row.leases.push(l);
        out.set(l.nodeId, row);
      }
      for (const plan of p.plans) for (const id of plan.nodeIds) {
        if(nodeId && id!==nodeId) continue;
        const row=out.get(id)??{id,leases:[],plans:[]};
        row.plans.push(plan);
        out.set(id,row);
      }
    }
    return [...out.values()].sort((a, b) => (names.get(a.id) ?? '').localeCompare(names.get(b.id) ?? ''));
  }, [providers, names,nodeId]);
  const sum = (leases: readonly LeaseRow[], key: 'earned' | 'next30Days') => leases.reduce((s, l) => s + l[key], 0);
  const pager=usePager(rows.length,'earnings.leasedNodes.pageSize');
  return (
    <><DataViewport className="report-scroll" empty={rows.length === 0} fullPage={pager.fullPage}><table className="tbl tbl-tall er-table">
      <thead>
        <tr>
          <th scope="col" className="er-l er-subscription-node node-flag-head">{t('Node')}</th>
          <th scope="col" className="er-l">{t('In these plans')}</th>
          <th scope="col" className="er-l">{t('Paid by provider')}</th>
          <th scope="col" className="er-r">{t('Earned so far')}</th>
          <th scope="col" className="er-r">{t('Expected in 30 days')}</th>
        </tr>
      </thead>
      <tbody>
        {rows.length === 0 && <tr><td colSpan={5} className="er-none"><span role="status">{emptyLabel}</span></td></tr>}
        {rows.slice(pager.rowStart,pager.rowEnd).map((r) => (
          <tr key={r.id}>
            <td className="er-l er-subscription-node">
              <SubscriptionNode id={r.id} name={names.get(r.id) ?? r.id.slice(0, 8)} country={r.leases.find((lease) => lease.country)?.country} onNodeReport={onNodeReport} />
            </td>
            <td className="er-l er-nodes">
              {r.plans.length ? <ul className="er-tags">{r.plans.map((p) => <li key={p.address}><Address address={p.address} copy={false} /></li>)}</ul> : '—'}
            </td>
            <td className="er-l er-nodes">
              <ul className="er-stack">
                {r.leases.map((l) => <li key={l.address}><Address address={l.provider} copy={false} /> <StateChip state={l.state} nodeId={l.nodeId} /></li>)}
              </ul>
            </td>
            <td className="er-r er-strong">{fmtDVPNExact(sum(r.leases, 'earned'))}</td>
            <td className="er-r er-strong">{fmtDVPNExact(sum(r.leases, 'next30Days'))}</td>
          </tr>
        ))}
      </tbody>
    </table></DataViewport><TablePager pager={pager} compact status={rows.length ? undefined : status} /></>
  );
}

/** Nodes nobody leases: what a provider needs to add them, and what that would bring. */
function Unleased({ view, keep, title, onNodeReport }: { view: SubscriptionsView; keep?: number; title: string; onNodeReport?: OpenNodeReport }) {
  const pager=usePager(view.unleased.length,'earnings.unleased.pageSize');
  const status = !view.unleased.length && !view.readAt ? view.stale ? 'unavailable' : view.reading ? 'loading' : undefined : undefined;
  return (
    <>
      <header className="card-header er-card-h"><h2 className="card-title">{title}</h2></header>
      {view.unleased.length > 0 && <p className="er-attention">{t('To earn from subscriptions, give a provider the address of your node. The provider adds it to a plan and pays your lease price every hour.')}</p>}
      <DataViewport className="report-scroll" empty={view.unleased.length === 0} fullPage={pager.fullPage}><table className="tbl tbl-tall er-table er-unleased-table">
        <thead>
          <tr>
            <th scope="col" className="er-l er-subscription-node node-flag-head">{t('Node')}</th>
            <th scope="col" className="er-l">{t('Address for the provider')}</th>
            <th scope="col" className="er-r">{t('Lease price per hour')}</th>
            <th scope="col" className="er-r">{t('Would bring in 30 days')}</th>
          </tr>
        </thead>
        <tbody>
          {view.unleased.length === 0 && <tr><td colSpan={4} className="er-none" role="status">{status === 'unavailable' ? t('Not available') : status === 'loading' ? t('Reading the plans from Solana') : t('No nodes match.')}</td></tr>}
          {view.unleased.slice(pager.rowStart,pager.rowEnd).map((n) => (
            <tr key={n.nodeId}>
              <td className="er-l er-subscription-node"><SubscriptionNode id={n.nodeId} name={n.moniker} country={n.country} onNodeReport={onNodeReport} /></td>
              <td className="er-l"><Address address={n.address} /></td>
              <td className="er-r">{fmtDVPNExact(n.perHour)}</td>
              <td className="er-r">{keep===undefined?'—':fmtDVPNExact(n.perHour * 720 * keep)}</td>
            </tr>
          ))}
        </tbody>
      </table></DataViewport>
      <TablePager pager={pager} compact status={status} />
    </>
  );
}

// ─── The tab ───

function PlanReceipts({ answer, view }: { answer: PaymentsAnswer; view: SubscriptionsView }) {
  const groups = useMemo(() => {
    const memberships = new Map<string, string>();
    const leaseProviders = new Map<string, string>();
    for (const provider of view.providers) {
      for (const lease of provider.leases) leaseProviders.set(lease.address, provider.address);
      if (view.stale || provider.answered === false) continue;
      for (const plan of provider.plans) {
        if (!plan.current) continue;
        for (const node of plan.nodeIds) {
          const key = provider.address + ':' + node;
          const previous = memberships.get(key);
          memberships.set(key, previous && previous !== plan.address ? 'shared' : plan.address);
        }
      }
    }
    const totals = new Map<string, number>();
    const receipts = answer.leaseTotals ?? (answer.rows.length === answer.total ? answer.rows : undefined);
    if (!receipts) return undefined;
    for (const receipt of receipts) {
      const provider = receipt.payer ?? leaseProviders.get(receipt.position);
      const plan = memberships.get(provider + ':' + receipt.nodeId) ?? 'unknown';
      totals.set(plan, (totals.get(plan) ?? 0) + receipt.net);
    }
    return Array.from(totals).sort((a, b) => b[1] - a[1]).map(([key, amount], i) => ({
      key, amount, color: seriesColor(i), label: key === 'shared' ? t('Multiple plans') :
        key === 'unknown' ? t('Plan unknown') : shortAddr(key, 5, 5),
    }));
  }, [answer, view]);
  const total = groups?.reduce((sum, group) => sum + group.amount, 0) ?? 0;
  const pager = usePager(groups?.length ?? 0, { pageSize: 3 });
  return <section className="er-card subscription-plan-card" aria-labelledby="er-plan-receipts">
    <header className="card-header er-card-h"><h2 id="er-plan-receipts" className="card-title">{t('Subscription receipts by plan membership')}</h2></header>
    <div className="er-card-b">
      <table className="er-shares" aria-labelledby="er-plan-receipts"><thead><tr>
          <th scope="col">{t('Plan')}</th><th scope="col">{t('Received')} <small>(tDVPN)</small></th><th scope="col">{t('Share')}</th>
        </tr></thead><tbody>
          {!groups?.length && <tr><td colSpan={3} className="er-none">
            {groups ? t('No subscription receipts in this range.') : t('Plan breakdown unavailable.')}
          </td></tr>}
          {groups?.slice(pager.rowStart, pager.rowEnd).map(group => <ReportShareRow key={group.key} amount={group.amount} total={total} color={group.color}>
          <th scope="row"><span className="er-share-name" title={group.key === 'shared' || group.key === 'unknown' ? group.label : group.key}>
            {group.label}</span></th>
          <td>{fmtDVPNExact(group.amount)}</td><td>{fmtShare(group.amount, total)}</td>
        </ReportShareRow>)}</tbody></table>
    </div>
    {pager.pageCount > 1 && <TablePager pager={pager} compact />}
  </section>;
}

export function SubscriptionsTab({ leaders, range, nodeId, refresh, waiting, voucherCaption, tableView: detail, onTableViewChange, onNodeReport, onExport }: {
  leaders: ReactNode;
  range: EarningsRange;
  nodeId?: string;
  refresh: number;
  waiting?: number;
  voucherCaption?: string;
  tableView: SubscriptionTableView;
  onTableViewChange: (view: SubscriptionTableView) => void;
  onNodeReport?: OpenNodeReport;
  onExport: (what: EarningsExport, node?: string, search?: string, endAt?: number) => void;
}) {
  const [search, setSearch] = useState('');
  const searchInput = useRef<HTMLInputElement>(null);
  const nodes = useApp((s) => s.nodes);
  const [split, setSplit] = useState<EarningsSplit>('payment');
  const summary = useTypeSummary('subscription', range, refresh, nodeId, split);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- a Refresh click must read again
  const sampleTotals = useRef<{ key: string; totals: NonNullable<PaymentsAnswer['leaseTotals']> }>();
  const payments = useRead(useCallback(async () => {
    const query = { range, type: 'subscription' as const, ...(nodeId ? { nodeId } : {}) };
    const answer = await window.api.earnings.payments(query);
    if (!window.api.simulation?.active || answer.leaseTotals || answer.rows.length >= answer.total) return answer;

    // Already-running simulation processes may predate the full-range lease aggregate.
    // Their ledger is immutable, so read its remaining pages once for this selection.
    const key = JSON.stringify([range, nodeId, answer.end, answer.total]);
    if (sampleTotals.current?.key === key) return { ...answer, leaseTotals: sampleTotals.current.totals };
    const leases = new Map<string, NonNullable<PaymentsAnswer['leaseTotals']>[number]>();
    let page = answer;
    let offset = 0;
    while (page.rows.length) {
      for (const row of page.rows) {
        const lease = leases.get(row.position);
        if (lease) lease.net += row.net;
        else leases.set(row.position, { position: row.position, nodeId: row.nodeId, payer: row.payer, net: row.net });
      }
      offset += page.rows.length;
      if (offset === answer.total) {
        const totals = Array.from(leases.values());
        sampleTotals.current = { key, totals };
        return { ...answer, leaseTotals: totals };
      }
      if (offset > answer.total) break;
      page = await window.api.earnings.payments({ ...query, offset, limit: 5000 }, answer.end);
      if (page.total !== answer.total) break;
    }
    return answer;
  }, [range, refresh, nodeId]), `payments:subscription:${range}:${nodeId ?? ''}`);
  // A Refresh click reads the chain again even if that was done a moment ago; the minute timer does not.
  const forced = useRef(refresh);
  const view = useRead(useCallback(() => {
    const force = forced.current !== refresh;
    forced.current = refresh;
    return window.api.earnings.subscriptions(force).then(view=>nodeId?subscriptionsForNode(view,nodeId):view);
  }, [refresh,nodeId]), `subscriptions:${nodeId ?? ''}`);
  const providers = useMemo(() => filterProviders(view.data?.providers ?? [], search), [view.data, search]);
  const providerPager = usePager(providers.length, 'earnings.providers.pageSize');
  function changeSearch(value: string) {
    providerPager.setPage(0);
    setSearch(value);
  }
  function clearSearch() {
    changeSearch('');
    searchInput.current?.focus();
  }
  const { reload } = view;
  // The answer can be what is on record while the chain is still being read: look again soon.
  const reading = view.data?.reading;
  useEffect(() => {
    if (!reading) return undefined;
    const soon = window.setTimeout(reload, 4000);
    return () => window.clearTimeout(soon);
  }, [reading, reload, view.data]);
  const names = useMemo(() => {
    const out = new Map<string, string>();
    for (const p of view.data?.providers ?? []) for (const l of p.leases) out.set(l.nodeId, l.moniker);
    for (const n of nodes) out.set(n.id, n.moniker || n.name);
    return out;
  }, [view.data, nodes]);
  const retry = () => {
    summary.reload();
    payments.reload();
    view.reload();
  };
  const pageSizeKey = { provider: 'earnings.providers.pageSize', node: 'earnings.leasedNodes.pageSize', unleased: 'earnings.unleased.pageSize', payments: 'earnings.subscription.pageSize' }[detail];
  const paymentsTable = payments.data
    ? <PaymentsCard range={range} scopeId={nodeId} type="subscription" answer={payments.data} embedded={!!(summary.data && view.data)}
        onExport={(node, search, endAt) => onExport('subscription', node, search, endAt)} />
    : !payments.failed && <Skeleton height={180} />;
  if (!summary.data || !view.data) {
    const failed = summary.failed || view.failed;
    return <>
      <div className="card data-panel">
        {failed ? <ReadFailed onRetry={retry} error={summary.error ?? view.error} embedded /> : <Skeleton height={320} />}
        {(detail !== 'payments' || !payments.data) && <TablePagerPlaceholder key={pageSizeKey} storageKey={pageSizeKey} status={failed ? 'unavailable' : 'loading'} />}
      </div>
      {failed && payments.data && paymentsTable}
    </>;
  }
  const s = summary.data;
  const v = view.data;
  const title = detail === 'unleased' ? t('Nodes without a provider lease')
    : detail === 'payments' ? paymentsTitle('subscription') : t('Provider leases');
  const feeBasis = v.feeBps === undefined ? t('Before fees') : t('Estimated after fee');
  const providerStatus = v.readAt ? undefined : v.stale ? 'unavailable' : v.reading ? 'loading' : undefined;
  const forecast = v.paying === 0 ? t('No provider is paying now')
    : v.paying === 1 ? t('If {count} lease keeps paying', { count: v.paying })
    : t('If {count} leases keep paying', { count: v.paying });
  const readWhen = v.readAt ? relativeTime(new Date(v.readAt).toISOString()) : undefined;
  const emptyProviders = v.providers.length > 0 ? t('No matching providers')
    : v.stale && !v.readAt ? t('Not available')
      : v.reading && !v.readAt ? t('Reading the plans from Solana') : t('Your nodes are in no subscription plan');
  return (
    <>
      {v.stale ? (
        <StaleLine text={readWhen ? t('Solana could not be read now. Plans and leases are from {when}.', { when: readWhen }) : t('Solana could not be read, so plans and leases are missing.')} onRetry={retry} />
      ) : (summary.failed || view.failed) && <StaleLine text={t('The earnings could not be read again. These figures may be old.')} onRetry={retry} error={summary.error ?? view.error} />}
      <section className="er-strip report-summary" aria-label={t('Subscriptions summary')}>
        <Figure label={t('Earned')} value={fmtDVPNExact(s.earned)} hint={t('Paid by providers, after the fee')} />
        <Figure label={t('Not collected yet')} value={waiting === undefined ? '—' : fmtDVPNExact(waiting)} hint={voucherCaption ?? t('Paid by providers, still at the nodes')} />
        <Figure label={t('Expected in 30 days')} value={fmtDVPNExact(v.next30Days)} hint={forecast + ', ' + feeBasis} />
        <Figure label={t('Remaining lease funding')} value={fmtDVPNExact(v.funded)} hint={feeBasis} />
      </section>

      <div className={reportGrid(nodeId, 'er-grid report-direct-grid')}>
        <ChartCard title={t('Subscription earnings over time')} summary={s} showHours={!!nodeId && hoursComplete(s)} controls={
          <Segmented label={t('Split the chart by')} value={split} onChange={setSplit}
            options={[['payment', t('Total')], ['hosting', t('Hosting')], ['country', t('Country')]]} />
        } />
        <div className="card report-overview-side">
          {payments.data ? <PlanReceipts answer={payments.data} view={v} /> : payments.failed
            ? <ReadFailed onRetry={payments.reload} error={payments.error} embedded /> : <Skeleton height={180} />}
          {leaders}
        </div>
      </div>
      <section className="card er-card er-report-details data-panel" aria-label={title}>
        <div className="er-report-view-menu">
          <Segmented<SubscriptionTableView> label={t('Subscriptions')} value={detail} onChange={onTableViewChange} options={[
            ['provider', t('Provider')],
            ['node', t('By node')],
            ['unleased', t('Nodes without a provider lease')],
            ['payments', t('Subscription payments')],
          ]} />
        </div>
        {(detail === 'provider' || detail === 'node') && (
          <>
            <header className="card-header er-card-h">
              <h2 className="card-title">{title}</h2>
              <div className="er-tools">
                <div className="act-search er-provider-search">
                  <span className="act-search-ic" aria-hidden="true"><MIcon name="search" size={16} /></span>
                  <input ref={searchInput} className="field-input" value={search} spellCheck={false} disabled={!v.providers.length}
                    placeholder={t('Search provider, plan or node')} aria-label={t('Search provider, plan or node')}
                    onChange={event => changeSearch(event.target.value)} onKeyDown={event => { if (event.key === 'Escape') clearSearch(); }} />
                  {search && <button type="button" className="act-clear" aria-label={t('Clear search')} onClick={clearSearch}><MIcon name="close" size={14} /></button>}
                </div>
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => onExport('leases', nodeId, search.trim() || undefined)} disabled={providers.length === 0}>
                  <MIcon name="download" size={14} />{t('Export this table')}
                </button>
              </div>
            </header>
            <p className="er-attention">
              <MIcon name="info" size={15} />
              <span>{t('Providers pay your node per hour, once, however many of their plans have it. Subscribers pay the provider.')}</span>
            </p>
            {detail === 'node' ? <ByNode key={search.trim()} providers={providers} names={names} nodeId={nodeId} emptyLabel={emptyProviders} status={providerStatus} onNodeReport={onNodeReport} />
              : <><ProviderList providers={providers.slice(providerPager.rowStart, providerPager.rowEnd)} fullPage={providerPager.fullPage} names={names} emptyLabel={emptyProviders} onNodeReport={onNodeReport}
                onIsolate={providers.length > 1 ? address => {
                  changeSearch(address);
                  searchInput.current?.focus();
                } : undefined} /><TablePager pager={providerPager} compact status={providers.length ? undefined : providerStatus} /></>}
          </>
        )}
        {detail === 'unleased' && <Unleased view={v} title={title} keep={s.feeBps === undefined ? undefined : 1 - s.feeBps / 10_000} onNodeReport={onNodeReport} />}
        {detail === 'payments' && (
          <>
            {!payments.data && <header className="card-header er-card-h"><h2 className="card-title">{title}</h2></header>}
            {payments.failed && (payments.data
              ? <StaleLine text={t('The earnings could not be read again. These figures may be old.')} onRetry={payments.reload} error={payments.error} />
              : <ReadFailed onRetry={payments.reload} error={payments.error} embedded />)}
            {paymentsTable}
            {!payments.data && <TablePagerPlaceholder storageKey="earnings.subscription.pageSize" status={payments.failed ? 'unavailable' : 'loading'} />}
          </>
        )}
      </section>
    </>
  );
}

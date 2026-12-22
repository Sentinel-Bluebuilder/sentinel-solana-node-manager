import { connectedTo, sessionsText, usersText } from '../../lib/users';
import { unreadRevenueText, withdrawableText } from '../../lib/claim';
import { atLeast, fmtDVPNExact, fmtSpendable, fmtCount } from '../../lib/format';
import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { keepAnswer, keptAnswer } from '../../lib/kept-answers';
import type { AppEvent, DeployedNode } from '../../../../shared/types';
import { nodeHealth, type NodeHealthTone } from '../../../../shared/node-health';
import { Globe } from './Globe';
import { ModalLayer } from '../../components/ModalLayer';
import { countryName } from '../../lib/country-name';
import { DEPLOY_MIN_DVPN, DEPLOY_MIN_SOL } from '../../components/DeploymentForm';
import {
  ACTIONS,
  CountryFlag,
  HEADLINE_A,
  HEADLINE_B,
  MIcon,
  fmtBytes,
  networkSummary,
  relativeTime,
  type Design,
  type HomeData,
  type NetworkSummary,
} from './shared';
import { rich, t } from '../../i18n';
import { useRefreshing } from '../../lib/use-refreshing';

/**
 * Homepage, modelled on operator dashboards (status first, one primary action):
 *   1. Hero: pitch, one primary
 *      action (Deploy, with every deploy method in its menu), and the network on the globe.
 *   2. Key figures, each shown once: online, users, earned.
 *   3. Your nodes as a table (the main object of the app) beside recent activity.
 *
 * Follows the Sentinel Design Standard v1.3 (styles in home.css, `hz-` prefix):
 * - capitals only for labels, badges and the page heading; everything else as written
 * - page heading plain white; one blue accent; green / red / yellow only mean pass / fail / warning
 * - nothing under 11 px; no dot separators; spacing from the 4-8-12-16-20-24-32 scale
 */

type Tone = 'green' | 'red' | 'yellow' | 'blue' | 'neutral';

/** How many rows of `rowH` px fit in the element's height, re-measured on every resize. */
function useRowsThatFit<T extends HTMLElement>(rowH: number): [RefObject<T>, number] {
  const ref = useRef<T>(null);
  const [n, setN] = useState(3);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setN(Math.max(1, Math.floor(el.clientHeight / rowH))));
    ro.observe(el);
    return () => ro.disconnect();
  }, [rowH]);
  return [ref, n];
}

// ─── Small parts ───

function Badge({ tone, children }: { tone: Tone; children: ReactNode }) {
  return <span className={`hz-badge hz-${tone}`}>{children}</span>;
}

function StatusDot({ tone }: { tone: Tone }) {
  return <i className={`hz-dot hz-${tone}`} />;
}

// ─── Health ───

const HEALTH_TONE: Record<NodeHealthTone, Tone> = { good: 'green', busy: 'yellow', bad: 'red', neutral: 'neutral' };

// ─── Deploy menu ───

/** The page's one primary action; every deploy method sits in its menu. */
function DeployMenu({ d }: { d: HomeData }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [open]);
  return (
    <div ref={ref} className="hz-split">
      <button type="button" className="hz-btn hz-split-main" title={t('Deploy locally')} onClick={() => d.go({ name: 'deploy-local' })}>
        {t('Deploy node')}
      </button>
      <button
        type="button"
        className={`hz-btn hz-split-more${open ? ' is-open' : ''}`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={t('Choose deployment method')}
        title={t('Other ways to deploy')}
        onClick={() => setOpen((o) => !o)}
      >
        <MIcon name="expand_more" size={15} aria-hidden />
      </button>
      {open && (
        <div className="hz-menu" role="menu">
          {ACTIONS.map((a) => (
            <button
              key={a.key}
              type="button"
              role="menuitem"
              className="hz-menu-item"
              onClick={() => {
                setOpen(false);
                d.go(a.route);
              }}
            >
              <span className="hz-tile-icon">
                <MIcon name={a.icon} size={18} />
              </span>
              <span className="min-w-0">
                <span className="hz-text block" style={{ fontWeight: 500 }}>
                  {t(a.title)}
                </span>
                <span className="hz-caption block">{t(a.desc)}</span>
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

// ─── Hero ───

function NetworkChip({ d, net }: { d: HomeData; net: NetworkSummary }) {
  const [showCountries, setShowCountries] = useState(false);
  // Nothing read from chain yet (no RPC answered, or still loading): show no chip at all.
  if (net.listed === null) return null;
  const countries = net.listedCountries;
  const fetched = Number.isFinite(d.networkAt) && d.networkAt !== null ? new Date(d.networkAt) : null;
  const snapshot = fetched && Number.isFinite(fetched.getTime()) ? fetched.toISOString() : null;
  return (
    <section className="hz-netchip" aria-label={t('Solana network snapshot')}
      title={snapshot ? t('Network snapshot ({snapshot})', { snapshot: relativeTime(snapshot) }) : t('Solana network snapshot')}>
      <dl className="hz-net-figs">
        <div>
          <dt>{net.listed === 1 ? t('listed node') : t('listed nodes')}</dt>
          <dd>{fmtCount(net.listed)}</dd>
        </div>
        <div>
          <dt>{countries === 1 ? t('country') : t('countries')}</dt>
          <dd><button type="button" className="hz-country-count" aria-label={t('Inspect listed nodes by country')} onClick={()=>setShowCountries(true)}>{fmtCount(countries)}</button></dd>
        </div>
      </dl>
      {showCountries && <ModalLayer label={t('Listed nodes by country')} onClose={()=>setShowCountries(false)}><section className="card hz-country-dialog" aria-label={t('Listed nodes by country')}>
        <header className="card-header"><h2 className="card-title">{t('Listed nodes by country')}</h2><button className="btn btn-ghost btn-sm" aria-label={t('Close')} title={t('Close')} onClick={()=>setShowCountries(false)}><MIcon name="close" size={18} /></button></header>
        <table className="tbl"><thead><tr><th scope="col">{t('Country')}</th><th scope="col">{t('Listed nodes')}</th><th scope="col">{t('Your nodes')}</th></tr></thead>
          <tbody>{!net.countries.length && !net.listedWithoutCountry && !net.mineWithoutCountry && <tr><td colSpan={3}>{t('No nodes yet.')}</td></tr>}{net.countries.map(row=><tr key={row.cc}><td><span className="hz-country-name"><CountryFlag code={row.cc}/><span className="row-text">{countryName(row.cc)}</span></span></td>
            <td>{row.listed}</td>
            <td>{row.mine ? <button className="er-link" aria-label={t('View usage in {country}',{country:countryName(row.cc)})} onClick={()=>d.go({name:'usage',tab:'Nodes',view:{range:'30d',measure:'data',split:'protocol',filter:{country:[row.cc]}}})}>{row.mine} ›</button> : 0}</td></tr>)}
            {(net.listedWithoutCountry > 0 || net.mineWithoutCountry > 0) && <tr><th scope="row">{t('Country not reported')}</th>
              <td>{net.listedWithoutCountry}</td><td>{net.mineWithoutCountry}</td></tr>}
          </tbody></table>
        </section></ModalLayer>}
      {snapshot && <time className="sr-only" dateTime={snapshot}>{t('Updated {snapshot}', { snapshot: relativeTime(snapshot) })}</time>}
    </section>
  );
}

function Hero({ d, net }: { d: HomeData; net: NetworkSummary }) {
  return (
    <section className="hz-hero hz-in">
      <div className="hz-art" aria-hidden>
        <div className="hz-grid" />
        <div className="hz-halo" />
        <div className="hz-globe">
          <Globe markers={net.countries} focus={net.home ?? net.countries[0]?.cc} />
        </div>
        <div className="hz-fade" />
      </div>

      <div className="hz-hero-body">
        <div className="page-heading-divider">
          <h1 className="hz-title">
            <span>{t(HEADLINE_A)}</span> <span>{t(HEADLINE_B)}</span>
          </h1>
        </div>

        <DeployMenu d={d} />
      </div>

      <NetworkChip d={d} net={net} />
    </section>
  );
}

// ─── Key figures ───

/** One cell of the strip, centred: label, figure. */
function Figure({
  label,
  unit,
  value,
  index,
  onOpen,
  openLabel,
}: {
  label: string;
  unit?: string;
  value: string;
  index: number;
  /** Makes the cell a button that opens the page behind the figure. */
  onOpen?: () => void;
  openLabel?: string;
}) {
  const body = (
    <>
      <div className="hz-label row-text">{label}</div>
      <div className="hz-figure">{value}{unit && <span className="sr-only"> {unit}</span>}</div>
    </>
  );
  const style = { animationDelay: `${60 + index * 40}ms` };
  if (onOpen) {
    return (
      <button type="button" className="hz-kpi hz-kpi-link hz-in" style={style} onClick={onOpen} title={openLabel}>
        {body}
      </button>
    );
  }
  return (
    <div className="hz-kpi hz-in" style={style}>
      {body}
    </div>
  );
}

/** Three figures in one hairline-split strip, one per column of the grid below, each shown once. */
function KeyFigures({ d }: { d: HomeData }) {
  return (
    <section className="hz-strip">
      <Figure index={0} label={t('Nodes online')} value={d.online === null ? '\u2014' : `${d.online}/${d.total}`} />
      <Figure index={1} label={t('Users now')} value={d.connected ? usersText(d.connected.users, d.connected.unnamed) : '—'} onOpen={() => d.go({ name: 'usage' })} openLabel={t('Open Usage')} />
      <Figure index={2} label={t('All time earnings')} unit={d.earned === null ? undefined : 'tDVPN'} value={d.earned === null ? '\u2014' : fmtDVPNExact(d.earned)} onOpen={() => d.go({ name: 'earnings' })} openLabel={t('Open Earnings')} />
    </section>
  );
}

// ─── Your nodes ───

function place(n: DeployedNode): string {
  const where = n.country ? countryName(n.country.toUpperCase()) : (n.countryName ?? '');
  const how = n.target === 'local' ? t('This machine') : n.host || t('Remote server');
  return where ? `${where}, ${how}` : how;
}

function NodesTable({ d }: { d: HomeData }) {
  return (
    <div className="hz-table">
      <div className="hz-tr hz-th">
        <span className="hz-label">{t('Node')}</span>
        <span className="hz-label">{t('Status')}</span>
        <span className="hz-label hz-r">{t('Users')}</span>
        <button type="button" className="hz-label hz-r hz-c-traffic hz-th-link" title={t('Data served in the last 24 hours. Open Usage for more.')} onClick={() => d.go({ name: 'usage' })}>{t('Data, 24 h')}</button>
        <span className="hz-label hz-r">
          {rich('To withdraw <0>(tDVPN)</0>', undefined, [<span className="hz-unit" />])}
        </span>
        <span />
      </div>
      {/* Fills the card; scrolls only when there are more nodes than room. */}
      <div className="hz-tbody">
        {!d.hasNodes && <FirstNode d={d} />}
        {d.nodes.map((n) => {
          const s = d.statuses[n.id];
          const health = nodeHealth(n, s);
          // Without the server login the app cannot read sessions: show a dash, not 0.
          const connected = health.state === 'online' ? connectedTo(s) : undefined;
          const bytes = d.dayBytes?.[n.id];
          return (
            <button key={n.id} type="button" className="hz-tr hz-row" onClick={() => d.go({ name: 'node-details', id: n.id })}>
              <span className="min-w-0">
                <span className="hz-node-name node-name-label" dir="auto">{n.moniker || n.name}</span>
                <span className="hz-caption flex items-center min-w-0" style={{ gap: 8, marginTop: 4 }}>
                  <CountryFlag code={n.country} />
                  <span className="row-text" dir="auto">{place(n)}</span>
                </span>
              </span>
              <span title={t(health.detail)}>
                <Badge tone={HEALTH_TONE[health.tone]}>{t(health.label)}</Badge>
              </span>
              <span className={`hz-num hz-r${connected ? '' : ' hz-none'}`} title={connected ? sessionsText(connected.sessions) : undefined}>{connected ? usersText(connected.users, connected.unnamed) : '\u2014'}</span>
              <span className={`hz-num hz-r hz-c-traffic${bytes === undefined ? ' hz-none' : ''}`}>
                {bytes === undefined ? '\u2014' : fmtBytes(bytes)}
              </span>
              <span className="hz-num hz-r" title={unreadRevenueText([n], d.statuses)}>{withdrawableText([n], d.statuses)}</span>
              <MIcon name="chevron_right" size={18} className="hz-arrow" />
            </button>
          );
        })}
      </div>
    </div>
  );
}

/** No nodes yet: the deploy methods are the content. */
function FirstNode({ d }: { d: HomeData }) {
  return (
    <div className="hz-first">
      {ACTIONS.map((a) => (
        <button key={a.key} type="button" className="hz-tile" onClick={() => d.go(a.route)}>
          <span className="hz-tile-icon">
            <MIcon name={a.icon} size={18} />
          </span>
          <span className="min-w-0 flex-1">
            <span className="hz-card-title row-text">{t(a.title)}</span>
            <span className="hz-caption row-text">{t(a.desc)}</span>
          </span>
          <MIcon name="arrow_forward" size={16} className="hz-arrow" />
        </button>
      ))}
    </div>
  );
}

function NodesCard({ d }: { d: HomeData }) {
  // Turns until the figures are read again (screen audit 2026-12-16: a click gave no sign of work).
  const [refreshing, startRefresh] = useRefreshing(d.updated);
  return (
    <section className="hz-card hz-nodes hz-in" style={{ animationDelay: '120ms' }}>
      <header className="hz-card-h">
        <span className="flex items-center min-w-0" style={{ gap: 8 }}>
          <span className="hz-card-title row-text">{d.hasNodes ? t('Your nodes') : t('Deploy your first node')}</span>
          {d.hasNodes && <Badge tone="neutral">{d.total}</Badge>}
        </span>
        <span className="flex items-center" style={{ gap: 8 }}>
          {d.stale && <span className="hz-caption hz-note hz-yellow">{t('Stale')}</span>}
          <button
            type="button"
            className="hz-icon-btn"
            onClick={() => { startRefresh(); d.refresh(); }}
            disabled={refreshing}
            aria-busy={refreshing || undefined}
            title={t('Refresh, updated {updated}', { updated: d.updated })}
            aria-label={t('Refresh')}
          >
            <MIcon name="refresh" size={16} className={refreshing ? 'ring-spin' : ''} />
          </button>
          {d.hasNodes && (
            <button type="button" className="hz-btn hz-btn-ghost hz-btn-sm" onClick={() => d.go({ name: 'nodes' })}>
              {t('All nodes')}
            </button>
          )}
        </span>
      </header>
      <NodesTable d={d} />
    </section>
  );
}

// ─── Activity ───

/** Green, red and yellow only for pass, fail and warning; everything else is the blue accent. */
function eventTone(e: AppEvent): Tone {
  const k = e.kind;
  if (k.endsWith('-failed') || k === 'node-unreachable') return 'red';
  if (k === 'deploy-succeeded' || k === 'node-online' || k === 'node-started' || k === 'node-test-passed' || k === 'node-registered') {
    return 'green';
  }
  if (k === 'node-stopped' || k === 'node-delisted') return 'yellow';
  return 'blue';
}

function ActivityCard({ d }: { d: HomeData }) {
  // As many events as the card is tall; never a half-cut row.
  const [listRef, rows] = useRowsThatFit<HTMLDivElement>(55);
  const shown = d.events.slice(0, rows);
  return (
    <section className="hz-card hz-in" style={{ animationDelay: '180ms' }}>
      <header className="hz-card-h">
        <span className="hz-card-title row-text">{t('Recent activity')}</span>
        <button type="button" className="hz-btn hz-btn-ghost hz-btn-sm" onClick={() => d.go({ name: 'activity' })}>
          {t('View all')}
        </button>
      </header>
      <div ref={listRef} className="hz-card-b hz-fill" style={{ gap: 0, paddingTop: 8, paddingBottom: 8 }}>
        {shown.length === 0 ? (
          <div className="hz-caption" style={{ padding: '12px 0' }}>
            {t('No activity yet.')}
          </div>
        ) : (
          shown.map((e) => (
            <div key={e.id} className="hz-event" title={e.subtitle || e.title}>
              <StatusDot tone={eventTone(e)} />
              <span className="min-w-0 flex-1">
                <span className="hz-text row-text">{t(e.title)}</span>
                <span className="hz-caption row-text">{relativeTime(e.timestamp)}</span>
              </span>
            </div>
          ))
        )}
      </div>
    </section>
  );
}

// ─── Deploy + wallet ───

function DeployCard({ d }: { d: HomeData }) {
  return (
    <section className="hz-card hz-deploy-card hz-in" aria-labelledby="hz-deploy-title" style={{ animationDelay: '120ms' }}>
      <header className="hz-deploy-heading">
        <h2 id="hz-deploy-title" className="hz-card-title">{t('Deploy a node')}</h2>
      </header>
      <div className="hz-methods">
        {ACTIONS.filter((action) => action.route.name !== 'cli').map((action) => (
          <button type="button" key={action.key} className="hz-method" onClick={() => d.go(action.route)}>
            <span className="hz-method-art" aria-hidden="true">
              <MIcon name={action.icon} size={32} weight={300} />
            </span>
            <MIcon name="arrow_forward" size={15} className="hz-method-arrow" />
            <span className="hz-method-title">{t(action.title)}</span>
            <span className="hz-method-desc">{t(action.desc)}</span>
          </button>
        ))}
      </div>
      <footer className="hz-deploy-funding">
        <span className="hz-funding-label"><MIcon name="account_balance_wallet" size={16} />{t('Minimum per node')}</span>
        <span className="hz-funding-amounts">
          <span className="hz-deploy-asset"><img alt="" src="./brand/solana-mark.svg" />{DEPLOY_MIN_SOL} SOL</span>
          <span aria-hidden="true">+</span>
          <span className="hz-deploy-asset"><img alt="" src="./brand/sentinel-shield-transparent.png" />{t('{DEPLOY_MIN_DVPN} tDVPN bond', { DEPLOY_MIN_DVPN })}</span>
        </span>
      </footer>
    </section>
  );
}

/** Bonds the program holds for these nodes, as read on chain: "2.00", "1.00+" when some were not read, "—" when none was. */
function bondedText(nodes: DeployedNode[], statuses: HomeData['statuses']): string {
  const bonds = nodes
    .filter((n) => n.registeredOnChain && nodeHealth(n, statuses[n.id]).state !== 'closed' && n.removalStage !== 'sweep' && n.removalStage !== 'done')
    .map((n) => statuses[n.id]?.bondDVPN);
  const read = bonds.filter((b): b is number => b !== undefined);
  if (bonds.length > 0 && read.length === 0) return '—';
  const total = fmtDVPNExact(read.reduce((sum, b) => sum + b, 0));
  return read.length < bonds.length ? atLeast(total) : total;
}

/** Wallet: balances, and what is locked in bonds. */
function WalletCard({ d }: { d: HomeData }) {
  const w = d.wallet;
  const dvpn = w?.balanceDVPN ?? 0;
  const sol = w?.balanceSOL;
  // Capacity is only worth a word when it runs out: the card warns then, and is quiet otherwise.
  const lowSol = !!w?.address && w.balanceReadAt !== undefined && sol !== undefined && sol < DEPLOY_MIN_SOL;
  // Before the node list is in, the sum is unknown: it showed 0.00 and then 120.00 after a reload (UI audit
  // VISIBLE_VALUE_REWRITTEN, 2026-12-17). The last sum shows until then, or "—".
  const bonded = d.listIn ? bondedText(d.nodes, d.statuses) : keptAnswer<string>('home:bonded') ?? '—';
  if (d.listIn) keepAnswer('home:bonded', bonded);
  const short = w?.address ? `${w.address.slice(0, 6)}\u2026${w.address.slice(-4)}` : null;
  return (
    <section className="hz-card hz-wallet-card hz-in" aria-label={t('Wallet')} style={{ animationDelay: '180ms' }}>
      <header className="hz-card-h">
        <div className="hz-wallet-id">
          <img src="./brand/sentinel-shield-transparent.png" alt="" width="28" height="30" />
          <div className="hz-wallet-account">
            <span className="hz-card-title">{t('Wallet')}</span>
            {short && <span className="hz-mono" title={w?.address ?? undefined}>{short}</span>}
          </div>
        </div>
        <button type="button" className="hz-btn hz-btn-ghost hz-btn-sm" onClick={() => d.go({ name: 'wallet' })}>
          {t('Open wallet')}
          <MIcon name="arrow_forward" size={14} aria-hidden />
        </button>
      </header>
      <div className="hz-wallet-balance">
        <div className="hz-wallet-amount">{w && w.balanceReadAt !== undefined ? fmtSpendable(dvpn) : '—'}</div>
        <span className="hz-caption">{t('tDVPN available')}</span>
      </div>
      <dl className="hz-wallet-stats">
        <div>
          <dt title={t('A new node needs {DEPLOY_MIN_SOL} SOL.', { DEPLOY_MIN_SOL })}>{lowSol ? t('SOL is too low') : t('SOL for fees')}</dt>
          <dd className={lowSol ? 'hz-wallet-low' : undefined}>
            {sol === undefined || w?.balanceReadAt === undefined ? '—' : fmtSpendable(sol, 9)}
          </dd>
        </div>
        <div>
          <dt title={t('Each node locks a {DEPLOY_MIN_DVPN} tDVPN bond. It returns to your wallet when you remove the node.', { DEPLOY_MIN_DVPN })}>{t('tDVPN in bonds')}</dt>
          <dd>{bonded}</dd>
        </div>
      </dl>
    </section>
  );
}

// ─── Page ───

export const Horizon: Design = ({ d }) => {
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const net = useMemo(() => networkSummary(d), [d.network, d.nodes]);
  return (
    <div className="hz-page">
      <Hero d={d} net={net} />
      {/* Your nodes and Recent activity are off the homepage for now (owner); My Nodes and Activity have them. */}
      <div className="hz-lower">
        <KeyFigures d={d} />
        <DeployCard d={d} />
        <WalletCard d={d} />
      </div>
    </div>
  );
};

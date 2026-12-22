import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useCallback } from 'react';
import { keptAnswer, useKeptState } from '../lib/kept-answers';
import type React from 'react';
import { CountryFlag } from '../components/CountryFlag';
import { ProcessorIdentity, NodeShare } from '../components/HardwareSnapshot';
import { MIcon } from '../components/MIcon';
import { PageHeader } from '../components/PageHeader';
import { TablePager, usePager } from '../components/TablePager';
import { useApp } from '../store/app';
import { KIND_ICON } from '../lib/events';
import { countryName } from '../lib/country-name';
import { relativeTime, shortAddr } from '../lib/format';
import type {
  AppEvent,
  DeployedNode,
  DockerOverview,
  LocalSystemReport,
} from '../../../shared/types';
import './system.css';
import { fixed, intlLocale, numberFormat, rich, t } from '../i18n';

const postCount = numberFormat({ maximumFractionDigits: 0 });

export function OnChainSpecs() {
  const pushToast = useApp((s) => s.pushToast);
  const nodes = useApp((s) => s.nodes);
  const navigate = useApp((s) => s.navigate);

  // The last answers show at once after a reload or a return here, and are read again underneath (screen audit
  // 2026-12-16). Kept as one pair: what is published depends on both (Docker's limits when it answers), and a
  // report kept without its Docker answer showed this computer's 16 cores and then Docker's 8 (god mode, 2026-12-17).
  const [read, setRead] = useKeptState<{ report: LocalSystemReport; docker: DockerOverview | null } | null>('specs:system', null);
  const report = read?.report ?? null;
  const docker = read?.docker ?? null;
  const [refreshing, setRefreshing] = useState(false);
  const [systemFailed, setSystemFailed] = useState(false);

  const [events, setEvents] = useKeptState<AppEvent[]>('events:all', []);
  const [loadingEvents, setLoadingEvents] = useState(() => keptAnswer('events:all') === undefined);
  const firstLoadRef = useRef(keptAnswer('events:all') === undefined);
  const cancelledRef = useRef(false);

  const loadSystem = useCallback(async () => {
    setRefreshing(true);
    try {
      const [r, d] = await Promise.all([
        window.api.system.report(),
        window.api.docker.overview().catch(() => null),
      ]);
      setRead({ report: r, docker: d });
      setSystemFailed(false);
    } catch (e) {
      setSystemFailed(true);
      pushToast({
        title: t('Could not read this computer'),
        body: e instanceof Error ? e.message : String(e),
        tone: 'error',
      });
    } finally {
      setRefreshing(false);
    }
  }, [pushToast, setRead]);

  const [eventsFailed, setEventsFailed] = useState(false);
  const loadEvents = useCallback(async () => {
    if (firstLoadRef.current) setLoadingEvents(true);
    try {
      const next = await window.api.events.list(5000);
      if (!cancelledRef.current) {
        setEvents(next);
        setEventsFailed(false);
      }
    } catch (err) {
      // Said on the page: an unreadable record must not look like "No specs posted yet".
      console.warn('specs list could not be read', err);
      if (!cancelledRef.current) setEventsFailed(true);
    } finally {
      if (firstLoadRef.current && !cancelledRef.current) setLoadingEvents(false);
      firstLoadRef.current = false;
    }
  }, []);

  useEffect(() => {
    void loadSystem();
  }, [loadSystem]);

  useEffect(() => {
    cancelledRef.current = false;
    void loadEvents();
    const off = window.api.events.onChanged(() => void loadEvents());
    return () => {
      cancelledRef.current = true;
      off();
    };
  }, [loadEvents]);

  const specsEvents = useMemo(
    () => events.filter((e) => e.kind === 'specs-reported'),
    [events],
  );
  const pager = usePager(specsEvents.length, 'specs.feed.pageSize');
  const formattedTotal = postCount.format(pager.total);
  const feedScroll = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (feedScroll.current) feedScroll.current.scrollTop = 0;
  }, [pager.page, pager.pageSize]);
  const nodesById = useMemo(() => new Map(nodes.map(node => [node.id, node])), [nodes]);

  const publishPending = nodes.some((n) => n.specsPublishPending);

  return (
    <div className="sy-page sy-specs-page">
      <PageHeader
        title={t('On-chain specs reporting')}
        right={
          <>
            {publishPending ? (
              <span className="sy-tag sy-tone-accent" title={t('A node is publishing its specs now.')}>
                {t('Publishing')}
              </span>
            ) : (
              <span
                className="sy-tag sy-tone-green"
                title={t('Every deploy publishes the node\'s specs. Publish again from the node\'s page.')}
              >
                {t('Enabled')}
              </span>
            )}
            <button
              className="btn btn-secondary"
              onClick={() => void loadSystem()}
              disabled={refreshing}
              title={t('Read this computer and Docker again')}
            >
              {refreshing ? t('Refreshing') : t('Refresh')}
            </button>
          </>
        }
      />

      {report ? (
        <SnapshotCard report={report} docker={docker} />
      ) : systemFailed ? (
        <div className="card empty-state" role="alert">
          <div className="empty-state-title">{t('Could not read this computer')}</div>
          <button type="button" className="btn btn-secondary" disabled={refreshing} onClick={() => void loadSystem()}>{t('Retry')}</button>
        </div>
      ) : (
        <div className="card skeleton loading-region" style={{ minHeight: 150 }} role="status" aria-busy="true" aria-label={t('Loading')} />
      )}
      <div className="sy-split">
        <div className="sy-stack">
          <ExplainerCard />
          {report && <MemoCard report={report} docker={docker} />}
        </div>

        <section className="card sy-card sy-specs-feed" aria-labelledby="specs-feed-title">
          <div className="card-header sy-head">
            <div className="sy-head-main">
              <h2 className="card-title" id="specs-feed-title">{t('On-chain specs feed')}</h2>
            </div>
            <div className="sy-caption">
              {loadingEvents ? t('Loading') : eventsFailed ? t('Not available') : pager.total === 0
                ? t('No posts yet')
                : pager.total === 1
                  ? t('{specsEvents} post', { specsEvents: formattedTotal })
                  : t('{specsEvents} posts', { specsEvents: formattedTotal })}
            </div>
          </div>
          <div className="sy-scroll data-viewport flex-1" data-empty={pager.total === 0 || undefined} data-full-page={pager.fullPage || undefined} ref={feedScroll}>
            {loadingEvents && pager.total === 0 ? (
              <div className="loading-state data-state" role="status">{t('Loading')}</div>
            ) : eventsFailed && pager.total === 0 ? (
              <div className="sy-empty data-state" role="alert">
                <div className="empty-state-title">{t('The activity record could not be read')}</div>
                <button type="button" className="btn btn-secondary btn-sm" style={{ marginTop: 8 }} onClick={() => void loadEvents()}>
                  {t('Retry')}
                </button>
              </div>
            ) : specsEvents.length === 0 ? (
              <div className="sy-empty data-state" role="status">
                <div className="empty-state-title">{t('No specs posted yet')}</div>
                <div className="sy-text" style={{ color: 'var(--text-dim)' }}>
                  {t('Deploy a node and its specs post appears here.')}
                </div>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  style={{ marginTop: 8 }}
                  onClick={() => navigate({ name: 'deploy-local' })}
                >
                  {t('Deploy a node')}
                </button>
              </div>
            ) : (
              <ul className="sy-feed">
                {specsEvents.slice(pager.rowStart, pager.rowEnd).map(event => {
                  const node = event.relatedNodeId ? nodesById.get(event.relatedNodeId) : undefined;
                  return (
                    <SpecsPost key={event.id} event={event} node={node}
                      onOpen={node ? () => navigate({ name: 'node-details', id: node.id }) : undefined} />
                  );
                })}
              </ul>
            )}
          </div>
          <nav className="shrink-0" aria-label={t('On-chain specs feed')}>
              <TablePager pager={pager} compact status={pager.total > 0 ? undefined : eventsFailed ? 'unavailable' : loadingEvents ? 'loading' : undefined} />
          </nav>
        </section>
      </div>
    </div>
  );
}

function SpecsPost({ event, node, onOpen }: { event: AppEvent; node?: DeployedNode; onOpen?: () => void }) {
  const nameId = useId();
  const publishedName = /^Specs reported on-chain:\s*(\S.*)$/i.exec(event.title)?.[1].trim();
  const subtitle = event.subtitle?.trim();
  const name = publishedName || node?.moniker || subtitle || t('Unknown');
  const detail = subtitle && subtitle !== name ? postDetail(subtitle) : '';
  const candidate = node?.country?.trim().toUpperCase();
  const code = candidate && /^[A-Z]{2}$/.test(candidate) && candidate !== 'XX' && candidate !== 'ZZ' ? candidate : undefined;
  const localizedCountry = code ? countryName(code) : undefined;
  const location = (localizedCountry !== code ? localizedCountry : undefined) || node?.countryName || t('Unknown');
  const Icon = KIND_ICON['specs-reported'];

  return (
    <li className="sy-post">
      <div className="sy-post-icon" aria-hidden="true"><Icon size={22} weight="light" /></div>
      <div className="sy-post-content">
        <div className="sy-row-title">{t('Hardware specs published')}</div>
        <div className="sy-post-node sy-caption">
          <span className="sy-post-flag" role="img" aria-label={location} title={location}>
            <CountryFlag code={code} />
          </span>
          <bdi id={nameId} className="node-name-label" dir="auto" title={name}>{name}</bdi>
        </div>
        {detail && <div className="sy-caption">{detail}</div>}
        <div className="sy-post-meta">
          <time dateTime={event.timestamp} title={new Date(event.timestamp).toLocaleString(intlLocale())}>
            {relativeTime(event.timestamp)}
          </time>
          {event.txHash && (
            <a className="sy-link" href={`https://explorer.solana.com/tx/${event.txHash}?cluster=devnet`}
              target="_blank" rel="noopener noreferrer"
              title={t('Open transaction {txHash} on Solana Explorer', { txHash: event.txHash })}>
              <bdi className="sy-mono" dir="ltr">{shortAddr(event.txHash, 6, 4)}</bdi>
            </a>
          )}
        </div>
      </div>
      {onOpen && (
        <button type="button" className="btn btn-secondary btn-sm sy-post-action" onClick={onOpen} aria-describedby={nameId} title={t('Open this node')}>
          {t('Open node')}
        </button>
      )}
    </li>
  );
}

/** Memory in GiB, as on the rest of the screen (stored events carry MiB). */
function postDetail(subtitle: string): string {
  return subtitle.replace(/(\d+) MiB RAM/, (_, mb: string) => t('{mb} GiB memory', { mb: fixed(Number(mb) / 1024, 2) }));
}

function ExplainerCard() {
  return (
    <section className="card sy-card sy-in" aria-labelledby="specs-publication-title" style={{ flexShrink: 0 }}>
      <div className="card-header sy-head">
        <div className="sy-head-main">
          <MIcon name="receipt_long" size={16} />
          <h2 className="card-title" id="specs-publication-title">{t('What gets published')}</h2>
        </div>
        <div className="sy-caption">{t('Published after deployment')}</div>
      </div>
      <dl className="sy-facts">
        <Fact icon="memory" title={t('Processor model')} text={t('The CPU model reported by the host.')} />
        <Fact icon="developer_board" title={t('Cores')} text={t('The host’s total logical CPU cores and how many the node can use.')} />
        <Fact icon="memory_alt" title={t('Memory')} text={t('The host’s total RAM and how much the node can use, both in MiB.')} />
        <Fact
          icon="data_object"
          title={t('On-chain memo')}
          text={rich('The node signs a public Solana memo with the <0/> prefix.', undefined, [
            <code key="prefix" className="sy-mono" dir="ltr">specs:v1:</code>,
          ])}
        />
      </dl>
    </section>
  );
}

function Fact({ icon, title, text }: { icon: string; title: string; text: React.ReactNode }) {
  return (
    <div className="sy-fact">
      <dt className="sy-row-title">
        <span className="sy-post-icon" aria-hidden="true"><MIcon name={icon} size={22} weight={300} /></span>
        <span>{title}</span>
      </dt>
      <dd className="sy-caption">{text}</dd>
    </div>
  );
}

/** This computer's hardware, and the share of it Docker gives a node. */
function SnapshotCard({
  report,
  docker,
}: {
  report: LocalSystemReport;
  docker: DockerOverview | null;
}) {
  const { snapshot, crProbed, rrProbed } = buildSpecsPreview(report, docker);
  const probed = crProbed && rrProbed;
  const gb = (mb: number) => (mb > 0 ? fixed(mb / 1024, 2) : '—');
  return (
    <section className="card sy-card sy-in sy-specs-snapshot">
      <div className="card-header sy-head">
        <div className="sy-head-main">
          <h2 className="card-title">{t('Snapshot for this machine')}</h2>
        </div>
        {probed ? (
          <div className="sy-caption">{t('Available to the node, of the total')}</div>
        ) : (
          <span className="sy-tag sy-tone-yellow">{t('Estimate')}</span>
        )}
      </div>
      <div className="sy-section">
        <ProcessorIdentity model={snapshot.cpu} showFallback={false} />
        <div className="sy-meters">
          <NodeShare
            name={t('Cores')}
            available={String(snapshot.cr)}
            total={String(snapshot.c)}
            ratio={snapshot.c > 0 ? snapshot.cr / snapshot.c : 0}
          />
          <NodeShare
            name={t('Memory')}
            available={gb(snapshot.rr)}
            total={`${gb(snapshot.r)} GiB`}
            ratio={snapshot.r > 0 ? snapshot.rr / snapshot.r : 0}
          />
        </div>
      </div>
    </section>
  );
}

/** The exact memo a node on this computer would post, field by field. */
function MemoCard({
  report,
  docker,
}: {
  report: LocalSystemReport;
  docker: DockerOverview | null;
}) {
  const { snapshot, memo, bytes } = buildSpecsPreview(report, docker);
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(memo);
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
    } catch (err) {
      console.warn('[specs] clipboard unavailable', (err as Error).message);
      useApp.getState().pushToast({ tone: 'error', title: t('Could not copy'), body: t('Select the text to copy it manually.') });
    }
  };
  return (
    <section className="card sy-card sy-memo-card sy-in" style={{ flexShrink: 0, animationDelay: '80ms' }}>
      <div className="card-header sy-head">
        <div className="sy-head-main">
          <h2 className="card-title">{t('On-chain memo preview')}</h2>
        </div>
        <div className="sy-caption">
          {rich('<0/> of 240 bytes', undefined, [<span className="sy-num">{bytes}</span>])}
        </div>
      </div>
      <div className="sy-section">
        <div className="sy-memo-code">
          <pre className="sy-code" dir="ltr" tabIndex={0}><code>{memo}</code></pre>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => void copy()}
            aria-label={t('Copy the memo')}
          >
            {copied ? t('Copied') : t('Copy')}
          </button>
        </div>
        <dl className="sy-fields">
          <Field k="cpu" desc={t('Processor model')} v={snapshot.cpu} />
          <Field k="c" desc={t('Cores in the computer')} v={String(snapshot.c)} />
          <Field k="cr" desc={t('Cores the node can use')} v={String(snapshot.cr)} />
          <Field k="r" desc={t('Memory in the computer (MiB)')} v={String(snapshot.r)} />
          <Field k="rr" desc={t('Memory the node can use (MiB)')} v={String(snapshot.rr)} />
        </dl>
      </div>
    </section>
  );
}

function Field({ k, desc, v }: { k: string; desc: string; v: string }) {
  return (
    <div className="sy-field">
      <dt><code className="sy-field-key">{k}</code><span>{desc}</span></dt>
      <dd className="sy-text sy-num sy-field-val"><span className="row-text" title={v} dir="auto">{v}</span></dd>
    </div>
  );
}

function buildSpecsPreview(
  report: LocalSystemReport,
  docker: DockerOverview | null,
): {
  snapshot: { cpu: string; c: number; cr: number; r: number; rr: number };
  memo: string;
  bytes: number;
  /** True only when cr/rr came from a live Docker engine probe. When false,
   *  they fall back to the host totals — an UPPER BOUND, not the real WSL2 VM
   *  ceiling, which we can't measure while the engine is down. */
  crProbed: boolean;
  rrProbed: boolean;
} {
  const cpu = (report.cpuModel ?? t('Unknown CPU')).replace(/\s+/g, ' ').trim().slice(0, 64);
  const c = Number.isFinite(report.cpuCores) ? report.cpuCores : 0;
  const r = Number.isFinite(report.memoryMb) ? report.memoryMb : 0;
  const dockerOk = !!docker && docker.reachable;
  const crProbed =
    dockerOk && Number.isFinite(docker!.ncpu) && docker!.ncpu! > 0;
  const rrProbed =
    dockerOk &&
    Number.isFinite(docker!.totalMemoryMb) &&
    docker!.totalMemoryMb! > 0;
  const cr = crProbed ? docker!.ncpu! : c;
  const rr = rrProbed ? docker!.totalMemoryMb! : r;
  const snapshot = { cpu, c, cr, r, rr };
  const memo = `specs:v1:${JSON.stringify(snapshot)}`;
  return {
    snapshot,
    memo,
    bytes: new TextEncoder().encode(memo).length,
    crProbed,
    rrProbed,
  };
}

import { fmtCount } from '../lib/format';
import { createPortal } from 'react-dom';
import { useEffect, useState, type ReactNode } from 'react';
import { keptAnswer, useKeptState } from '../lib/kept-answers';
import { MIcon } from '../components/MIcon';
import { ProcessorMark } from '../components/HardwareSnapshot';
import { PageHeader } from '../components/PageHeader';
import { Switch } from '../components/Switch';
import { useApp } from '../store/app';
import type {
  DockerOverview,
  LiveSystemStats,
  LocalSystemReport,
} from '../../../shared/types';
import './system.css';
import { fixed, msg, numberFormat, rich, t } from '../i18n';

/** Seconds of live readings kept for the "last minute" line. */
const HISTORY_LENGTH = 60;
const memorySize = numberFormat({ maximumFractionDigits: 2 });
const memoryMarks = [
  // Official mark: https://timetecinc.com/cdn/shop/files/logo512x512.png
  { name: 'Timetec', file: 'timetec.png', manufacturer: /^timetec\b/i },
  // Manufacturer marks from Simple Icons, as in HardwareSnapshot.
  { name: 'Corsair', file: 'corsair.svg', manufacturer: /^corsair\b/i },
  { name: 'Samsung', file: 'samsung.svg', manufacturer: /^samsung\b/i },
];

type Tone = 'accent' | 'green' | 'yellow' | 'red' | 'off';

/** Accent while there is room; yellow at 80%, red at 95%. */
function loadTone(pct: number): Tone {
  if (pct >= 95) return 'red';
  if (pct >= 80) return 'yellow';
  return 'accent';
}

export function System() {
  const pushToast = useApp((s) => s.pushToast);
  const live = useApp((s) => s.systemLive);
  const stats = useApp((s) => s.systemStats);
  const setLive = useApp((s) => s.setSystemLive);
  // Last answers show at once after a reload or a return here, and are read again underneath (screen audit 2026-12-16).
  const [report, setReport] = useKeptState<LocalSystemReport | null>('system:report:fresh', null);
  const [docker, setDocker] = useKeptState<DockerOverview | null>('system:docker', null);
  const [refreshing, setRefreshing] = useState(false);
  const [readFailed, setReadFailed] = useState(false);
  const [memoryHistory, setMemoryHistory] = useState<number[]>([]);

  const load = async () => {
    setRefreshing(true);
    try {
      const [r, d] = await Promise.all([
        window.api.system.report(true),
        window.api.docker.overview().catch(() => null),
      ]);
      setReport(r);
      setDocker(d);
      setReadFailed(false);
    } catch (e) {
      setReadFailed(true);
      pushToast({
        title: t('Could not read this computer'),
        body: e instanceof Error ? e.message : String(e),
        tone: 'error',
      });
    } finally {
      setRefreshing(false);
    }
  };

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The sampler (one reading a second) runs while this page is shown, Live is on and the window can be seen.
  useEffect(() => {
    if (!live) return undefined;
    let on = false;
    const sync = (): void => {
      const want = !document.hidden;
      if (want === on) return;
      on = want;
      if (want) {
        window.api.system.startLiveStats().catch((e: unknown) => {
          on = false;
          pushToast({ title: t('Live Specs unavailable'), body: e instanceof Error ? e.message : String(e), tone: 'error' });
          setLive(false);
        });
      } else {
        window.api.system.stopLiveStats().catch((e: unknown) => console.warn('system: live readings not stopped', e));
      }
    };
    sync();
    document.addEventListener('visibilitychange', sync);
    return () => {
      document.removeEventListener('visibilitychange', sync);
      if (on) window.api.system.stopLiveStats().catch((e: unknown) => console.warn('system: live readings not stopped', e));
    };
  }, [live, pushToast, setLive]);

  // One point per live reading; the line starts again when live is switched back on.
  useEffect(() => {
    if (!live) {
      setMemoryHistory([]);
      return;
    }
    if (!stats || !(stats.totalMemoryMb > 0)) return;
    const usedPct = (stats.usedMemoryMb / stats.totalMemoryMb) * 100;
    setMemoryHistory((h) => [...h, usedPct].slice(-HISTORY_LENGTH));
  }, [live, stats]);

  const liveStats = live ? stats : null;

  return (
    <div className="sy-page sy-system data-page">
      <PageHeader
        title={t('System')}
        subtitle={t('What this computer can give a node.')}
        right={
          <>
            <Switch
              checked={live}
              onChange={setLive}
              label={t('Live')}
              title={
                live
                  ? t('Stop reading the processor and memory every second.')
                  : t('Read the processor and memory every second.')
              }
            />
            <button
              className="btn btn-secondary"
              onClick={() => void load()}
              disabled={refreshing}
              title={t('Read this computer and Docker again')}
            >
              <MIcon name="refresh" size={14} />
              {refreshing ? t('Refreshing') : t('Refresh')}
            </button>
          </>
        }
      />

      {!report ? (
        <div className="card data-panel" aria-busy={refreshing || undefined}>
          {readFailed ? <div className="empty-state data-state" role="alert">
            <div className="empty-state-title">{t('Could not read this computer')}</div>
            <button type="button" className="btn btn-secondary" disabled={refreshing} onClick={() => void load()}>{t('Retry')}</button>
          </div> : <div className="loading-state data-state" role="status">{t('Loading')}</div>}
        </div>
      ) : (
        <>
          {readFailed && <p className="er-stale" role="status">{t('Could not read this computer')}</p>}
          <SummaryStrip report={report} />
          <div className="sy-grid sy-stretch">
            <ProcessorCard report={report} stats={liveStats} />
            <MemoryCard report={report} stats={liveStats} history={memoryHistory} />
          </div>
          <CapacityCard report={report} docker={docker} />
          <div className="sy-grid">
            <VerificationCard wide={!report.wsl2Backend} />
            {report.wsl2Backend && <WslCard />}
          </div>
        </>
      )}
    </div>
  );
}

// ─── Summary strip ───

function SummaryStrip({ report }: { report: LocalSystemReport }) {
  const processor = report.cpuModel
    ?.replace(/\s+(?:w\/|with)\s+Radeon\b.*$/i, '')
    .replace(/\s+@\s+[\d.]+\s*GHz$/i, '')
    .replace(/\((?:R|TM)\)/gi, '')
    .trim();
  const processorDetails = [
    report.arch,
    report.cpuCores > 0 && (report.cpuCores === 1 ? t('{cpuCores} logical CPU', { cpuCores: report.cpuCores }) : t('{cpuCores} logical CPUs', { cpuCores: report.cpuCores })),
  ].filter(Boolean).join(', ');
  const disk = report.diskFreeGb ?? null;
  const dockerState = report.dockerReachable
    ? t('Running')
    : report.dockerInstalled
      ? t('Not running')
      : t('Not installed');
  return (
    <section className="card sy-strip sy-in">
      <div className="sy-cell">
        <div className="sy-label">{t('Operating system')}</div>
        <div className="sy-value">{report.osLabel.replace(/^(Windows \d+ Home) Single Language$/i, '$1')}</div>
        <div className="sy-cell-foot">
          <span className={`sy-tag sy-tone-${report.osCompatible ? 'green' : 'red'}`}>
            {report.osCompatible ? t('Supported') : t('Not supported')}
          </span>
        </div>
      </div>
      <div className="sy-cell">
        <div className="sy-label">{t('Processor')}</div>
        <div className="sy-value" title={report.cpuModel}>{processor || t('Unknown CPU')}</div>
        {processorDetails && <div className="sy-cell-foot sy-caption">{processorDetails}</div>}
      </div>
      <div className="sy-cell">
        <div className="sy-label">Docker</div>
        <div className="sy-value" title={report.dockerReachable && report.dockerVersion ? t('Version {dockerVersion}', { dockerVersion: report.dockerVersion }) : undefined}>{dockerState}</div>
      </div>
      <div className="sy-cell">
        <div className="sy-label">{t('Free disk space')}</div>
        <div className="sy-value sy-num">{disk === null ? '—' : `${fixed(disk, 0)} GiB`}</div>
        {!report.diskOk && <span className="sy-tag sy-tone-yellow">{t('Low')}</span>}
      </div>
    </section>
  );
}

// ─── Processor and memory ───

function HardwareCardHeader({ id, label, detail, mark, status }: {
  id: string;
  label: string;
  detail: string;
  mark: ReactNode;
  status?: ReactNode;
}) {
  return (
    <header className="card-header sy-hardware-head">
      <div className="sy-hardware-identity">
        {mark}
        <div className="sy-hardware-copy">
          <h2 className="card-title" id={id}>{label}</h2>
          <div className="sy-hardware-detail row-text" dir="auto" title={detail}>{detail}</div>
        </div>
      </div>
      {status}
    </header>
  );
}

function ProcessorCard({
  report,
  stats,
}: {
  report: LocalSystemReport;
  stats: LiveSystemStats | null;
}) {
  const speed = Number.isFinite(report.cpuSpeedMhz) ? report.cpuSpeedMhz : 0;
  const cores = Number.isFinite(report.cpuCores) ? report.cpuCores : 0;
  const loadPct = stats ? Math.round(stats.cpuLoadPct) : null;
  const perCore = stats ? stats.cpuPerCorePct.map((c) => Math.round(c)) : [];
  const busiest = perCore.length > 0 ? Math.max(...perCore) : null;
  const model = report.cpuModel || t('Unknown processor');
  return (
    <section className="card sy-card sy-in" aria-labelledby="system-processor">
      <HardwareCardHeader id="system-processor" label={t('Processor')} detail={model}
        mark={<ProcessorMark model={model} />}
        status={stats && <span className="sy-tag sy-tone-green">{t('Live')}</span>} />
      <div className="card-body flex flex-col gap-3 flex-1">
        <div className="sy-gauge-row">
          <Ring
            pct={loadPct}
            tone={loadPct === null ? 'off' : loadTone(loadPct)}
            label={t('Load')}
            title={
              stats
                ? t('How busy the processor is right now, across all cores.')
                : t('Switch Live on to see how busy the processor is.')
            }
          />
          <Figure
            label={t('Cores')}
            value={cores > 0 ? `${cores}` : '—'}
            caption={t('Logical cores')}
          />
          <Figure
            label={t('Speed')}
            value={speed > 0 ? fixed(speed / 1000, 2) : '—'}
            caption={t('GHz per core')}
          />
        </div>
        <div className="sy-zone">
          {perCore.length > 1 ? (
            <>
              <div className="sy-zone-head">
                <span className="sy-label">{t('Each core')}</span>
                <span className="sy-caption">
                  {rich('Busiest <0/>', undefined, [<span className="sy-num">{busiest}%</span>])}
                </span>
              </div>
              <div className="sy-cores" role="img" aria-label={t('Load on each of {perCore} cores', { perCore: perCore.length })}>
                {perCore.map((v, i) => (
                  <div
                    key={i}
                    className={`sy-core sy-tone-${loadTone(v)}`}
                    title={t('Core {i}: {v}%', { i: i + 1, v })}
                  >
                    {/* Scaled, not sized: the bars move every second, and animating height re-laid out the page each frame. */}
                    <i style={{ transform: `scaleY(${Math.max(2, Math.min(100, v)) / 100})` }} />
                  </div>
                ))}
              </div>
            </>
          ) : (
            <ZoneIdle text={t('Switch Live on to watch each core.')} />
          )}
        </div>
      </div>
    </section>
  );
}

function MemoryCard({
  report,
  stats,
  history,
}: {
  report: LocalSystemReport;
  stats: LiveSystemStats | null;
  history: number[];
}) {
  const totalMb = stats
    ? stats.totalMemoryMb
    : Number.isFinite(report.memoryMb)
      ? report.memoryMb
      : 0;
  const freeMb = stats
    ? stats.freeMemoryMb
    : Number.isFinite(report.freeMemoryMb)
      ? report.freeMemoryMb
      : 0;
  const totalGb = totalMb / 1024;
  const freeGb = freeMb / 1024;
  const usedGb = Math.max(0, totalGb - freeGb);
  const usedPct = totalGb > 0 ? (usedGb / totalGb) * 100 : 0;
  const tone = loadTone(usedPct);
  const hardware = report.memoryHardware;
  const manufacturer = hardware?.manufacturer;
  const mark = manufacturer ? memoryMarks.find(brand => brand.manufacturer.test(manufacturer)) : undefined;
  const capacity = totalGb > 0 ? `${memorySize.format(totalGb)} GiB` : t('Size unknown');
  const specification = [capacity, hardware?.type].filter(Boolean).join(totalGb > 0 ? ' ' : ', ');
  const detail = [specification, mark?.name ?? manufacturer].filter(Boolean).join(', ');
  return (
    <section className="card sy-card sy-in" aria-labelledby="system-memory" style={{ animationDelay: '40ms' }}>
      <HardwareCardHeader id="system-memory" label={t('Memory')} detail={detail} mark={
        <span className="sy-vendor">
          {mark ? <img src={`./brand/hardware/${mark.file}`} alt="" draggable={false} />
            : <MIcon name="memory_alt" size={20} />}
        </span>
      } status={stats ? (
          <span className="sy-tag sy-tone-green">{t('Live')}</span>
        ) : (
          <span
            className="sy-tag sy-tone-off"
            title={t('Read when this page opened. Switch Live on for the current figure.')}
          >
            {t('Snapshot')}
          </span>
      )} />
      <div className="card-body flex flex-col gap-3 flex-1">
        <div className="sy-gauge-row">
          <Ring
            pct={totalGb > 0 ? Math.round(usedPct) : null}
            tone={totalGb > 0 ? tone : 'off'}
            label={t('Used')}
            title={t('Memory used by the system, this app and everything else that is open.')}
          />
          <Figure
            label={t('In use')}
            value={totalGb > 0 ? fixed(usedGb, 2) : '—'}
            caption={totalGb > 0 ? t('GiB of {totalGb}', { totalGb: fixed(totalGb, 2) }) : 'GiB'}
          />
          <Figure
            label={t('Free')}
            value={totalGb > 0 ? fixed(freeGb, 2) : '—'}
            caption={t('GiB a node could use')}
          />
        </div>
        {!report.memoryOk && (
          <div className="sy-notice sy-tone-red">
            <MIcon name="error" size={20} />
            <div>
              <div className="sy-notice-title">{t('Not enough memory')}</div>
              <div className="sy-caption">
                {t('A node needs at least 2 GiB. With less it may crash or run slowly.')}
              </div>
            </div>
          </div>
        )}
        <div className="sy-zone">
          {stats && history.length > 1 ? (
            <>
              <div className="sy-zone-head">
                <span className="sy-label">{t('Last minute')}</span>
                <span className="sy-caption">
                  {rich('Peak <0/>', undefined, [<span className="sy-num">{Math.round(Math.max(...history))}%</span>])}
                </span>
              </div>
              <Sparkline points={history} tone={tone} />
            </>
          ) : (
            <ZoneIdle
              text={stats ? t('Collecting readings') : t('Switch Live on to watch memory over the last minute.')}
            />
          )}
        </div>
      </div>
    </section>
  );
}

function ZoneIdle({ text }: { text: string }) {
  return (
    <div className="sy-zone-idle sy-caption">
      <MIcon name="monitoring" size={16} />
      {text}
    </div>
  );
}

function Ring({
  pct,
  tone,
  label,
  title,
}: {
  pct: number | null;
  tone: Tone;
  label: string;
  title: string;
}) {
  const size = 84;
  const stroke = 6;
  const r = (size - stroke) / 2;
  const circumference = 2 * Math.PI * r;
  const shown = pct === null ? 0 : Math.max(0, Math.min(100, pct));
  return (
    <div
      className={`sy-ring sy-tone-${tone}`}
      title={title}
      role="img"
      aria-label={pct === null ? t('{label}: not read', { label }) : `${label}: ${pct}%`}
    >
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden="true">
        <circle className="sy-ring-track" cx={size / 2} cy={size / 2} r={r} strokeWidth={stroke} />
        <circle
          className="sy-ring-arc"
          cx={size / 2}
          cy={size / 2}
          r={r}
          strokeWidth={stroke}
          strokeDasharray={circumference}
          strokeDashoffset={circumference * (1 - shown / 100)}
        />
      </svg>
      <div className="sy-ring-mid">
        <div className="sy-figure">
          {pct === null ? '—' : pct}
          {pct !== null && <span className="sy-ring-unit">%</span>}
        </div>
        <div className="sy-label">{t(label)}</div>
      </div>
    </div>
  );
}

function Figure({
  label,
  value,
  caption,
}: {
  label: string;
  value: string;
  caption: string;
}) {
  return (
    <div className="sy-fig">
      <div className="sy-label">{t(label)}</div>
      <div className="sy-figure">{value}</div>
      <div className="sy-caption">{t(caption)}</div>
    </div>
  );
}

/** Percent readings (0 to 100) as a filled line, newest on the right. */
function Sparkline({ points, tone }: { points: number[]; tone: Tone }) {
  const w = 100;
  const h = 36;
  const step = w / (HISTORY_LENGTH - 1);
  const start = w - step * (points.length - 1);
  const xy = points.map((p, i) => {
    const y = h - 1 - (Math.max(0, Math.min(100, p)) / 100) * (h - 2);
    return `${(start + i * step).toFixed(2)},${y.toFixed(2)}`;
  });
  return (
    <svg
      className={`sy-spark sy-tone-${tone}`}
      viewBox={`0 0 ${w} ${h}`}
      preserveAspectRatio="none"
      role="img"
      aria-label={t('Memory in use over the last minute')}
    >
      <line className="sy-spark-base" x1="0" y1={h - 0.5} x2={w} y2={h - 0.5} />
      <polygon className="sy-spark-area" points={`${start.toFixed(2)},${h} ${xy.join(' ')} ${w},${h}`} />
      <polyline className="sy-spark-line" points={xy.join(' ')} />
    </svg>
  );
}

// ─── Capacity ───

type Bottleneck = 'cpu' | 'ram';

interface ProtocolEstimate {
  users: number;
  cpuLimit: number;
  ramLimit: number;
  bottleneck: Bottleneck;
}

interface CapacityEstimate {
  wireguard: ProtocolEstimate;
  v2ray: ProtocolEstimate;
  cores: number;
  ramGb: number;
  source: 'docker' | 'host';
}

/**
 * Estimated concurrent users a single node can serve on this hardware.
 *
 * Uses the locked formulas:
 *   WireGuard: min((vCPU − 0.5) / 0.04,  (RAM_GB − 0.5) / 0.025)
 *   V2Ray:     min((vCPU − 1.0) / 0.06,  (RAM_GB − 1.0) / 0.045)
 *
 * Docker reservation wins when reachable (containers can't exceed it);
 * otherwise we use host specs. The result is a hardware ceiling — it does
 * not factor live CPU load, because the formula models how many tunnels
 * the box can sustain at peak, not how many it could open right now.
 */
function estimateConcurrency(
  report: LocalSystemReport,
  docker: DockerOverview | null,
): CapacityEstimate {
  const dockerOk =
    docker && docker.reachable &&
    Number.isFinite(docker.totalMemoryMb) && docker.totalMemoryMb! > 0 &&
    Number.isFinite(docker.ncpu) && docker.ncpu! > 0;

  const totalMb = dockerOk
    ? docker!.totalMemoryMb!
    : Number.isFinite(report.memoryMb) ? report.memoryMb : 0;
  const cores = dockerOk
    ? docker!.ncpu!
    : Number.isFinite(report.cpuCores) ? report.cpuCores : 0;

  const ramGb = totalMb / 1024;

  const wg = applyFormula(cores, ramGb, 0.5, 0.5, 0.04, 0.025);
  const v2 = applyFormula(cores, ramGb, 1.0, 1.0, 0.06, 0.045);

  return {
    wireguard: wg,
    v2ray: v2,
    cores,
    ramGb,
    source: dockerOk ? 'docker' : 'host',
  };
}

function applyFormula(
  cores: number,
  ramGb: number,
  cpuReserve: number,
  ramReserve: number,
  cpuPerUser: number,
  ramPerUser: number,
): ProtocolEstimate {
  const cpuLimit = Math.max(0, Math.floor((cores - cpuReserve) / cpuPerUser));
  const ramLimit = Math.max(0, Math.floor((ramGb - ramReserve) / ramPerUser));
  const users = Math.min(cpuLimit, ramLimit);
  return {
    users,
    cpuLimit,
    ramLimit,
    bottleneck: cpuLimit <= ramLimit ? 'cpu' : 'ram',
  };
}

function CapacityCard({
  report,
  docker,
}: {
  report: LocalSystemReport;
  docker: DockerOverview | null;
}) {
  const [showFormula, setShowFormula] = useState(false);
  const cap = estimateConcurrency(report, docker);
  return (
    <section className="card sy-card sy-in" style={{ animationDelay: '80ms' }}>
      <div className="card-header sy-head">
        <div className="sy-head-main">
          <MIcon name="group" size={16} />
          <div className="card-title">{t('Users one node can serve at once')}</div>
          <div className="sy-caption row-text">
            {cap.source === 'docker'
              ? t('Estimate from Docker\'s share of this computer')
              : t('Estimate from the whole computer')}
          </div>
        </div>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={() => setShowFormula(true)}
        >
          <MIcon name="calculate" size={14} />
          {t('How it\'s calculated')}
        </button>
      </div>
      <div className="sy-protos">
        <ProtocolEstimateBlock
          protocol="WireGuard"
          logo="./brand/protocols/wireguard.svg"
          est={cap.wireguard}
        />
        <ProtocolEstimateBlock
          protocol="V2Ray"
          logo="./brand/protocols/v2ray.png"
          est={cap.v2ray}
        />
      </div>
      <div className="sy-foot">
        <DockerShare docker={docker} report={report} />
      </div>
      {showFormula && <FormulaDialog cap={cap} onClose={() => setShowFormula(false)} />}
    </section>
  );
}

function ProtocolEstimateBlock({
  protocol,
  logo,
  est,
}: {
  protocol: string;
  logo: string;
  est: ProtocolEstimate;
}) {
  const most = Math.max(est.cpuLimit, est.ramLimit, 1);
  return (
    <div className="sy-proto">
      <div className="sy-proto-id">
        <div className="sy-proto-name">
          <img src={logo} alt="" draggable={false} />
          {protocol}
        </div>
        <div className="sy-figure sy-figure-lg">{fmtCount(est.users)}</div>
        <div className="sy-caption">{t('users at once')}</div>
      </div>
      <div className="sy-limits">
        <LimitMeter
          name={t('Processor allows')}
          value={est.cpuLimit}
          most={most}
          limiting={est.bottleneck === 'cpu'}
          other={t('memory')}
        />
        <LimitMeter
          name={t('Memory allows')}
          value={est.ramLimit}
          most={most}
          limiting={est.bottleneck === 'ram'}
          other={t('the processor')}
        />
      </div>
    </div>
  );
}

function LimitMeter({
  name,
  value,
  most,
  limiting,
  other,
}: {
  name: string;
  value: number;
  most: number;
  limiting: boolean;
  other: string;
}) {
  return (
    <div
      className={`sy-meter sy-tone-${limiting ? 'accent' : 'off'}`}
      title={
        limiting
          ? t('This is the lower of the two, so it sets the ceiling.')
          : t('There is room for more here; {other} runs out first.', { other })
      }
    >
      <div className="sy-meter-top">
        <span className="sy-caption sy-limit-name">
          {name}
          {limiting && <span className="sy-tag">{t('Limit')}</span>}
        </span>
        <span className="sy-text sy-num">{fmtCount(value)}</span>
      </div>
      <div className="sy-bar">
        <i style={{ width: `${(value / most) * 100}%` }} />
      </div>
    </div>
  );
}

/**
 * What the Docker engine makes available to containers (on Windows the WSL2 VM allocation,
 * which sits below the host total). Not "reserved": the node container itself runs uncapped.
 */
function DockerShare({
  docker,
  report,
}: {
  docker: DockerOverview | null;
  report: LocalSystemReport;
}) {
  const reachable = !!docker && docker.reachable;
  const ramMb = reachable && Number.isFinite(docker!.totalMemoryMb) ? docker!.totalMemoryMb! : 0;
  const cores = reachable && Number.isFinite(docker!.ncpu) ? docker!.ncpu! : 0;
  const totalRamMb = Number.isFinite(report.memoryMb) ? report.memoryMb : 0;
  const totalCores = Number.isFinite(report.cpuCores) ? report.cpuCores : 0;
  if (!reachable || ramMb <= 0 || cores <= 0) {
    return (
      <div className="sy-foot-note sy-caption">
        <MIcon name="warning" size={16} />
        <span>
          {rich('<0>Docker is not running.</0> These figures use the whole computer. Start Docker and refresh for the real limit, which is usually lower.', undefined, [<span className="sy-foot-strong" />])}
        </span>
      </div>
    );
  }
  const where = t('Change it in Docker Desktop, Settings, Resources.');
  return (
    <div className="sy-docker">
      <ShareMeter
        name={t('Memory Docker can use')}
        value={t('{ramMb} of {totalRamMb} GiB', { ramMb: fixed(ramMb / 1024, 2), totalRamMb: fixed(totalRamMb / 1024, 2) })}
        ratio={totalRamMb > 0 ? ramMb / totalRamMb : 0}
        title={t('The memory Docker gives its containers. {where}', { where })}
      />
      <ShareMeter
        name={t('Cores Docker can use')}
        value={t('{cores} of {totalCores}', { cores, totalCores })}
        ratio={totalCores > 0 ? cores / totalCores : 0}
        title={t('The processor cores Docker gives its containers. {where}', { where })}
      />
    </div>
  );
}

function ShareMeter({
  name,
  value,
  ratio,
  title,
}: {
  name: string;
  value: string;
  ratio: number;
  title: string;
}) {
  return (
    <div className="sy-meter sy-tone-accent" title={title}>
      <div className="sy-meter-top">
        <span className="sy-caption">{name}</span>
        <span className="sy-text sy-num">{value}</span>
      </div>
      <div className="sy-bar">
        <i style={{ width: `${Math.max(0, Math.min(1, ratio)) * 100}%` }} />
      </div>
    </div>
  );
}

/** Centred dialog over a scrim. Escape, the scrim and the close button all close it. */
function Dialog({
  title,
  onClose,
  children,
}: {
  title: string;
  onClose: () => void;
  children: React.ReactNode;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  // On the body: the cards are containers, so a fixed layer inside one is cut off at its edge.
  return createPortal(
    <div className="sy-scrim" onClick={onClose}>
      <div
        className="sy-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="sy-dialog-head">
          <div className="sy-dialog-title">{t(title)}</div>
          <button type="button" className="sy-icon-btn" onClick={onClose} title={t('Close')} aria-label={t('Close')}>
            <MIcon name="close" size={16} />
          </button>
        </div>
        <div className="sy-dialog-body">{children}</div>
      </div>
    </div>,
    document.body,
  );
}

function FormulaDialog({
  cap,
  onClose,
}: {
  cap: CapacityEstimate;
  onClose: () => void;
}) {
  return (
    <Dialog title={t('How it\'s calculated')} onClose={onClose}>
      <div className="sy-notice sy-tone-yellow">
        <MIcon name="info" size={20} />
        <div>
          <div className="sy-notice-title">{t('An estimate, not a measurement')}</div>
          <div className="sy-caption">{t('Real numbers depend on what users do. Research is ongoing.')}</div>
        </div>
      </div>
      <div className="sy-text">
        {t('Each protocol has a processor limit and a memory limit. The lower one is the ceiling. Part of each is held back for the system.')}
      </div>
      <FormulaBlock
        protocol="WireGuard"
        logo="./brand/protocols/wireguard.svg"
        formula="users = min( (cores − 0.5) ÷ 0.04, (GiB − 0.5) ÷ 0.025 )"
        notes={t('Holds back 0.5 cores and 0.5 GiB. Each user takes 0.04 cores and 25 MB.')}
      />
      <FormulaBlock
        protocol="V2Ray"
        logo="./brand/protocols/v2ray.png"
        formula="users = min( (cores − 1) ÷ 0.06, (GiB − 1) ÷ 0.045 )"
        notes={t('Holds back 1 core and 1 GiB. Each user takes 0.06 cores and 45 MB.')}
      />
      <div className="sy-caption">
        {cap.source === 'docker' ? rich('Used here: <0/> cores and <1/> GiB, Docker\'s share of this computer.', undefined, [<span className="sy-num">{cap.cores}</span>, <span className="sy-num">{fixed(cap.ramGb, 2)}</span>]) : rich('Used here: <0/> cores and <1/> GiB, the whole computer.', undefined, [<span className="sy-num">{cap.cores}</span>, <span className="sy-num">{fixed(cap.ramGb, 2)}</span>])}
      </div>
    </Dialog>
  );
}

function FormulaBlock({
  protocol,
  logo,
  formula,
  notes,
}: {
  protocol: string;
  logo: string;
  formula: string;
  notes: string;
}) {
  return (
    <div className="sy-formula">
      <div className="sy-proto-name">
        <img src={logo} alt="" draggable={false} />
        {protocol}
      </div>
      <pre className="sy-code">{formula}</pre>
      <div className="sy-caption">{notes}</div>
    </div>
  );
}

// ─── Footer cards ───

function VerificationCard({ wide }: { wide: boolean }) {
  return (
    <section className={`card sy-card sy-in${wide ? ' sy-wide' : ''}`} style={{ animationDelay: '120ms' }}>
      <div className="sy-row">
        <MIcon name="verified" size={16} />
        <div className="sy-row-main">
          <div className="sy-row-title">{t('Spec verification (CQAP)')}</div>
          <div className="sy-caption">{t('Independent proof of a node\'s hardware.')}</div>
        </div>
        <span className="sy-tag sy-tone-off">{t('Coming soon')}</span>
      </div>
    </section>
  );
}

const WSL_CONFIG = '[wsl2]\nmemory=4GB\nprocessors=2\nswap=2GB';

function WslCard() {
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(WSL_CONFIG);
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
    } catch (err) {
      console.warn('[system] clipboard unavailable', (err as Error).message);
      useApp.getState().pushToast({ tone: 'error', title: t('Could not copy'), body: t('Select the text to copy it manually.') });
    }
  };
  return (
    <section className="card sy-card sy-in" style={{ animationDelay: '160ms' }}>
      <button type="button" className="sy-row" aria-haspopup="dialog" onClick={() => setOpen(true)}>
        <MIcon name="tune" size={16} />
        <div className="sy-row-main">
          <div className="sy-row-title">{t('Docker using too much memory?')}</div>
          <div className="sy-caption">{t('Set a cap on what Windows gives it.')}</div>
        </div>
        <span className="sy-row-act">
          {t('Show steps')}
          <MIcon name="arrow_forward" size={16} />
        </span>
      </button>
      {open && (
        <Dialog title={t('Cap Docker\'s memory')} onClose={() => setOpen(false)}>
          <div className="sy-text">
            {t('On Windows, Docker runs inside WSL2, shown in Task Manager as vmmemwsl. It keeps the memory it takes unless you cap it.')}
          </div>
          <ol className="sy-steps sy-text">
            <li>
              <span>
                {rich('Open <0/> in your user folder, or create it.', undefined, [<span className="sy-mono">{t('.wslconfig')}</span>])}
              </span>
            </li>
            <li>
              <div className="flex flex-col gap-2 min-w-0">
                <span>{t('Add these lines and save.')}</span>
                <pre className="sy-code">
                  {WSL_CONFIG}
                  <button
                    type="button"
                    className="sy-icon-btn"
                    onClick={() => void copy()}
                    title={copied ? t('Copied') : t('Copy')}
                    aria-label={t('Copy these lines')}
                  >
                    <MIcon name={copied ? 'check' : 'content_copy'} size={16} />
                  </button>
                </pre>
              </div>
            </li>
            <li>
              <span>
                {rich('In PowerShell run <0/>, then start Docker Desktop again.', undefined, [<span className="sy-mono">{t('wsl --shutdown')}</span>])}
              </span>
            </li>
          </ol>
          <div className="sy-caption">{t('4 GB is enough for one or two nodes.')}</div>
        </Dialog>
      )}
    </section>
  );
}

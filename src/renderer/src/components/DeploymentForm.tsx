import { priceProblem } from '../../../shared/price';
import { useCallback, useEffect, useId, useState, useSyncExternalStore } from 'react';
import { keepAnswer, keptAnswer } from '../lib/kept-answers';
import type { HostCapacity, VpnServiceType } from '../../../shared/types';
import { fmtSpendable } from '../lib/format';
import { priceFromUnit, priceToUnit, PRICING_QUOTE, type PricingUnit } from '../lib/price';
import { useApp } from '../store/app';
import { ProcessorIdentity } from './HardwareSnapshot';
import { InfoTip } from './InfoTip';
import { MIcon } from './MIcon';
import '../screens/deploy-local.css';
import './deployment-pricing.css';
import { type Msg, intlLocale, msg, t } from '../i18n';

export function useCompactDeployLayout(maxHeight = 680) {
  const query = `(max-height: ${maxHeight}px)`;
  const subscribe = useCallback((onChange: () => void) => {
    const media = window.matchMedia?.(query);
    media?.addEventListener('change', onChange);
    return () => media?.removeEventListener('change', onChange);
  }, [query]);
  return useSyncExternalStore(subscribe, () => window.matchMedia?.(query)?.matches ?? false);
}

/** 1 tDVPN bond (returned on removal). */
export const DEPLOY_MIN_DVPN = 1;
/** 0.05 SOL to the node key + 0.01 for the funding tx. */
export const DEPLOY_MIN_SOL = 0.06;

/** Docker reports the shared engine ceiling, not current load. */
interface CapacityProps {
  capacity: HostCapacity;
  pending?: boolean;
  dockerReachable?: boolean;
}

export function DeploymentCapacity({ capacity, pending, dockerReachable, modelClassName }: CapacityProps & { modelClassName?: string }) {
  return (
    <section className="dl-capacity" aria-label={t('Host capacity')}>
      <div className="cap-summary">
        <div className="cap-identity">
          <ProcessorIdentity heading={t('Host capacity')} model={capacity.cpuModel || (pending ? t('Detecting processor') : t('Processor unknown'))}
            modelClassName={modelClassName} />
        </div>
        <CapacityTable capacity={capacity} pending={pending} dockerReachable={dockerReachable} />
      </div>
    </section>
  );
}

export function CapacityTable({ capacity, pending, dockerReachable }: CapacityProps) {
  const resources = [
    { label: t('Logical CPUs'), host: capacity.hostCores, docker: capacity.dockerCores, divisor: 1 },
    { label: t('Memory (GiB)'), host: capacity.hostMemoryMb, docker: capacity.dockerMemoryMb, divisor: 1024 },
  ];
  const known = (n?: number): n is number => n !== undefined && Number.isFinite(n) && n > 0;
  const missing = pending ? t('Reading hardware') : t('Not reported');
  return (
    <div className="cap-sheet">
      <table aria-label={t('Host and Docker capacity')}>
        <thead><tr><th scope="col">{t('Resource')}</th><th scope="col">{t('Docker capacity')}</th><th scope="col">{t('Host total')}</th></tr></thead>
        <tbody>{resources.map(({ label, host, docker, divisor }) => (
          <tr key={label}>
            <th scope="row">{label}</th>
            {[docker, host].map((value, i) => {
              const offline = i === 0 && dockerReachable === false;
              return (
                <td key={i}>
                  {known(value) ? <span className="cap-value">{(value / divisor).toLocaleString(intlLocale(), { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span> :
                    <span className="cap-missing">{offline ? t('Docker offline') : pending ? <>
                      <span aria-hidden="true">—</span><span className="sr-only">{missing}</span>
                    </> : missing}</span>}
                </td>
              );
            })}
          </tr>
        ))}</tbody>
      </table>
    </div>
  );
}

type ProtocolOption = {
  id: VpnServiceType;
  label: string;
  /** Brand logo when the app ships one; otherwise a Material icon. */
  logo?: string;
  icon?: string;
  blurb: Msg;
};

/** All six protocols the Solana dvpn program advertises (on-chain bitmask). */
export const PROTOCOL_OPTIONS: ProtocolOption[] = [
  { id: 'wireguard', label: 'WireGuard', logo: './brand/protocols/wireguard.svg', blurb: msg('Fast, UDP, kernel VPN. The default.') },
  { id: 'amneziawg', label: 'AmneziaWG', logo: './brand/protocols/amneziawg.svg', blurb: msg('WireGuard with obfuscated handshakes.') },
  { id: 'v2ray', label: 'V2Ray', logo: './brand/protocols/v2ray.png', blurb: msg('TLS proxy over WebSocket / gRPC.') },
  { id: 'xray', label: 'Xray', logo: './brand/protocols/xray.svg', blurb: msg('Faster V2Ray fork (VLESS / VMess).') },
  { id: 'openvpn', label: 'OpenVPN', logo: './brand/protocols/openvpn.svg', blurb: msg('The classic, works almost everywhere.') },
  { id: 'hysteria2', label: 'Hysteria2', logo: './brand/protocols/hysteria2.svg', blurb: msg('QUIC; built for lossy, long links.') },
];

/** Every protocol, WireGuard (the main one) first: what the deploy screens tick by default (owner 12-21). */
/** Hover text for the "?" next to Main protocol (owner 12-21: no line of text beside the list). */
const MAIN_PROTOCOL_TIP = msg(
  'Your node offers every protocol you choose. Older apps connect only with the main one, so make it the one most of your users can reach.',
);

export const ALL_PROTOCOLS: VpnServiceType[] = PROTOCOL_OPTIONS.map((option) => option.id);

export function DeploymentProtocolPicker({ value, onChange, values, onChangeValues, compact = false, disabled = false }: {
  compact?: boolean;
  disabled?: boolean;
  value: VpnServiceType;
  onChange: (next: VpnServiceType) => void;
  /**
   * Several protocols on one node (multi-protocol node image only): every chosen protocol, main
   * first. With these set the picker is a multi-select that keeps at least one protocol on.
   */
  values?: VpnServiceType[];
  onChangeValues?: (next: VpnServiceType[]) => void;
}) {
  const group = useId();
  const multi = values !== undefined && onChangeValues !== undefined;
  const chosen = multi ? values : [value];
  const toggle = (id: VpnServiceType) => {
    if (!multi) return onChange(id);
    const next = chosen.includes(id) ? chosen.filter((x) => x !== id) : [...chosen, id];
    if (next.length === 0) return;
    onChangeValues(next);
    onChange(next[0]);
  };
  // One protocol left: the list stays in place, greyed out, so the main protocol is always shown (owner 12-21).
  const onlyOne = chosen.length === 1;
  const mainPicker = multi && (
    <label className="dl-main-pick">
      <span className="field-label dl-main-title">
        {t('Main protocol')}
        <InfoTip text={t(MAIN_PROTOCOL_TIP)} align="left" />
      </span>
      <select
        className="field-input"
        aria-label={t('Main protocol')}
        value={chosen[0]}
        disabled={onlyOne}
        onChange={(e) => {
          const main = e.target.value as VpnServiceType;
          onChangeValues([main, ...chosen.filter((x) => x !== main)]);
          onChange(main);
        }}
      >
        {chosen.map((id) => (
          <option key={id} value={id}>{PROTOCOL_OPTIONS.find((o) => o.id === id)?.label ?? id}</option>
        ))}
      </select>
    </label>
  );
  return (
    <fieldset className="dl-protocols" aria-labelledby={`${group}-title`} disabled={disabled}>
      <legend className="dl-section-title">
        <span className="dl-protocol-heading">
          <b id={`${group}-title`} className="font-medium">{multi ? t('VPN protocols') : t('VPN protocol')}</b>
        </span>
        {compact ? mainPicker : multi && <span>{t('one or more, one bond for all')}</span>}
      </legend>
      <div className="dl-choices">
        {PROTOCOL_OPTIONS.map((option) => {
          const on = chosen.includes(option.id);
          const main = multi && chosen.length > 1 && chosen[0] === option.id;
          return (
            <label key={option.id} className="dl-choice" data-primary={chosen[0] === option.id || undefined} title={t(option.blurb)}>
              <input
                type={multi ? 'checkbox' : 'radio'}
                name={group}
                value={option.id}
                checked={on}
                disabled={multi && on && chosen.length === 1}
                onChange={() => toggle(option.id)}
              />
              <span className="dl-choice-mark"><img src={option.logo} alt="" draggable={false} /></span>
              {/* One line per tile on every screen, so all six line up (owner 12-21): what a protocol does is in the
                  tooltip, and the main one is the highlighted tile and the "Main protocol" list below. */}
              <span className="dl-choice-copy">
                <span>{t(option.label)}</span>
                {main && <span className="sr-only">{t('Main protocol')}</span>}
              </span>
            </label>
          );
        })}
      </div>
      {!compact && mainPicker}
    </fieldset>
  );
}

type RateField = {
  label: string;
  value: string;
  onChange: (value: string) => void;
  min?: string;
  fallback?: string;
};

type PricingCurrencyProps = {
  unit: PricingUnit;
  onUnitChange: (unit: PricingUnit) => void;
};

export function PricingCurrency({ unit, onUnitChange, showQuote = true }: PricingCurrencyProps & { showQuote?: boolean }) {
  const quote = t(PRICING_QUOTE);
  return (
    <span className="dl-currency-controls">
      {showQuote && unit === 'USD' && <small className="dl-exchange-rate">{quote}</small>}
      <span className="dl-currency-options" role="group" aria-label={t('Pricing currency')}>
        {(['tDVPN', 'USD'] as const).map((option) => (
          <button key={option} type="button" aria-pressed={unit === option} title={quote}
            onClick={() => onUnitChange(option)}>{option}</button>
        ))}
      </span>
    </span>
  );
}

export function DeploymentPricing({ rates, unit, onUnitChange, disabled, hideTitle }: PricingCurrencyProps & {
  rates: RateField[];
  disabled?: boolean;
  hideTitle?: boolean;
}) {
  const group = useId();
  const display = (tokens: string) => priceToUnit(tokens, unit);
  return (
    <fieldset className="dl-prices" aria-labelledby={group} disabled={disabled}>
      <legend className="dl-section-title">
        <b id={group} className={hideTitle ? 'sr-only' : undefined}>{t('Pricing')}</b>
        <PricingCurrency unit={unit} onUnitChange={onUnitChange} />
      </legend>
      <div className="dl-rate-grid">
        {rates.map(({ label, value, onChange, min = '0.000001', fallback }, index) => {
          const usesFallback = fallback !== undefined && Number(value) === 0;
          const effectiveRate = usesFallback ? fallback : value;
          const shownFallback = fallback === undefined ? undefined : display(fallback);
          return (
            <label key={label}>
              <span className="field-label">{t(label)}</span>
              <span className="dl-rate-pair">
                <input className="field-input" type="number" step={display('0.000001')} min={fallback === undefined ? display(min) : '0'}
                  aria-label={t('{label} in {unit}', { label, unit })} aria-describedby={`${group}-unit-${index}`}
                  placeholder={shownFallback} value={display(value)}
                  onChange={(e) => onChange(priceFromUnit(e.target.value, unit))}
                  aria-invalid={!!priceProblem(effectiveRate)} />
                {usesFallback && <span aria-hidden="true" className="dl-rate-divider">=</span>}
                <span className="dl-rate-unit" id={`${group}-unit-${index}`} title={usesFallback ? t('0 uses the hourly rate, {fallback} {unit}', { fallback: shownFallback, unit }) : undefined}>
                  {usesFallback ? t('{fallback} (hourly rate)', { fallback: `${shownFallback} ${unit}` }) : unit}
                </span>
              </span>
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}

export function CheckRow({ icon, label, pass, children, actions }: {
  icon: string;
  label: string;
  pass?: boolean;
  children: React.ReactNode;
  actions?: React.ReactNode;
}) {
  return (
    <li>
      <span className="dl-check-icon"><MIcon name={icon} size={17} aria-hidden /></span>
      <div>
        <h3>{t(label)}</h3>
        <div className="dl-check-detail">{children}</div>
        {actions && <div className="dl-check-actions">{actions}</div>}
      </div>
      <span className={`dl-check-state ${pass === undefined ? 'pending' : pass ? 'passed' : 'attention'}`}>
        <MIcon name={pass === undefined ? 'more_horiz' : pass ? 'check_circle' : 'warning'} size={16} aria-hidden />
        <span className="sr-only">{pass === undefined ? t('Unconfirmed') : pass ? t('Passed') : t('Needs attention')}</span>
      </span>
    </li>
  );
}

function FundingAmount({ label, required, unit, balance }: {
  label: string;
  required: number;
  unit: string;
  balance?: number;
}) {
  const short = balance !== undefined && balance < required;
  return (
    <div>
      <h3>{t(label)}</h3>
      <p className="dl-funding-figure"><img alt="" src={unit === 'SOL' ? './brand/solana-mark.svg' : './brand/sentinel-shield.svg'} />{required} <span>{unit}</span></p>
      <p>{balance === undefined ? t('Balance unavailable') : t('{balance} available', { balance: unit === 'SOL' ? fmtSpendable(balance, 9) : fmtSpendable(balance) })}</p>
      {short && <p className="dl-funding-short">{t('Short by {required} {unit}', { required: (required - balance).toLocaleString(intlLocale(), { maximumFractionDigits: unit === 'SOL' ? 9 : 6 }), unit })}</p>}
    </div>
  );
}

export function DeploymentFunding() {
  const wallet = useApp((state) => state.wallet);
  const balance = wallet?.balanceReadAt === undefined ? undefined : wallet;
  const navigate = useApp((state) => state.navigate);
  return (
    <section className="card dl-panel">
      <header className="dl-panel-head">
        <h2>{t('Wallet funding')}</h2>
        <button type="button" className="dl-text-action" onClick={() => navigate({ name: wallet?.address ? 'wallet' : 'wallet-setup' })}>
          {wallet?.address ? t('Open wallet') : t('Create or restore a wallet')}{' '}<MIcon name="arrow_forward" size={13} aria-hidden />
        </button>
      </header>
      <div className="dl-funding">
        <FundingAmount label={t('Node bond')} required={DEPLOY_MIN_DVPN} unit="tDVPN" balance={balance?.balanceDVPN} />
        <FundingAmount label={t('SOL minimum')} required={DEPLOY_MIN_SOL} unit="SOL" balance={balance?.balanceSOL} />
      </div>
      <dl className="dl-funding-split" aria-label={t('SOL funding breakdown')}>
        <div><dt>{t('Node key (rent and fees)')}</dt><dd>{t('0.05 SOL')}</dd></div>
        <div><dt>{t('App wallet (fee buffer)')}</dt><dd>{t('0.01 SOL')}</dd></div>
      </dl>
    </section>
  );
}

// ─── Several protocols per node ───

type DeployCapabilities = { multiProtocol: boolean; imageTag: string };
const SINGLE_PROTOCOL: DeployCapabilities = { multiProtocol: false, imageTag: '' };

/** What this build can deploy: several protocols per node, and the node image it pins. */
export function useDeployCapabilities(): DeployCapabilities & { pending: boolean } {
  // The last answer is used at once: the single-protocol tiles were drawn first and swapped for the picker ~1.3 s
  // later, moving the whole form (screen audit 2026-12-16). Read again underneath as before.
  const [caps, setCaps] = useState(() => keptAnswer<DeployCapabilities>('deploy:capabilities'));
  const pending = !caps && typeof window.api.deploy?.capabilities === 'function';
  useEffect(() => {
    // The preload bridge only reloads on a full app restart, so a window that has been open
    // since before this call existed does not have it. Stay on the single-protocol defaults
    // instead of throwing and taking the whole window down.
    if (typeof window.api.deploy?.capabilities !== 'function') {
      console.warn('deploy capabilities unavailable: restart the app to load the new bridge');
      return undefined;
    }
    let live = true;
    window.api.deploy
      .capabilities()
      .then((c) => {
        keepAnswer('deploy:capabilities', c);
        if (live) setCaps(c);
      })
      .catch((err: unknown) => {
        console.warn('deploy capabilities unavailable', err);
        if (live) setCaps(SINGLE_PROTOCOL);
      });
    return () => {
      live = false;
    };
  }, []);
  return { ...(caps ?? SINGLE_PROTOCOL), pending };
}

/** Whether this build can put several protocols on one node (needs a multi-protocol node image). */
export function useMultiProtocol(): boolean {
  return useDeployCapabilities().multiProtocol;
}

export { nodePortCount } from '../../../shared/port-block';

/** The protocol fields of a deploy request: the main protocol, plus the full list when several. */
export function deployProtocols(multi: boolean, service: VpnServiceType, services: VpnServiceType[]) {
  if (!multi || services.length <= 1) return { serviceType: multi ? services[0] ?? service : service };
  return { serviceType: services[0], serviceTypes: services };
}

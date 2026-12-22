import { EARNINGS_RANGES, type VpnServiceType } from '../../../shared/types';
import { OTHER_KEY } from '../../../shared/earnings-range';
import { PAID_BY, USAGE_MEASURES, USAGE_SPLITS, type PaidBy, type UsageFilter, type UsageMeasure, type UsageQuery, type UsageSplit } from '../../../shared/usage';
import { countryName } from './country-name';
import { type Msg, msg, numberFormat, t } from '../i18n';

// ─── Words, colours and units of the Usage page ───

export const PAID_BY_LABEL: Record<PaidBy, Msg> = {
  subscription: msg('Subscriptions'),
  gb: msg('P2P (per GB)'),
  hour: msg('P2P (hourly)'),
  unknown: msg('Not reported'),
};

/** For tables, where the heading says what it is about. */
export const PAID_BY_SHORT: Record<PaidBy, Msg> = {
  subscription: msg('Subscription'),
  gb: msg('Per GB'),
  hour: msg('Per hour'),
  unknown: msg('Not reported'),
};

/** One colour per payment type everywhere, in the design standard's series order (blue steps); grey for what is not known. */
export const PAID_BY_COLOR: Record<PaidBy, string> = {
  subscription: 'var(--series-1)',
  gb: 'var(--series-2)',
  hour: 'var(--series-3)',
  unknown: 'var(--series-other)',
};

export const TRAFFIC_DIRECTION_LABELS = {
  tx: msg('Downloaded'),
  rx: msg('Uploaded'),
  mixed: msg('Unknown direction'),
};

const SERIES = ['var(--series-1)', 'var(--series-2)', 'var(--series-3)'] as const;

export const PROTOCOLS: Record<VpnServiceType, { name: string; logo: string }> = {
  wireguard: { name: 'WireGuard', logo: './brand/protocols/wireguard.svg' },
  amneziawg: { name: 'AmneziaWG', logo: './brand/protocols/amneziawg.svg' },
  v2ray: { name: 'V2Ray', logo: './brand/protocols/v2ray.png' },
  xray: { name: 'Xray', logo: './brand/protocols/xray.svg' },
  openvpn: { name: 'OpenVPN', logo: './brand/protocols/openvpn.svg' },
  hysteria2: { name: 'Hysteria2', logo: './brand/protocols/hysteria2.svg' },
};
export const PROTOCOL_IDS = Object.keys(PROTOCOLS) as VpnServiceType[];
export const protocolName = (id: string): string => PROTOCOLS[id as VpnServiceType]?.name ?? t('Not reported');

export function seriesColor(split: UsageSplit, key: string, index: number): string {
  if (key === 'unknown' || key === OTHER_KEY) return PAID_BY_COLOR.unknown;
  return split === 'payment' ? PAID_BY_COLOR[key as PaidBy] : SERIES[index % SERIES.length];
}

export function seriesName(split: UsageSplit, key: string, nodeName: (id: string) => string): string {
  if (key === OTHER_KEY) return t('Other');
  if (split === 'payment') return t(PAID_BY_LABEL[key as PaidBy]);
  if (split === 'protocol') return protocolName(key);
  if (split === 'node') return nodeName(key);
  if (split === 'hosting') return key === 'cloud' ? t('Cloud') : key === 'local' ? t('Local') : t('Unknown');
  if (split === 'country') return /^[A-Z]{2}$/.test(key) ? countryName(key) : t('Unknown');
  if (split === 'direction') return t(TRAFFIC_DIRECTION_LABELS[key === 'tx' || key === 'rx' ? key : 'mixed']);
  return t('All nodes');
}

// ─── Units ───
// The largest amount picks one unit for a whole column or chart, so figures can be compared at a glance.

export interface Unit {
  name: string;
  size: number;
  /** Decimals, from the largest amount: the same for every figure in this unit, so columns line up. */
  digits: number;
}

/** Keep figures comparable within each chart or table, including petabyte-scale totals. */
function bytesUnit(largest: number): Omit<Unit, 'digits'> {
  if (largest >= 1e15) return { name: 'PB', size: 1e15 };
  if (largest >= 1e13) return { name: 'TB', size: 1e12 };
  if (largest >= 1e8 || !(largest > 0)) return { name: 'GB', size: 1e9 };
  return largest >= 1e5 ? { name: 'MB', size: 1e6 } : { name: 'KB', size: 1e3 };
}

/** Hours unless everything is under one hour. */
const timeUnit = (largest: number): Omit<Unit, 'digits'> =>
  largest >= 3600 || !(largest > 0) ? { name: t('hours'), size: 3600 } : { name: t('minutes'), size: 60 };

export function unitFor(measure: UsageMeasure, largest: number): Unit {
  const unit = measure === 'data' ? bytesUnit(largest) : timeUnit(largest);
  const n = largest / unit.size;
  return { ...unit, digits: n >= 1000 ? 0 : n >= 100 ? 1 : 2 };
}

const fixed = [0, 1, 2].map((d) => numberFormat({ minimumFractionDigits: d, maximumFractionDigits: d }));
const whole = fixed[0];

/** An amount in a unit, without the unit's name: 1,204 / 412.8 / 3.07 / "< 0.01" / 0. */
export function inUnit(amount: number, unit: Unit): string {
  const n = amount / unit.size;
  if (!(n > 0)) return '0';
  const least = 10 ** -unit.digits;
  return n < least / 2 ? `< ${fixed[unit.digits].format(least)}` : fixed[unit.digits].format(n);
}

export const withUnit = (amount: number, unit: Unit): string => `${inUnit(amount, unit)} ${unit.name}`;

/** One length of time on its own: "45 s", "12 min", "3 h 05 min". */
export function duration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return t('{s} s', { s });
  const m = Math.floor(s / 60);
  if (m < 60) return t('{m} min', { m });
  return t('{h} h {m} min', { h: whole.format(Math.floor(m / 60)), m: String(m % 60).padStart(2, '0') });
}

// ─── The saved view ───

const VIEW_KEY = 'usage.view';
export const DEFAULT_VIEW: UsageQuery = { range: '30d', split: 'payment', measure: 'data', filter: {} };

const pickList = <T extends string>(v: unknown, ok: (x: string) => boolean): T[] | undefined => {
  if (!Array.isArray(v)) return undefined;
  const list = v.filter((x): x is T => typeof x === 'string' && ok(x));
  return list.length ? list : undefined;
};

/** A view read back from storage: anything the page does not know falls back to the default. */
export function parseView(text: string | null): UsageQuery {
  if (!text) return DEFAULT_VIEW;
  let v: Partial<UsageQuery>;
  try {
    v = (JSON.parse(text) ?? {}) as Partial<UsageQuery>;
  } catch (err) {
    console.warn('usage: the saved view is damaged, using the default', (err as Error)?.message ?? String(err));
    return DEFAULT_VIEW;
  }
  const f = (v.filter ?? {}) as Record<string, unknown>;
  const measure = USAGE_MEASURES.includes(v.measure as UsageMeasure) ? (v.measure as UsageMeasure) : DEFAULT_VIEW.measure;
  const split = USAGE_SPLITS.includes(v.split as UsageSplit) && v.split !== 'none' ? (v.split as UsageSplit) : DEFAULT_VIEW.split;
  return {
    range: EARNINGS_RANGES.includes(v.range as UsageQuery['range']) ? (v.range as UsageQuery['range']) : DEFAULT_VIEW.range,
    measure,
    split: measure === 'time' && split === 'direction' ? DEFAULT_VIEW.split : split,
    filter: clean({
      paidBy: pickList<PaidBy>(f.paidBy, (x) => (PAID_BY as readonly string[]).includes(x)),
      protocol: pickList(f.protocol, (x) => x === '' || x in PROTOCOLS),
      hosting: pickList<'cloud' | 'local'>(f.hosting, (x) => x === 'cloud' || x === 'local'),
      country: pickList(f.country, (x) => /^[A-Z]{2}$/.test(x)),
      nodeId: pickList(f.nodeId, (x) => x !== ''),
    }),
  };
}

/** The filter without its empty kinds, so "no filter" is always `{}`. */
export const clean = (f: UsageFilter): UsageFilter => Object.fromEntries(Object.entries(f).filter(([, v]) => v?.length)) as UsageFilter;

export const isFiltered = (f: UsageFilter): boolean => Object.keys(clean(f)).length > 0;

function preferenceView(view: UsageQuery): UsageQuery {
  const filter = { ...view.filter };
  delete filter.nodeId;
  return { ...view, filter };
}

export function savedView(): UsageQuery {
  try {
    return preferenceView(parseView(window.localStorage.getItem(VIEW_KEY)));
  } catch (err) {
    console.warn('usage: saved view unavailable', err);
    return DEFAULT_VIEW;
  }
}

export function saveView(q: UsageQuery): void {
  try {
    window.localStorage.setItem(VIEW_KEY, JSON.stringify(preferenceView(q)));
  } catch (err) {
    console.warn('usage: could not save the view', err);
  }
}

/** Remove page caches written by earlier builds while keeping display preferences. */
export function removeLegacyPageData(storage: Storage): void {
  storage.removeItem('nm.networkSnapshot.v1');
  storage.removeItem('nm.networkSnapshot.v2');
  for (let index = storage.length - 1; index >= 0; index--) {
    const key = storage.key(index);
    if (key?.startsWith(`${VIEW_KEY}.`)) storage.removeItem(key);
  }
  const legacy = storage.getItem(VIEW_KEY);
  if (legacy !== null) {
    const preferences = JSON.stringify(preferenceView(parseView(legacy)));
    if (preferences !== legacy) storage.setItem(VIEW_KEY, preferences);
  }
}

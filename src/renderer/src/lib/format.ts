import { dateFormat, numberFormat, t } from '../i18n';

const dayTime = dateFormat({ dateStyle: 'medium', timeStyle: 'short' });
/** Day and time of something that may be older than today: a time alone makes last week's failure look like today's. */
export const fmtDayTime = (at: number): string => (Number.isFinite(at) ? dayTime.format(at) : t('Unknown'));
/**
 * UI-side formatters. tDVPN is the Token-2022 mint on Solana devnet (6 decimals):
 * chain amounts are base units, the UI shows display units. `fmtDVPN` renders the
 * number only; call sites add the "tDVPN" label.
 */

/** One formatter per number of decimals: making one costs far more than using it, and long lists use thousands (W47). */
const amounts = new Map<number, { format: (value: number) => string }>();

/**
 * From 1,000 up a two-decimal figure is short: K, M, B, T in every language, with the language's own decimal mark
 * (design standard 1.16). 744,677.24 reads 744.68K, 1,250,000 reads 1.25M. The letter is chosen after rounding,
 * so 999,999 reads 1.00M, never 1,000.00K. `cut` rounds down instead: for an amount that can be spent.
 * (Intl's compact notation is not used: German writes no letter below a million, Chinese counts in 万.)
 */
const COMPACT_FROM = 1000;
const LETTERS = ['K', 'M', 'B', 'T'] as const;
const twoPlain = numberFormat({ minimumFractionDigits: 2, maximumFractionDigits: 2, useGrouping: false });
/** |n| / 10^power, cut to two decimals on the written digits, so 1,150 is 1.15 and 999,999,999.999999 stays 999.99M. */
const cutDown = (n: number, power: number): number => {
  const [whole, part = ''] = Math.abs(n).toFixed(6).split('.');
  const digits = whole + part;
  const keep = digits.length - (power + 4);
  return keep <= 0 ? 0 : Number(digits.slice(0, keep)) / 100;
};
const compactFigure = (n: number, cut = false): string => {
  const sign = n < 0 ? -1 : 1;
  let size = 1;
  for (let i = 0; i < LETTERS.length; i += 1) {
    size *= 1000;
    const shown = cut ? cutDown(n, 3 * (i + 1)) : Math.round((Math.abs(n) / size) * 100) / 100;
    if (shown < 1000 || i === LETTERS.length - 1) return `${twoPlain.format(sign * shown)}${LETTERS[i]}`;
  }
  return twoPlain.format(n);
};

export const fmtAmount = (n: number, digits = 2): string => {
  if (digits === 2 && Math.abs(n) >= COMPACT_FROM) return compactFigure(n);
  let formatter = amounts.get(digits);
  if (!formatter) amounts.set(digits, (formatter = numberFormat({ minimumFractionDigits: digits, maximumFractionDigits: digits })));
  return formatter.format(n);
};

export const fmtDVPN = fmtAmount;

/**
 * A count (users, sessions, nodes): whole below 1,000, then K / M / B / T with two decimals like every figure,
 * cut so it never claims more than there are (10,836 users read 10.83K). Not for ports, slots, years or page numbers.
 */
const wholeCount = numberFormat({ maximumFractionDigits: 0 });
export const fmtCount = (n: number): string => (Math.abs(n) >= COMPACT_FROM ? compactFigure(n, true) : wholeCount.format(n));
/** `fmtCount` in the shape of an `Intl.NumberFormat`, for screens that keep a formatter. */
export const count = { format: fmtCount };

/** Every figure shows two decimals (design standard 1.15). A real amount too small for that reads "< 0.01", never 0.00. */
const tiny = (n: number): string | undefined => (n !== 0 && Math.abs(n) < 0.005 ? (n < 0 ? `> ${fmtAmount(-0.01)}` : `< ${fmtAmount(0.01)}`) : undefined);
export const fmtFigure = (n: number): string => tiny(n) ?? fmtAmount(n);
/** `fmtFigure` in the shape of an `Intl.NumberFormat`, for screens that keep a formatter. */
export const figure = { format: fmtFigure };
/** A price the operator sets (0.002 tDVPN per GB): shown as set, up to 6 decimals, at least 2. The one exception to two decimals. */
export const price = numberFormat({ minimumFractionDigits: 2, maximumFractionDigits: 6 });

/** Two decimals for chart legend values, with a distinct reading for small positive amounts. */
export const fmtChartValue = fmtFigure;

const chartTick = numberFormat({ notation: 'compact', maximumSignificantDigits: 3 });
export const fmtChartTick = (value: number): string => chartTick.format(value);

/**
 * An amount that can be spent or withdrawn: cut, never rounded up, so the figure is never more than there is
 * (5.996 reads 5.99). A real amount below 0.01 reads "< 0.01", never 0.00 (two decimals everywhere, design standard 1.15;
 * this replaces the earlier six-decimal reading, FLX2 / Q0410). `unitDigits` = decimals of the token's smallest unit.
 */
export const fmtSpendable = (n: number, unitDigits = 6): string => {
  const digits = 2;
  if (n >= COMPACT_FROM) return compactFigure(n, true);
  // Whole base units first: 0.29 * 100 is 28.999999999999996.
  const base = Math.round(n * 10 ** unitDigits);
  const step = 10 ** (unitDigits - digits);
  return base > 0 && base < step ? `< ${fmtAmount(0.01)}` : fmtAmount(Math.trunc(base / step) / 10 ** digits, digits);
};

/** SOL: two decimals like every figure; a fee of 5,000 lamports reads "< 0.01". */
export const fmtSol = fmtFigure;

/** An amount already moved or held: a real but tiny one never reads as 0.00 (signs kept). */
export const fmtTokenDetail = fmtFigure;
export const fmtDVPNExact = fmtFigure;

/**
 * "0.25+": at least this much, the rest was not read. In a right-to-left window the plus would move to the
 * front and read as an amount received, so the two are held together by left-to-right marks.
 */
export const atLeast = (figure: string): string => (document.documentElement.dir === 'rtl' ? `\u200e${figure}+\u200e` : `${figure}+`);

const percent = numberFormat({ style: 'percent', maximumFractionDigits: 0 });

/** A part of a total: a real but small one reads "< 1%", and one that is not everything never reads 100%. */
export const fmtShare = (part: number, total: number): string => {
  if (!(part > 0) || !(total > 0)) return percent.format(0);
  const ratio = part / total;
  if (ratio < 0.01) return `< ${percent.format(0.01)}`;
  return ratio > 0.99 && ratio < 1 - 1e-9 ? `> ${percent.format(0.99)}` : percent.format(ratio);
};

/** Decimal units: the program bills 1 GB as 1,000,000,000 bytes, and Docker counts the same way. */
export const fmtBytes = (bytes: number, digits = 2): string => {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let i = 0;
  let n = bytes;
  // The unit is chosen after rounding: 999,960 bytes are "1.0 MB", not "1,000.0 KB".
  while (i < units.length - 1 && Number(n.toFixed(i === 0 ? 0 : digits)) >= 1000) {
    n /= 1000;
    i += 1;
  }
  return `${fmtAmount(n, i === 0 ? 0 : digits)} ${units[i]}`;
};

export const shortAddr = (addr: string | null | undefined, head = 8, tail = 6): string => {
  if (!addr) return '—';
  if (addr.length <= head + tail + 1) return addr;
  return `${addr.slice(0, head)}…${addr.slice(-tail)}`;
};

export const relativeTime = (iso: string): string => {
  const then = new Date(iso).getTime();
  const diff = Math.max(0, Date.now() - then);
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 1) return t('just now');
  if (minutes < 60) return t('{minutes}m ago', { minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t('{hours}h ago', { hours });
  const days = Math.floor(hours / 24);
  return t('{days}d ago', { days });
};

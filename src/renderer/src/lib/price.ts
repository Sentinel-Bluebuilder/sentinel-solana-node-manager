import { priceProblem, type PriceProblem } from '../../../shared/price';
import { msg, t, type Msg } from '../i18n';

export type PricingUnit = 'tDVPN' | 'USD';
export const PRICING_QUOTE = msg('1 tDVPN = $0.001 (fixed)');

// The fixed quote is 0.001 USD per tDVPN. Shift the input text so the minimum
// billable rate and every valid USD edit round-trip without floating-point drift.
function shiftPrice(value: string, places: 3 | -3): string {
  if (value === '') return '';
  const [mantissa, exponent = '0'] = value.toLowerCase().split('e');
  const [whole, fraction = ''] = mantissa.replace(/^[+-]/, '').split('.');
  const digits = whole + fraction;
  const power = Number(exponent) + places;
  const point = whole.length + power;
  // Leave extreme out-of-range input to validation without expanding its exponent.
  if (Math.abs(point) > 350) return `${mantissa}e${power}`;
  const integer = point > 0 ? digits.padEnd(point, '0').slice(0, point) : '';
  const decimal = ('0'.repeat(Math.max(0, -point)) + digits.slice(Math.max(0, point))).replace(/0+$/, '');
  return (mantissa.startsWith('-') ? '-' : '') + (integer.replace(/^0+/, '') || '0') + (decimal ? '.' + decimal : '');
}

export const priceToUnit = (tokens: string, unit: PricingUnit): string => unit === 'USD' ? shiftPrice(tokens, -3) : tokens;
export const priceFromUnit = (value: string, unit: PricingUnit): string => unit === 'USD' ? shiftPrice(value, 3) : value;

const TEXT: Record<PriceProblem, Msg> = {
  low: msg('Every price must be greater than 0. The smallest is 0.000001 tDVPN.'),
  high: msg('A price cannot be more than 1,000,000,000 tDVPN.'),
  decimals: msg('A price can have at most 6 decimals.'),
};

/** The first thing wrong with these prices in words, or undefined when all can be used. */
export function pricesError(values: readonly (string | number)[], unit: PricingUnit = 'tDVPN'): string | undefined {
  for (const v of values) {
    const problem = priceProblem(v);
    if (problem) return unit === 'USD'
      ? t('Enter a USD price from 0.000000001 to 1,000,000, with up to 9 decimal places.')
      : t(TEXT[problem]);
  }
  return undefined;
}

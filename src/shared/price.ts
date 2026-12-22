// ─── What a node price may be ───
// The program refuses zero. The node keeps prices in base units as a 64-bit number, and one above that range
// kept it from starting at all (W33). The limit here is far below, where every price is still exact.

/** One base unit of tDVPN. */
export const PRICE_MIN = 0.000001;
export const PRICE_MAX = 1_000_000_000;

export type PriceProblem = 'low' | 'high' | 'decimals';

/** Why a price cannot be used, or undefined when it can. */
export function priceProblem(value: string | number): PriceProblem | undefined {
  const n = typeof value === 'string' && value.trim() === '' ? Number.NaN : Number(value);
  if (!(n >= PRICE_MIN)) return 'low';
  if (n > PRICE_MAX) return 'high';
  return Number(n.toFixed(6)) === n ? undefined : 'decimals';
}

/** Throws the first problem among these prices. */
export function assertPrices(prices: readonly number[]): void {
  for (const p of prices) {
    const problem = priceProblem(p);
    if (problem === 'low') throw new Error('Every price must be greater than 0. The smallest is 0.000001 tDVPN.');
    if (problem === 'high') throw new Error('A price cannot be more than 1,000,000,000 tDVPN.');
    if (problem === 'decimals') throw new Error('A price can have at most 6 decimals.');
  }
}

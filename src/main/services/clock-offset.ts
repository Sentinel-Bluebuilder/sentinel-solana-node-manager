// ─── The last known offset of the chain's clock ───
// Kept apart from chain-read so screens and ledgers can use it without loading the chain reader. chain-read sets it
// at every read of the clock account (each poll round); 0 until the first read.

let offsetMs = 0;

/** How far the chain's clock runs ahead of this computer's, in ms (negative: behind), as last read. */
export const lastChainClockOffset = (): number => offsetMs;

/** Set by chain-read after a read of the clock account. */
export const noteChainClockOffset = (ms: number): void => {
  if (Number.isFinite(ms)) offsetMs = ms;
};

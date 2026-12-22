import { daysOnRecord } from '../../../shared/earnings-range';

const DAY = 86_400_000;

/**
 * Days to divide by for an average per day or an estimate; undefined while less than 24 hours are on record.
 * An average per day needs a day: three hours that cross midnight read "average 1.26" beside "best day 0.94".
 */
export function averageDays({ start, end, firstAt }: { start: number; end: number; firstAt?: number }): number | undefined {
  return end - Math.max(start, firstAt ?? start) >= DAY ? daysOnRecord(start, end, firstAt) : undefined;
}

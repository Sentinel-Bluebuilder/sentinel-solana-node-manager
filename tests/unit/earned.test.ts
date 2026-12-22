import { describe, expect, it } from 'vitest';
import { NO_EARNINGS, addReading } from '../../src/shared/earned';

const total = (...readings: number[]) => readings.reduce(addReading, NO_EARNINGS).total;

describe('total earned', () => {
  it('counts what the node held at the first reading', () => expect(total(500, 500, 700)).toBe(700));
  it('is not lowered by a withdrawal', () => expect(total(700, 0, 0)).toBe(700));
  it('adds what is earned after a withdrawal', () => expect(total(700, 0, 100, 250)).toBe(950));
  it('does not count the same revenue twice after a failed reading', () => expect(total(700, 0, 700, 0, 800)).toBe(800));
  it('does not count what is left after part is withdrawn', () => expect(total(700, 300, 350)).toBe(750));
  it('is zero without revenue', () => expect(total(0, 0)).toBe(0));
});

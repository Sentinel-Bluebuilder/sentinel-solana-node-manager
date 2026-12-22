import { expect, it } from 'vitest';
import { fmtAmount, fmtBytes, fmtDVPNExact, fmtSol, fmtSpendable } from '../../src/renderer/src/lib/format';

// Two decimals on every figure (design standard 1.15).
it('counts traffic in the units the program bills (1 GB = 1e9 bytes)', () => {
  expect(fmtBytes(1_000_000_000)).toBe('1.00 GB');
  expect(fmtBytes(2_501_500_000)).toBe('2.50 GB');
  expect(fmtBytes(999)).toBe('999 B');
  expect(fmtBytes(0)).toBe('0 B');
});

it('never shows a real amount as zero', () => {
  expect(fmtDVPNExact(0.00392)).toBe('< 0.01');
  expect(fmtDVPNExact(-0.001)).toBe('> -0.01');
  expect(fmtDVPNExact(0.0123)).toBe('0.01');
  expect(fmtDVPNExact(1)).toBe('1.00');
});

it('chooses the unit after rounding', () => {
  expect(fmtBytes(999_996)).toBe('1.00 MB');
  expect(fmtBytes(999_949)).toBe('999.95 KB');
  expect(fmtBytes(999.996)).toBe('1.00 KB');
  expect(fmtBytes(999_999_999_999)).toBe('1.00 TB');
  expect(fmtBytes(2.5e18)).toBe('2.50K PB');
});

it('never rounds an amount up that can be spent', () => {
  expect(fmtSpendable(5.996)).toBe('5.99');
  expect(fmtSpendable(0.29)).toBe('0.29');
  expect(fmtSpendable(0.000115)).toBe('< 0.01');
  expect(fmtSpendable(0)).toBe('0.00');
  expect(fmtSpendable(0.99999, 9)).toBe('0.99');
  expect(fmtSpendable(0.00000089, 9)).toBe('< 0.01');
});

it('shows SOL with two decimals and a tiny fee as < 0.01', () => {
  expect(fmtSol(5e-6)).toBe('< 0.01');
  expect(fmtSol(2.7705)).toBe('2.77');
});
it('shortens from 1,000 up with K, M, B, T and two decimals, choosing the letter after rounding', () => {
  expect(fmtAmount(999.994)).toBe('999.99');
  expect(fmtAmount(1000)).toBe('1.00K');
  expect(fmtDVPNExact(744_677.24)).toBe('744.68K');
  expect(fmtDVPNExact(-12_500)).toBe('-12.50K');
  expect(fmtAmount(999_999)).toBe('1.00M');
  expect(fmtAmount(1_250_000)).toBe('1.25M');
  expect(fmtAmount(2.5e9)).toBe('2.50B');
  expect(fmtAmount(7e15)).toBe('7000.00T');
  expect(fmtAmount(1234, 0)).toBe('1,234');
});

it('cuts a spendable amount at K and M, never rounding it up', () => {
  expect(fmtSpendable(744_677.249)).toBe('744.67K');
  expect(fmtSpendable(999_999)).toBe('999.99K');
  expect(fmtSpendable(1_000_000)).toBe('1.00M');
});
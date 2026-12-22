import { cleanup, render } from '@testing-library/react';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DeploymentPricing } from '../../src/renderer/src/components/DeploymentForm';
import { fmtAmount, fmtBytes, fmtDVPNExact, fmtShare, fmtSol, fmtSpendable, relativeTime } from '../../src/renderer/src/lib/format';
import { duration, inUnit, unitFor, withUnit } from '../../src/renderer/src/lib/usage-view';
import { usersText } from '../../src/renderer/src/lib/users';
import { fixed, setLocale, timeUnit } from '../../src/renderer/src/i18n';
import { LOCALES } from '../../src/renderer/src/i18n/config';

// Every number formatter in every language: the digits must say the same value everywhere.
// A shown figure is read back with the language's own decimal and group marks and compared with the input.

/** The number a person reads: only the language's own marks are known, digits must be 0–9. */
function readBack(text: string, code: string): number {
  const parts = new Intl.NumberFormat(code === 'en' ? undefined : code === 'ar' ? 'ar-u-nu-latn' : code === 'fa' ? 'fa-u-nu-latn' : code === 'pt' ? 'pt-BR' : code === 'zh' ? 'zh-CN' : code).formatToParts(-1234567.5);
  const mark = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  let s = text.replace(/[‎‏؜]/g, '');
  const group = mark('group');
  if (group) s = s.split(group).join('');
  s = s.split(mark('decimal')).join('.').replace('−', '-').replace(/[\s  ]/g, '');
  // From 1,000 up a figure ends in K, M, B or T (design standard 1.16).
  const letter = /[KMBT]$/.exec(s)?.[0];
  if (letter) s = s.slice(0, -1);
  expect(s, `"${text}" uses plain digits`).toMatch(/^-?\d+(\.\d+)?$/);
  return Number(s) * (letter ? 1000 ** ('KMBT'.indexOf(letter) + 1) : 1);
}
const digitsOf = (text: string) => text.replace(/[^\d.,٫٬  \s-]/g, '').trim();

const AMOUNTS = [0, 0.000001, 0.000115, 0.004999, 0.009999, 0.01, 0.005, 0.994999, 0.995, 1, 1.005, 5.996, 999.994, 999.999, 1000, 123_456.789, 999_999_999.999999, 9_000_000_000];

describe.each(LOCALES.map((l) => l.code as string))('formatters in %s', (code) => {
  beforeAll(() => setLocale(code as never));
  afterAll(() => setLocale('en'));

  it('a price on the deploy pages: the amount and "tDVPN", with "per GB" in its label only', () => {
    const rate = (value: string, fallback?: string) => ({ label: 'Per GB', value, onChange: () => undefined, fallback });
    const { container } = render(<DeploymentPricing unit="tDVPN" onUnitChange={() => undefined} rates={[rate('0.002'), { ...rate('0', '0.001'), label: 'Lease per hour' }]} />);
    const [price, lease] = [...container.querySelectorAll('.dl-rate-pair')].map((e) => e.textContent);
    expect(price).toBe('tDVPN'); // the amount itself is in the input before it
    expect(lease).toContain('0.001');
    expect(lease).not.toContain('/');
    cleanup();
  });
  // Two decimals on every figure (design standard 1.15). A real amount too small for two decimals reads "< 0.01".
  /** The size of one last digit: 0.01, or 0.01 of a K, M, B or T. */
  const step = (n: number) => { let s = 0.01; for (let a = Math.abs(n); a >= 999.995 && s < 1e10; a /= 1000) s *= 1000; return s; };
  const tiny = (text: string) => /^[<>]\s?/.test(text.replace(/[‎‏؜]/g, ''));
  const after = (text: string) => text.replace(/[‎‏؜]/g, '').replace(/^[<>]\s?/, '');
  const decimalsOf = (text: string) => { const parts = digitsOf(after(text)).split(/[.,٫]/); return parts.length > 1 ? parts.at(-1)!.length : 0; };
  it('an amount held: two decimals, within half of the last one, and never 0 for a real amount', () => {
    for (const n of AMOUNTS) {
      for (const signed of n === 0 ? [0] : [n, -n]) {
        const text = fmtDVPNExact(signed);
        if (Math.abs(signed) > 0 && Math.abs(signed) < 0.005) {
          expect(tiny(text), `${signed} reads ${text}`).toBe(true);
          expect(readBack(after(text), code), `${signed}`).toBe(signed < 0 ? -0.01 : 0.01);
          continue;
        }
        const shown = readBack(text, code);
        expect(Math.abs(shown - signed), `${signed}`).toBeLessThanOrEqual(step(signed) / 2 + 1e-9);
        expect(decimalsOf(text.replace(/[KMBT]$/, '')), `${text} has two decimals`).toBe(2);
      }
    }
  });
  it('an amount to spend: never more than there is, at most one cent less, a real one never 0', () => {
    for (const n of AMOUNTS) {
      const text = fmtSpendable(n);
      if (n > 0 && n < 0.01) { expect(tiny(text), `${n} reads ${text}`).toBe(true); continue; }
      const shown = readBack(text, code);
      expect(shown, `${n}`).toBeLessThanOrEqual(n);
      expect(n - shown, `${n}`).toBeLessThan(step(n) + 1e-9);
    }
  });
  it('SOL with two decimals, a tiny fee as < 0.01, never an exponent', () => {
    for (const n of [0, 1e-9, 5e-6, 0.002039280, 0.06, 1.000000001, 1234.5]) {
      const text = fmtSol(n);
      if (n > 0 && n < 0.005) { expect(tiny(text), `${n} reads ${text}`).toBe(true); continue; }
      expect(Math.abs(readBack(text, code) - n), `${n}`).toBeLessThanOrEqual(step(n) / 2 + 1e-9);
    }
  });
  it('bytes: three digits before the mark at most, up to PB', () => {
    const size: Record<string, number> = { B: 1, KB: 1e3, MB: 1e6, GB: 1e9, TB: 1e12, PB: 1e15 };
    for (let power = 0; power <= 15; power++) {
      for (const lead of [1, 1.04, 1.06, 9.94, 9.99, 9.9994, 9.9996]) {
        const bytes = Math.round(lead * 10 ** power);
        const [, text, unit] = /^(.*)\s(B|KB|MB|GB|TB|PB)$/.exec(fmtBytes(bytes)) ?? [];
        expect(unit, fmtBytes(bytes)).toBeDefined();
        const shown = readBack(text!, code);
        expect(shown, `${bytes}`).toBeLessThan(1000);
        expect(Math.abs(shown * size[unit!]! - bytes), `${bytes} reads ${text} ${unit}`).toBeLessThanOrEqual(unit === 'B' ? 0.5 : 0.005 * size[unit!]! * 1.0001);
      }
    }
    expect(fmtBytes(0)).toBe(fmtBytes(-5));
    expect(fmtBytes(NaN)).toBe(fmtBytes(0));
  });
  it('shares', () => {
    expect(digitsOf(fmtShare(0, 10))).toBe('0');
    expect(fmtShare(1, 1000)).toContain('<');
    expect(digitsOf(fmtShare(1, 4))).toBe('25');
    expect(fmtShare(999.9, 1000)).toContain('>');
    expect(digitsOf(fmtShare(7, 7))).toBe('100');
    expect(digitsOf(fmtShare(0, 0))).toBe('0');
  });
  it('the unit of a usage column holds for the largest and the smallest amount', () => {
    for (const largest of [5, 99_999, 1e5, 99_999_999, 1e8, 999_999_999_999, 1e13, 2.705e15]) {
      const unit = unitFor('data', largest);
      expect(Math.abs(readBack(inUnit(largest, unit), code) * unit.size - largest), `${largest}`).toBeLessThanOrEqual((unit.size / 10 ** unit.digits) * 0.5001);
      expect(inUnit(0, unit)).toBe('0');
    }
    expect(unitFor('data', 2.705e15).name).toBe('PB');
    expect(inUnit(1, unitFor('data', 1e9))).toContain('<');
    expect(withUnit(7200, unitFor('time', 7200))).toMatch(/^2/);
  });
  it('lengths and ages', () => {
    expect(duration(0)).toMatch(/0/);
    expect(duration(59.6)).toMatch(/1/);
    expect(duration(3 * 3600 + 5 * 60 + 59)).toMatch(/3.*05/);
    expect(timeUnit(0, 'second')).toMatch(/0/);
    const ago = (ms: number) => relativeTime(new Date(Date.now() - ms).toISOString());
    expect(ago(0)).toBe(ago(59_000));
    expect(ago(-60_000), 'a clock that runs ahead').toBe(ago(0));
    expect(digitsOf(ago(59.5 * 60_000))).toMatch(/59/);
    expect(digitsOf(ago(23.9 * 3_600_000))).toMatch(/23/);
    expect(digitsOf(ago(24 * 3_600_000))).toMatch(/1/);
  });
  it('counts and plain decimals', () => {
    expect(readBack(fmtAmount(1234.5, 1), code)).toBe(1234.5);
    expect(readBack(fixed(0.05, 1), code)).toBeGreaterThanOrEqual(0);
    // The plus stays behind the figure, also right to left.
    expect(usersText(0, 3)).toBe(document.documentElement.dir === 'rtl' ? '\u200e1+\u200e' : '1+');
    expect(readBack(usersText(1500, 0), code)).toBe(1500);
  });
});

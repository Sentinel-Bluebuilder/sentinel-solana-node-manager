import os from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/main/services/logger', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
const { freeMemoryBytes } = await import('../../src/main/services/free-memory');

const GB = 1024 ** 3;
const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
const on = (name: string, info?: () => unknown): void => {
  Object.defineProperty(process, 'platform', { value: name, configurable: true });
  (process as unknown as { getSystemMemoryInfo?: unknown }).getSystemMemoryInfo = info;
  vi.spyOn(os, 'totalmem').mockReturnValue(16 * GB);
  vi.spyOn(os, 'freemem').mockReturnValue(1 * GB);
};
const kb = (gb: number): number => (gb * GB) / 1024;

afterEach(() => {
  Object.defineProperty(process, 'platform', platform);
  delete (process as unknown as { getSystemMemoryInfo?: unknown }).getSystemMemoryInfo;
  vi.restoreAllMocks();
});

describe('freeMemoryBytes', () => {
  it('counts the file cache of a Mac as free', () => {
    on('darwin', () => ({ total: kb(16), free: kb(1), fileBacked: kb(5), purgeable: kb(0.5) }));
    expect(freeMemoryBytes() / GB).toBeCloseTo(6.5, 6);
  });
  it('takes what Node reports on Windows and Linux', () => {
    for (const name of ['win32', 'linux']) {
      on(name, () => ({ total: kb(16), free: kb(3), fileBacked: kb(9), purgeable: kb(9) }));
      expect(freeMemoryBytes()).toBe(1 * GB);
    }
  });
  it('never says more than there is, and falls back when the details are missing', () => {
    on('darwin', () => ({ total: kb(16), free: kb(12), fileBacked: kb(12), purgeable: 0 }));
    expect(freeMemoryBytes()).toBe(16 * GB);
    on('darwin', () => { throw new Error('no'); });
    expect(freeMemoryBytes()).toBe(1 * GB);
    on('darwin', () => ({ total: kb(16), free: kb(2) }));
    expect(freeMemoryBytes()).toBe(2 * GB);
  });
});

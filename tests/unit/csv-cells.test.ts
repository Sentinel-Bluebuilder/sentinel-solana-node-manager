import os from 'node:os';
import { describe, expect, it, vi } from 'vitest';

// ─── CSV exports: text from the chain (monikers) must never open as a formula in a spreadsheet ───

vi.mock('electron', () => ({
  app: { getPath: () => os.tmpdir(), on: () => undefined, getVersion: () => '0.0.0', isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
  safeStorage: { isEncryptionAvailable: () => false },
}));
vi.mock('../../src/main/services/logger', () => ({ log: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() } }));

const { cell } = await import('../../src/main/services/earnings');
const { reportCsv } = await import('../../src/main/services/usage');
const usageCell = (v: string | number) => reportCsv(['x'], [[v]]).split('\n')[1];

describe.each([['earnings', cell], ['usage', usageCell]] as const)('%s cells', (_name, write) => {
  it('neutralise a formula start, also after a leading TAB or CR', () => {
    expect(write('=HYPERLINK("http://x","y")')).toBe(`"'=HYPERLINK(""http://x"",""y"")"`);
    expect(write('@SUM(A1)')).toBe(`'@SUM(A1)`);
    expect(write('\t=1+1')).toBe(`'\t=1+1`);
    expect(write('\r=1+1')).toBe(`"'\r=1+1"`);
  });
  it('neutralise a formula hidden in a value that is not a string (a one-item list)', () => {
    expect(write(['=1+1'] as unknown as string)).toBe(`'=1+1`);
  });
  it('control: plain text and numbers pass unchanged, negative numbers stay numbers', () => {
    expect(write('alpha-node')).toBe('alpha-node');
    expect(write(-1.5)).toBe('-1.5');
  });
});

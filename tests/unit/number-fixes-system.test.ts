import os from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IPC, type LiveSystemStats } from '../../src/shared/types';

// Figures that were wrong on 2026-12-14: memory and disk of this computer, and a Refresh that failed without saying so.

const GB = 1024 ** 3;
const s = vi.hoisted(() => ({
  free: 0,
  memLayout: vi.fn(),
  chainError: undefined as Error | undefined,
  pushed: [] as Array<{ channel: string; payload: unknown }>,
  store: { wallet: { address: 'FS4xGCdswkAUsy3fXXkjo315HQqa2shMDTzGstQ7yw8S', balanceDVPN: 4, balanceSOL: 1 } as Record<string, unknown>, nodes: [], events: [] },
}));
vi.mock('electron', () => ({
  app: { getPath: () => '/tmp', isPackaged: true, getVersion: () => '0.0.0', getAppPath: () => '.' },
  safeStorage: { isEncryptionAvailable: () => true },
  BrowserWindow: { getAllWindows: () => [{ webContents: { send: (channel: string, payload: unknown) => void s.pushed.push({ channel, payload }) } }] },
}));
vi.mock('../../src/main/services/logger', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('../../src/main/services/store', () => ({ readStore: async () => s.store, writeStore: async () => undefined }));
vi.mock('../../src/main/services/free-memory', () => ({ freeMemoryBytes: () => s.free }));
vi.mock('systeminformation', () => ({ default: { memLayout: s.memLayout } }));
vi.mock('../../src/main/services/docker', async (original) => ({ ...(await original<object>()), dockerHealth: async () => ({ reachable: false }) }));
vi.mock('../../src/main/services/account-cache', async (original) => ({
  ...(await original<object>()),
  readAccounts: async () => {
    if (s.chainError) throw s.chainError;
    return [{ info: { lamports: 2_500_000_000 } }, { info: null }];
  },
}));
vi.mock('node:fs/promises', async (original) => {
  const real = await original<{ default: object }>();
  // 284 GB as Windows counts; 305 in units of 1e9.
  return { ...real, default: { ...real.default, statfs: async () => ({ bavail: 284 * 2 ** 18, bsize: 4096 }) } };
});

beforeEach(() => {
  vi.spyOn(os, 'totalmem').mockReturnValue(16 * GB);
  vi.spyOn(os, 'freemem').mockReturnValue(1 * GB);
  s.free = 6.5 * GB;
  s.memLayout.mockReset().mockResolvedValue([]);
  s.chainError = undefined;
  s.pushed = [];
  Object.assign(s.store.wallet, { balanceDVPN: 4, balanceSOL: 1 });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('memory and disk of this computer', () => {
  it('the System page counts what programs can still get, and the disk as Windows does', async () => {
    const { buildLocalSystemReport } = await import('../../src/main/services/system-report');
    const report = await buildLocalSystemReport();
    expect(report).toMatchObject({ memoryMb: 16 * 1024, freeMemoryMb: 6.5 * 1024 });
    expect(report.diskFreeGb).toBe(284);
    expect(s.memLayout).not.toHaveBeenCalled();
  });
  it('reads the explicit part-number brand when the firmware omits the manufacturer', async () => {
    const { buildLocalSystemReport } = await import('../../src/main/services/system-report');
    s.memLayout.mockResolvedValue([
      { size: 16 * GB, type: 'DDR5', manufacturer: 'Unknown', partNum: 'Timetec 48NUS1R8-16', serialNum: 'not-exported' },
      { size: 16 * GB, type: 'ddr5', manufacturer: '0x0000', partNum: 'TIMETEC 48NUS1R8-16' },
      { size: 0, type: 'Empty', manufacturer: '' },
    ]);
    expect((await buildLocalSystemReport(true)).memoryHardware).toEqual({ manufacturer: 'Timetec', type: 'DDR5' });
  });
  it('keeps the reported memory type when module manufacturers differ', async () => {
    const { buildLocalSystemReport } = await import('../../src/main/services/system-report');
    s.memLayout.mockResolvedValue([
      { size: 16 * GB, type: 'DDR4', manufacturer: 'Corsair' },
      { size: 16 * GB, type: 'DDR4', manufacturer: 'Samsung' },
    ]);
    expect((await buildLocalSystemReport(true)).memoryHardware).toEqual({ manufacturer: undefined, type: 'DDR4' });
  });
  it('still reports usable memory if firmware cannot be read', async () => {
    const { buildLocalSystemReport } = await import('../../src/main/services/system-report');
    s.memLayout.mockRejectedValue(new Error('unavailable'));
    expect(await buildLocalSystemReport(true)).toMatchObject({ memoryMb: 16 * 1024, freeMemoryMb: 6.5 * 1024 });
    expect((await buildLocalSystemReport(true)).memoryHardware).toBeUndefined();
  });
  it('the live figures count the same memory', async () => {
    const { startLiveStats, stopAllLiveStats } = await import('../../src/main/services/live-stats');
    vi.useFakeTimers();
    startLiveStats();
    vi.advanceTimersByTime(1000);
    stopAllLiveStats();
    const sample = s.pushed.find((p) => p.channel === IPC.SYSTEM_LIVE_STATS)?.payload as LiveSystemStats;
    expect(sample).toMatchObject({ freeMemoryMb: 6.5 * 1024, usedMemoryMb: 9.5 * 1024, totalMemoryMb: 16 * 1024 });
  });
});

describe('reading the wallet balance again', () => {
  it('fails for the person who asked, and keeps the last known amount for the background', async () => {
    const { refreshWalletBalance } = await import('../../src/main/services/wallet');
    s.chainError = new Error('no RPC answered');
    await expect(refreshWalletBalance({ strict: true })).rejects.toThrow('The balance could not be read: no RPC answered');
    expect(await refreshWalletBalance()).toMatchObject({ balanceDVPN: 4, balanceSOL: 1 });
  });
  it('wallet.refreshBalance is such a person: it gives the new amount or fails', async () => {
    const { MAIN_COMMANDS } = await import('../../src/main/services/cli-registry');
    const refresh = async (): Promise<unknown> => MAIN_COMMANDS.find((c) => c.name === 'wallet.refreshBalance')!.exec({} as never);
    expect(await refresh()).toMatchObject({ balanceSOL: 2.5, balanceDVPN: 0 });
    s.chainError = new Error('no RPC answered');
    await expect(refresh()).rejects.toThrow('could not be read');
  });
});

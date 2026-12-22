import { afterEach, describe, expect, it, vi } from 'vitest';
import { formatLogArgs, installRendererLog } from '../../src/renderer/src/lib/renderer-log';

// ─── console.error / console.warn of the window are copied to main's app.log ───

let remove: (() => void) | undefined;
afterEach(() => {
  remove?.();
  remove = undefined;
  vi.unstubAllGlobals();
});

describe('renderer log', () => {
  it('copies errors and warnings to main, and still prints them here', () => {
    const log = vi.fn(async () => true);
    vi.stubGlobal('api', { system: { log } });
    const printed = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    remove = installRendererLog();
    console.error('[unhandledrejection]', new Error('chain read failed'));
    console.warn('[qr] code could not be drawn', 'bad text');
    expect(printed).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith('error', expect.stringContaining('Error: chain read failed'));
    expect(log).toHaveBeenCalledWith('warn', '[qr] code could not be drawn bad text');
    printed.mockRestore();
  });

  it('does not loop when main refuses: the failure is printed, not sent again', async () => {
    const log = vi.fn(async () => {
      throw new Error('ipc gone');
    });
    vi.stubGlobal('api', { system: { log } });
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    remove = installRendererLog();
    console.error('first');
    await new Promise((r) => setTimeout(r, 10));
    expect(log).toHaveBeenCalledTimes(1);
    expect(warned).toHaveBeenCalledWith('[log] window line not written to app.log', expect.any(Error));
    vi.restoreAllMocks();
  });

  it('formats values it cannot serialise and caps the length', () => {
    const loop: Record<string, unknown> = {};
    loop.self = loop;
    expect(formatLogArgs([loop])).toMatch(/not shown/);
    expect(formatLogArgs(['y'.repeat(5_000)]).length).toBeLessThanOrEqual(1_001);
  });
});

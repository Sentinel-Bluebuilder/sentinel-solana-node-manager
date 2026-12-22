import { describe, expect, it, vi } from 'vitest';
import { profileWriteMessage, profileWriteProblem, startFailureMessage } from '../../src/main/profile-check';

// ─── Data folder write check (chaos readOnlyProfile, run 50955600810: the app left silently) ───

const failing = (code: string) => {
  const err = Object.assign(new Error(`${code}: denied`), { code });
  return { mkdirSync: vi.fn(), writeFileSync: vi.fn(() => { throw err; }), rmSync: vi.fn() };
};
const DIR = '/home/u/.config/Sentinel Node Manager';

describe('profileWriteProblem', () => {
  it('passes a folder it can write, and removes its probe', () => {
    const fsx = { mkdirSync: vi.fn(), writeFileSync: vi.fn(), rmSync: vi.fn() };
    expect(profileWriteProblem(DIR, 'linux', fsx as never)).toBeNull();
    expect(fsx.rmSync).toHaveBeenCalledOnce();
  });

  it.each(['EACCES', 'EROFS'])('names the folder and the next step on %s', (code) => {
    const m = profileWriteProblem(DIR, 'linux', failing(code) as never);
    expect(m).toBe(profileWriteMessage(DIR));
    expect(m).toContain(DIR);
    expect(m).toMatch(/write access/);
    expect(m).toMatch(/open the app again/);
    expect(m).not.toMatch(/EACCES|EROFS|…/);
  });

  it('reads EPERM as closed on Linux and macOS, not on Windows (a scanner holds new files there)', () => {
    expect(profileWriteProblem(DIR, 'linux', failing('EPERM') as never)).not.toBeNull();
    expect(profileWriteProblem(DIR, 'darwin', failing('EPERM') as never)).not.toBeNull();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(profileWriteProblem(DIR, 'win32', failing('EPERM') as never)).toBeNull();
    warn.mockRestore();
  });

  it('lets other failures start the app as before (a full disk is told by the save that hits it)', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(profileWriteProblem(DIR, 'linux', failing('ENOSPC') as never)).toBeNull();
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });
});

// ─── P4: start-up that fails after the check opens a dialog, never a process with no window ───
describe('startFailureMessage', () => {
  const LOGS = '/home/u/.config/Sentinel Node Manager/logs';
  const coded = (code: string) => Object.assign(new Error(`${code}: raw words`), { code });
  it('a full disk names the folder and says to free space', () => {
    const msg = startFailureMessage(coded('ENOSPC'), DIR, LOGS);
    expect(msg).toContain(DIR);
    expect(msg).toMatch(/full.*Free some space/);
    expect(msg).not.toMatch(/raw words|ENOSPC/);
  });
  it('a refused write gives the data-folder message', () => {
    expect(startFailureMessage(coded('EACCES'), DIR, LOGS)).toBe(profileWriteMessage(DIR));
    expect(startFailureMessage(coded('EPERM'), DIR, LOGS)).toBe(profileWriteMessage(DIR));
  });
  it('anything else points at the log, without the error text', () => {
    const msg = startFailureMessage(new Error('SQLITE_CORRUPT: database disk image is malformed'), DIR, LOGS);
    expect(msg).toContain(LOGS);
    expect(msg).not.toMatch(/SQLITE|malformed/);
    expect(startFailureMessage(null, DIR, LOGS)).toContain(LOGS);
  });
});

import { describe, expect, it, vi } from 'vitest';
import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Words from a library or a shell reached the screen as they were (round 3, R1–R3).

vi.mock('electron', () => ({ app: { getPath: () => '/tmp/snm-plain' } }));
vi.mock('../../src/main/services/logger', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const { sshConnectError } = await import('../../src/main/services/validate');
const { classifySshFailure } = await import('../../src/main/services/ssh-failure');
const { writeWholeFile } = await import('../../src/main/services/atomic-file');

describe('plain messages', () => {
  it('a refused login names the server and what to check, and still counts as a wrong login', () => {
    const e = sshConnectError('203.0.113.9', 22, new Error('All configured authentication methods failed'));
    expect(e.message).toBe('203.0.113.9:22 did not accept this login. Check the username and the password or key, and try again.');
    expect(classifySshFailure(e.message)).toBe('wrong-login');
  });

  it('a full disk on this computer says so, and leaves no temporary file', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'snm-plain-'));
    const spy = vi.spyOn(fsp, 'writeFile').mockRejectedValueOnce(Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' }));
    await expect(writeWholeFile(path.join(dir, 'settings.json'), '{}')).rejects.toThrow(
      'This computer is out of disk space: settings.json could not be saved. Free some space and try again.',
    );
    spy.mockRestore();
    expect(await fsp.readdir(dir)).toEqual([]);
    await fsp.rm(dir, { recursive: true, force: true });
  });
});

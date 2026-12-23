import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', isPackaged: false }, safeStorage: { isEncryptionAvailable: () => false } }));

// ─── A failed test session reads as one sentence ───
// A10 (CI chaos23 51101593371): with the node container killed 10 s into a test session, the error shown and
// saved as an event was dvpnd's own text: "client run failed (session-start). Session start said: error: calling
// daemon: rpc error: code = FailedPrecondition desc = failed precondition: …" and the client's log after a newline.

const source = readFileSync(path.join(__dirname, '../../src/main/services/node-test.ts'), 'utf8');

describe('test session failure text', () => {
  it('no error is built from the client output', () => {
    const thrown = [...source.matchAll(/throw new Error\(([^;]*)\);/g)].map((m) => m[1]);
    const raw = thrown.filter((t) => /Session start said|LOG_BEGIN|out\.slice|\$\{start/.test(t));
    expect(raw).toEqual([]);
  });

  it('each client phase gets a plain sentence with a next step', async () => {
    const { testClientFailureMessage } = await import('../../src/main/services/node-test');
    for (const phase of ['session-start', 'daemon-not-ready', 'clock', 'init', 'exit 1', 'something-new']) {
      const msg = testClientFailureMessage(phase);
      expect(msg).not.toMatch(/\n|rpc error|exit status|daemon:|desc =|…/);
      expect(msg).toMatch(/again/);
      expect(msg.length).toBeLessThan(320);
    }
  });

  it('a wrong clock is named, not read as memory or Docker (A16, CI chaos39 51359833393)', async () => {
    const { testClientFailureMessage } = await import('../../src/main/services/node-test');
    expect(testClientFailureMessage('clock')).toMatch(/clock/);
    expect(testClientFailureMessage('clock')).not.toMatch(/memory|Docker/);
    expect(source).toMatch(/away from chain time[^\n]*FAIL clock/);
  });
});

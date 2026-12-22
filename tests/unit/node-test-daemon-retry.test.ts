import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => '.', getVersion: () => '0', isPackaged: false, on: () => undefined },
  safeStorage: { isEncryptionAvailable: () => false },
  BrowserWindow: { getAllWindows: () => [] },
}));

import { CLIENT_SCRIPT } from '../../src/main/services/node-test';

const FROM = 'start_daemon() {';
const TO = 'echo "STEP session-start"';

// The client runs in a Linux container, so its start is run here with a fake daemon and a fast clock.
describe.skipIf(process.platform === 'win32')('paid-test client: start of the daemon', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'snm-daemon-')); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  /** `body` is the fake daemon; $N is the number of this start (1, 2, …). */
  function run(body: string): { out: string; code: number | null; starts: number } {
    const block = CLIENT_SCRIPT.slice(CLIENT_SCRIPT.indexOf(FROM), CLIENT_SCRIPT.indexOf(TO));
    const fake = join(dir, 'fake.sh');
    writeFileSync(fake, `#!/bin/sh\necho x >> ${dir}/starts\nN=$(wc -l < ${dir}/starts)\n${body}\nexec tail -f /dev/null\n`);
    chmodSync(fake, 0o755);
    writeFileSync(join(dir, 'starts'), '');
    writeFileSync(join(dir, 'init.log'), '');
    const script = `set -u\nsleep() { command sleep 0.02; }\nLAYOUT=cb33; RPC=r; WS=w; H=${dir}; D=${fake}\n${block}\necho STARTED\nkill -TERM $DP\n`;
    const r = spawnSync('/bin/sh', ['-c', script], { encoding: 'utf8', timeout: 30_000 });
    return { out: r.stdout + r.stderr, code: r.status, starts: readFileSync(join(dir, 'starts'), 'utf8').split('x').length - 1 };
  }
  const READY = `echo '{"message":"ready"}'`;
  const NO_BLOCK = `echo '{"level":"warn","message":"clock_skew","error":"RPCError Code -32004"}'`;

  it('starts again when the RPC did not have the newest block, and then goes on', () => {
    const r = run(`if [ $N -eq 1 ]; then ${NO_BLOCK}; else ${READY}; fi`);
    expect(r.out).toContain('RETRY daemon');
    expect(r.out).toContain('STARTED');
    expect(r.starts).toBe(2);
  });

  it('does not start again when the daemon got ready in spite of the warning', () => {
    const r = run(`${NO_BLOCK}; ${READY}`);
    expect(r.out).toContain('STARTED');
    expect(r.starts).toBe(1);
  });

  it('gives up after two more tries, and fails as before', () => {
    const r = run(NO_BLOCK);
    expect(r.out).toContain('FAIL daemon-not-ready');
    expect(r.code).toBe(11);
    expect(r.starts).toBe(3);
  });

  it('does not start again for another error', () => {
    const r = run(`echo '{"level":"error","message":"bad config"}'`);
    expect(r.out).toContain('FAIL daemon-not-ready');
    expect(r.starts).toBe(1);
  });
});

// ─── Live: the port check's temporary firewall rules go away after the SSH session ends (worker A 2026-12-16) ───
// Runs only with SNM_LIVE_SSH_HOST / SNM_LIVE_SSH_USER / SNM_LIVE_SSH_KEY: a Linux server with systemd, iptables and
// passwordless sudo, where logind ends a login's processes when it logs out (KillUserProcesses=yes). The
// live-checks workflow sets that up on a GitHub runner. Skipped everywhere else. Never run it on the laptop.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'snm-live-reach-'));
vi.mock('electron', () => ({ app: { getPath: () => dir, isPackaged: false, getAppPath: () => dir } }));
vi.mock('../../src/main/services/logger', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const host = process.env.SNM_LIVE_SSH_HOST;
const user = process.env.SNM_LIVE_SSH_USER;
const keyFile = process.env.SNM_LIVE_SSH_KEY;
const live = !!(host && user && keyFile);

/** Ports nothing on a fresh runner uses. */
const PORTS = [47201, 47202];
/** RULES_LIVE_S in server-reach.ts, plus room for the timer to run. */
const WAIT_MS = 105_000;

describe.skipIf(!live)('the port check on a real server', () => {
  it('opens its rules, and a timer that outlives the login removes them', async () => {
    const { openScript } = await import('../../src/main/services/server-reach');
    const { runAsRoot, withSSH } = await import('../../src/main/services/ssh');
    const creds = { host: host!, port: Number(process.env.SNM_LIVE_SSH_PORT ?? 22), username: user!, privateKey: fs.readFileSync(keyFile!, 'utf8') };
    const tag = `nmcheck-${crypto.randomBytes(4).toString('hex')}`;
    const rulesNow = (): Promise<string> => withSSH(creds, (c) => runAsRoot(c, `iptables -w 5 -S INPUT | grep -F ${tag} || true`, 30_000));

    // The login that opens the rules ends right after: withSSH closes it, and logind ends its processes.
    const opened = await withSSH(creds, (c) => runAsRoot(c, openScript(tag, PORTS), 40_000));
    expect(opened).toMatch(/^COUNTS yes$/m);

    // Another login sees the rules, and the timer that will remove them.
    const during = await rulesNow();
    for (const p of PORTS) for (const proto of ['tcp', 'udp']) expect(during).toMatch(new RegExp(`-p ${proto} .*--dport ${p} .*-j ACCEPT`));
    expect(during.trim().split('\n')).toHaveLength(PORTS.length * 2);
    const timer = await withSSH(creds, (c) => runAsRoot(c, `systemctl list-timers --all --no-legend ${tag}-close.timer || true`, 30_000));
    expect(timer).toContain(`${tag}-close.timer`);

    await new Promise((r) => setTimeout(r, WAIT_MS));
    expect((await rulesNow()).trim()).toBe('');
  }, 240_000);
});

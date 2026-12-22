// ─── Live: a node container made over SSH keeps /proc/sys read-only except net (audit 2026-12-16) ───
// Runs only with SNM_LIVE_SSH_HOST / SNM_LIVE_SSH_USER / SNM_LIVE_SSH_KEY (a Linux server with Docker) and
// SNM_LIVE_IMAGE: an image whose entrypoint is a probe that writes its findings to /root/.dvpnd/probe.txt
// (see docs/KEY-SECURITY.md). Skipped everywhere else. Run it on a cloud machine, never on the laptop.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'snm-live-'));
vi.mock('electron', () => ({ app: { getPath: () => dir, isPackaged: false, getAppPath: () => dir } }));
vi.mock('../../src/main/services/logger', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('../../src/main/services/cli-probe', () => ({ cliLayoutOf: async () => 'current' }));

const host = process.env.SNM_LIVE_SSH_HOST;
const user = process.env.SNM_LIVE_SSH_USER;
const keyFile = process.env.SNM_LIVE_SSH_KEY;
const image = process.env.SNM_LIVE_IMAGE;
const live = !!(host && user && keyFile && image);

const NODE_ID = 'c0ffee00-1111-4222-8333-444455556666';

/** Shell that prints LABEL_RO when the mount covering PATH is read-only (same as .github/live/probe/ro-of.sh). */
function roOf(label: string, path: string): string {
  return `awk -v l=${label} -v p=${path} '{ m = $5; if ((m == "/" || p == m || index(p, m "/") == 1) && length(m) >= b) ` +
    `{ b = length(m); r = ($6 ~ /(^|,)ro(,|$)/) } } END { print l (r ? "_RO" : "_WRITABLE") }' /proc/self/mountinfo`;
}

describe.skipIf(!live)('a node container on a real server', () => {
  it('is made through the API with the network settings writable and nothing else', async () => {
    const { openRuntime } = await import('../../src/main/services/node-runtime');
    const creds = { host: host!, port: 22, username: user!, privateKey: fs.readFileSync(keyFile!, 'utf8') };
    const node = { id: NODE_ID, target: 'remote' as const, host: host!, runtimeId: undefined, imageTag: image! };
    const rt = await openRuntime(node, creds);
    try {
      // The one-shot path (the test client): /proc/sys/net writable, kernel read-only.
      const once = await rt.runOnce(['/bin/sh', '-c'], [
        'echo 1 > /proc/sys/net/ipv4/ip_forward && echo NET_OK; ' +
          // Read-only is read from the mount table, never tested by writing (writing 'b' to sysrq-trigger would
          // reboot a machine whose /proc were open) and never with `test -w`, which busybox answers yes for root.
          // The mount that covers the path decides: the node makes /proc/sys/kernel read-only, not /proc/sys.
          `${roOf('KERNEL', '/proc/sys/kernel/core_pattern')}; ${roOf('SYSRQ', '/proc/sysrq-trigger')}`,
      ], { extra: { unmaskSysPaths: true, capAdd: ['NET_ADMIN', 'NET_RAW'], tun: true, env: ['SNM_SECRET=not-in-argv'] } });
      expect(once.output).toContain('NET_OK');
      expect(once.output).toContain('KERNEL_RO');
      expect(once.output).toContain('SYSRQ_RO');

      // The node itself: created, renamed and started in place.
      const name = await rt.startContainer([47101, 47102]);
      await new Promise((r) => setTimeout(r, 4000));
      const probe = await (rt as unknown as { sh: (c: string, t?: number) => Promise<{ output: string }> }).sh(
        `sudo -n cat ${rt.homeOnHost}/probe.txt; sudo -n docker inspect -f '{{json .HostConfig.ReadonlyPaths}} {{json .HostConfig.SecurityOpt}} {{.State.Running}}' ${name}`,
        30_000,
      );
      expect(probe.output).toContain('NET_OK');
      expect(probe.output).toContain('KERNEL_RO');
      expect(probe.output).toContain('FORWARD=1');
      expect(probe.output).toContain('/proc/sys/kernel');
      expect(probe.output).not.toMatch(/systempaths/);
      expect(probe.output).toMatch(/true\s*$/);
      await rt.removeContainer();
    } finally {
      await rt.close();
    }
  }, 600_000);
});

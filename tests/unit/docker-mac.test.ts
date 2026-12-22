import { describe, expect, it, vi } from 'vitest';

vi.mock('../../src/main/services/settings', () => ({ getSettings: async () => ({ dockerSocket: '' }) }));
vi.mock('../../src/main/services/logger', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() } }));
vi.mock('electron', () => ({ app: { getPath: () => '/tmp/snm-test' } }));

import { NODE_MSS, nodeEntrypoint, sharedHomeSecurityOpt } from '../../src/main/services/docker';

describe('a node container on Docker Desktop for Mac', () => {
  it('recomputes checksums before the daemon starts, and the daemon still gets its own arguments', () => {
    const e = nodeEntrypoint(['sentinel-dvpnd'], 'darwin');
    expect(e?.slice(0, 2)).toEqual(['/bin/sh', '-c']);
    expect(e?.[2]).toMatch(/^tc qdisc add dev eth0 clsact && tc filter add dev eth0 ingress .*action csum ip4h tcp udp/);
    // A kernel without a rule must not stop the node: each rule ends in its own message.
    // A kernel without the rule must not stop the node.
    expect(e?.[2]).toMatch(/\|\| echo .*; exec "\$0" "\$@"$/);
    expect(e?.slice(3)).toEqual(['sentinel-dvpnd']);
  });

  it('on every system, caps TCP through the node so OpenVPN fits the relay, without the Mac checksum rule elsewhere', () => {
    for (const os of ['linux', 'win32', 'darwin'] as const) {
      const e = nodeEntrypoint(['sentinel-dvpnd'], os);
      expect(e?.[2]).toMatch(/nft add rule ip nmmss forward tcp flags syn tcp option maxseg size set 1160 \|\| echo [^;]*;/);
      expect(e?.[2]).toMatch(/; exec "\$0" "\$@"$/);
      expect(e?.slice(3)).toEqual(['sentinel-dvpnd']);
      expect(/csum/.test(e?.[2] ?? '')).toBe(os === 'darwin');
    }
    // 1160 + 40 bytes of TCP/IP + about 70 of OpenVPN and UDP must stay under the relay tunnel's 1340.
    expect(NODE_MSS + 40 + 70).toBeLessThanOrEqual(1340);
  });

  it('leaves an image without an entrypoint alone', () => {
    expect(nodeEntrypoint([], 'linux')).toBeUndefined();
  });

  it('allows the socket mode change on a shared folder only there', () => {
    expect(sharedHomeSecurityOpt('darwin')[0]).toMatch(/^seccomp=\{/);
    expect(sharedHomeSecurityOpt('linux')).toEqual([]);
  });
});

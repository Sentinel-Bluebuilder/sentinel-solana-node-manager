// P1-1: a failed root step on the server (relay, ports, network read) never shows a tool's own words.
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../src/main/services/logger', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { serverStepMessage } from '../../src/main/services/ssh';
import { STILL_UPDATING } from '../../src/main/services/relay-scripts';

const RAW = [
  'E: Unable to locate package wireguard-tools',
  'Error: Could not create table: Operation not supported',
  'iptables v1.8.10 (nf_tables): RULE_APPEND failed (No such file or directory): rule in chain INPUT',
  'no default route',
  'sh: 1: nft: not found',
];

describe('serverStepMessage (P1-1)', () => {
  it.each(RAW)('says a failed step plainly, not "%s"', (line) => {
    const msg = serverStepMessage(`some output\n${line}\n`, 1);
    expect(msg).not.toContain(line);
    expect(msg).toMatch(/server's own words are in the app's log/);
    expect(msg).toMatch(/exit code 1/);
  });

  it("keeps the app's own sentence from its script", () => {
    expect(serverStepMessage(`\n${STILL_UPDATING.message}\n`, 1)).toBe(`The server refused a step: ${STILL_UPDATING.message}`);
  });

  it('names a full disk, a read-only disk and DNS', () => {
    expect(serverStepMessage("E: You don't have enough free space in /var/cache/apt/archives/.", 100)).toMatch(/out of disk space/);
    expect(serverStepMessage('mkdir: cannot create directory: Read-only file system', 1)).toMatch(/read-only/);
    expect(serverStepMessage('Temporary failure resolving deb.debian.org', 100)).toMatch(/DNS/);
  });
});

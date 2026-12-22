import { beforeEach, describe, expect, it, vi } from 'vitest';
import { portsText, reachMessage, type ServerReach } from '../../src/shared/network';

const state = vi.hoisted(() => ({
  counts: {} as Record<string, number>, opened: 'COUNTS yes\n', noPorts: 100,
  tcp: {} as Record<number, string>, udpArrives: (_p: number): boolean => true,
  outside: 'closed', udpOut: 'same' as string | undefined, asked: 0,
}));
vi.mock('../../src/main/services/logger', () => ({ log: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() } }));
vi.mock('../../src/main/services/host-liveness', () => ({ tcpProbe: vi.fn(async (_h: string, p: number) => ({ state: state.tcp[p] ?? 'refused', ms: 1 })) }));
vi.mock('../../src/main/services/network-check', () => ({ outgoingUdp: vi.fn(async () => state.udpOut) }));
vi.mock('../../src/main/services/outside-check', () => ({
  checkFromOutside: vi.fn(async () => { state.asked += 1; return { state: state.outside, tried: ['x'], from: [] }; }),
  sendUdp: vi.fn(async (_h: string, ports: number[]) => {
    for (const p of ports) if (state.udpArrives(p)) { state.counts[`udp:${p}`] = (state.counts[`udp:${p}`] ?? 0) + 1; state.noPorts += 1; }
  }),
}));
vi.mock('../../src/main/services/ssh', () => ({
  withSSH: vi.fn(),
  runAsRoot: vi.fn(async (_c: unknown, script: string) => {
    if (script.includes('-I INPUT')) return state.opened;
    if (script.includes('NoPorts')) return `NOPORTS ${state.noPorts}\n`;
    return Object.entries(state.counts).map(([k, n]) => `  ${n}  720 ACCEPT  17  --  *  *  0.0.0.0/0  0.0.0.0/0  ${k.replace(':', ' dpt:')} /* nmcheck-x */`).join('\n');
  }),
}));

const { openScript, readCounts, reachForNewNode, serverReach } = await import('../../src/main/services/server-reach');
const PORTS = [41000, 41001, 41002];
const check = (opts = {}) => serverReach({} as never, '34.1.2.3', PORTS, { sshHost: '34.1.2.3', ...opts });

beforeEach(() => Object.assign(state, { counts: {}, opened: 'COUNTS yes\n', noPorts: 100, tcp: {}, udpArrives: () => true, outside: 'closed', udpOut: 'same', asked: 0 }));

describe('a server’s ports before the deploy', () => {
  it('passes when TCP is refused (nothing listens yet) and UDP is counted on the server', async () => {
    expect(await check()).toMatchObject({ ok: true, tcpBlocked: [], udpBlocked: [] });
    expect(state.asked).toBe(0);
  });

  it('names every port when the provider lets nothing in', async () => {
    state.tcp = { 41000: 'silent', 41001: 'silent', 41002: 'silent' };
    state.udpArrives = () => false;
    const r = await check();
    expect(r).toMatchObject({ ok: false, tcpBlocked: PORTS, udpBlocked: PORTS });
    expect(r.message).toBe('Allow TCP and UDP ports 41000-41002 in your server provider’s firewall, then test again.');
  });

  it('tells a UDP-only block apart', async () => {
    state.udpArrives = () => false;
    expect((await check()).message).toBe('TCP responded. Allow UDP ports 41000-41002 in your server provider’s firewall, then test again.');
  });

  it('sends UDP again before calling a port closed', async () => {
    let lost = 1;
    state.udpArrives = (p) => !(p === 41001 && lost-- > 0);
    expect((await check()).ok).toBe(true);
  });

  it('does not blame the server for the user’s own network', async () => {
    state.tcp = { 41000: 'silent', 41001: 'silent', 41002: 'silent' };
    state.udpArrives = () => false;
    state.outside = 'open';
    const r = await check();
    expect(r.ok).toBe(true);
    expect(r.unproven).toContain('This computer could not verify every port.');
    expect((await check({ askOutside: false })).ok).toBe(false);
  });

  it('counts a connection that arrived although its answer got lost', async () => {
    state.tcp = { 41000: 'silent' };
    state.counts = { 'tcp:41000': 2 };
    expect((await check()).ok).toBe(true);
  });

  it('says TCP only when no UDP leaves this network', async () => {
    state.udpArrives = () => false;
    state.udpOut = 'blocked';
    expect(await check()).toMatchObject({ ok: true, unproven: 'This network blocks outgoing UDP. Only TCP could be tested.' });
  });

  it('works without iptables, by the kernel’s count', async () => {
    state.opened = '\n';
    state.udpArrives = (p) => p !== 41002;
    expect(await check()).toMatchObject({ ok: false, udpBlocked: [41002] });
  });

  it('names ports in use, and an address that is not the server’s', async () => {
    state.opened = 'USED 41001\nCOUNTS yes\n';
    expect((await check()).message).toMatch(/^Port 41001 is already used/);
    const all: ServerReach = { ok: false, address: '5.6.7.8', ports: PORTS, tcpBlocked: PORTS, udpBlocked: PORTS, busy: [] };
    expect(reachMessage(all, '34.1.2.3')).toContain('The port test could not reach 5.6.7.8.');
  });

  it('blocks nothing when the check itself fails, and refuses a private address without one', async () => {
    const ssh = await import('../../src/main/services/ssh');
    vi.mocked(ssh.runAsRoot).mockRejectedValueOnce(new Error('gone'));
    expect(await check()).toMatchObject({ ok: true, unproven: expect.any(String) });
    expect(await reachForNewNode({ host: '1.2.3.4', port: 22, username: 'root' }, { address: '10.0.0.5', first: 41000, count: 5 })).toMatchObject({ ok: false, message: expect.stringMatching(/not a public address/) });
  });

  it('cleans up by itself and reads both ways iptables prints', () => {
    const s = openScript('nmcheck-ab', PORTS);
    expect(s).toContain('CLOSE="iptables -w 5 -S INPUT | grep -F nmcheck-ab | sed \'s/^-A/-D/\' | while read -r rule; do iptables -w 5 \\$rule; done"');
    expect(s).toContain('--add-port=41000-41002/$proto --timeout=90');
    expect(s).toContain('( sleep 90; sh -c "$CLOSE" )');
    expect(readCounts('      3      180 ACCEPT     tcp  --  *  *  0.0.0.0/0  0.0.0.0/0  tcp dpt:41000 /* x */\n 1 60 ACCEPT 17 -- * * 0.0.0.0/0 0.0.0.0/0 udp dpt:41000')).toEqual(new Map([['tcp:41000', 3], ['udp:41000', 1]]));
    expect(portsText([5, 1, 2, 3])).toBe('1-3, 5');
  });
});

describe('the temporary port rules are taken away also when the SSH session is ended (worker A sweep 2026-12-16)', () => {
  it('closes them with a systemd timer, and only without systemd with a background shell', () => {
    const s = openScript('nmcheck-ab12cd34', PORTS);
    const timer = s.indexOf('systemd-run --quiet --collect --on-active=90 --unit=nmcheck-ab12cd34-close sh -c "$CLOSE"');
    const fallback = s.indexOf('( sleep 90; sh -c "$CLOSE" )');
    expect(timer).toBeGreaterThan(0);
    expect(s).toContain('if ! { command -v systemd-run >/dev/null && [ -d /run/systemd/system ] && systemd-run');
    expect(fallback).toBeGreaterThan(timer);
    // Set before the first rule goes in: a script cut off after it leaves nothing open.
    expect(timer).toBeLessThan(s.indexOf('iptables -w 5 -I INPUT'));
  });
});

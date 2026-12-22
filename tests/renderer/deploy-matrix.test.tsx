import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { DeployLocal } from '../../src/renderer/src/screens/DeployLocal';
import { DeploySsh } from '../../src/renderer/src/screens/DeploySsh';
import { validateSSHCredentials } from '../../src/main/services/validate';
import { useApp } from '../../src/renderer/src/store/app';
import { useNetwork } from '../../src/renderer/src/store/network';
import type { DeployedNode, VpnServiceType, WalletState } from '../../src/shared/types';

// Rows D1, D3, D4, D5 and D7 of memory/TEST-MATRIX.md: what the two deploy screens send, and when they refuse.

const ALL: Array<[VpnServiceType, string]> = [['wireguard', 'WireGuard'], ['amneziawg', 'AmneziaWG'], ['v2ray', 'V2Ray'], ['xray', 'Xray'], ['openvpn', 'OpenVPN'], ['hysteria2', 'Hysteria2']];
const good = { osCompatible: true, memoryOk: true, dockerReachable: true, osLabel: 'Windows 11', memoryMb: 16384, cpuModel: 'cpu', cpuCores: 8 };
const start = vi.fn();
const report = vi.fn();
const sshTest = vi.fn();
const navigate = vi.fn();
const pushToast = vi.fn();
const dockerStart = vi.fn();
const real = useApp.getState();

beforeEach(() => {
  window.localStorage.clear();
  for (const f of [start, report, sshTest, navigate, pushToast, dockerStart]) f.mockReset();
  start.mockResolvedValue({ jobId: 'job' });
  report.mockResolvedValue(good);
  // Like the main process: the login is checked first.
  sshTest.mockImplementation(async (c: unknown) => { validateSSHCredentials(c); return { ok: true, latencyMs: 5, osInfo: 'Linux', message: 'ok' }; });
  Object.assign(HTMLElement.prototype, { showPopover: () => undefined, hidePopover: () => undefined });
  (globalThis as unknown as { window: { api: unknown } }).window.api = {
    system: { report }, docker: { overview: async () => ({ reachable: true, ncpu: 4, totalMemoryMb: 8192 }), start: dockerStart },
    deploy: { start, capabilities: async () => ({ multiProtocol: true }), onProgress: () => () => undefined }, ssh: { test: sshTest },
  };
  useApp.setState({ ...real, navigate, pushToast, nodes: [], settings: null, refreshSettings: async () => undefined, wallet: { address: 'w', balanceDVPN: 5, balanceSOL: 1, balanceReadAt: 1, hasMnemonic: true } as unknown as WalletState }, true);
});
afterEach(cleanup);

const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 5)); });
const go = () => screen.getByRole('button', { name: /Deploy (local )?node|Starting/ }) as HTMLButtonElement;
const set = (label: string | RegExp, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
async function open(where: 'local' | 'ssh') {
  render(where === 'local' ? <DeployLocal /> : <DeploySsh />);
  await settle();
  if (where === 'ssh') { set('Target host', '198.51.101.7'); set('SSH Password', 'secret'); }
}
/** The side panel shows one part at a time: open the one with the checks. */
function checks() {
  for (const b of screen.getAllByRole('button').filter((x) => x.hasAttribute('aria-pressed'))) {
    if (screen.queryByText('Deployment checks')) return;
    fireEvent.click(b);
  }
}
async function press() { fireEvent.click(go()); await settle(); }

describe('D1: all 63 protocol selections, with each one as the main protocol', () => {
  const sets = Array.from({ length: 63 }, (_, i) => ALL.filter((_x, bit) => ((i + 1) >> bit) & 1));
  it.each((['local', 'ssh'] as const).flatMap((where) => sets.map((chosen) => [where, chosen.map((c) => c[0]).join('+'), chosen] as const)))('%s: %s', async (where, _name, chosen) => {
    for (const [main] of chosen) {
      start.mockClear();
      await open(where);
      const box = (label: string) => screen.getByRole('checkbox', { name: new RegExp(`^${label}`) }) as HTMLInputElement;
      for (const [, label] of chosen) if (!box(label).checked) fireEvent.click(box(label));
      for (const [id, label] of ALL) if (!chosen.some((c) => c[0] === id) && box(label).checked) fireEvent.click(box(label));
      if (chosen.length > 1) fireEvent.change(screen.getByRole('combobox', { name: /Main protocol/ }), { target: { value: main } });
      await press();
      expect(start).toHaveBeenCalledTimes(1);
      const sent = start.mock.calls[0][0];
      expect(sent.serviceType).toBe(main);
      expect([...(sent.serviceTypes ?? [sent.serviceType])].sort()).toEqual(chosen.map((c) => c[0]).sort());
      if (sent.serviceTypes) expect(sent.serviceTypes[0]).toBe(main);
      cleanup();
    }
  }, 30_000);

  it.each(['local', 'ssh'] as const)('%s: the last protocol cannot be switched off', async (where) => {
    await open(where);
    expect((screen.getByRole('checkbox', { name: /^WireGuard/ }) as HTMLInputElement).disabled).toBe(true);
  });
  it.each((['local', 'ssh'] as const).flatMap((w) => [true, false].map((on) => [w, on] as const)))('%s: Handshake names %s', async (where, on) => {
    await open(where);
    if (on) fireEvent.click(screen.getByRole('switch'));
    await press();
    expect(start.mock.calls[0][0].handshakeDns).toBe(on);
  });
});

describe('D3: each field', () => {
  const cases: Array<[string | RegExp, string, boolean]> = [
    ['Node name', '', false], ['Node name', 'ab', false], ['Node name', '  a  ', false], ['Node name', 'abc', true],
    [/^First port/, '1023', false], [/^First port/, '1024', true], [/^First port/, '65531', true], [/^First port/, '65532', false], [/^First port/, '', false], [/^First port/, '2000.5', false], [/^First port/, '-1', false],
  ];
  it.each((['local', 'ssh'] as const).flatMap((w) => cases.map((c) => [w, ...c] as const)))('%s: %s "%s" allowed: %s', async (where, label, value, ok) => {
    await open(where);
    set(label, value);
    expect(go().disabled).toBe(!ok);
  });

  it.each((['local', 'ssh'] as const).flatMap((w) => ['Per GB in tDVPN', 'Per hour in tDVPN'].flatMap((f) => ['0', '', '-1'].map((v) => [w, f, v] as const))))('%s: %s "%s" starts nothing and says why', async (where, label, value) => {
    await open(where);
    set(label, value);
    await press();
    expect(start).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toMatch(/greater than 0/);
  });
  it.each(['local', 'ssh'] as const)('%s: edits in USD submit the exact token rates, including the hourly fallback', async (where) => {
    await open(where);
    const field = (label: string) => screen.getByLabelText(label) as HTMLInputElement;
    const choose = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
    choose('USD');
    expect(field('Per GB in USD').value).toBe('0.000002');
    expect(field('Per hour in USD').value).toBe('0.000001');
    set('Per GB in USD', '0.0000000001');
    await press();
    expect(start).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toContain('9 decimal places');
    set('Per GB in USD', '0.000000001');
    set('Per hour in USD', '999999.999999999');
    set('Lease per hour in USD', '');
    choose('tDVPN');
    expect(field('Per GB in tDVPN').value).toBe('0.000001');
    expect(field('Per hour in tDVPN').value).toBe('999999999.999999');
    choose('USD');
    expect(field('Lease per hour in USD').placeholder).toBe('999999.999999999');
    await press();
    expect(start.mock.calls[0][0]).toMatchObject({
      gigabytePriceDVPN: 0.000001, hourlyPriceDVPN: 999999999.999999, leaseHourlyPriceDVPN: 999999999.999999,
    });
  });

  // 0.0000001 tDVPN is less than the smallest unit, so on chain it is 0 and the program refuses it.
  it.each(['local', 'ssh'] as const)('%s: a price below the smallest unit is refused here', async (where) => {
    await open(where);
    set('Per GB in tDVPN', '0.0000001');
    await press();
    expect(start).not.toHaveBeenCalled();
  });
  it.each((['local', 'ssh'] as const).flatMap((w) => [['0', 0.5], ['', 0.5], ['0.25', 0.25]].map(([v, want]) => [w, v, want] as const)))('%s: lease price "%s" becomes %d', async (where, typed, want) => {
    await open(where);
    set('Per hour in tDVPN', '0.5');
    set('Lease per hour in tDVPN', String(typed));
    await press();
    expect(start.mock.calls[0][0]).toMatchObject({ hourlyPriceDVPN: 0.5, leaseHourlyPriceDVPN: want });
  });

  it.each([['Public host or IP', 'http://x.io', false], ['Public host or IP', 'a b', false], ['Public host or IP', 'node.example.org', true], ['Public host or IP', '192.168.1.5', false], ['Public host or IP', 'localhost', false],
    ['Country code', 'D', false], ['Country code', '12', false], ['Country code', 'de', true]] as const)('local: %s "%s" allowed: %s', async (label, value, ok) => {
    await open('local');
    set(label, value);
    expect(go().disabled).toBe(!ok);
    if (ok && label === 'Country code') { await press(); expect(start.mock.calls[0][0].country).toBe('DE'); }
  });

  it('local: a port block that touches another node is refused, the next free one is offered', async () => {
    useApp.setState({ nodes: [{ id: 'a', target: 'local', port: 20000, moniker: 'a' }, { id: 'b', target: 'remote', port: 20010, moniker: 'b' }] as DeployedNode[] });
    await open('local');
    const port = screen.getByLabelText(/^First port/) as HTMLInputElement;
    expect(Number(port.value)).toBe(20010);
    for (const [p, ok] of [[19995, true], [19996, false], [20004, false], [20005, true]] as const) {
      fireEvent.change(port, { target: { value: String(p) } });
      expect(go().disabled, String(p)).toBe(!ok);
    }
  });

  it.each([['2222', 2222], ['22', 22], ['2022', 2022]])('ssh: clearing the SSH port and typing %s gives %i', async (typed, want) => {
    await open('ssh');
    const box = screen.getByLabelText('SSH port');
    await userEvent.clear(box);
    await userEvent.type(box, typed);
    await press();
    expect(sshTest.mock.calls[0][0].port).toBe(want);
  });
  it.each(['0', '-1', '70000', '22.5'])('ssh: SSH port %s is refused', async (port) => {
    await open('ssh');
    set('SSH port', port);
    await press();
    expect(start).not.toHaveBeenCalled();
  });
  it.each([['https://node.example.org/', 'node.example.org'], [' 8.8.8.8 ', '8.8.8.8'], ['', undefined]])('ssh: public host "%s" is sent as %s', async (typed, want) => {
    await open('ssh');
    set(/^Public host or IP/, typed);
    await press();
    expect(start.mock.calls[0][0].remoteUrl).toBe(want);
  });
});

describe('D4: what is missing is named before a local deploy', () => {
  it.each([
    ['Docker stopped', { ...good, dockerReachable: false, dockerReason: 'desktop-not-running', dockerDesktop: { startable: true } }, {}, /Docker is required/],
    ['Docker missing', { ...good, dockerReachable: false, dockerReason: 'not-installed' }, {}, /Docker is required/],
    ['too little memory', { ...good, memoryOk: false }, {}, /Check computer requirements/],
    ['another system', { ...good, osCompatible: false }, {}, /Check computer requirements/],
    ['no wallet', good, { wallet: null }, /Check wallet funding/],
    ['0.999999 tDVPN', good, { wallet: { address: 'w', balanceDVPN: 0.999999, balanceSOL: 1, balanceReadAt: 1 } }, /Check wallet funding/],
    ['0.059 SOL', good, { wallet: { address: 'w', balanceDVPN: 1, balanceSOL: 0.059, balanceReadAt: 1 } }, /Check wallet funding/],
    ['three nodes already', good, { nodes: [20000, 20010, 20020].map((port) => ({ id: String(port), target: 'local', port })) }, /Local node limit reached/],
  ])('%s', async (_what, computer, state, says) => {
    report.mockResolvedValue(computer);
    useApp.setState(state as never);
    await open('local');
    expect(go().disabled).toBe(true);
    expect(screen.getAllByText(says).length).toBeGreaterThan(0);
  });
  it('a check that fails can be repeated', async () => {
    report.mockRejectedValueOnce(new Error('off'));
    await open('local');
    expect(go().disabled).toBe(true);
    checks();
    fireEvent.click(screen.getByRole('button', { name: /Refresh computer and Docker checks/ }));
    await settle();
    expect(go().disabled).toBe(false);
  });
  it('exactly 1 tDVPN and 0.06 SOL is enough', async () => {
    useApp.setState({ wallet: { address: 'w', balanceDVPN: 1, balanceSOL: 0.06, balanceReadAt: 1 } as unknown as WalletState });
    await open('local');
    expect(go().disabled).toBe(false);
  });
  it.each([['refused', () => Promise.resolve({ started: false, error: 'No launcher.' })], ['broken', () => Promise.reject(new Error('No launcher.'))]])('starting Docker: %s is said', async (_how, answer) => {
    report.mockResolvedValue({ ...good, dockerReachable: false, dockerReason: 'desktop-not-running', dockerDesktop: { startable: true } });
    dockerStart.mockImplementation(answer);
    await open('local');
    checks();
    fireEvent.click(screen.getByRole('button', { name: /Start Docker Desktop/ }));
    await waitFor(() => expect(pushToast).toHaveBeenCalledWith(expect.objectContaining({ tone: 'error', body: 'No launcher.' })));
  });
});

describe('D5 and D7: the server login', () => {
  const logins = (['password', 'key', 'key with passphrase'] as const).flatMap((how) => ['root', 'ubuntu'].flatMap((user) => [22, 2222].map((port) => [how, user, port] as const)));
  it.each(logins)('%s, %s, port %i: the test and the deploy use the same login', async (how, user, port) => {
    render(<DeploySsh />);
    set('Target host', ' 198.51.101.7 ');
    set('SSH port', String(port));
    set('Username', user);
    if (how === 'password') set('SSH Password', ' pass word ');
    else {
      // A password typed first must not travel with the key.
      set('SSH Password', 'old');
      fireEvent.click(screen.getByRole('button', { name: /SSH Key/ }));
      set('SSH private key', 'KEY\n');
      if (how !== 'key') set('Key passphrase (optional)', 'pp');
    }
    await press();
    const want = { username: user, port, password: how === 'password' ? ' pass word ' : undefined, privateKey: how === 'password' ? undefined : 'KEY\n', passphrase: how === 'key with passphrase' ? 'pp' : undefined };
    expect(sshTest.mock.calls[0][0]).toMatchObject(want);
    expect(start.mock.calls[0][0].ssh).toMatchObject(want);
    // The host is compared with other nodes' hosts, so spaces around it would hide a second node on one server.
    expect(start.mock.calls[0][0].ssh.host).toBe('198.51.101.7');
  });

  it.each([
    ['wrong login', () => Promise.resolve({ ok: false, message: 'All configured authentication methods failed' }), /authentication methods failed/],
    ['server off', () => Promise.resolve({ ok: false, message: 'does not answer over SSH' }), /does not answer/],
    ['a call that breaks', () => Promise.reject(new Error('Host key changed')), /Host key changed/],
  ])('%s: nothing is started, the reason is shown, and it can be tried again', async (_what, answer, says) => {
    sshTest.mockImplementationOnce(answer);
    await open('ssh');
    await press();
    expect(start).not.toHaveBeenCalled();
    expect(screen.getAllByText(says).length).toBeGreaterThan(0);
    await press();
    expect(start).toHaveBeenCalledTimes(1);
  });

  const closed = { ok: true, latencyMs: 5, osInfo: 'Linux', message: 'ok', reach: { ok: false, address: '198.51.101.7', ports: [41000], tcpBlocked: [41000], udpBlocked: [41000], busy: [], message: 'Users cannot get in. Open TCP and UDP 41000 in the firewall of your server provider.' } };

  it('closed ports: nothing is started or paid, the ports are named, and checking again goes on', async () => {
    sshTest.mockResolvedValueOnce(closed);
    await open('ssh');
    await press();
    expect(sshTest.mock.calls[0][2]).toMatchObject({ first: 41000, count: 5 });
    expect(start).not.toHaveBeenCalled();
    expect(screen.getAllByText(/Open TCP and UDP 41000/).length).toBeGreaterThan(0);
    expect(go().disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
    await settle();
    expect(go().disabled).toBe(false);
    await press();
    expect(start.mock.calls[0][0].skipPortCheck).toBe(false);
  });

  it('closed ports: "Deploy anyway" deploys and says so to the deploy', async () => {
    sshTest.mockResolvedValueOnce(closed);
    await open('ssh');
    await press();
    fireEvent.click(screen.getByRole('button', { name: 'Deploy anyway' }));
    await settle();
    expect(start).toHaveBeenCalledTimes(1);
    expect(start.mock.calls[0][0].skipPortCheck).toBe(true);
  });

  it('closed ports: another first port is tested anew', async () => {
    sshTest.mockResolvedValueOnce(closed);
    await open('ssh');
    await press();
    set(/First port/, '42000');
    await settle();
    expect(go().disabled).toBe(false);
    await press();
    expect(sshTest.mock.calls[1][2]).toMatchObject({ first: 42000 });
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('a check that could not decide stops nothing', async () => {
    sshTest.mockResolvedValue({ ...closed, reach: { ...closed.reach, ok: true, unproven: 'The ports could not be checked just now.' } });
    await open('ssh');
    await press();
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('a good test is not trusted after the login changes', async () => {
    await open('ssh');
    fireEvent.click(screen.getByRole('button', { name: 'Test connection' }));
    await settle();
    set('SSH Password', 'other');
    await press();
    expect(sshTest).toHaveBeenCalledTimes(2);
  });

  it('a refused start is shown, and two quick clicks start one node', async () => {
    await open('ssh');
    start.mockRejectedValueOnce(new Error('Your wallet needs at least 0.06 SOL'));
    await press();
    expect(pushToast).toHaveBeenCalledWith(expect.objectContaining({ tone: 'error', body: expect.stringContaining('0.06 SOL') }));
    start.mockClear();
    let answer = (_x: unknown) => undefined as void;
    start.mockImplementation(() => new Promise((r) => { answer = r; }));
    fireEvent.click(go());
    await settle();
    expect(go().disabled).toBe(true);
    fireEvent.click(go());
    await act(async () => answer({ jobId: 'j' }));
    expect(start).toHaveBeenCalledTimes(1);
    expect(navigate).toHaveBeenCalledWith(expect.objectContaining({ name: 'progress', jobId: 'j' }));
  });
});

describe('the line at the bottom of Deploy locally says whether users can connect', () => {
  const status = (code: string) => ({ facts: { publicIp: '203.0.113.9' }, verdict: { code, sure: true, title: code, body: '' } });
  const none = { relay: null, state: 'none', nodeIds: [], otherNodes: 0 };
  const using = (state: string) => ({ ...none, relay: { publicIp: '198.51.100.7', ranges: [] }, state });
  async function local(net: unknown, relay: unknown = none) {
    Object.assign(window.api, { network: { status: async () => net }, relay: { status: async () => relay, onProgress: () => () => undefined } });
    await open('local');
  }
  const line = () => document.querySelector('.dl-reasons')!.textContent ?? '';
  beforeEach(() => useNetwork.setState({ status: null, relay: null }));
  afterEach(() => useNetwork.setState({ status: null, relay: null }));

  it('locks Deploy while the network is read', async () => {
    await local(new Promise(() => undefined));
    expect([go().disabled, line()]).toEqual([true, expect.stringMatching(/Checking whether users can connect/)]);
  });
  it('a network that cannot be read locks nothing', async () => {
    await local(Promise.reject(new Error('x')));
    expect(go().disabled).toBe(false);
  });
  it('blocked: says why, offers the relay, and deploys only when told to', async () => {
    await local(status('carrier'));
    expect([go().disabled, line()]).toEqual([true, expect.stringMatching(/provider blocks incoming connections.*Set up a relay.*Deploy on a server instead/)]);
    fireEvent.click(screen.getByRole('button', { name: 'Deploy anyway' }));
    await settle();
    expect(start.mock.calls[0][0].skipPortCheck).toBe(true);
  });
  it.each([['carrier', true], ['ports', true], ['reachable', false], ['unknown', false]])('%s: warning sign on the Checks tab: %s', async (code, shown) => {
    await local(status(code));
    const tab = screen.getByRole('button', { name: 'Checks' });
    expect(!!tab.querySelector('.dl-view-warning')).toBe(shown);
    fireEvent.click(tab);
    expect(document.querySelectorAll('.dl-check-state.attention')).toHaveLength(shown ? 1 : 0);
  });
  it('blocked and no place left: both show, and there is no way past', async () => {
    useApp.setState({ nodes: [20000, 20010, 20020].map((port, i) => ({ id: `${i}`, target: 'local', port, status: 'online', moniker: `n${i}` })) as unknown as DeployedNode[] });
    await local(status('carrier'));
    expect(line()).toMatch(/Local node limit reached.*Manage nodes.*provider blocks incoming connections/);
    expect([go().disabled, screen.queryByRole('button', { name: 'Deploy anyway' })]).toEqual([true, null]);
  });
  it('shows the Docker requirement beside its start action and keeps network bypass unavailable', async () => {
    report.mockResolvedValue({ ...good, dockerReachable: false, dockerReason: 'desktop-not-running', dockerDesktop: { startable: true } });
    await local(status('carrier'));
    const check = screen.getByRole('heading', { name: 'Docker is required' }).closest('li');
    expect(check?.contains(screen.getByRole('button', { name: 'Start Docker Desktop' }))).toBe(true);
    expect(line()).not.toContain('Docker');
    expect(go().disabled).toBe(true);
    expect(screen.queryByRole('button', { name: 'Deploy anyway' })).toBeNull();
  });
  it.each([
    ['carrier', 'working', /through your relay/, false], ['carrier', 'no-tunnel', /relay is not connected.*Repair the relay/, true],
    ['reachable', 'none', /Users connect directly/, false], ['ports', 'none', /Open ports 20000-20004 on your router/, false],
  ])('%s with relay %s', async (code, state, text, locked) => {
    await local(status(code), state === 'none' ? none : using(state));
    expect(line()).toMatch(text);
    expect(go().disabled).toBe(locked);
    expect(screen.queryByRole('button', { name: 'Deploy anyway' })).toBeNull();
  });
});

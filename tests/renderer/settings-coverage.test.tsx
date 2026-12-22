import fs from 'node:fs';
import path from 'node:path';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POLL_DEFAULTS, POLL_JOB_NAMES, POLL_JOBS } from '../../src/shared/poll';
import type { RpcUsage } from '../../src/shared/rpc-usage';
import type { AppSettings, DeployedNode } from '../../src/shared/types';
import { forgetSettingsDraft, Settings } from '../../src/renderer/src/screens/Settings';
import { RpcActivity } from '../../src/renderer/src/components/RpcActivity';
import { useApp } from '../../src/renderer/src/store/app';

/** Every setting has a control on the page that saves it, and a line in the command reference. */

const MASKED = 'https://one.example/?api-key=••••wxyz';
const saved: AppSettings = {
  rpcUrls: [MASKED, 'https://two.example'], priorityFeeMicroLamports: 0, rpcMaxPerSecond: 0, nodeImageSource: 'source', upstreamDir: '/src', dockerSocket: '',
  seenOnboarding: true, minimizeToTrayOnClose: true, stopNodesOnQuit: false, stopCliServerOnQuit: true, ...POLL_DEFAULTS,
} as AppSettings;
const saveSettings = vi.fn();
const refreshChainHealth = vi.fn();
const day = { day: 'x', failed: 0, credits: 0, methods: {}, lanes: { transaction: 0, user: 0, background: 0 } };
const usage: RpcUsage = {
  fromMemory: 23,
  servers: [
    { ...day, lanes: { transaction: 14, user: 220, background: 1000 }, host: 'one.example', calls: 1234, refused: 2, resting: { until: Date.now() + 60_000, kind: 'busy', why: 'x' } },
    { ...day, lanes: { transaction: 0, user: 1, background: 4 }, host: 'two.example', calls: 5, refused: 0 },
  ],
};
let oldRpc = 0;

async function mount(): Promise<void> {
  const any = new Proxy({}, { get: () => () => Promise.resolve([]) });
  const api: Record<string, unknown> = { security: { status: async () => ({ on: false, locked: false }), onChanged: () => () => undefined }, settings: { rpcUsage: async () => usage, nodesOnOldRpc: async () => ({ nodes: oldRpc }) } };
  Object.defineProperty(window, 'api', { configurable: true, value: new Proxy(api, { get: (o, k: string) => o[k] ?? any }) });
  useApp.setState({ route: { name: 'settings' }, settings: { ...saved }, saveSettings, refreshSettings: vi.fn(), refreshChainHealth, chainHealth: [], nodes: [], wallet: null });
  await act(async () => void render(<Settings />));
}
const save = () => screen.getByRole('button', { name: /Save changes/ }) as HTMLButtonElement;
const type = (label: RegExp | string, value: string) => {
  const el = screen.getByLabelText(label);
  fireEvent.change(el, { target: { value } });
  fireEvent.blur(el);
};
const sent = async (): Promise<Partial<AppSettings>> => {
  await act(async () => void fireEvent.click(save()));
  return saveSettings.mock.calls[0][0];
};

beforeEach(() => {
  oldRpc = 0;
  saveSettings.mockReset().mockResolvedValue(undefined);
  refreshChainHealth.mockReset().mockResolvedValue(undefined);
  forgetSettingsDraft();
});
afterEach(() => cleanup());

const press = (name: string, role = 'button') => fireEvent.click(screen.getByRole(role, { name, hidden: true }));
const jobInput = (i: number) => document.querySelectorAll<HTMLInputElement>('input[type=number]')[i];
/** What a person does on the page, and what must be saved. */
const CONTROLS: Record<string, [() => void, unknown]> = {
  rpcUrls: [() => type('RPC endpoint 2', 'https://three.example'), [MASKED, 'https://three.example']],
  rpcMaxPerSecond: [() => type('Most calls per second to each endpoint', '25'), 25],
  priorityFeeMicroLamports: [() => type(/Priority fee in micro/, '5000'), 5000],
  nodeImageSource: [() => press('Download'), 'prebuilt'],
  upstreamDir: [() => type('Source folder', '/other'), '/other'],
  dockerSocket: [() => type('Docker socket path', '/run/docker.sock'), '/run/docker.sock'],
  minimizeToTrayOnClose: [() => press('Keep running in the tray', 'switch'), false],
  screenInspection: [() => press('Screen inspection', 'switch'), true],
  stopNodesOnQuit: [() => press('Stop nodes when the app quits', 'switch'), true],
  ...Object.fromEntries(POLL_JOB_NAMES.map((j, i) => [POLL_JOBS[j].key, [() => fireEvent.change(jobInput(i), { target: { value: String(POLL_JOBS[j].max) } }), POLL_JOBS[j].max]])),
};
/** Not a choice saved by this page: shown once, chosen with its own control, or without effect. */
const ELSEWHERE = ['seenOnboarding', 'trayHintShown', 'language', 'stopCliServerOnQuit'];

describe('every setting', () => {
  it.each(Object.keys(CONTROLS))('%s is changed on the page and saved alone', async (key) => {
    await mount();
    CONTROLS[key][0]();
    expect(await sent()).toEqual({ [key]: CONTROLS[key][1] });
  });

  it('has a control here and a line in docs/CLI.md', () => {
    const source = fs.readFileSync(path.resolve('src/shared/types.ts'), 'utf8').replace(/\r/g, '');
    const body = /export interface AppSettings \{([\s\S]*?)\n\}/.exec(source)![1];
    const keys = [...body.matchAll(/^ {2}(\w+)\??:/gm)].map((m) => m[1]);
    expect(keys.length).toBeGreaterThan(12);
    expect(keys.filter((k) => !(k in CONTROLS) && !ELSEWHERE.includes(k))).toEqual([]);
    const cli = fs.readFileSync(path.resolve('docs/CLI.md'), 'utf8');
    expect(keys.filter((k) => !cli.includes(`\`${k}\``))).toEqual([]);
  });
});

describe('RPC settings', () => {
  it('a masked key stays valid as it is, and not when it was edited', async () => {
    await mount();
    type('RPC endpoint 1', 'https://one.example/?api-key=••••wxyZ');
    expect(save().disabled).toBe(true);
    type('RPC endpoint 1', MASKED);
    type('RPC endpoint 2', 'http://192.168.1.4:8899');
    expect(save().disabled).toBe(false);
  });

  it.each(['http://rpc.example', 'https://a b', 'ftp://x'])('%s cannot be saved', async (url) => {
    await mount();
    type('RPC endpoint 2', url);
    expect(save().disabled).toBe(true);
  });

  it.each([[/Priority fee in micro/, '10000001'], ['Most calls per second to each endpoint', '51']])('%s: too much is refused', async (label, value) => {
    await mount();
    type(label, value);
    expect(save().disabled).toBe(true);
  });

  it('shows the calls of each endpoint, a pause, and nodes with the earlier list', async () => {
    oldRpc = 2;
    await mount();
    expect(screen.getByText(/1,234 calls today, 2 refused\. Paused until/)).toBeTruthy();
    expect(screen.getByText('5 calls today')).toBeTruthy();
    expect(screen.getByText(/2 nodes still use the endpoints/)).toBeTruthy();
  });

  it('"Check now" asks the servers; a visit takes a recent answer', async () => {
    await mount();
    expect(refreshChainHealth).toHaveBeenLastCalledWith(false);
    await act(async () => press('Check now'));
    expect(refreshChainHealth).toHaveBeenLastCalledWith(true);
  });
});

describe('background refresh', () => {
  it('goes back to the defaults with one button', async () => {
    await mount();
    const reset = () => screen.getByRole('button', { name: 'Reset to defaults', hidden: true }) as HTMLButtonElement;
    expect(reset().disabled).toBe(true);
    fireEvent.change(jobInput(0), { target: { value: '300' } });
    expect(save().disabled).toBe(false);
    fireEvent.click(reset());
    expect(jobInput(0).value).toBe('60');
    expect(save().disabled).toBe(true);
  });
});

describe('operator settings', () => {
  it('ranks methods across endpoints and includes refusals and failures', () => {
    const servers = usage.servers.map((server, i) => ({ ...server, calls: 10, methods: {
      getBalance: { calls: 8 - i, refused: i, failed: 0 },
      getSlot: { calls: 2 + i, refused: 0, failed: i },
    } }));
    render(<RpcActivity usage={{ servers, fromMemory: 23 }} />);
    expect(screen.getByText('Total calls').nextElementSibling?.textContent).toBe('20');
    const rows = within(screen.getByRole('table')).getAllByRole('row');
    expect(within(rows[1]).getByRole('rowheader').textContent).toBe('getBalance');
    expect(within(rows[1]).getAllByRole('cell').map(cell => cell.textContent)).toEqual(['15', '75%', '1', '0']);
    expect(within(rows[2]).getAllByRole('cell').map(cell => cell.textContent)).toEqual(['5', '25%', '0', '1']);
  });

  it('keeps the table headers while loading, when unavailable, and on a quiet day', () => {
    const card = render(<RpcActivity usage={undefined} />);
    expect(screen.getByText('Checking')).toBeTruthy();
    card.rerender(<RpcActivity usage={null} />);
    expect(screen.getByText('Could not be read just now')).toBeTruthy();
    card.rerender(<RpcActivity usage={{ servers: [], fromMemory: 0 }} />);
    expect(screen.getAllByRole('columnheader')).toHaveLength(5);
    expect(screen.getByText('Total calls').nextElementSibling?.textContent).toBe('0');
    expect(screen.getByText('No method activity recorded')).toBeTruthy();
  });

  it('aggregates daily traffic by purpose and shows session cache hits separately', async () => {
    await mount();
    const pairs = screen.getByText('RPC activity today').closest('section')!;
    expect(within(pairs).getByText('Transaction calls').nextElementSibling?.textContent).toBe('14');
    expect(within(pairs).getByText('Interactive calls').nextElementSibling?.textContent).toBe('221');
    expect(within(pairs).getByText('Background calls').nextElementSibling?.textContent).toBe('1,004');
    expect(within(pairs).getByText('23')).toBeTruthy();
  });

  it('groups deployed images and separates SSH endpoints on the same host', async () => {
    await mount();
    const nodes = [
      { target: 'local', imageTag: 'node:v1' },
      { id: 'n1', moniker: 'Tokyo', target: 'remote', host: 'vpn.example', imageTag: 'node:v1', country: 'JP', sshUser: 'ops', port: 41000, serviceType: 'wireguard' },
      { id: 'n2', moniker: 'Frankfurt · Regional transit 089', target: 'remote', host: 'vpn.example', sshPort: 22, port: 42000, portCount: 11 },
      { id: 'n3', moniker: 'Berlin', target: 'remote', host: 'vpn.example', sshPort: 2222 },
      { target: 'remote' },
    ] as DeployedNode[];
    act(() => useApp.setState({ nodes }));
    press('Servers');
    const table = within(screen.getByRole('table'));
    const rows = table.getAllByRole('row');
    expect(rows).toHaveLength(4);
    expect(table.getByRole('columnheader', { name: 'Location' }).classList.contains('server-location-cell')).toBe(true);
    expect(within(rows[1]).getByRole('rowheader').getAttribute('rowspan')).toBe('2');
    expect(within(rows[1]).getByText('2 nodes')).toBeTruthy();
    expect(within(rows[1]).getByText('Japan')).toBeTruthy();
    expect(within(rows[1]).getByText('Japan').closest('td')?.querySelector('.server-location img')).toBeTruthy();
    expect(rows[2].querySelector('.server-location-cell .country-flag-unknown')).toBeTruthy();
    const longName = within(rows[2]).getByRole('button', { name: 'Frankfurt · Regional transit 089' });
    expect(longName.querySelector('.node-name-label')?.getAttribute('title')).toBe('Frankfurt · Regional transit 089');
    expect(within(rows[1]).getByText('ops')).toBeTruthy();
    expect(within(rows[1]).getByText('WireGuard')).toBeTruthy();
    expect(within(rows[1]).getByText('41000-41004')).toBeTruthy();
    expect(within(rows[2]).getByText('42000-42010')).toBeTruthy();
    expect(within(rows[3]).getByText('2222')).toBeTruthy();
    expect(within(rows[3]).getByText('1 node')).toBeTruthy();
    expect(screen.getByText('Remote nodes without a recorded host: 1')).toBeTruthy();
    press('Node runtime');
    const imageRows = within(screen.getByRole('table')).getAllByRole('row');
    expect(imageRows.slice(1).map(row => row.textContent)).toEqual(expect.arrayContaining(['node:v12', 'Image tag unavailable3']));
  });

  it('applies and persists the selected appearance immediately', async () => {
    await mount();
    press('App preferences');
    try {
      press('Light');
      expect(document.documentElement.dataset.theme).toBe('light');
      expect(localStorage.getItem('theme')).toBe('light');
      expect(screen.getByRole('button', { name: 'Light' }).getAttribute('aria-pressed')).toBe('true');
      expect(save().disabled).toBe(true);
    } finally {
      press('Dark');
    }
  });
});

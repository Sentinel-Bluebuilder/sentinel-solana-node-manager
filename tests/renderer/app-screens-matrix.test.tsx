import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Activity } from '../../src/renderer/src/screens/Activity';
import { forgetSettingsDraft, Settings } from '../../src/renderer/src/screens/Settings';
import { DeploySshBatch } from '../../src/renderer/src/screens/DeploySshBatch';
import { useApp } from '../../src/renderer/src/store/app';
import { useBatch } from '../../src/renderer/src/store/batch';
import type { AppEvent, AppSettings, DeployedNode, EventKind } from '../../src/shared/types';

// Rows C1, D9, I1, I2 and I7 of memory/TEST-MATRIX.md.

const pushToast = vi.fn();
const list = vi.fn();

beforeEach(() => {
  // The test browser has no popovers.
  Object.assign(HTMLElement.prototype, { showPopover: () => undefined, hidePopover: () => undefined });
  window.localStorage.clear();
  pushToast.mockReset();
  list.mockReset();
  (globalThis as unknown as { window: { api: unknown } }).window.api = {
    security: { status: async () => ({ on: false, locked: false }), onChanged: () => () => undefined },
    inspect: { state: async () => ({ on: false }) },
    events: { list, onChanged: () => () => undefined },
    deploy: { onProgress: () => () => undefined, capabilities: async () => ({ multiProtocol: false }), start: vi.fn() },
    ssh: { test: vi.fn() },
    nodes: { savedLogins: vi.fn().mockResolvedValue([]), chainHost: vi.fn().mockResolvedValue(null) },
    docker: { overview: vi.fn().mockRejectedValue(new Error('off')) },
    system: { report: vi.fn().mockRejectedValue(new Error('off')) },
  };
  useApp.setState({ pushToast, navigate: vi.fn() });
});
afterEach(cleanup);

describe('C1: Activity, every type with every node and with a search', () => {
  const KINDS: Array<[string, EventKind]> = [
    ['Deployments', 'deploy-failed'], ['Node lifecycle', 'node-started'], ['Wallet', 'wallet-created'], ['On chain', 'node-redeemed'], ['Transfers', 'withdraw-sent'], ['Test sessions', 'node-test-passed'],
  ];
  const NODES = [{ id: 'n1', moniker: 'alpha' }, { id: 'n2', moniker: 'bravo' }] as DeployedNode[];
  const events = KINDS.flatMap(([, kind], k) => ['n1', 'n2', undefined].map((id, i) => ({
    id: `${kind}-${id}`, kind, title: `event ${k}-${i}`, subtitle: i === 1 ? 'needle' : '', timestamp: new Date(Date.now() - (k * 3 + i) * 1000).toISOString(), relatedNodeId: id, txHash: `SIG${k}${i}`,
  }))) as AppEvent[];
  const mount = async () => {
    useApp.setState({ route: { name: 'activity' }, nodes: NODES });
    list.mockResolvedValue(events);
    render(<Activity />);
    const pageSizes = await screen.findByRole('group', { name: 'Rows per page' });
    fireEvent.click(within(pageSizes).getByRole('button', { name: '50' }));
  };
  const titles = () => events.map((e) => e.title).filter((x) => screen.queryByText(x));

  const groups = [undefined, ...KINDS];
  const searches: Array<[string, (e: AppEvent) => boolean]> = [
    ['', () => true], [' NEEDLE ', (e) => e.subtitle === 'needle'], ['sig31', (e) => e.txHash === 'SIG31'], ['alpha', (e) => e.relatedNodeId === 'n1'], ['no such thing', () => false],
  ];
  it.each(groups.flatMap((g) => ['all', 'n1', 'n2'].flatMap((node) => searches.map(([text, match]) => ({ group: g?.[0] ?? 'All', kind: g?.[1], node, text, match })))))(
    '$group, node $node, search "$text"', async ({ group, kind, node, text, match }) => {
      await mount();
      if (kind) fireEvent.click(screen.getByRole('button', { name: new RegExp(`^${group}`) }));
      fireEvent.change(screen.getByRole('combobox', { name: 'Node' }), { target: { value: node } });
      fireEvent.change(screen.getByRole('textbox', { name: 'Search activity' }), { target: { value: text } });
      const want = events.filter((e) => (!kind || e.kind === kind) && (node === 'all' || e.relatedNodeId === node) && match(e)).map((e) => e.title);
      expect(titles()).toEqual(want);
      if (!want.length) expect(screen.getByText('No matching events')).toBeTruthy();
      if (kind || node !== 'all' || text.trim()) {
        fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
        expect(titles()).toHaveLength(events.length);
      }
    });

  it('distinguishes a split day from the current page and jumps to the final events', async () => {
    window.localStorage.setItem('activity.pageSize', '10');
    useApp.setState({ route: { name: 'activity' }, nodes: NODES });
    const bulk = Array.from({ length: 3433 }, (_, i) => ({
      ...events[0], id: String(i), title: 'Activity event ' + (i + 1),
      timestamp: new Date(2026, 11, i < 113 ? 16 : 15, 12).toISOString(),
    }));
    list.mockResolvedValueOnce(bulk);
    render(<Activity />);
    expect(await screen.findByText('10 of 113 events shown')).toBeTruthy();
    expect(screen.getByText('Showing 1 to 10 of 3,433')).toBeTruthy();
    const tableViewport = () => screen.getByRole('table', { name: 'Activity' }).closest('.data-viewport');
    expect(tableViewport()?.hasAttribute('data-full-page')).toBe(true);
    const page = screen.getByRole('spinbutton', { name: 'Go to page' }) as HTMLInputElement;
    page.focus();
    fireEvent.change(page, { target: { value: '344' } });
    fireEvent.keyDown(page, { key: 'Enter' });
    expect(document.activeElement).toBe(page);
    expect(screen.getByText('Showing 3,431 to 3,433 of 3,433')).toBeTruthy();
    expect(screen.getByText('Activity event 3433')).toBeTruthy();
    expect(tableViewport()?.hasAttribute('data-full-page')).toBe(false);
    expect(screen.getByRole('button', { name: 'Next page' })).toHaveProperty('disabled', true);
    fireEvent.click(within(screen.getByRole('group', { name: 'Rows per page' })).getByRole('button', { name: '50' }));
    expect(screen.getByText('Showing 1 to 50 of 3,433')).toBeTruthy();
  });

  it('keeps the same headers while loading, empty, populated and filtered', async () => {
    let finishLoad!: (items: AppEvent[]) => void;
    list.mockReturnValueOnce(new Promise<AppEvent[]>((resolve) => { finishLoad = resolve; }));
    render(<Activity />);
    const table = within(screen.getByRole('table', { name: 'Activity' }));
    const headers = table.getAllByRole('columnheader');
    const columns = window.matchMedia('(max-width: 1200px)').matches
      ? ['Time', 'Event', 'Node', 'Amount', 'Transaction']
      : ['Time', 'Event', 'Type', 'Node', 'Amount', 'Transaction'];
    expect(headers.map((h) => h.textContent)).toEqual(columns);
    expect(table.getByText('Loading activity')).toBeTruthy();
    finishLoad([]);
    expect((await table.findByText('No activity yet')).closest('td')?.colSpan).toBe(headers.length);
    list.mockResolvedValueOnce([events[0]]);
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await table.findByText(events[0].title);
    fireEvent.change(screen.getByRole('textbox', { name: 'Search activity' }), { target: { value: 'absent event' } });
    expect(table.getByText('No matching events')).toBeTruthy();
    expect(table.getAllByRole('columnheader')).toEqual(headers);
  });

  it('says so when the record cannot be read, instead of "No activity yet"', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      useApp.setState({ route: { name: 'activity' }, nodes: NODES });
      list.mockRejectedValue(new Error('disk'));
      render(<Activity />);
      await waitFor(() => expect(screen.queryByText('Loading activity')).toBeNull());
      await new Promise((r) => setTimeout(r, 20));
      expect(screen.queryByText('No activity yet')).toBeNull();
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });
});

describe('I1, I2 and I7: Settings', () => {
  const saved: AppSettings = {
    rpcUrls: ['https://one.test', 'https://two.test'], priorityFeeMicroLamports: 1000, nodeImageSource: 'prebuilt', upstreamDir: '', dockerSocket: '', seenOnboarding: true,
    minimizeToTrayOnClose: true, stopNodesOnQuit: false, stopCliServerOnQuit: true, walletRefreshIntervalSec: 30, nodeRefreshIntervalSec: 60,
  } as AppSettings;
  const saveSettings = vi.fn();
  const mount = () => {
    saveSettings.mockReset().mockResolvedValue(undefined);
    useApp.setState({ route: { name: 'settings' }, settings: { ...saved }, saveSettings, refreshSettings: vi.fn().mockResolvedValue(undefined), refreshChainHealth: vi.fn().mockResolvedValue(undefined), chainHealth: [] });
    render(<Settings />);
  };
  const save = () => screen.getByRole('button', { name: /Save changes/ }) as HTMLButtonElement;
  beforeEach(() => forgetSettingsDraft());

  it.each([
    ['Wallet balance, seconds', '60', 60, 'walletRefreshIntervalSec'], ['Wallet balance, seconds', '120', 120, 'walletRefreshIntervalSec'], ['Wallet balance, seconds', '5', 10, 'walletRefreshIntervalSec'],
    ['Wallet balance, seconds', '9999', 600, 'walletRefreshIntervalSec'], ['Node status, seconds', '20', 20, 'nodeRefreshIntervalSec'], ['Node status, seconds', '300', 300, 'nodeRefreshIntervalSec'],
  ] as const)('%s: clearing the field and typing %s saves %i', async (label, typed, want, key) => {
    mount();
    const input = screen.getByLabelText(label) as HTMLInputElement;
    await userEvent.clear(input);
    await userEvent.type(input, typed);
    await userEvent.tab();
    expect(Number(input.value)).toBe(want);
    await userEvent.click(save());
    await waitFor(() => expect(saveSettings).toHaveBeenCalled());
    expect(saveSettings.mock.calls[0][0][key]).toBe(want);
  });

  it('cannot save without a change, with no endpoint, or with a bad one', () => {
    mount();
    expect(save().disabled).toBe(true);
    const first = screen.getByLabelText('RPC endpoint 1');
    for (const bad of ['ftp://x', 'one.test', 'https://a b']) {
      fireEvent.change(first, { target: { value: bad } });
      expect(save().disabled, bad).toBe(true);
    }
    fireEvent.change(first, { target: { value: '' } });
    fireEvent.change(screen.getByLabelText('RPC endpoint 2'), { target: { value: ' ' } });
    expect(save().disabled).toBe(true);
    fireEvent.change(first, { target: { value: 'https://three.test' } });
    expect(save().disabled).toBe(false);
  });

  it('adds, removes and keeps at least one endpoint', () => {
    mount();
    fireEvent.click(screen.getByRole('button', { name: /Add endpoint/ }));
    expect(screen.getAllByRole('textbox', { name: /^RPC endpoint \d+$/ })).toHaveLength(3);
    fireEvent.click(screen.getByRole('button', { name: 'Remove endpoint 1' }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove endpoint 2' }));
    expect((screen.getByLabelText('RPC endpoint 1') as HTMLInputElement).value).toBe('https://two.test');
    expect((screen.getByRole('button', { name: 'Remove endpoint 1' }) as HTMLButtonElement).disabled).toBe(true);
  });

  // Leaves the page with a change, lets `away` happen, comes back.
  const leaveAndReturn = (away: () => void = () => undefined) => {
    mount();
    fireEvent.change(screen.getByLabelText('RPC endpoint 1'), { target: { value: 'https://three.test' } });
    cleanup();
    away();
    render(<Settings />);
    return (screen.getByLabelText('RPC endpoint 1') as HTMLInputElement).value;
  };
  it('a change that was not saved is still there after leaving, and Discard drops it', () => {
    expect(leaveAndReturn()).toBe('https://three.test');
    expect(screen.getByText(/not saved yet/i)).toBeTruthy();
    expect(save().disabled).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: /Discard/ }));
    expect((screen.getByLabelText('RPC endpoint 1') as HTMLInputElement).value).toBe('https://one.test');
    expect(save().disabled).toBe(true);
    cleanup();
    render(<Settings />);
    expect((screen.getByLabelText('RPC endpoint 1') as HTMLInputElement).value).toBe('https://one.test');
  });
  it('settings saved elsewhere while away: the new ones are shown', () => {
    expect(leaveAndReturn(() => useApp.setState({ settings: { ...saved, rpcUrls: ['https://four.test'] } }))).toBe('https://four.test');
  });

  it('settings only read again while away: the change is still there', () => {
    expect(leaveAndReturn(() => useApp.setState({ settings: structuredClone(saved) }))).toBe('https://three.test');
  });

  it('a refused save says why and keeps what was typed', async () => {
    mount();
    saveSettings.mockRejectedValue(new Error('That address is not a Solana server.'));
    fireEvent.change(screen.getByLabelText('RPC endpoint 1'), { target: { value: 'https://three.test' } });
    fireEvent.click(save());
    // On the page: a pop-up covered the Save button.
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('That address is not a Solana server.'));
    expect((screen.getByLabelText('RPC endpoint 1') as HTMLInputElement).value).toBe('https://three.test');
    expect(save().disabled).toBe(false);
  });
});

describe('D9: the CSV import of a batch', () => {
  const load = (text: string) => {
    useBatch.getState().reset();
    useApp.setState({ wallet: { address: 'w', balanceDVPN: 2000, balanceSOL: 100, hasMnemonic: true } as never, settings: { rpcUrls: ['https://own.test'] } as never });
    render(<DeploySshBatch />);
    fireEvent.click(screen.getByTitle('Import hosts from CSV'));
    fireEvent.change(screen.getByPlaceholderText(/1\.2\.3\.4, root, 22/), { target: { value: text } });
    fireEvent.click(screen.getByText(/Import & replace rows/));
    return useBatch.getState().rows.map((r) => [r.host, r.username, r.port, r.moniker, r.nodePort]);
  };

  it('reads full lines, fills in what is missing, and skips empty lines (also from Windows)', () => {
    const rows = load('1.1.1.1, admin, 2222, one, 42000\r\n\r\n 2.2.2.2 ,,, two\r\n1.1.1.1\r\n');
    expect(rows).toHaveLength(3);
    expect(rows[0]).toEqual(['1.1.1.1', 'admin', 2222, 'one', 42000]);
    expect(rows[1]).toEqual(['2.2.2.2', 'root', 22, 'two', 41000]);
    expect(rows[2].slice(0, 3)).toEqual(['1.1.1.1', 'root', 22]);
    expect(String(rows[2][3])).toMatch(/^dvpn-/);
  });

  it('gives nodes on one server ports that do not overlap', () => {
    const ports = load(Array.from({ length: 30 }, (_, i) => `1.1.1.1, root, 22, n-${i}`).join('\n')).map((r) => r[4] as number).sort((a, b) => a - b);
    for (let i = 1; i < ports.length; i++) expect(ports[i] - ports[i - 1]).toBeGreaterThanOrEqual(5);
  });

  it('does not take the column names for a server', () => {
    expect(load('host, user, sshPort, moniker, nodePort\n1.1.1.1, root, 22, one, 41000').map((r) => r[0])).toEqual(['1.1.1.1']);
  });

  it.each(['abc', '0', '-1', '70000', '22.5'])('does not accept SSH port "%s" without a word', (port) => {
    const [row] = load(`1.1.1.1, root, ${port}, one, 41000`);
    const said = pushToast.mock.calls.some(([x]) => x.tone === 'warn' || x.tone === 'error');
    expect(said || row === undefined, `row became ${JSON.stringify(row)}, nothing was said`).toBe(true);
  });

  it('Cancel leaves the rows as they were', () => {
    load('1.1.1.1, root, 22, one, 41000');
    fireEvent.click(screen.getByTitle('Import hosts from CSV'));
    fireEvent.change(screen.getByPlaceholderText(/1\.2\.3\.4, root, 22/), { target: { value: '9.9.9.9' } });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(useBatch.getState().rows.map((r) => r.host)).toEqual(['1.1.1.1']);
  });
});

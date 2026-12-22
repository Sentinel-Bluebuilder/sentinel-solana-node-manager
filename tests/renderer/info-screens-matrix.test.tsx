import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { Topbar } from '../../src/renderer/src/components/Topbar';
import { Overview } from '../../src/renderer/src/screens/Overview';
import { Help } from '../../src/renderer/src/screens/Help';
import { HELP_SECTIONS } from '../../src/renderer/src/screens/help-guides';
import { System } from '../../src/renderer/src/screens/System';
import { OnChainSpecs } from '../../src/renderer/src/screens/OnChainSpecs';
import { useApp } from '../../src/renderer/src/store/app';
import { useBatch } from '../../src/renderer/src/store/batch';
import type { DeployedNode, DeployProgress, NodeLiveStatus, WalletState } from '../../src/shared/types';

// Rows B1, B3, C2, C3 and C4 of memory/TEST-MATRIX.md.

const real = useApp.getState();
const realBatch = useBatch.getState();
const navigate = vi.fn();
const unhandled = vi.fn();
const calls: Record<string, ReturnType<typeof vi.fn>> = {};
const report = {
  osLabel: 'Windows 11', osCompatible: true, cpuModel: 'CPU', arch: 'x64', cpuCores: 8, cpuSpeedMhz: 3000, totalMemoryMb: 16000, freeMemoryMb: 8000, diskFreeGb: 100, diskOk: true,
  dockerReachable: false, dockerInstalled: true, wsl2Backend: false, capacity: { nodes: 1 },
};

/** Every window.api call answers; the ones a test names are set in `calls`. */
const api = () => new Proxy({ platform: 'win32' } as Record<string, unknown>, {
  get: (own, group: string) => own[group] ?? new Proxy({}, {
    get: (_t, method: string) => {
      if (/^on[A-Z]/.test(method)) return calls[`${group}.${method}`] ?? (() => () => undefined);
      if (group === 'usage') return (calls[`${group}.${method}`] ??= vi.fn().mockRejectedValue(new Error('not read')));
      return (calls[`${group}.${method}`] ??= vi.fn().mockResolvedValue(method === 'report' ? report : method === 'overview' ? { reachable: false, containers: {}, images: {}, sentinelContainers: [], sentinelImages: [] } : /list|history|network/i.test(method) ? [] : { ok: true }));
    },
  }),
});
beforeEach(() => {
  for (const k of Object.keys(calls)) delete calls[k];
  window.localStorage.clear();
  navigate.mockReset();
  unhandled.mockReset();
  process.on('unhandledRejection', unhandled);
  (globalThis as unknown as { window: { api: unknown } }).window.api = api();
  Object.assign(HTMLElement.prototype, { showPopover: () => undefined, hidePopover: () => undefined });
  useBatch.setState(realBatch, true);
  useApp.setState({ ...real, navigate, refreshStatus: vi.fn().mockResolvedValue(undefined), refreshNodes: vi.fn().mockResolvedValue(undefined), refreshWallet: vi.fn().mockResolvedValue(undefined), nodes: [], liveStatuses: {}, toasts: [], progress: null, wallet: null }, true);
});
afterEach(async () => {
  cleanup();
  await new Promise((r) => setTimeout(r, 0));
  process.off('unhandledRejection', unhandled);
});
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 10)); });
const press = async (name: RegExp | string) => { fireEvent.click(screen.getByRole('button', { name })); await settle(); };
const toasts = () => useApp.getState().toasts.map((x) => `${x.tone} ${x.title} ${x.body ?? ''}`);

describe('B3: the top bar', () => {
  const deploy = (phase: string, age = 0) => useApp.setState({ wallet: { address: 'w', balanceDVPN: 0, createdAt: null, hasMnemonic: true }, progress: { jobId: 'A', nodeId: 'n1', phase, percent: 40, message: 'm', log: '' } as unknown as DeployProgress, progressAt: Date.now() - age, route: { name: 'overview' } as never });
  it.each([['fund', 0, 'Deploying'], ['fund', 91_000, 'Stuck'], ['done', 0, null], ['error', 0, null], ['cancelled', 0, null]] as const)('deploy chip: %s, %i ms old', (phase, age, text) => {
    deploy(phase, age);
    render(<Topbar />);
    expect([!!screen.queryByText('Deploying'), !!screen.queryByText('Stuck')]).toEqual([text === 'Deploying', text === 'Stuck']);
  });
  it('opens the deploy, and clears it', async () => {
    deploy('fund');
    render(<Topbar />);
    await press(/Deploying/);
    expect(navigate).toHaveBeenCalledWith({ name: 'progress', jobId: 'A', moniker: 'node' });
    fireEvent.click(screen.getByTitle('Cancel and clear this deploy'));
    await settle();
    expect(calls['deploy.cancel'].mock.calls).toEqual([['A']]);
    expect(screen.queryByText('Deploying')).toBeNull();
  });
  it('a deploy that could not be cancelled is told: it still runs', async () => {
    calls['deploy.cancel'] = vi.fn().mockRejectedValue(new Error('boom'));
    deploy('fund');
    render(<Topbar />);
    fireEvent.click(screen.getByTitle('Cancel and clear this deploy'));
    await settle();
    expect(toasts().some((x) => /^(error|warn).*boom/.test(x))).toBe(true);
  });
  it('batch chip, balance and theme', async () => {
    useBatch.setState({ running: true, rows: [{ host: 'a', status: 'done' }, { host: 'b', status: 'running' }, { host: '', status: 'idle' }] as never });
    useApp.setState({ wallet: { address: 'x', balanceDVPN: 2, balanceSOL: 1 } as WalletState });
    render(<Topbar />);
    await press(/Batch: 1 of 2 deployed/);
    expect(navigate).toHaveBeenCalledWith({ name: 'deploy-ssh-batch' });
    fireEvent.click(screen.getByTitle('Refresh balance'));
    expect(useApp.getState().refreshWallet).toHaveBeenCalledTimes(1);
    const theme = () => screen.getByRole('button', { name: 'Toggle theme' }).title;
    const before = theme();
    await press('Toggle theme');
    const after = theme();
    expect(after).not.toBe(before);
    cleanup();
    render(<Topbar />);
    expect(theme()).toBe(after);
  });
});

describe('B1: Overview', () => {
  it('every button leads to its screen', async () => {
    const n = { id: 'n1', name: 'n1', moniker: 'alpha', target: 'remote', host: 'h', status: 'online', createdAt: '2026-12-01T00:00:00.000Z', balanceDVPN: 0.25, registeredOnChain: true, serviceType: 'wireguard', port: 1 } as unknown as DeployedNode;
    useApp.setState({ nodes: [n], wallet: { address: 'x', balanceDVPN: 2, balanceSOL: 1 } as WalletState, liveStatuses: { n1: { nodeId: 'n1', reachable: true, answers: true, revenueDVPN: 0.5, activeSubscriptions: [], linkedPlans: [], logTail: [] } as unknown as NodeLiveStatus } });
    render(<Overview />);
    await settle();
    const went = new Set<string>();
    for (const b of screen.getAllByRole('button')) {
      fireEvent.click(b);
      await settle();
    }
    for (const m of screen.queryAllByRole('menuitem')) fireEvent.click(m);
    for (const c of navigate.mock.calls) went.add((c[0] as { name: string }).name);
    // The node list and recent activity are off this page for now (owner).
    expect([...went].sort()).toEqual(['deploy-local', 'deploy-ssh', 'deploy-ssh-batch', 'earnings', 'usage', 'wallet']);
    expect(unhandled).not.toHaveBeenCalled();
  });
});

describe('B1: Earned on the Overview', () => {
  // Nodes that were removed still count: the figure must equal the Earnings page.
  it.each([
    ['the ledger has more (a node was removed)', 2.45, '2.45'],
    ['the ledger is behind the live nodes', 2, '2.16'],
    ['the ledger cannot be read', null, '2.16'],
  ])('%s', async (_what, lifetime, shows) => {
    calls['earnings.summary'] = lifetime === null ? vi.fn().mockRejectedValue(new Error('boom')) : vi.fn().mockResolvedValue({ lifetime });
    const node = (id: string) => ({ id, name: id, moniker: id, target: 'remote', host: 'h', status: 'online', createdAt: '2026-12-01T00:00:00.000Z', balanceDVPN: 0, registeredOnChain: true, serviceType: 'wireguard', port: 1 }) as unknown as DeployedNode;
    const live = (id: string, earnedDVPN: number) => ({ nodeId: id, reachable: true, answers: true, revenueDVPN: 0, earnedDVPN, activeSubscriptions: [], linkedPlans: [], logTail: [] }) as unknown as NodeLiveStatus;
    useApp.setState({ nodes: [node('a'), node('b')], nodesRead: true, liveStatuses: { a: live('a', 2), b: live('b', 0.16) } });
    render(<Overview />);
    await settle();
    expect(screen.getByRole('button', { name: /^All time earnings/ }).textContent).toContain(shows);
    expect(unhandled).not.toHaveBeenCalled();
  });
});

describe('C2: Help', () => {
  it.each(HELP_SECTIONS.map((s) => [String(s.label), s] as const))('%s: every topic and its button', async (_label, section) => {
    render(<Help />);
    const nav = screen.getByRole('navigation', { name: 'Help categories' });
    const category = within(nav).getByRole('button', { name: String(section.label) });
    fireEvent.click(category);
    expect(category.getAttribute('aria-pressed')).toBe('true');
    const guides = screen.getAllByRole('article');
    expect(guides).toHaveLength(section.guides.length);
    section.guides.forEach((guide, index) => {
      const card = within(guides[index]!);
      const list = card.getByRole('list');
      expect(list.tagName).toBe('UL');
      const bullets = within(list).getAllByRole('listitem');
      expect(bullets).toHaveLength(3);
      const words = bullets.flatMap((bullet) => (bullet.textContent ?? '').match(/\S*[\p{L}\p{N}]\S*/gu) ?? []);
      expect(words, String(guide.title)).toHaveLength(45);
      expect(card.getByRole('button', { name: String(guide.action.label) })).toBeTruthy();
    });
    const want = section.guides.flatMap((g, index) => {
      if (!('route' in g.action)) return [];
      fireEvent.click(within(guides[index]!).getByRole('button', { name: String(g.action.label) }));
      return [g.action.route];
    });
    expect(navigate.mock.calls.map((c) => c[0])).toEqual(want);
  });
  it('search: hit, none, clear, Escape', async () => {
    render(<Help />);
    const box = screen.getByLabelText('Search all help topics') as HTMLInputElement;
    fireEvent.change(box, { target: { value: 'DOCKER' } });
    expect(document.querySelectorAll('.hp-guide').length).toBeGreaterThan(0);
    fireEvent.change(box, { target: { value: 'unidentified sessions' } });
    expect(screen.getByRole('heading', { name: 'How users are counted' })).toBeTruthy();
    fireEvent.change(box, { target: { value: 'nodes.test' } });
    expect(screen.getByRole('heading', { name: 'Test a connection' })).toBeTruthy();
    fireEvent.change(box, { target: { value: 'zzz <b>' } });
    expect(screen.getByText(/No topics match “zzz <b>”/)).toBeTruthy();
    fireEvent.click(screen.getAllByRole('button', { name: /Clear search/ })[0]!);
    expect(box.value).toBe('');
    fireEvent.change(box, { target: { value: 'x' } });
    fireEvent.keyDown(box, { key: 'Escape' });
    expect(box.value).toBe('');
  });
  it.each([['saved', { ok: true, path: 'C:/d' }, /^success .*C:\/d/], ['cancelled', { ok: false, cancelled: true }, null], ['refused', { ok: false, error: 'read-only' }, /^error .*read-only/], ['breaks off', new Error('boom'), /^error .*boom/]] as const)('Export diagnostics %s', async (how, answer, says) => {
    calls['system.exportDiagnostics'] = answer instanceof Error ? vi.fn().mockRejectedValue(answer) : vi.fn().mockResolvedValue(answer);
    render(<Help />);
    if (how === 'saved') {
      fireEvent.click(screen.getByRole('button', { name: 'Troubleshooting' }));
      const guide = screen.getByRole('heading', { name: 'Export diagnostics for support' }).closest('article')!;
      fireEvent.click(within(guide).getByRole('button', { name: 'Export diagnostics' }));
      await settle();
    } else {
      await press(/Export diagnostics/);
    }
    expect(calls['system.exportDiagnostics']).toHaveBeenCalledTimes(1);
    if (says) expect(toasts().at(-1)).toMatch(says);
    else expect(toasts()).toEqual([]);
  });
  it.each([
    [{ stage: 'available' }, /Update available/], [{ stage: 'downloading', percent: 40 }, /Downloading 40%/], [{ stage: 'error', error: 'no network' }, /no network/], [{ stage: 'ready', version: '9.9.9' }, /Install update v9.9.9/],
  ] as const)('L2: update answer %o', async (answer, says) => {
    calls['updater.status'] = vi.fn().mockResolvedValue({ stage: 'idle' });
    calls['updater.check'] = vi.fn().mockResolvedValue(answer);
    render(<Help />);
    await settle();
    await press(/Check for updates/);
    expect(screen.getByText(says)).toBeTruthy();
    if (answer.stage !== 'ready') return;
    await press(/Install update/);
    expect(calls['updater.install']).toHaveBeenCalledTimes(1);
  });
  it('keeps the update control available after a check finds no update', async () => {
    calls['updater.check'] = vi.fn().mockResolvedValue({ stage: 'up-to-date' });
    render(<Help />);
    await press(/Check for updates/);
    expect(screen.queryByText('Up to date')).toBeNull();
    expect((screen.getByRole('button', { name: /Check for updates/ }) as HTMLButtonElement).disabled).toBe(false);
  });
});

describe('C3: System', () => {
  it('shows this computer with Docker off; Live goes on and off', async () => {
    useApp.setState({ systemLive: false, setSystemLive: vi.fn() });
    render(<System />);
    await settle();
    expect(screen.getByText('Not running')).toBeTruthy();
    expect(screen.getByRole('region', { name: 'Memory' }).querySelector('header img')).toBeNull();
    fireEvent.click(screen.getByRole('switch'));
    expect(useApp.getState().setSystemLive).toHaveBeenCalledWith(true);
  });
  it('shows the memory manufacturer alongside capacity and type in the card header', async () => {
    calls['system.report'] = vi.fn().mockResolvedValue({
      ...report, memoryMb: 32_768, memoryHardware: { manufacturer: 'Timetec', type: 'DDR5' },
    });
    useApp.setState({ systemLive: false });
    render(<System />);
    const memory = await screen.findByRole('region', { name: 'Memory' });
    const processor = screen.getByRole('region', { name: 'Processor' });
    expect(memory.querySelector('header img')?.getAttribute('src')).toBe('./brand/hardware/timetec.png');
    expect(within(memory).getByText('32 GiB DDR5, Timetec')).toBeTruthy();
    expect(processor.querySelector('header .sy-hardware-detail')?.textContent).toBe(report.cpuModel);
    expect(calls['system.report']).toHaveBeenCalledWith(true);
  });
  it('a read that fails is told, and Refresh reads again', async () => {
    calls['system.report'] = vi.fn().mockRejectedValueOnce(new Error('boom')).mockResolvedValue(report);
    render(<System />);
    await settle();
    expect(toasts().at(-1)).toMatch(/^error .*boom/);
    await press(/Refresh/);
    expect(screen.getByText('Windows 11')).toBeTruthy();
  });
});

describe('C4: On-chain specs', () => {
  const event = { id: 'e1', kind: 'specs-reported', title: 'Specs reported on-chain: alpha', timestamp: '2026-12-13T10:00:00.000Z', txHash: 'sig12345678901234', relatedNodeId: 'n1' };
  it('opens the node and the transaction', async () => {
    calls['events.list'] = vi.fn().mockResolvedValue([event, { ...event, id: 'e2', kind: 'withdraw-sent' }]);
    useApp.setState({ nodes: [{ id: 'n1', moniker: 'alpha', country: 'de' } as DeployedNode] });
    render(<OnChainSpecs />);
    await settle();
    expect(document.querySelectorAll('.sy-post')).toHaveLength(1);
    const pages = within(screen.getByRole('navigation', { name: 'On-chain specs feed' }));
    expect(pages.getByRole('combobox', { name: 'Rows per page' })).toBeTruthy();
    expect((pages.getByRole('button', { name: 'Next page' }) as HTMLButtonElement).disabled).toBe(true);
    const flag = screen.getByRole('img', { name: 'Germany' });
    expect(flag.querySelector('img')?.getAttribute('src')).toContain('/de.svg');
    fireEvent.click(screen.getByRole('button', { name: 'Open node', description: 'alpha' }));
    expect(navigate).toHaveBeenCalledWith({ name: 'node-details', id: 'n1' });
    expect(document.querySelector('.sy-post a')?.getAttribute('href')).toBe('https://explorer.solana.com/tx/sig12345678901234?cluster=devnet');
  });
  it('keeps historical specs and their transaction when a node is gone', async () => {
    calls['events.list'] = vi.fn().mockResolvedValue([{ ...event, subtitle: '16 cores, 32768 MiB RAM' }]);
    render(<OnChainSpecs />);
    await settle();
    const post = within(screen.getByRole('listitem'));
    expect(post.getByText('alpha')).toBeTruthy();
    expect(post.getByText('16 cores, 32.00 GiB memory')).toBeTruthy();
    expect(post.getByRole('img', { name: 'Unknown' }).querySelector('.country-flag-unknown')).toBeTruthy();
    expect(post.queryByRole('button', { name: 'Open node' })).toBeNull();
    expect(post.getByRole('link').getAttribute('href')).toContain(event.txHash);
  });
  it('pages only published specs, remembers page size and clamps after a refresh', async () => {
    const posts = Array.from({ length: 28 }, (_, index) => ({ ...event, id: `specs-${index}`, title: `Specs reported on-chain: Node ${index + 1}` }));
    calls['events.list'] = vi.fn().mockResolvedValue([{ ...event, kind: 'withdraw-sent' }, ...posts]);
    let onChanged: () => void = () => undefined;
    calls['events.onChanged'] = vi.fn((notify: () => void) => {
      onChanged = notify;
      return () => undefined;
    });
    const mounted = render(<OnChainSpecs />);
    await settle();
    const feed = screen.getByRole('region', { name: 'On-chain specs feed' });
    const pager = within(within(feed).getByRole('navigation', { name: 'On-chain specs feed' }));
    expect(pager.getByText('1–10 of 28')).toBeTruthy();
    expect(within(feed).getAllByRole('listitem')).toHaveLength(10);
    const scroll = feed.querySelector('.sy-scroll') as HTMLDivElement;
    scroll.scrollTop = 80;
    const next = pager.getByRole('button', { name: 'Next page' }) as HTMLButtonElement;
    fireEvent.click(next);
    expect(scroll.scrollTop).toBe(0);
    expect(pager.getByText('11–20 of 28')).toBeTruthy();
    fireEvent.click(next);
    expect(pager.getByText('21–28 of 28')).toBeTruthy();
    expect(within(feed).getAllByRole('listitem')).toHaveLength(8);
    expect(next.disabled).toBe(true);
    fireEvent.change(pager.getByRole('combobox', { name: 'Rows per page' }), { target: { value: '25' } });
    expect(pager.getByText('1–25 of 28')).toBeTruthy();
    fireEvent.click(next);
    expect(pager.getByText('26–28 of 28')).toBeTruthy();
    calls['events.list'].mockResolvedValue(posts.slice(0, 21));
    onChanged();
    await settle();
    expect(pager.getByText('Page 1 of 1')).toBeTruthy();
    expect(within(feed).getAllByRole('listitem')).toHaveLength(21);
    mounted.unmount();
    render(<OnChainSpecs />);
    await settle();
    expect((screen.getByRole('combobox', { name: 'Rows per page' }) as HTMLSelectElement).value).toBe('25');
  });
  it('Deploy on the empty page', async () => {
    render(<OnChainSpecs />);
    await settle();
    await press(/Deploy a node/);
    expect(navigate).toHaveBeenCalledWith({ name: 'deploy-local' });
  });
  it('a list that cannot be read is not shown as "No specs posted yet"', async () => {
    calls['events.list'] = vi.fn().mockRejectedValue(new Error('boom'));
    render(<OnChainSpecs />);
    await settle();
    expect(screen.queryByText('No specs posted yet')).toBeNull();
    expect(unhandled).not.toHaveBeenCalled();
  });
});

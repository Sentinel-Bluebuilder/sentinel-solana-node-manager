import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { Topbar } from '../../src/renderer/src/components/Topbar';
import { Activity } from '../../src/renderer/src/screens/Activity';
import { DeployLocal } from '../../src/renderer/src/screens/DeployLocal';
import { Earnings } from '../../src/renderer/src/screens/Earnings';
import { ManageDocker } from '../../src/renderer/src/screens/ManageDocker';
import { Nodes } from '../../src/renderer/src/screens/Nodes';
import { Overview } from '../../src/renderer/src/screens/Overview';
import { Wallet } from '../../src/renderer/src/screens/Wallet';
import { WalletHistory } from '../../src/renderer/src/screens/WalletHistory';
import { WalletSetup } from '../../src/renderer/src/screens/WalletSetup';
import { WalletTransfer } from '../../src/renderer/src/screens/WalletTransfer';
import { claimFrom } from '../../src/renderer/src/lib/claim';
import { connectedTo, connectedToAll } from '../../src/renderer/src/lib/users';
import { batchFunding } from '../../src/renderer/src/lib/batch-pool';
import { GetStarted } from '../../src/renderer/src/components/GetStarted';
import { NodeDetails } from '../../src/renderer/src/screens/NodeDetails';
import { OnChainSpecs } from '../../src/renderer/src/screens/OnChainSpecs';
import { System } from '../../src/renderer/src/screens/System';
import { Usage } from '../../src/renderer/src/screens/Usage';
import { DeploySshBatch } from '../../src/renderer/src/screens/DeploySshBatch';
import { DEPLOY_MIN_DVPN, DEPLOY_MIN_SOL } from '../../src/renderer/src/components/DeploymentForm';
import { useApp } from '../../src/renderer/src/store/app';
import type { DeployedNode, NodeLiveStatus, WalletState } from '../../src/shared/types';

// Figures that were wrong on 2026-12-14 (docs/NUMBERS-SCREENS.md): an unread value shown as 0, an amount
// rounded up past what there is, and units that did not match their label.

const real = useApp.getState();
const ADDRESS = '4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T';
let answers: Record<string, unknown> = {};
const api = () => new Proxy({}, {
  get: (_t, group: string) => (group === 'platform' ? 'win32' : new Proxy({}, {
    get: (_g, method: string) => {
      if (/^on[A-Z]/.test(method)) return () => () => undefined;
      const key = `${group}.${method}`;
      if (key in answers) return async () => answers[key];
      if (key === 'network.node') return async () => ({ code: 'unknown', facts: { online: true, checkedAt: '', dns: [], route: [], ownRoute: [], missing: [] } });
      if (key === 'earnings.summary' || group === 'usage') return () => Promise.reject(new Error('not read'));
      return async () => (/testEscrow/.test(method) ? null : []);
    },
  })),
});
const node = (id: string, over: Partial<DeployedNode> = {}) => ({
  id, name: id, moniker: `name-${id}`, target: 'remote', host: `host-${id}`, status: 'online', createdAt: '2026-12-01T00:00:00.000Z', operatorAddress: ADDRESS, nodePda: ADDRESS,
  balanceDVPN: 0, balanceSOL: 0.05, registeredOnChain: true, serviceType: 'wireguard', port: 41000, gigabytePriceDVPN: 0.002, hourlyPriceDVPN: 0.001, ...over,
}) as unknown as DeployedNode;
const live = (id: string, over: Partial<NodeLiveStatus> = {}) => ({
  nodeId: id, reachable: true, answers: true, chainStatus: 'listed', sessions: 0, bytesIn: 0, bytesOut: 0, uptimeMs: 60_000, logTail: [], activeSubscriptions: [], linkedPlans: [], ...over,
}) as unknown as NodeLiveStatus;
const wallet = (over: Partial<WalletState> = {}) => ({ address: ADDRESS, balanceDVPN: 5, balanceSOL: 1, balanceReadAt: Date.now(), createdAt: null, hasMnemonic: true, ...over }) as WalletState;

function given(nodes: DeployedNode[], statuses: NodeLiveStatus[] = [], w: WalletState = wallet()): void {
  useApp.setState({
    ...real, navigate: vi.fn(), refreshStatus: vi.fn().mockResolvedValue(undefined), refreshNodes: vi.fn().mockResolvedValue(undefined), refreshWallet: vi.fn().mockResolvedValue(undefined),
    toasts: [], confirmPrompt: null, nodes, nodesRead: true, liveStatuses: Object.fromEntries(statuses.map((s) => [s.nodeId, s])), wallet: w,
  }, true);
}
beforeEach(() => {
  window.localStorage.clear();
  answers = { 'network.status': { facts: { publicIp: '203.0.113.9' }, verdict: { code: 'ports', sure: true, title: 'ports', body: '' } } };
  (window as unknown as { api: unknown }).api = api();
  Object.assign(HTMLElement.prototype, { showPopover: () => undefined, hidePopover: () => undefined });
});
afterEach(async () => {
  cleanup();
  await new Promise((r) => setTimeout(r, 0));
});
const show = async (page: React.ReactElement): Promise<string> => {
  cleanup();
  render(page);
  await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
  return document.body.textContent ?? '';
};
// The whole table row first: a node's name inside it is a button of its own.
const rowOf = (id: string) => {
  const name = screen.getAllByText(`name-${id}`)[0]!;
  return (name.closest('tr') ?? name.closest('button'))!.textContent ?? '';
};
const reading = (label: string) => screen.getByText(label).parentElement!.textContent ?? '';

describe('revenue that was not read is not 0', () => {
  it.each([
    ['nothing known', 0, {}, '—'],
    ['only the node key known', 0.25, {}, '0.25+'],
    ['read as 0', 0, { revenueDVPN: 0 }, '0.00'],
    ['closed on chain', 0.25, { chainStatus: 'not-found' }, '0.25'],
  ] as const)('%s', async (_what, key, status, text) => {
    given([node('a', { balanceDVPN: key })], [live('a', status as Partial<NodeLiveStatus>)]);
    await show(<Nodes />);
    expect(rowOf('a'), 'My Nodes').toContain(`${text} tDVPN`);
    expect(await show(<Wallet />), 'Wallet').toContain(`${text} tDVPN`);
  });
  it('no status yet is not 0 either', async () => {
    given([node('a')]);
    await show(<Nodes />);
    expect(rowOf('a')).toContain('— tDVPN');
  });
  it('Earnings: the strip and the row', async () => {
    answers['earnings.summary'] = {
      range: '30d', start: 0, end: 1, bucket: 'day', keys: ['all'], bars: [], earned: 0, byType: { p2p: 0, subscription: 0, unsorted: 0 }, bytes: 0, paid: 0, payouts: 0, lifetime: 0,
      firstAt: 1, updatedAt: Date.now(), hours: Array<number>(24).fill(0), coversRange: true,
    };
    given([node('a')], [live('a')]);
    const text = await show(<Earnings />);
    expect(text).toContain('Ready to withdraw (tDVPN)—');
    expect(screen.getByTitle('Revenue (unwithdrawn): Could not be read just now').textContent).toBe('—');
    given([node('a')], [live('a', { revenueDVPN: 0 })]);
    expect(await show(<Earnings report={{ name: 'earnings', tab: 'all' }} />)).toContain('Ready to withdraw (tDVPN)0.00');
  });
});

describe('an average per day and a 30-day estimate need a day on record', () => {
  const HOUR = 3_600_000;
  const fact = (label: string) => [...document.querySelectorAll('dt')].find((dt) => dt.textContent === label)?.nextElementSibling?.textContent;
  const ESTIMATE = 'Estimate for 30 days, at the rate of this range';
  it.each([
    ['2.8 hours', 2.8, '—', undefined],
    ['two days', 48, '0.50 GB', '15.00 GB'],
  ] as const)('%s', async (_what, age, perDay, data) => {
    const end = Date.now();
    const start = end - age * HOUR;
    const common = { range: 'all', start, end, bucket: 'day', keys: ['all'], bars: [], firstAt: start, updatedAt: end, hours: Array<number>(24).fill(0), coversRange: true };
    Object.assign(answers, { 'usage.nodes': [], 'usage.months': [], 'usage.users': { total: 0, rows: [], unnamed: { rx: 0, tx: 0, mixed: 0, seconds: 0, sessions: 0 } } });
    const use = { rx: 0, tx: 1e9, mixed: 0, seconds: 60, sessions: 1 };
    const none = { rx: 0, tx: 0, mixed: 0, seconds: 0, sessions: 0 };
    answers['usage.summary'] = {
      ...common, ...use, split: 'payment', measure: 'data', byPayment: { gb: use, hour: none, subscription: none, unknown: none }, byProtocol: [], leasedSeconds: 0, leaseProviders: 0, incompleteNodes: 0,
      people: { users: 1, fresh: 1, returning: 0, unnamed: 0, now: 0, nowUnnamed: 0, nowSessions: 0, nowNodes: 1, byPayment: { gb: 1, hour: 0, subscription: 0, unknown: 0 }, bars: [] },
    };
    given([node('a')], [live('a', { revenueDVPN: 0 })]);
    await show(<Usage report={{ name: 'usage', tab: 'History' }} />);
    expect([fact('Average per day'), fact(ESTIMATE)], 'Usage').toEqual([perDay, data]);
  });
});

describe('amounts that can be spent are never rounded up', () => {
  it('5.996 in the wallet reads 5.99 everywhere', async () => {
    given([node('a', { balanceDVPN: 5.996 })], [live('a', { revenueDVPN: 0 })], wallet({ balanceDVPN: 5.996 }));
    expect(await show(<Topbar />), 'top bar').toContain('5.99 tDVPN');
    expect(await show(<Wallet />), 'Wallet').not.toContain('6.00');
    expect(await show(<Overview />), 'Overview').not.toContain('6.00');
    await show(<Nodes />);
    expect(screen.getByRole('button', { name: /Claim all/ }).textContent).toContain('5.99');
  });
  it('a tiny balance is not 0.00', async () => {
    given([], [], wallet({ balanceDVPN: 0.004 }));
    expect(await show(<Topbar />), 'top bar').toContain('< 0.01 tDVPN');
    expect(await show(<Overview />), 'Overview').toContain('< 0.01');
  });
});

describe('bonds', () => {
  const bonds = () => reading('tDVPN in bonds');
  it.each([
    ['not read', [undefined, undefined], '—'],
    ['one of two read', [1, undefined], '1.00+'],
    ['read, one above the minimum', [1, 2.5], '3.50'],
  ] as const)('%s', async (_what, [a, b], text) => {
    given([node('a'), node('b')], [live('a', { bondDVPN: a }), live('b', { bondDVPN: b })]);
    await show(<Overview />);
    expect(bonds()).toBe(`tDVPN in bonds${text}`);
  });
});

describe('Claim all', () => {
  it('says what is sent and what stays', async () => {
    const n = node('a', { balanceDVPN: 5.996 });
    given([n], [live('a', { revenueDVPN: 0 })]);
    const confirm = vi.fn().mockResolvedValue(false);
    useApp.setState({ confirm });
    expect(await claimFrom([n])).toBe(false);
    expect(confirm.mock.calls[0]![0]).toMatchObject({
      withdrawalAmount: '5.99',
      body: 'SOL stays on each node for network fees.',
      confirmLabel: 'Withdraw',
    });
  });
});

describe('funding a deploy', () => {
  it('a wallet that was not read is not an empty one', async () => {
    answers['system.report'] = { osCompatible: true, memoryOk: true, dockerReachable: true, osLabel: 'Windows', memoryMb: 16_384, cpuCores: 8 };
    given([], [], wallet({ balanceDVPN: 0, balanceSOL: 0, balanceReadAt: undefined }));
    const text = await show(<DeployLocal />);
    expect(text).not.toContain('Short by');
    expect(text).toContain('Balance unavailable');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Checks' })); });
    expect(document.body.textContent).toContain('16.00 GiB RAM');
  });
  it('0.99996 tDVPN is short of the bond, and reads so', async () => {
    given([], [], wallet({ balanceDVPN: 0.99996, balanceSOL: 0.05999 }));
    const text = await show(<DeployLocal />);
    expect(text).toContain('0.99 available');
    expect(text).toContain('0.05 available');
  });
  it('a batch counts whole nodes for every balance', () => {
    for (let n = 1; n <= 1000; n++) {
      const sol = Number((n * 0.06).toFixed(9));
      expect(batchFunding(n, sol, n), `${n} nodes`).toEqual({ needSol: sol, needDvpn: n, ok: true, affordable: n });
      expect(batchFunding(n + 1, sol, n + 1).affordable, `${n} of ${n + 1}`).toBe(n);
    }
  });
});

describe('a first start while Solana does not answer', () => {
  const unread = () => wallet({ balanceDVPN: 0, balanceSOL: 0, balanceReadAt: undefined });
  it('asks for no money, and a deploy stays possible', async () => {
    answers['docker.overview'] = { reachable: true };
    given([], [], unread());
    const text = await show(<GetStarted />);
    expect(text).toContain('Balance not read yet');
    expect(text).not.toContain('Fund your wallet');
    for (const name of [/Deploy locally/, /Deploy via SSH/]) expect((screen.getByRole('button', { name }) as HTMLButtonElement).disabled).toBe(false);
  });
  it('a wallet read as empty does ask for it', async () => {
    answers['docker.overview'] = { reachable: true };
    given([], [], wallet({ balanceDVPN: 0.99999, balanceSOL: 0.05 }));
    const text = await show(<GetStarted />);
    expect(text).toContain('Now: 0.05 SOL, 0.99 tDVPN.');
    expect((screen.getByRole('button', { name: /Deploy locally/ }) as HTMLButtonElement).disabled).toBe(true);
  });
  it('a start of Docker that is refused says why', async () => {
    answers['docker.overview'] = { reachable: false };
    answers['docker.start'] = { started: false, error: 'Start it with systemctl.' };
    given([], [], unread());
    await show(<GetStarted />);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Start Docker Desktop/ })); await new Promise((r) => setTimeout(r, 5)); });
    expect(useApp.getState().toasts.at(-1)?.body).toBe('Start it with systemctl.');
  });
  it.each([['not read', unread(), 'Balance not read yet'], ['empty', wallet({ balanceDVPN: 0 }), 'Not funded yet'], ['enough', wallet(), 'Ready']] as const)('funding status: %s', async (_what, w, says) => {
    given([], [], w);
    answers['wallet.refreshBalance'] = w;
    await show(<WalletSetup />);
    expect(screen.getByText('Funding status').parentElement!.textContent).toContain(says);
  });
  it('a refresh by hand that fails says so, one in the background does not', async () => {
    given([], [], wallet());
    useApp.setState({ refreshWallet: real.refreshWallet });
    (window as unknown as { api: unknown }).api = { wallet: { refreshBalance: () => Promise.reject(new Error('429')) } };
    expect(await useApp.getState().refreshWallet()).toBe(false);
    expect(useApp.getState().toasts).toHaveLength(0);
    expect(await useApp.getState().refreshWallet(true)).toBe(false);
    expect(useApp.getState().toasts[0]?.title).toBe('The balance was not updated');
    expect(useApp.getState().wallet?.balanceDVPN).toBe(5);
  });
});

describe('a withdrawal', () => {
  it('reports what was really sent, not what the screen showed', async () => {
    const n = node('a', { balanceDVPN: 2 });
    given([n], [live('a', { revenueDVPN: 1 })]);
    useApp.setState({ confirm: vi.fn().mockResolvedValue(true) });
    answers['nodes.withdraw'] = { ok: true, txHash: 'x', amountDVPN: 3.4567 };
    await claimFrom([n]);
    expect(useApp.getState().toasts.at(-1)?.title).toBe('Withdrew 3.45 tDVPN from 1 node');
  });
  it('to another address is no income of the wallet, and no 0.00', async () => {
    answers['events.list'] = [{ id: 'e', kind: 'withdraw-sent', title: 'x', subtitle: '1.5 tDVPN to 9n55…', timestamp: new Date().toISOString(), amountDVPN: 0, txHash: 'abc', relatedNodeId: 'a' }];
    given([node('a')]);
    expect(await show(<Activity />)).not.toMatch(/0\.00|\+0/);
    expect(await show(<WalletHistory />)).not.toMatch(/0\.00|\+0/);
    expect(await show(<WalletHistory nodeId="a" />)).not.toMatch(/0 tDVPN|0\.00|\+0/);
  });
});

describe('Send', () => {
  const open = async (w: WalletState) => {
    given([], [], w);
    return show(<WalletTransfer wallet={w} onBusy={() => undefined} onTitle={() => undefined} onDone={() => undefined} />);
  };
  it('a very small maximum is written out and can be used', async () => {
    const text = await open(wallet({ balanceSOL: 0.000_901_88 }));
    expect(text).toContain('< 0.01 SOL after reserve');
    fireEvent.click(screen.getByRole('button', { name: 'Maximum SOL amount' }));
    expect((screen.getByLabelText('SOL amount') as HTMLInputElement).value).toBe('0.000001');
    expect(document.body.textContent).not.toContain('Enter a positive amount with up to 9 decimal places.');
  });
  it('a balance that was not read is not 0', async () => {
    const text = await open(wallet({ balanceDVPN: 0, balanceSOL: 0, balanceReadAt: undefined }));
    expect(text).toContain('— tDVPN available');
    expect(text).toContain('— SOL after reserve');
  });
});

describe('labels', () => {
  it('Docker memory counts in 1024s and says so', async () => {
    answers['docker.diskSpace'] = { images: { bytes: 999_996 }, containers: {}, volumes: {}, buildCache: {} };
    answers['docker.overview'] = { reachable: true, totalMemoryMb: 8192, ncpu: 4, containers: { total: 3, running: 1, paused: 0, stopped: 2 }, images: { count: 1, sizeBytes: 999_996 }, sentinelContainers: [], sentinelImages: [] };
    given([]);
    const text = await show(<ManageDocker />);
    expect(text).toMatch(/8\.00\s?GiB/);
    expect(text).toContain('1.00 MB');
  });
  it('Activity counts all events of a day, also when they go on on the next page', async () => {
    const at = new Date().toISOString();
    answers['events.list'] = Array.from({ length: 14 }, (_, i) => ({ id: `e${i}`, kind: 'node-started', title: 'x', timestamp: at }));
    given([]);
    await show(<Activity />);
    expect(within(screen.getByRole('table')).getByText('Today').textContent).toContain('14 events');
  });
});

// ─── Every screen with missing and old data ───

describe('missing and old data', () => {
  const Send = () => <WalletTransfer wallet={useApp.getState().wallet!} onBusy={() => undefined} onTitle={() => undefined} onDone={() => undefined} />;
  const PAGES = { Topbar, Overview, Nodes, Wallet, WalletHistory, Send, Earnings, Usage, Activity, System, ManageDocker, OnChainSpecs, DeployLocal, DeploySshBatch } as const;
  const day = 86_400_000;
  const fleet = (n: number) => Array.from({ length: n }, (_, i) => node(`n${i}`, { balanceDVPN: 0.01 }));
  const STATES: Array<[string, DeployedNode[], NodeLiveStatus[], WalletState | undefined]> = [
    ['no node', [], [], undefined],
    ['one node without a status', [node('a')], [], undefined],
    ['a check that failed', [node('a', { status: 'offline' } as never)], [live('a', { reachable: false, answers: false, sessionsUnread: true, uptimeMs: 0 } as never)], undefined],
    ['an amount remembered from yesterday', [node('a')], [live('a', { revenueDVPN: 0.5, revenueReadAt: Date.now() - day } as never)], undefined],
    ['a node being removed', [node('a', { removalStage: 'closing', registeredOnChain: false } as never)], [], undefined],
    ['fields missing from an old store', [node('a', { target: 'local', host: undefined, nodePda: undefined, registeredOnChain: undefined, balanceSOL: undefined } as never)], [], undefined],
    ['a wallet that was never read', [node('a')], [], wallet({ balanceDVPN: 0, balanceSOL: 0, balanceReadAt: undefined })],
    ['500 nodes', fleet(500), fleet(500).map((n) => live(n.id, { revenueDVPN: 0.02 })), undefined],
  ];
  it.each(STATES.flatMap(([what, nodes, statuses, w]) => Object.entries(PAGES).map(([page, Page]) => [page, what, Page, nodes, statuses, w] as const)))('%s: %s', async (_page, _what, Page, nodes, statuses, w) => {
    given([...nodes], [...statuses], w);
    answers['system.report'] = { osCompatible: true, memoryOk: true, dockerReachable: false, osLabel: 'Windows 11', memoryMb: 16384, cpuModel: 'cpu', cpuCores: 8 };
    expect(await show(<Page />)).not.toMatch(/NaN|undefined|Infinity|Invalid Date|\[object|null/);
  });
  it.each(STATES.filter(([, nodes]) => nodes.length === 1))('node page: %s', async (_what, nodes, statuses, w) => {
    given([...nodes], [...statuses], w);
    expect(await show(<NodeDetails id="a" />)).not.toMatch(/NaN|undefined|Infinity|Invalid Date|\[object|null/);
  });
  it('500 nodes add up to the same total on every page', async () => {
    given(fleet(500), fleet(500).map((n) => live(n.id, { revenueDVPN: 0.02 })));
    expect(await show(<Wallet />)).toContain('15.00');
    await show(<Nodes />);
    expect(screen.getByRole('button', { name: /Claim all/ }).textContent).toContain('15.00');
  });
  it('one unread node of three makes the total "at least"', async () => {
    given(['a', 'b', 'c'].map((id) => node(id, { balanceDVPN: 1 })), [live('a', { revenueDVPN: 1 }), live('b', { revenueDVPN: 1 }), live('c')]);
    expect(await show(<Wallet />)).toContain('5.00+');
  });
});

describe('who is connected now', () => {
  const at = (ms?: number) => live('a', { users: ['u1', 'u2'], sessions: 3, checkedAt: ms === undefined ? undefined : Date.now() - ms } as never);
  it('counts a reading of the last ten minutes only, like the Usage page', async () => {
    const { readFileSync } = await import('node:fs');
    expect(readFileSync('src/main/services/usage.ts', 'utf8')).toContain('NOW_LIMIT_MS = 10 * 60_000;');
    expect(connectedTo(at())).toMatchObject({ users: 2, sessions: 3 });
    expect(connectedTo(at(9 * 60_000))).toMatchObject({ users: 2, sessions: 3 });
    expect(connectedTo(at(11 * 60_000))).toBeUndefined();
    expect(connectedToAll([node('a')], { a: at(11 * 60_000) })).toBeUndefined();
  });
});

describe('the earnings of one node when nothing was read', () => {
  it('speaks of old figures only when there are some', async () => {
    const real = window.api;
    (window as unknown as { api: unknown }).api = new Proxy(real, { get: (o, g) => (g === 'earnings' ? new Proxy({}, { get: () => () => Promise.reject(new Error('down')) }) : Reflect.get(o, g)) });
    given([node('a')], [live('a')]);
    const text = await show(<NodeDetails id="a" section="Earnings" />);
    expect(text).toContain('The earnings could not be read');
    // Plans and leases moved to the node's Subscriptions tab, which carries its own line when Solana cannot be read.
    expect(text).not.toContain('may be old');
  });
});

describe('the fee of a withdrawal', () => {
  it.each([
    ['revenue on chain is moved first: two transactions', { revenueDVPN: 1 }, '< 0.01 SOL'],
    ['only the node key holds money: one transaction', { revenueDVPN: 0 }, '< 0.01 SOL'],
  ])('%s', async (_what, over, fee) => {
    given([node('a', { balanceDVPN: 0.25 })], [live('a', over)]);
    await show(<NodeDetails id="a" section="Overview" />);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^(payments)?Withdraw$/ })); });
    expect(document.body.textContent).toContain(`Network fee${fee}`);
  });
});

describe('the wallet of one node', () => {
  it('says the same as the overview of the node when its revenue was not read', async () => {
    given([node('a', { balanceDVPN: 0.25 })], [live('a')]);
    expect(await show(<NodeDetails id="a" section="Overview" />)).toContain('0.25+');
    expect(await show(<NodeDetails id="a" section="Wallet" />)).toContain('0.25+ tDVPN');
  });
});

describe('what a deploy costs', () => {
  it('is the same on screen as in the deploy itself', async () => {
    const { readFileSync } = await import('node:fs');
    const deploy = readFileSync('src/main/services/deploy.ts', 'utf8');
    const of = (name: string, text: string) => Number(new RegExp(`${name} = ([\\d._]+);`).exec(text)![1]!.replace(/_/g, ''));
    expect(Number((of('NODE_SEED_SOL', deploy) + of('DEPLOY_SOL_BUFFER', deploy)).toFixed(9))).toBe(DEPLOY_MIN_SOL);
    expect(of('NODE_BOND_BASE', readFileSync('src/main/services/chain.ts', 'utf8')) / 1e6).toBe(DEPLOY_MIN_DVPN);
    for (const n of [1, 3, 7, 10, 500, 1000]) {
      // A wallet with exactly enough covers all of them; one unit less covers one fewer.
      const sol = Number((n * DEPLOY_MIN_SOL).toFixed(9));
      expect(batchFunding(n, sol, n * DEPLOY_MIN_DVPN), `${n}`).toEqual({ needSol: sol, needDvpn: n * DEPLOY_MIN_DVPN, ok: true, affordable: n });
      expect(batchFunding(n, Number((sol - 1e-9).toFixed(9)), n)).toMatchObject({ ok: false, affordable: n - 1 });
      expect(batchFunding(n, sol, n - 0.000001)).toMatchObject({ ok: false, affordable: n - 1 });
    }
  });
});

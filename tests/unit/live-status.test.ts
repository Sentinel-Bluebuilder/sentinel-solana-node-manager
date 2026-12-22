import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import { IPC, type NodeLiveStatus } from '../../src/shared/types';

/**
 * The real status check (node-manager, dvpnctl, usage ledger, metrics) against a stand-in node: only
 * the container runtime, the chain, the wallet and the store are replaced. What a check sends to the
 * open pages, what the records say after it, and what counts as an open session.
 */

// Skipped (loudly) when better-sqlite3 was built for Electron and not for the test runner, as in earnings-ledger.test.ts.
function sqliteLoads(): string | undefined {
  try {
    const Database = createRequire(import.meta.url)('better-sqlite3');
    new Database(':memory:').close();
    return undefined;
  } catch (err) {
    return (err as Error).message.split('\n')[0];
  }
}
const broken = sqliteLoads();
if (broken) console.warn(`[live-status.test] SKIPPING: better-sqlite3 cannot load (${broken})`);
const describeMaybe = broken ? describe.skip : describe;

// ─── The stand-ins ───

interface Pushed { channel: string; payload: { wallet: string; nodeId: string; status: NodeLiveStatus } }
interface Row { id: string; status: string }
interface Host { running: boolean; login: boolean; sessions: unknown; inspect?: () => Promise<boolean>; logs?: () => Promise<string[]>; held?: 'paused' | 'restarting' }
const fake = vi.hoisted(() => ({
  pushed: [] as unknown[],
  onPush: undefined as ((channel: string) => void) | undefined,
  store: { wallet: { address: 'fixture-wallet' }, nodeWallets: {} as Record<string, string>, nodes: [] as unknown[], events: [] as unknown[], discoveredNodes: [] as unknown[] },
  hosts: new Map<string, unknown>(),
  ports: 'node-up',
  hostOpens: 0,
  writes: 0,
  balanceReadAt: undefined as number | undefined,
}));

vi.mock('electron', () => ({
  app: { getPath: () => process.env['SENTINEL_TEST_USERDATA'], isPackaged: true, getVersion: () => '0.0.0', getAppPath: () => '.' },
  safeStorage: { isEncryptionAvailable: () => false },
  BrowserWindow: {
    getAllWindows: () => [{
      webContents: {
        send: (channel: string, payload: unknown) => {
          fake.onPush?.(channel);
          fake.pushed.push({ channel, payload: structuredClone(payload) });
        },
      },
    }],
  },
}));
vi.mock('../../src/main/services/logger', () => ({ log: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() } }));
vi.mock('../../src/main/services/store', () => ({
  readStore: async () => fake.store,
  writeStore: async (next: typeof fake.store) => {
    fake.writes++;
    Object.assign(fake.store, next);
  },
}));
vi.mock('../../src/main/services/settings', () => ({ getSettings: async () => ({ nodeRefreshIntervalSec: 60 }) }));
vi.mock('../../src/main/services/payments', () => ({ checkPayments: () => undefined, resumePayments: async () => undefined }));
vi.mock('../../src/main/services/chain-read', () => ({
  chainClockOffset: async () => 0,
  chainSecondsAsLocal: (sec: number, offsetMs: number) => new Date(sec * 1000 - offsetMs).toISOString(),
  readAllNodeAccounts: async () => [],
  readLease: async () => undefined,
  readProgramParams: async () => ({ feeBps: 200, nodeListingTtlSeconds: 86_400 }),
  readNodeAccount: async (address: string) => ({
    slot: 1000,
    node: { address, status: 1, listedAt: Math.floor(Date.now() / 1000), revenue: 0, feesAccrued: 0, bond: 1_000_000, protocols: 1, prices: { perGb: 1, perHour: 1, leasePerHour: 1 }, uri: '' },
  }),
}));
vi.mock('../../src/main/services/wallet', () => ({ fetchBalances: async () => ({ dvpn: 0, sol: 0, dvpnBase: 0n, hasTokenAccount: false, dvpnReadAt: fake.balanceReadAt }) }));
vi.mock('../../src/main/services/cli-probe', () => ({ cliLayoutOf: async () => 'newer' }));
vi.mock('../../src/main/services/host-liveness', async (real) => ({ ...(await real<object>()), probeStatusPort: async () => fake.ports }));
vi.mock('../../src/main/services/node-runtime', () => ({
  localNodeDir: (id: string) => id,
  openRuntime: async (node: { id: string }) => {
    fake.hostOpens++;
    const host = fake.hosts.get(node.id) as Host;
    if (!host.login) throw new Error('No SSH login for this server.');
    return {
      kind: 'remote', label: node.id, imageTag: 'test:0.3.9',
      logs: async () => host.logs ? host.logs() : [],
      isRunning: async () => host.inspect ? host.inspect() : host.running,
      heldAfterCheck: () => host.held,
      close: async () => undefined,
      exec: async (cmd: string[]) => {
        if (cmd.includes('positions')) return { exitCode: 0, output: '[]' };
        if (!cmd.includes('sessions')) return { exitCode: 1, output: `not expected: ${cmd.join(' ')}` };
        if (cmd.includes('--page-size')) return { exitCode: 1, output: 'unknown flag: --page-size' };
        if (host.sessions instanceof Error) return { exitCode: 1, output: host.sessions.message };
        return { exitCode: 0, output: JSON.stringify(host.sessions) };
      },
    };
  },
}));

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const DAY_AGO = new Date(Date.now() - 86_400_000).toISOString();
// A server that was found down is remembered by its name, so every test has its own names.
let round = 0;
const node = (id: string) => ({
  id, name: id, moniker: id, target: 'remote', host: `n${id[0]}-${round}.test`, port: 41000, sshPort: 22, status: 'online', registeredOnChain: true,
  nodePda: `pda-${id}`, operatorAddress: `op-${id}`, createdAt: DAY_AGO, startedAt: DAY_AGO, balanceDVPN: 0, balanceSOL: 0,
});
const daemonRow = (r: Row) => ({
  id: r.id, status: r.status, subject: `sub-${r.id}`, created_at: Math.floor(Date.now() / 1000) - 60, updated_at: Math.floor(Date.now() / 1000),
  usage: { rx_bytes: 10, tx_bytes: 90, seconds: 60 },
});
const serve = (id: string, list: Row[] | Error, over: Partial<Host> = {}): void => {
  fake.hosts.set(id, { running: true, login: true, sessions: list instanceof Error ? list : list.map(daemonRow), ...over });
};

let tmp: string;
beforeEach(async () => {
  round++;
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'sentinel-live-'));
  process.env['SENTINEL_TEST_USERDATA'] = tmp;
  fake.pushed.length = 0;
  fake.onPush = undefined;
  fake.ports = 'node-up';
  fake.hostOpens = 0;
  fake.writes = 0;
  fake.balanceReadAt = undefined;
  fake.store.nodes = [node(A), node(B)];
  fake.store.nodeWallets = { [A]: fake.store.wallet.address, [B]: fake.store.wallet.address };
  fake.store.events = [];
  serve(A, [{ id: 'a1', status: 'active' }, { id: 'a2', status: 'active' }]);
  serve(B, [{ id: 'b1', status: 'active' }]);
  vi.resetModules();
});
afterEach(async () => {
  vi.useRealTimers();
  const { getDB } = await import('../../src/main/services/metrics');
  getDB()?.close();
  await fs.rm(tmp, { recursive: true, force: true });
});

const load = async () => {
  const usage = await import('../../src/main/services/usage');
  await usage.prepareUsage();
  const manager = await import('../../src/main/services/node-manager');
  /** What the Usage page says about this moment, for one node or for all. */
  const now = (nodeId?: string) => {
    const p = usage.usageSummary({ range: '24h', split: 'none', measure: 'data', filter: nodeId ? { nodeId: [nodeId] } : {} }).people;
    return { sessions: p.nowSessions, nodes: p.nowNodes };
  };
  return { manager, now };
};
type Manager = Awaited<ReturnType<typeof load>>['manager'];
const pushes = (id?: string): Pushed[] => (fake.pushed as Pushed[]).filter((p) => p.channel === IPC.NODES_LIVE_STATUS && (!id || p.payload.nodeId === id));

/** One pass of the background poll over both nodes; the open-session counts of the samples it saved. */
async function poll(manager: Manager): Promise<{ a: number[]; b: number[] }> {
  manager.startPoller();
  await (await import('../../src/main/services/scheduler')).runJob('nodes');
  await vi.waitFor(() => expect(new Set(pushes().map((p) => p.payload.nodeId)).size).toBe(2), { timeout: 5_000 });
  await new Promise((r) => setTimeout(r, 50));
  manager.stopPoller();
  const { history } = await import('../../src/main/services/metrics');
  const peers = (id: string) => history(id, '1h').map((s) => s.peers);
  return { a: peers(A), b: peers(B) };
}

// ─── No. 6 of the audit ───

describeMaybe('every check reaches the open pages', () => {
  it('one that a page or the command line asked for is sent once, as the caller got it', async () => {
    const { manager } = await load();
    const got = await manager.liveStatus(A);
    expect(got.sessions).toBe(2);
    expect(pushes()).toHaveLength(1);
    expect(pushes()[0]!.payload).toEqual({ wallet: fake.store.wallet.address, nodeId: A, status: structuredClone(got) });
  });

  it('callers at the same moment share one check and one message', async () => {
    const { manager } = await load();
    await Promise.all([manager.liveStatus(A), manager.liveStatus(A), manager.liveStatus(B)]);
    expect([pushes(A).length, pushes(B).length]).toEqual([1, 1]);
  });

  it('the records hold the new reading by the time the message leaves', async () => {
    const { manager, now } = await load();
    await manager.liveStatus(A);
    serve(A, [{ id: 'a1', status: 'active' }, { id: 'a2', status: 'closed' }]);
    const seen: unknown[] = [];
    fake.onPush = (channel) => {
      if (channel === IPC.NODES_LIVE_STATUS) seen.push(now(A));
    };
    await manager.liveStatus(A);
    expect(seen).toEqual([{ sessions: 1, nodes: 1 }]);
  });

  it('the poll sends one message per node, and saves the same count', async () => {
    const { manager } = await load();
    expect(await poll(manager)).toEqual({ a: [2], b: [1] });
    expect([pushes(A).length, pushes(B).length]).toEqual([1, 1]);
  });

  it('a good check clears the failed one of before an app restart', async () => {
    const { manager } = await load();
    await manager.updateNode(A, { lastError: { what: 'Status check', message: 'Timed out', at: 1 } });
    await manager.updateNode(B, { lastError: { what: 'Key cleanup on helper server', message: 'left', at: 1 } });
    await poll(manager);
    expect((await manager.getNode(A))?.lastError).toBeUndefined();
    expect((await manager.getNode(B))?.lastError?.message).toBe('left');
  });

  it('the poll saves nothing for a list that was not read, and a 0 for a node that is down', async () => {
    const { manager } = await load();
    serve(A, new Error('daemon busy'));
    serve(B, [], { running: false });
    expect(await poll(manager)).toEqual({ a: [], b: [0] });
  });
});

// ─── No. 7 of the audit ───

describeMaybe('a node that cannot be read leaves "connected now" at that check', () => {
  const ways: Array<[what: string, change: () => void, want: Partial<NodeLiveStatus>]> = [
    ['its container stopped', () => serve(A, [], { running: false }), { answers: false }],
    ['its session list failed', () => serve(A, new Error('daemon busy')), { answers: true, sessionsUnread: true }],
    ['no login, but the node API answers', () => serve(A, [], { login: false }), { answers: true, sessionsUnread: true }],
    ['no login, and the port refuses connections', () => { serve(A, [], { login: false }); fake.ports = 'node-down'; }, { publicEndpointDown: true, sessionsUnread: true }],
    ['no reply from the endpoint', () => { serve(A, [], { login: false }); fake.ports = 'unknown'; }, { reachable: false, sessionsUnread: true }],
    // Chaos engineOff (runs 50927196491, 50936464241): Docker stopped on the server; its port then gives no answer at all
    // (Docker's forwarding rules stay, its target is gone), and the node read "online" for ever.
    ['Docker stopped on the server, its port silent', () => {
      serve(A, [], { inspect: async () => { throw new Error('Docker is not running on nA. Start it on the server (sudo systemctl start docker) and try again.'); } });
      fake.ports = 'unknown';
    }, { answers: false }],
  ];
  it('distinguishes an unavailable local Docker engine from an unreadable container', async () => {
    const local = fake.store.nodes[0] as { target: string };
    local.target = 'local';
    const { manager } = await load();
    for (const [reason, unavailable] of [['desktop-not-running', true], ['permission-denied', undefined]] as const) {
      serve(A, [], { inspect: async () => { throw Object.assign(new Error('Docker check failed'), { reason }); } });
      const status = await manager.liveStatus(A, { fresh: true });
      expect(status.dockerUnavailable).toBe(unavailable);
      expect(status.answers).toBeUndefined();
    }
  });

  it.each(ways)('%s', async (_what, change, want) => {
    const { manager, now } = await load();
    await manager.liveStatus(A);
    await manager.liveStatus(B);
    expect(now()).toEqual({ sessions: 3, nodes: 2 });

    change();
    const s = await manager.liveStatus(A);
    expect(s).toMatchObject(want);
    expect(s.users).toBeUndefined();
    expect({ a: now(A), b: now(B), all: now() }).toEqual({ a: { sessions: 0, nodes: 0 }, b: { sessions: 1, nodes: 1 }, all: { sessions: 1, nodes: 1 } });

    fake.ports = 'node-up';
    serve(A, [{ id: 'a1', status: 'active' }, { id: 'a2', status: 'closed' }]);
    const back = await manager.liveStatus(A);
    expect([back.sessions, back.sessionsUnread]).toEqual([1, undefined]);
    expect(now()).toEqual({ sessions: 2, nodes: 2 });
  });
});

describeMaybe('status scan concurrency and evidence', () => {
  it('shares a scan between a background read and a simultaneous manual refresh', async () => {
    const { manager } = await load();
    let reply!: (running: boolean) => void;
    serve(A, [], { inspect: () => new Promise((resolve) => { reply = resolve; }) });
    const background = manager.liveStatus(A, { chainAgeMs: 60000 });
    await vi.waitFor(() => expect(reply).toBeTypeOf('function'));
    const manual = manager.liveStatus(A, { fresh: true });
    reply(true);
    expect(await manual).toBe(await background);
    expect(fake.hostOpens).toBe(1);
    expect(pushes(A)).toHaveLength(1);
  });

  it('does not publish the old container status after it is replaced', async () => {
    const { manager } = await load();
    let reply!: (running: boolean) => void;
    serve(A, [], { inspect: () => new Promise((resolve) => { reply = resolve; }) });
    const pending = manager.liveStatus(A);
    await vi.waitFor(() => expect(reply).toBeTypeOf('function'));
    await manager.updateNode(A, { runtimeId: 'replacement' });
    reply(false);
    expect(await pending).toMatchObject({ superseded: true });
    expect(pushes(A)).toHaveLength(0);
    expect((await manager.getNode(A))?.status).toBe('online');
  });

  it('does not turn a silent node endpoint into a host-wide outage', async () => {
    const { manager } = await load();
    await manager.updateNode(B, { host: (await manager.getNode(A))?.host, port: 41010 });
    serve(A, [], { login: false });
    fake.ports = 'unknown';
    const [silent, sibling] = await Promise.all([manager.liveStatus(A), manager.liveStatus(B)]);
    expect(silent).toMatchObject({ reachable: false, sessionsUnread: true });
    expect(silent.answers).toBeUndefined();
    expect(silent.serverDown).toBeUndefined();
    expect(sibling).toMatchObject({ answers: true, reachable: true });
    expect((await manager.getNode(A))?.status).toBe('online');
    expect(fake.store.events).toEqual([]);
  });

  // P3-1 (sweep-P): Docker reports a paused container, and one between two starts of a restart loop, as running.
  it.each(['paused', 'restarting'] as const)('a %s container is not a node that answers', async (held) => {
    const { manager } = await load();
    serve(A, [], { held });
    const s = await manager.liveStatus(A);
    expect(s).toMatchObject({ answers: false, reachable: false });
    expect(s.error).toMatch(held === 'paused' ? /paused/ : /keeps restarting/);
  });

  it('keeps a successful container check when reading logs fails', async () => {
    const { manager } = await load();
    serve(A, [], { logs: async () => { throw new Error('logs temporarily unavailable'); } });
    expect(await manager.liveStatus(A)).toMatchObject({ answers: true, reachable: true });
  });
});

// ─── No. 9 of the audit ───

describeMaybe('an open session is the same thing in the status, in the list and in the records', () => {
  it.each(['active', 'ACTIVE', 'closing', 'closed', 'pending', ''])('a session whose status is "%s"', async (state) => {
    const { manager, now } = await load();
    serve(A, [{ id: 'a1', status: 'active' }, { id: 'a2', status: state }]);
    const s = await manager.liveStatus(A);
    const listed = await manager.nodeSessions(A);
    const open = state.toLowerCase() === 'active' ? 2 : 1;
    expect({ status: s.sessions, rows: s.activeSubscriptions.length, bytes: s.bytesIn + s.bytesOut, list: listed.length, records: now(A).sessions })
      .toEqual({ status: open, rows: open, bytes: open * 100, list: open, records: open });
  });
});

// ─── Disk writes of a quiet check (data efficiency pass 3) ───

describeMaybe('a check where nothing changed', () => {
  it('saves nothing: the read-at times of an unchanged balance and revenue stay in memory', async () => {
    const { manager } = await load();
    const old = Date.now() - 20 * 60_000;
    Object.assign(fake.store.nodes[0] as object, { chainRevenueDVPN: 0, chainRevenueAt: new Date(old).toISOString(), keyBalanceReadAt: old });
    fake.balanceReadAt = Date.now();
    await manager.liveStatus(A);
    // store.json is rewritten whole (all nodes and up to 5,000 events) on each save: every 10 minutes per node for
    // two times shown in one column was about 4 saves a minute with 20 nodes.
    expect(fake.writes).toBe(0);
    expect(fake.pushed.filter((p) => (p as Pushed).channel === IPC.NODES_CHANGED)).toHaveLength(0);
    const n = fake.store.nodes[0] as { keyBalanceReadAt?: number; chainRevenueAt?: string };
    expect(n.keyBalanceReadAt).toBe(fake.balanceReadAt);
    expect(Date.parse(n.chainRevenueAt!)).toBeGreaterThan(old);
  });

  it('a changed balance is saved at once', async () => {
    const { manager } = await load();
    Object.assign(fake.store.nodes[0] as object, { balanceSOL: 1, keyBalanceReadAt: Date.now() - 60_000 });
    fake.balanceReadAt = Date.now();
    await manager.liveStatus(A);
    expect(fake.writes).toBeGreaterThan(0);
  });
});

// ─── Dead servers while nobody looks (data efficiency pass 3, scale: 50 servers down) ───

describeMaybe('a server that does not answer, while the window is hidden', () => {
  it('is tried at the hidden pace after 3 rounds without an answer, and every round again once the window shows', async () => {
    const { manager } = await load();
    const scheduler = await import('../../src/main/services/scheduler');
    for (const id of [A, B]) fake.hosts.set(id, { running: true, login: false, sessions: [] });
    fake.ports = 'unknown';
    const round = async (): Promise<number> => {
      const before = fake.hostOpens;
      await manager.pollNodesNow();
      return fake.hostOpens - before;
    };
    scheduler.setHidden(true);
    try {
      // Every round dialled every dead server, at the node pace, day and night: 50 dead servers were 50 SSH attempts
      // and 50 port probes a minute while nobody looked.
      const hidden = [await round(), await round(), await round(), await round(), await round()];
      expect(hidden).toEqual([2, 2, 2, 0, 0]);
    } finally {
      scheduler.setHidden(false);
    }
    expect(await round()).toBe(2); // shown again: every round
    // Control: a server that answers is never held back. A comes back; a round while shown finds it.
    serve(A, [{ id: 'a1', status: 'active' }]);
    expect(await round()).toBe(2);
    scheduler.setHidden(true);
    try {
      // A answers each round; B, tried just before while shown and still silent, is held back.
      expect([await round(), await round()]).toEqual([1, 1]);
    } finally {
      scheduler.setHidden(false);
    }
  });
});

// ─── Container logs only for the node page that shows them (data efficiency pass 3) ───

describeMaybe('the log tail of a background round', () => {
  it('is read only for the node whose page is open; a page or command that asks reads it as before', async () => {
    const { manager } = await load();
    const reads: string[] = [];
    for (const id of [A, B]) serve(id, [{ id: `${id[0]}1`, status: 'active' }], { logs: async () => { reads.push(id); return ['line 1', 'line 2']; } });
    const logTails = () => Object.fromEntries(pushes().map((p) => [p.payload.nodeId, p.payload.status.logTail.length]));
    // Nobody on a node page: every round read 60 lines of each node's container log, over Docker or SSH, and sent them
    // to the window with each status (Mac eff5: ~27 KB a status, 50-65 KB a minute with 2 nodes, hidden or not).
    await manager.pollNodesNow();
    expect(reads).toEqual([]);
    expect(logTails()).toEqual({ [A]: 0, [B]: 0 });
    // A's page is open: A's log is read each round, B's is not.
    manager.setViewedNode(A);
    fake.pushed.length = 0;
    await manager.pollNodesNow();
    expect(reads).toEqual([A]);
    expect(logTails()).toEqual({ [A]: 2, [B]: 0 });
    // Closed again; a page asking for B reads B's log as before.
    manager.setViewedNode(null);
    reads.length = 0;
    expect((await manager.liveStatus(B)).logTail).toEqual(['line 1', 'line 2']);
    expect(reads).toEqual([B]);
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import os from 'node:os';

// Row O6 of memory/TEST-MATRIX.md: uptime counts from the container's own start, not from the app's.
// 1. what both kinds of host read from Docker; 2. what the real status check makes of it.

const ID = '11111111-1111-4111-8111-111111111111';
const HOUR = 3_600_000;
const fake = vi.hoisted(() => ({
  inspect: (async () => ({})) as () => Promise<unknown>,
  remoteAnswer: '' as string,
  remoteInspect: { code: 0, stdout: '', stderr: '' },
  commands: [] as string[],
  connects: 0,
  ended: 0,
  clients: [] as Array<{ emit: (ev: string) => void }>,
  store: { nodes: [] as unknown[], events: [] as unknown[], discoveredNodes: [] as unknown[] },
  host: { running: true, since: undefined as undefined | (() => Promise<number | undefined>) },
}));

vi.mock('electron', () => ({
  app: { getPath: () => os.tmpdir(), isPackaged: true, getVersion: () => '0.0.0', getAppPath: () => '.' },
  safeStorage: { isEncryptionAvailable: () => false },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('../../src/main/services/logger', () => ({ log: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() } }));
vi.mock('../../src/main/services/store', () => ({
  readStore: async () => fake.store,
  writeStore: async (next: typeof fake.store) => {
    Object.assign(fake.store, next);
  },
}));
vi.mock('../../src/main/services/settings', () => ({ getSettings: async () => ({ nodeRefreshIntervalSec: 60 }) }));
vi.mock('../../src/main/services/payments', () => ({ checkPayments: () => undefined, resumePayments: async () => undefined }));
vi.mock('../../src/main/services/wallet', () => ({ fetchBalances: async () => ({ dvpn: 0, sol: 0, dvpnBase: 0n, hasTokenAccount: false }) }));
vi.mock('../../src/main/services/cli-probe', () => ({ cliLayoutOf: async () => 'newer' }));
vi.mock('../../src/main/services/chain-read', () => ({
  chainClockOffset: async () => 0,
  chainSecondsAsLocal: (sec: number, offsetMs: number) => new Date(sec * 1000 - offsetMs).toISOString(),
  readAllNodeAccounts: async () => [],
  readProgramParams: async () => ({ feeBps: 200, nodeListingTtlSeconds: 86_400 }),
  readNodeAccount: async (address: string) => ({
    slot: 1000,
    node: { address, status: 1, listedAt: Math.floor(Date.now() / 1000), revenue: 0, feesAccrued: 0, bond: 1_000_000, protocols: 1, prices: { perGb: 1, perHour: 1, leasePerHour: 1 }, uri: '' },
  }),
}));
vi.mock('../../src/main/services/docker', async (real) => ({
  ...(await real<object>()),
  withDockerTimeout: (fn: () => Promise<unknown>) => fn(),
  getClient: async () => ({ getContainer: () => ({ inspect: () => fake.inspect() }) }),
}));
vi.mock('../../src/main/services/ssh', async (real) => ({
  ...(await real<object>()),
  connectClient: async () => {
    fake.connects += 1;
    const handlers: Record<string, () => void> = {};
    const client = { end: () => { fake.ended += 1; }, destroy: () => undefined, on: (ev: string, fn: () => void) => { handlers[ev] = fn; return client; },
      once: (ev: string, fn: () => void) => { handlers[ev] = fn; return client; }, emit: (ev: string) => handlers[ev]?.() };
    fake.clients.push(client);
    return client;
  },
  runRemote: async (_client: unknown, command: string) => {
    fake.commands.push(command);
    if (command.includes('State.Running') && !command.includes('StartedAt')) return fake.remoteInspect;
    const stdout = command === 'id -u' ? '0\n' : command.includes('$HOME') ? '/root' : command.includes('StartedAt') ? fake.remoteAnswer : '';
    return { code: 0, stdout, stderr: '' };
  },
}));

describe('the start time Docker reports', () => {
  const runtime = async (target: 'local' | 'remote') => {
    const { openRuntime } = await vi.importActual<typeof import('../../src/main/services/node-runtime')>('../../src/main/services/node-runtime');
    return openRuntime({ id: ID, target, host: 'h.test' } as never, { host: 'h.test', port: 22, username: 'root' } as never);
  };
  const AT = '2026-12-13T12:44:09.122861024Z';
  const NEVER = '0001-01-01T00:00:00Z';

  it.each([
    ['running', { Running: true, StartedAt: AT }, Date.parse(AT)], ['stopped: the old start does not count', { Running: false, StartedAt: AT }, undefined],
    ['never started', { Running: true, StartedAt: NEVER }, undefined], ['unreadable', { Running: true, StartedAt: 'soon' }, undefined],
  ])('this computer: %s', async (_what, State, want) => {
    fake.inspect = async () => ({ State });
    expect(await (await runtime('local')).startedAtMs()).toBe(want);
  });

  it.each([
    ['running', `true_${AT}\n`, Date.parse(AT)], ['stopped: the old start does not count', `false_${AT}\n`, undefined], ['no container: nothing', '', undefined],
    ['never started', `true_${NEVER}`, undefined], ['a warning first, then the time', `WARNING: old client\ntrue_${AT}\n`, Date.parse(AT)], ['an error text', 'permission denied', undefined],
  ])('a server: %s', async (_what, answer, want) => {
    fake.remoteAnswer = answer;
    fake.commands.length = 0;
    expect(await (await runtime('remote')).startedAtMs()).toBe(want);
    expect(fake.commands.filter((c) => c.includes('StartedAt'))).toHaveLength(1);
  });

  it.each([
    ['3 h ahead', 3 * 3_600_000], ['3 h behind', -3 * 3_600_000], ['the same', 0],
  ])('a server whose clock is %s: the uptime is the server\'s own, not the difference of two clocks', async (_what, ahead) => {
    // The server says the container started 10 minutes before its own "now".
    const serverNow = Math.floor((Date.now() + ahead) / 1000);
    fake.remoteAnswer = `true_${new Date(serverNow * 1000 - 600_000).toISOString()}\n${serverNow}\n`;
    const since = (await (await runtime('remote')).startedAtMs())!;
    expect(Math.abs(Date.now() - since - 600_000)).toBeLessThan(2_000);
  });

  it('an answer without the server\'s time is read as before', async () => {
    fake.remoteAnswer = `true_${AT}\nnot-a-time\n`;
    expect(await (await runtime('remote')).startedAtMs()).toBe(Date.parse(AT));
  });

  it('this computer: the check reads the container once for whether it runs and since when (data efficiency pass 3)', async () => {
    let inspects = 0;
    fake.inspect = async () => {
      inspects += 1;
      return { State: { Running: true, StartedAt: AT } };
    };
    const rt = await runtime('local');
    expect(await rt.isRunning(true)).toBe(true);
    expect(await rt.startedAtMs()).toBe(Date.parse(AT));
    // Two inspects of the same container a round per node (Mac eff5: 100 in 25 min with 2 nodes).
    expect(inspects).toBe(1);
    // A runtime used later reads again: the answer is kept for one check only.
    expect(await (await runtime('local')).startedAtMs()).toBe(Date.parse(AT));
    expect(inspects).toBe(2);
  });

  it('requires explicit Docker evidence before calling a remote container stopped', async () => {
    const rt = await runtime('remote');
    try {
      fake.remoteInspect = { code: 1, stdout: '', stderr: 'permission denied by Docker' };
      await expect(rt.isRunning(true)).rejects.toThrow('permission denied');
      fake.remoteInspect = { code: 1, stdout: '', stderr: 'Error: No such container: node' };
      await expect(rt.isRunning(true)).resolves.toBe(false);
      fake.remoteInspect = { code: 0, stdout: 'true_false_false\n', stderr: 'Docker warning' };
      await expect(rt.isRunning(true)).resolves.toBe(true);
      expect(rt.heldAfterCheck?.()).toBeUndefined();
      // P3-1: Docker reports a paused container and one in a restart loop as running.
      fake.remoteInspect = { code: 0, stdout: 'true_true_false\n', stderr: '' };
      await expect(rt.isRunning(true)).resolves.toBe(true);
      expect(rt.heldAfterCheck?.()).toBe('paused');
      fake.remoteInspect = { code: 0, stdout: 'true_false_true\n', stderr: '' };
      await expect(rt.isRunning(true)).resolves.toBe(true);
      expect(rt.heldAfterCheck?.()).toBe('restarting');
      fake.remoteInspect = { code: 0, stdout: 'false_false_false\n', stderr: '' };
      await expect(rt.isRunning(true)).resolves.toBe(false);
      expect(rt.heldAfterCheck?.()).toBeUndefined();
    } finally {
      await rt.close();
    }
  });
});

describe('the background status read keeps its SSH connection (data efficiency pass 3)', () => {
  // eff5 lane 5, away, one node on a server: every 1-minute round opened a new SSH connection and ran `id -u` and
  // `printf $HOME` before its reads (25 handshakes in 25 min). A status read now reuses the server's connection.
  const creds = { host: 'h.test', port: 22, username: 'root' };
  const open = async (c: object, reuse: boolean) => {
    const { openRuntime } = await vi.importActual<typeof import('../../src/main/services/node-runtime')>('../../src/main/services/node-runtime');
    const rt = await openRuntime({ id: ID, target: 'remote', host: 'h.test' } as never, c as never, undefined, { reuse });
    await rt.close();
  };
  const probes = () => fake.commands.filter((c) => c === 'id -u' || c.includes('$HOME')).length;

  it('one connection and one login probe for many reads; a new login, a dropped connection or other work connect again', async () => {
    vi.resetModules();
    fake.connects = 0;
    fake.ended = 0;
    fake.commands.length = 0;
    for (let i = 0; i < 5; i++) await open(creds, true);
    expect(fake.connects).toBe(1);
    expect(probes()).toBe(2);
    expect(fake.ended).toBe(0);
    // Deploy, removal and other work keep their own connection, closed at the end.
    await open(creds, false);
    expect(fake.connects).toBe(2);
    expect(fake.ended).toBe(1);
    // Another node on the same server, with an equal login, shares it.
    await open({ ...creds }, true);
    expect(fake.connects).toBe(2);
    // A changed login for the server (Reconnect) is never answered on the old connection.
    const login = { ...creds, password: 'new' };
    await open(login, true);
    await open(login, true);
    expect(fake.connects).toBe(3);
    // The connection drops: the next read connects again.
    fake.clients[fake.clients.length - 1]!.emit('close');
    await open(login, true);
    expect(fake.connects).toBe(4);
  });
});

describe('uptime in the status', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.doMock('../../src/main/services/node-runtime', () => ({
      localNodeDir: (id: string) => id,
      openRuntime: async () => ({
        kind: 'local', label: 'test', imageTag: 'test:0.3.9',
        logs: async () => ['a line'],
        isRunning: async () => fake.host.running,
        close: async () => undefined,
        ...(fake.host.since ? { startedAtMs: fake.host.since } : {}),
        exec: async (cmd: string[]) => (cmd.includes('--page-size') ? { exitCode: 1, output: 'unknown flag: --page-size' } : { exitCode: 0, output: '[]' }),
      }),
    }));
    // The app itself started this node a day ago.
    const day = new Date(Date.now() - 24 * HOUR).toISOString();
    fake.store.nodes = [{ id: ID, name: 'a', moniker: 'a', target: 'local', port: 41000, status: 'online', registeredOnChain: true, nodePda: 'pda', operatorAddress: 'op', createdAt: day, startedAt: day, balanceDVPN: 0, balanceSOL: 0 }];
    fake.store.events = [];
  });
  afterEach(() => {
    vi.doUnmock('../../src/main/services/node-runtime');
  });
  const read = async (running: boolean, since?: () => Promise<number | undefined>) => {
    fake.host = { running, since };
    const { liveStatus } = await import('../../src/main/services/node-manager');
    return liveStatus(ID);
  };
  const near = (ms: number, want: number) => expect(Math.abs(ms - want), `${ms} against ${want}`).toBeLessThan(5_000);

  it('a container that restarted by itself counts from its own start', async () => {
    near((await read(true, async () => Date.now() - 2 * HOUR)).uptimeMs, 2 * HOUR);
  });
  it('one started before the app knew it counts from its own start too', async () => {
    near((await read(true, async () => Date.now() - 72 * HOUR)).uptimeMs, 72 * HOUR);
  });
  it('a server clock that runs ahead never gives a negative time', async () => {
    expect((await read(true, async () => Date.now() + HOUR)).uptimeMs).toBeGreaterThan(0);
  });
  it.each([
    ['cannot be read', async () => undefined],
    ['read fails', async () => { throw new Error('docker does not answer'); }],
  ])('the start time %s: no uptime, and the rest of the status is whole', async (_what, since) => {
    const s = await read(true, since as () => Promise<undefined>);
    expect(s).toMatchObject({ uptimeMs: 0, answers: true, reachable: true, chainStatus: 'listed', logTail: ['a line'], sessions: 0 });
    expect(s.sessionsUnread).toBeUndefined();
  });
  it('a container that is not running has no uptime', async () => {
    const since = vi.fn(async () => Date.now() - HOUR);
    expect(await read(false, since)).toMatchObject({ uptimeMs: 0, answers: false });
    expect(since).not.toHaveBeenCalled();
  });
});

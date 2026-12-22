import fs from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { sampleChainHealth, sampleRpcUsage, sampleSystemReport, sampleSystemStats } from '../../tools/report-simulation/workspace-data';
import { sampleRecovery } from '../../tools/report-simulation/recovery';
import { sampleNodeState } from '../../tools/report-simulation/node-state';
import type { SimulationState } from '../../src/shared/simulation-states';
import { serverAttention } from '../../src/shared/node-health';
import type { DeployedNode, NodeLiveStatus } from '../../src/shared/types';

describe('sample server recovery', () => {
  const identity = (label: string) => label;
  const now = Date.UTC(2026, 11, 16);
  const node = { id: 'managed', name: 'Managed', moniker: 'Managed', target: 'remote', host: 'sample.example', sshPort: 2222,
    createdAt: new Date(now).toISOString(), status: 'online', operatorAddress: 'operator', serviceType: 'wireguard', port: 20010,
    balanceDVPN: 0, gigabytePriceDVPN: 1, hourlyPriceDVPN: 1, priceMode: 'flat' } satisfies DeployedNode;
  const status = { nodeId: node.id, reachable: true, answers: true, checkedAt: now, chainStatus: 'listed',
    sessions: 0, bytesIn: 0, bytesOut: 0, uptimeMs: 0, logTail: [], activeSubscriptions: [], linkedPlans: [] } satisfies NodeLiveStatus;
  const sample = (variant: Parameters<typeof sampleRecovery>[0], state?: SimulationState) => {
    const changed = vi.fn();
    const nodes: DeployedNode[] = state ? [node] : [];
    const statuses = new Map<string, NodeLiveStatus>(state ? [[node.id, status]] : []);
    const overrides = new Map(state ? [[node.id, sampleNodeState(node, status, state, now)]] : []);
    return { ...sampleRecovery(variant, now, identity, identity, { nodes, statuses, overrides, changed }), changed, overrides };
  };

  it('supports empty, one-node and shared-server discovery without duplicating endpoints', () => {
    expect(sample('empty').servers()).toEqual([]);
    expect(sample('tiny').discovered()).toHaveLength(1);
    const fleet = sample('normal');
    expect(fleet.discovered()).toHaveLength(51);
    const waiting = fleet.servers().filter(server => server.discovered > 0);
    expect(waiting).toHaveLength(24);
    expect(waiting.slice(0, 3).map(server => server.discovered)).toEqual([2, 1, 1]);
    expect(fleet.connect('198.51.100.44', 22)).toMatchObject({ outcome: 'reconnected', adopted: ['Toronto 129', 'Toronto 130'] });
    expect(fleet.servers()[0]).toMatchObject({ discovered: 0, connected: true });
    const ids = fleet.displayed().map(node => node.id);
    expect(fleet.connect('198.51.100.44', 22)).toMatchObject({
      outcome: 'reconnected', adopted: [], alreadyListed: ['Toronto 130', 'Toronto 129'],
    });
    expect(fleet.displayed().map(node => node.id)).toEqual(ids);
    expect(fleet.discovered()).toHaveLength(49);
  });

  it('scales the recovery list and restores nodes on an IPv6 endpoint with a custom SSH port', () => {
    const fleet = sample('large');
    const waiting = fleet.servers().filter(server => server.discovered > 0);
    expect(waiting).toHaveLength(24);
    expect(new Set(waiting.map(server => `${server.host}:${server.port}`)).size).toBe(24);
    expect(fleet.discovered()).toHaveLength(51);
    expect(fleet.connect('2001:db8::73', 22).outcome).toBe('not-answering');
    expect(fleet.connect('2001:db8::73', 2222)).toMatchObject({ outcome: 'reconnected', adopted: ['Helsinki 150'] });
    expect(fleet.discovered()).toHaveLength(50);
  });

  it('keeps failed discoveries pending and retries the correct host and SSH port', () => {
    const fleet = sample('errors');
    expect(fleet.connect('198.51.100.58', 22).outcome).toBe('not-answering');
    expect(fleet.connect('198.51.100.58', 2222).outcome).toBe('not-answering');
    expect(fleet.connect('203.0.113.65', 22).outcome).toBe('wrong-login');
    expect(fleet.connect('203.0.113.72', 22).outcome).toBe('no-node-found');
    expect(fleet.discovered()).toHaveLength(5);
    expect(fleet.connect('198.51.100.58', 2222).adopted).toEqual(['Frankfurt 131']);
    expect(fleet.connect('203.0.113.65', 22).adopted).toEqual(['Sydney 132']);
    expect(fleet.connect('203.0.113.72', 22).outcome).toBe('no-node-found');
  });

  it('exercises all sample failure outcomes from the default dataset, including an exact-port trust reset', () => {
    const fleet = sample('normal');
    expect(fleet.connect('203.0.113.72', 22).outcome).toBe('no-node-found');
    expect(fleet.connect('203.0.113.84', 22).outcome).toBe('not-answering');
    expect(fleet.connect('203.0.113.84', 22).adopted).toEqual(['Amsterdam 136']);
    expect(fleet.connect('203.0.113.79', 22).outcome).toBe('error');
    expect(fleet.connect('203.0.113.79', 22).adopted).toEqual(['Paris 135']);
    expect(fleet.connect('203.0.113.76', 22).outcome).toBe('host-key-changed');
    fleet.forgetHostKey('203.0.113.76', 2222);
    expect(fleet.connect('203.0.113.76', 22).outcome).toBe('host-key-changed');
    fleet.forgetHostKey(' 203.0.113.76 ', 22);
    expect(fleet.connect('203.0.113.76', 22).adopted).toEqual(['Tokyo 134']);
    expect(sample('normal').connect('203.0.113.76', 22).outcome).toBe('host-key-changed');
  });

  it.each(['normal', 'large'] as const)('starts %s with wallet recovery and a connected managed server', variant => {
    const managed = { ...node, host: '192.0.2.80', sshPort: 22 };
    const fleet = sampleRecovery(variant, now, identity, identity, {
      nodes: [managed], statuses: new Map([[managed.id, status]]), overrides: new Map(), changed: vi.fn(),
    });
    expect(fleet.discovered()).toHaveLength(51);
    expect(fleet.statusAt(managed.id)?.sshDisconnected).toBeUndefined();
    expect(fleet.sshConnected(managed.id)).toBe(true);
    expect(fleet.servers()).toContainEqual(expect.objectContaining({ host: managed.host, listedWaiting: 0, connected: true }));
  });

  it.each(['normal', 'large'] as const)('seeds wallet recovery, login and offline warnings together in %s Simulation', variant => {
    const hosts = [2, 3, 4, 5, 6, 7, 8, 2, 2, 3];
    const nodes = hosts.map((host, i) => ({
      ...node, id: String(i), moniker: `Managed ${i}`, host: `192.0.2.${host}`, sshPort: host === 2 ? 2222 : 22,
    }));
    const statuses = new Map(nodes.map(node => [node.id, { ...status, nodeId: node.id }]));
    const fleet = sampleRecovery(variant, now, identity, identity, { nodes, statuses, overrides: new Map(), changed: vi.fn() });
    const attention = () => serverAttention(fleet.displayed(), Object.fromEntries(nodes.map(node => [node.id, fleet.statusAt(node.id)])));

    expect(fleet.discovered()).toHaveLength(51);
    expect(attention().login.endpoints).toEqual([
      { host: nodes[0].host, port: 2222, nodes: 3 },
      { host: nodes[1].host, port: 22, nodes: 2 },
    ]);
    expect(attention().down.hosts).toEqual(nodes.slice(2, 6).map(node => node.host));
    expect(fleet.sshConnected(nodes[6].id)).toBe(true);
    expect(fleet.connect(nodes[2].host, 22).outcome).toBe('not-answering');
    expect(fleet.connect(nodes[0].host, 22).outcome).toBe('not-answering');
    expect(fleet.connect(nodes[0].host, 2222)).toMatchObject({
      outcome: 'reconnected', alreadyListed: ['Managed 0', 'Managed 7', 'Managed 8'],
    });
    expect(attention().login.nodes).toBe(2);
    expect(fleet.connect(nodes[1].host, 22)).toMatchObject({
      outcome: 'reconnected', alreadyListed: ['Managed 1', 'Managed 9'],
    });
    expect(attention().login.nodes).toBe(0);
    expect(attention().down.hosts).toHaveLength(4);
    expect(fleet.discovered()).toHaveLength(51);
  });

  it('restores a listed node in place and sends its new status', () => {
    const fleet = sample('normal', 'sshLogin');
    expect(fleet.sshConnected('unknown')).toBe(false);
    expect(fleet.sshConnected(node.id)).toBe(false);
    expect(fleet.connect(node.host, 22).outcome).toBe('not-answering');
    expect(fleet.connect(' SAMPLE.EXAMPLE ', 2222).alreadyListed).toEqual(['Managed']);
    expect(fleet.nodeAt(node.id)).toMatchObject({ host: node.host, sshPort: 2222, operatorAddress: node.operatorAddress });
    expect(fleet.sshConnected(node.id)).toBe(true);
    expect(fleet.changed).toHaveBeenCalledWith([expect.objectContaining({ nodeId: node.id, reachable: true })]);
  });

  it.each(['serverDown', 'cleanupDown'] as const)('leaves %s unchanged until the sample state changes', state => {
    const fleet = sample('normal', state);
    for (let attempt = 0; attempt < 2; attempt++) expect(fleet.connect(node.host, 2222).outcome).toBe('not-answering');
    expect(fleet.nodeAt(node.id)?.simulationState).toBe(state);
    expect(fleet.sshConnected(node.id)).toBe(false);
    expect(fleet.changed).not.toHaveBeenCalled();
  });

  it('finishes pending cleanup through login, retry or explicit server removal', () => {
    const login = sample('normal', 'cleanupLogin');
    expect(login.servers()).toContainEqual(expect.objectContaining({ host: node.host, pendingRemoval: true, listedWaiting: 1 }));
    expect(login.retryRemoval(node.id)).toMatchObject({ ok: false, error: 'SSH login required' });
    expect(login.connect(node.host, 2222)).toMatchObject({ outcome: 'reconnected', message: 'Server cleanup finished.' });
    expect(login.nodeAt(node.id)).toBeUndefined();
    const retry = sample('normal', 'cleanupRetry');
    expect(retry.retryRemoval(node.id)).toEqual({ ok: true });
    expect(retry.nodeAt(node.id)).toBeUndefined();
    const down = sample('normal', 'cleanupDown');
    expect(down.retryRemoval(node.id)).toMatchObject({ ok: false, error: 'Server off' });
    expect(down.forgetServer(node.id)).toEqual({ ok: true });
    expect(down.nodeAt(node.id)).toBeUndefined();
  });

  it('retries a blocked close or continues to the bond stage when the server is gone', () => {
    const retry = sample('normal', 'retry');
    expect(retry.retryRemoval(node.id)).toEqual({ ok: true });
    expect(retry.nodeAt(node.id)).toMatchObject({ removalStage: 'unbonding' });
    const forget = sample('normal', 'retry');
    expect(forget.forgetServer(node.id)).toEqual({ ok: true, continues: true });
    expect(forget.nodeAt(node.id)).toMatchObject({ removalStage: 'unbonding', serverGone: true });
  });
});

// Regression (2026-12-15): `earnings.fees` was added to the app but not to the simulator, so the Fees page
// under review could only say that its details were not loaded.
describe('report simulator', () => {
  it('answers every earnings and usage call of the preload', () => {
    const preload = fs.readFileSync('src/preload/index.ts', 'utf8');
    const simulator = fs.readFileSync('tools/report-simulation/main.ts', 'utf8');
    const called = [...new Set([...preload.matchAll(/invoke\(\s*IPC\.((?:EARNINGS|USAGE)_\w+)/g)].map((match) => match[1]))];
    expect(called).toContain('EARNINGS_FEES');
    expect(called.filter((channel) => !simulator.includes(`handle(IPC.${channel},`))).toEqual([]);
  });

  it('answers the route reads that previously left hardware, CLI, RPC and node panels empty', () => {
    const simulator = fs.readFileSync('tools/report-simulation/main.ts', 'utf8');
    const channels = [
      'SYSTEM_REPORT', 'SYSTEM_LIVE_STATS_START', 'SYSTEM_LIVE_STATS_STOP', 'RPC_USAGE',
      'RPC_OLD_NODES', 'CHAIN_HEALTH', 'CLI_COMMANDS', 'CLI_EXEC', 'SSH_TEST', 'DEPLOY_STATUS',
      'NETWORK_NODE', 'NETWORK_CHECK_PORT', 'RELAY_STATUS', 'NODES_HISTORY', 'NODES_LOGS',
      'NODES_INSPECT', 'EVENTS_LIST', 'TEST_ESCROW_STATUS',
      'SIMULATION_CONNECT_SERVER', 'NODES_SSH_STATUS', 'NODES_DISCOVERED', 'NODES_DISCOVER', 'NODES_RECOVERY_SERVERS',
      'SSH_FORGET_HOST_KEY', 'NODES_RETRY_REMOVAL', 'NODES_FORGET_SERVER',
    ];
    expect(channels.filter(channel => !simulator.includes(`handle(IPC.${channel},`))).toEqual([]);
  });

  it('reports consistent simulated hardware and RPC usage', () => {
    const now = Date.UTC(2026, 11, 16);
    const report = sampleSystemReport('win32', true);
    const stats = sampleSystemStats(report, now);
    expect(stats.cpuPerCorePct).toHaveLength(report.cpuCores);
    expect(stats.cpuLoadPct).toBeGreaterThan(0);
    expect(stats.freeMemoryMb + stats.usedMemoryMb).toBe(report.memoryMb);
    expect(sampleSystemReport('win32', false).dockerReason).toBe('desktop-not-running');

    const urls = ['https://api.devnet.solana.com', 'https://example.com/solana'];
    const health = sampleChainHealth(urls);
    const usage = sampleRpcUsage(urls, now);
    expect(health.map(server => server.rpcUrl)).toEqual(urls);
    expect(usage.fromMemory).toBeGreaterThan(0);
    for (const server of usage.servers) {
      expect(Object.values(server.methods).reduce((total, method) => total + method.calls, 0)).toBe(server.calls);
      expect(Object.values(server.lanes).reduce((total, calls) => total + calls, 0)).toBe(server.calls);
    }
  });
});

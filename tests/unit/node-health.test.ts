import { describe, expect, it, vi } from 'vitest';
import { DEPLOY_VERIFICATION_MS, keepDeployVerification, nodeHealth, serverAttention, verifiedDeployStatus } from '../../src/shared/node-health';
import type { DeployedNode, NodeLiveStatus } from '../../src/shared/types';

vi.mock('../../src/main/services/logger', () => ({ log: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() } }));
const { errorProvesInternet } = await import('../../src/main/services/host-liveness');

const NOW = Date.parse('2026-12-12T12:00:00Z');
const FUTURE = '2026-12-13T00:00:00Z';
const PAST = '2026-12-12T00:00:00Z';
type N = Pick<DeployedNode, 'id' | 'status' | 'removalStage' | 'registeredOnChain' | 'startedAt' | 'target' | 'host'>;
const node = (o: Partial<N> = {}): N => ({ id: 'a', status: 'online', registeredOnChain: true, target: 'remote', host: '10.0.0.1', ...o });
const state = (n: N, live?: Partial<NodeLiveStatus>) => nodeHealth(n, live as NodeLiveStatus | undefined, NOW).state;

describe('nodeHealth', () => {
  it('keeps the verified deployment result through an incomplete first read, then accepts real evidence', () => {
    const verification = { checkedAt: NOW, listedAt: new Date(NOW).toISOString(), listingExpiresAt: FUTURE, publicReachable: true };
    const seed = verifiedDeployStatus('a', verification);
    const incomplete = { ...seed, checkedAt: NOW + 1, answers: undefined, reachable: false, deploymentVerification: undefined };
    const pending = { ...incomplete, checkedAt: NOW - 1, deploying: true };
    expect(state(node(), pending)).toBe('starting');
    expect(state(node(), keepDeployVerification(pending, verification, NOW))).toBe('online');
    expect(state(node(), keepDeployVerification(incomplete, verification, NOW + 1))).toBe('online');
    expect(keepDeployVerification(incomplete, verification, NOW + DEPLOY_VERIFICATION_MS)).toBe(incomplete);
    const unresolvedRelay = { ...seed, relayUnknown: true };
    expect(nodeHealth(node(), unresolvedRelay, NOW).state).toBe('online');
    expect(nodeHealth(node(), unresolvedRelay, NOW + DEPLOY_VERIFICATION_MS).state).toBe('unknown');
    const down = { ...incomplete, answers: false, serverDown: true };
    expect(state(node(), keepDeployVerification(down, verification, NOW + 1))).toBe('server-down');
    const absent = { ...incomplete, answers: true, chainStatus: 'not-found', chainCheckedAt: NOW - 1_000 };
    expect(state(node(), keepDeployVerification(absent, verification, NOW + 1))).toBe('online');
    expect(state(node(), keepDeployVerification({ ...absent, chainCheckedAt: NOW + 1 }, verification, NOW + 1))).toBe('closed');
  });
  it('distinguishes a verified public endpoint from a failed or unavailable public check', () => {
    const verification = { checkedAt: NOW, listedAt: new Date(NOW).toISOString(), listingExpiresAt: FUTURE };
    const blocked = verifiedDeployStatus('a', { ...verification, publicReachable: false });
    const unverified = verifiedDeployStatus('a', verification);
    expect(nodeHealth(node(), blocked, NOW).label).toBe('Users cannot connect');
    expect(nodeHealth(node(), unverified, NOW).label).toBe('Listed');
    expect([blocked.reachable, unverified.reachable, unverified.sessionsUnread]).toEqual([false, false, true]);
  });
  it('a listing alone never reads Online', () => {
    expect(state(node(), { chainStatus: 'listed', listingExpiresAt: FUTURE })).toBe('unknown');
    // Running and listed, and still nobody gets in: the relay in front of it is not connected.
    expect(state(node({ target: 'local' }), { chainStatus: 'listed', listingExpiresAt: FUTURE, answers: true, relayDown: true })).toBe('node-down');
    expect(state(node({ target: 'local' }), { chainStatus: 'listed', listingExpiresAt: FUTURE, answers: true, usersBlocked: true })).toBe('node-down');
    expect(state(node(), { chainStatus: 'listed', listingExpiresAt: FUTURE, answers: false, serverDown: true })).toBe('server-down');
  });
  it('a node that answers is Online, also when the chain could not be read', () => {
    expect(state(node(), { answers: true, chainStatus: 'listed', listingExpiresAt: FUTURE })).toBe('online');
    expect(state(node({ status: 'error' }), { answers: true })).toBe('online');
  });
  it('running but unlisted is "Not listed", not down', () => {
    expect(state(node(), { answers: true, chainStatus: 'listed', listingExpiresAt: PAST })).toBe('not-listed');
    expect(state(node(), { answers: true, chainStatus: 'delisted' })).toBe('not-listed');
  });
  it('tells a dead node from a dead server', () => {
    expect(state(node(), { answers: false })).toBe('node-down');
    // A server that is off is no failure, and removing the node is not the advice.
    const off = nodeHealth(node(), { answers: false, serverDown: true }, NOW);
    expect(off).toMatchObject({ label: 'Server off', tone: 'neutral' });
    expect(off.detail).not.toMatch(/remove|bond/i);
  });
  it('Starting only for the first five minutes', () => {
    expect(state(node({ startedAt: new Date(NOW - 60_000).toISOString() }), { answers: false })).toBe('starting');
    expect(state(node({ startedAt: new Date(NOW - 600_000).toISOString() }), { answers: false })).toBe('node-down');
    expect(state(node({ status: 'loading', startedAt: PAST }), {})).toBe('unknown');
    expect(state(node({ status: 'loading', startedAt: PAST }))).toBe('unknown');
    expect(state(node({ status: 'loading', startedAt: FUTURE }))).toBe('unknown');
  });
  it('stopped, unfinished and removing nodes say so', () => {
    expect(state(node({ status: 'offline' }), { answers: false, serverDown: true })).toBe('stopped');
    // No chain answer yet: a node on chain may be closed elsewhere, so it is not called stopped (with Start) yet.
    expect(state(node({ status: 'offline' }), undefined)).toBe('checking');
    expect(state(node({ status: 'offline', registeredOnChain: false }), undefined)).toBe('stopped');
    expect(state(node({ status: 'error', registeredOnChain: false }), { answers: false })).toBe('deploy-failed');
    expect(state(node({ removalStage: 'stop' }), { answers: true })).toBe('removing');
    expect(state(node())).toBe('checking');
  });
});

describe('serverAttention (the My Nodes banner)', () => {
  it('asks for a login only where the server answers', () => {
    const nodes = [node({ id: 'a' }), node({ id: 'b' }), node({ id: 'c', host: '10.0.0.2' }), node({ id: 'd', target: 'local', host: undefined }), node({ id: 'e', host: '10.0.0.3' })];
    const r = serverAttention(nodes, {
      a: { answers: false, serverDown: true, sshDisconnected: true },
      b: { answers: false, serverDown: true, sshDisconnected: true },
      c: { answers: true, sshDisconnected: true },
      d: { answers: false },
      // e: not checked yet, so nothing is claimed about it
    });
    expect(r.login).toEqual({ endpoints: [{ host: '10.0.0.2', port: 22, nodes: 1 }], nodes: 1 });
    expect(r.down.hosts).toEqual(['10.0.0.1']);
    expect(r.down.nodes.map((n) => n.id)).toEqual(['a', 'b']);
  });

  it('counts separate SSH ports on one address as separate login targets', () => {
    const away = { answers: true, sshDisconnected: true };
    const nodes = [node({ id: 'a' }), node({ id: 'b', sshPort: 2222 }), node({ id: 'c', sshPort: 2222 })];
    expect(serverAttention(nodes, { a: away, b: away, c: away }).login).toEqual({
      endpoints: [{ host: '10.0.0.1', port: 22, nodes: 1 }, { host: '10.0.0.1', port: 2222, nodes: 2 }],
      nodes: 3,
    });
  });

  it('asks for no login to a server that is gone, or for a node that only waits for its bond', () => {
    const away = { answers: false, sshDisconnected: true };
    const cleanup = { reason: 'Server down', at: 1, serverDown: true };
    const nodes = [node({ id: 'a', removalStage: 'unbonding' }), { ...node({ id: 'd', removalStage: 'sweep', host: '10.0.0.4' }), pendingHostCleanup: cleanup }, { ...node({ id: 'b', removalStage: 'redeem' }), serverGone: true }, node({ id: 'c', removalStage: 'sweep', host: '10.0.0.2' })];
    expect(serverAttention(nodes, { a: away, b: away, c: away, d: away }).login).toEqual({ endpoints: [{ host: '10.0.0.2', port: 22, nodes: 1 }], nodes: 1 });
  });
});

it('a throttled RPC proves this computer is online; a dead network does not', () => {
  expect(errorProvesInternet('429 Too Many Requests')).toBe(true);
  expect(errorProvesInternet('fetch failed: getaddrinfo ENOTFOUND api.devnet.solana.com')).toBe(false);
});

it('a node closed on chain reads Closed, whatever the app last stored', () => {
  expect(state(node({ status: 'offline', target: 'local' }), { answers: false, chainStatus: 'not-found' })).toBe('closed');
  expect(state(node(), { answers: false, serverDown: true, chainStatus: 'not-found' })).toBe('closed');
  // Right after a deploy a lagging RPC may not return the new account yet.
  expect(state(node({ startedAt: new Date(NOW - 30_000).toISOString() }), { chainStatus: 'not-found' })).not.toBe('closed');
});

describe('a node that does not answer while Docker may be off', () => {
  const OFF = 'Docker is not running on this computer, so the node is off.';
  const local = (o: Partial<N> = {}) => node({ target: 'local', host: undefined, ...o });
  const read = (n: N, error?: string) => nodeHealth(n, { answers: false, error } as NodeLiveStatus, NOW);

  it('this computer, Docker off: says so, and never advises a restart', () => {
    for (const status of ['online', 'error'] as const) {
      const h = read(local({ status }), OFF);
      expect(h).toMatchObject({ state: 'node-down', label: 'Waiting for Docker', tone: 'neutral' });
      expect(h.detail).toContain('Start Docker');
      expect(h.detail).not.toContain('Restart');
    }
  });
  it.each([undefined, 'The container has stopped.'])('this computer, another reason (%s): Node down, Press Restart', (error) => {
    const h = read(local(), error);
    expect(h).toMatchObject({ state: 'node-down', label: 'Node down' });
    expect(h.detail).toContain('Press Restart');
  });
  it('a server node is never waiting for the Docker of this computer', () => {
    expect(read(node(), OFF)).toMatchObject({ state: 'node-down', label: 'Node down' });
  });
  it('a node the user stopped, closed or is removing keeps its own state', () => {
    expect(read(local({ status: 'offline' }), OFF).state).toBe('stopped');
    expect(read(local({ removalStage: 'unbonding' } as Partial<N>), OFF).state).toBe('removing');
    expect(nodeHealth(local(), { answers: false, error: OFF, chainStatus: 'not-found' } as NodeLiveStatus, NOW).state).toBe('closed');
  });
});

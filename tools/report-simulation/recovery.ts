import { forgetServerStep } from '../../src/main/services/validate';
import type { AdoptHostResultView, DeployedNode, DiscoveredNodeView, NodeLiveStatus, RecoveryHostOutcome, RecoveryServerView } from '../../src/shared/types';
import { sampleNodeState } from './node-state';
import type { SeedVariant } from './seed';

type Failure = Exclude<RecoveryHostOutcome, 'reconnected'>;
type SampleNode = DiscoveredNodeView & { city: string; country: string; port: number };
type ServerSpec = {
  host: string;
  port: number;
  nodes: SampleNode[];
  simulationExample?: string;
  discoverable?: false;
  firstFailure?: Failure;
  failure?: Failure;
};

type SampleFleet = {
  nodes: DeployedNode[];
  statuses: Map<string, NodeLiveStatus>;
  overrides: Map<string, ReturnType<typeof sampleNodeState>>;
  changed: (restored?: NodeLiveStatus[]) => void;
};

const endpoint = (host: string, port: number) => `${host.trim().toLowerCase()}:${port}`;

export function sampleRecovery(variant: SeedVariant, end: number, address: (label: string) => string, signature: (label: string) => string,
  { nodes, statuses, overrides, changed }: SampleFleet) {
  const makeNode = (number: number, city: string, country: string, host?: string): SampleNode => ({
    operatorAddress: address('recovery-operator' + number),
    moniker: `${city} ${number}`,
    fundTx: signature('recovery-funding' + number),
    fundedAt: new Date(end - 3 * 86_400_000).toISOString(),
    nodePda: address('recovery-node' + number),
    chainStatus: 1,
    host,
    checkedAt: new Date(end).toISOString(),
    city,
    country,
    port: 41_000 + (number - 129) * 5,
  });

  const toronto = '198.51.100.44';
  const frankfurt = '198.51.100.58';
  const sydney = '203.0.113.65';
  const singapore = '203.0.113.72';
  const specs: ServerSpec[] = [];
  if (variant !== 'empty') {
    specs.push({ host: toronto, port: 22, nodes: [makeNode(129, 'Toronto', 'CA', toronto)] });
  }
  if (variant !== 'empty' && variant !== 'tiny') {
    const showErrors = variant === 'errors';
    specs[0].nodes.push(makeNode(130, 'Toronto', 'CA', toronto));
    specs.push({ host: frankfurt, port: 2222, nodes: [makeNode(131, 'Frankfurt', 'DE', frankfurt)],
      firstFailure: showErrors ? 'not-answering' : undefined, simulationExample: showErrors ? 'Not answering on the first attempt' : undefined });
    specs.push({ host: sydney, port: 22, nodes: [makeNode(132, 'Sydney', 'AU', sydney)], firstFailure: 'wrong-login', simulationExample: 'Wrong login on the first attempt' });
    const tokyo = '203.0.113.76';
    const paris = '203.0.113.79';
    const amsterdam = '203.0.113.84';
    specs.push(
      { host: singapore, port: 22, nodes: showErrors ? [makeNode(133, 'Singapore', 'SG', singapore)] : [],
        failure: 'no-node-found', simulationExample: 'No node found' },
      { host: tokyo, port: 22, nodes: [makeNode(134, 'Tokyo', 'JP', tokyo)], discoverable: false,
        failure: 'host-key-changed', simulationExample: 'Server key changed' },
      { host: paris, port: 22, nodes: [makeNode(135, 'Paris', 'FR', paris)], discoverable: false,
        firstFailure: 'error', simulationExample: 'Discovery fails on the first attempt' },
      { host: amsterdam, port: 22, nodes: [makeNode(136, 'Amsterdam', 'NL', amsterdam)], discoverable: false,
        firstFailure: 'not-answering', simulationExample: 'Not answering on the first attempt' },
    );
  }

  if (variant === 'normal' || variant === 'large') {
    let number = 137;
    const addServer = (host: string, port: number, city: string, country: string, count: number) => {
      specs.push({ host, port, nodes: Array.from({ length: count }, () => makeNode(number++, city, country, host)) });
    };
    addServer('192.0.2.46', 22, 'London', 'GB', 3);
    addServer('192.0.2.53', 2201, 'New York', 'US', 2);
    addServer('192.0.2.62', 22, 'São Paulo', 'BR', 2);
    addServer('192.0.2.73', 2222, 'Mumbai', 'IN', 1);
    addServer('192.0.2.81', 22, 'Seoul', 'KR', 2);
    addServer('192.0.2.93', 22, 'Johannesburg', 'ZA', 1);
    addServer('192.0.2.108', 2290, 'Stockholm', 'SE', 2);
    addServer('2001:db8::73', 2222, 'Helsinki', 'FI', 1);
    addServer('dublin-recovery-gateway.example', 22, 'Dublin', 'IE', 3);
    const regions = [
      ['Madrid', 'ES'], ['Milan', 'IT'], ['Warsaw', 'PL'], ['Prague', 'CZ'], ['Oslo', 'NO'], ['Zurich', 'CH'],
      ['Mexico City', 'MX'], ['Santiago', 'CL'], ['Auckland', 'NZ'], ['Jakarta', 'ID'], ['Manila', 'PH'], ['Cape Town', 'ZA'],
    ];
    for (const [index, [city, country]] of regions.entries()) {
      addServer(`192.0.2.${160 + index}`, index % 3 === 0 ? 2222 : 22, city, country, 1 + index % 4);
    }
  }

  if (variant === 'normal' || variant === 'large') {
    // Give the default Node actions dialog real examples from the managed fleet as well as wallet history.
    const managed = nodes.flatMap(node => {
      const live = statuses.get(node.id);
      if (node.target !== 'remote' || !node.host || node.status !== 'online' || !live?.answers || overrides.has(node.id)) return [];
      return [{ node, live, host: node.host.toLowerCase() }];
    });
    // Keep at least one remote host online, and give every sampled node on a host the same warning.
    const hosts = [...new Set(managed.map(item => item.host))].slice(0, -1);
    const loginHosts = new Set(hosts.slice(0, 2));
    const offlineHosts = new Set(hosts.slice(2, 6));
    for (const { node, live, host } of managed) {
      const state = loginHosts.has(host) ? 'sshLogin' : offlineHosts.has(host) ? 'serverDown' : undefined;
      if (state) overrides.set(node.id, sampleNodeState(node, live, state, end));
    }
  }

  const attempted = new Set<ServerSpec>();
  const trusted = new Set<ServerSpec>();
  const specAt = (key: string) => specs.find(server => endpoint(server.host, server.port) === key);
  const displayed = () => nodes.map(node => overrides.get(node.id)?.node ?? node);
  const nodeAt = (id: string) => overrides.get(id)?.node ?? nodes.find(node => node.id === id);
  const statusAt = (id: string) => overrides.get(id)?.status ?? statuses.get(id);
  const isDown = (node: DeployedNode) => statusAt(node.id)?.serverDown || node.pendingHostCleanup?.serverDown;
  const sshConnected = (node: DeployedNode) => Boolean(node.target === 'remote' && node.host && !node.serverGone &&
    !isDown(node) && !statusAt(node.id)?.sshDisconnected);
  const remove = (id: string) => {
    nodes.splice(nodes.findIndex(node => node.id === id), 1);
    overrides.delete(id);
    statuses.delete(id);
  };
  const complete = (id: string) => {
    remove(id);
    changed();
    return { ok: true };
  };
  const waitForBond = (node: DeployedNode) => {
    const base = nodes.find(item => item.id === node.id)!;
    const next = sampleNodeState({ ...base, target: node.target, host: node.host, sshPort: node.sshPort, serverGone: node.serverGone },
      statuses.get(node.id)!, 'unbonding', Date.now());
    overrides.set(node.id, next);
    changed([next.status]);
  };

  return {
    displayed,
    nodeAt,
    statusAt,
    discovered: (): DiscoveredNodeView[] => specs.flatMap(server => server.discoverable === false ? [] : server.nodes),
    servers(): RecoveryServerView[] {
      const servers = new Map<string, RecoveryServerView>(specs.map(({ host, port, nodes, discoverable, simulationExample }) =>
        [endpoint(host, port), { host, port, listedWaiting: 0, discovered: discoverable === false ? 0 : nodes.length, connected: false, simulationExample }]));
      for (const node of displayed()) {
        if (node.target !== 'remote' || !node.host || node.serverGone) continue;
        const port = node.sshPort ?? 22;
        const key = endpoint(node.host, port);
        const server = servers.get(key) ?? { host: node.host, port, listedWaiting: 0, discovered: 0, connected: false };
        if (node.removalStage) server.pendingRemoval = true;
        if (sshConnected(node)) server.connected = true;
        else server.listedWaiting++;
        servers.set(key, server);
      }
      return [...servers.values()].map(server => ({
        ...server, connected: server.connected && server.listedWaiting === 0 && server.discovered === 0,
      }));
    },
    sshConnected(id: string) {
      const node = nodeAt(id);
      return node ? sshConnected(node) : false;
    },
    forgetHostKey(host: string, port: number) {
      const server = specAt(endpoint(host, port));
      if (server?.failure === 'host-key-changed') trusted.add(server);
      return { ok: true as const };
    },
    retryRemoval(id: string) {
      const node = nodeAt(id);
      if (!node) return { ok: false, error: 'Node not found.' };
      if (!node.removalStage) return { ok: false, error: 'This node is not being removed.' };
      if (node.pendingHostCleanup) {
        if (node.target === 'remote' && !sshConnected(node)) return { ok: false, error: node.pendingHostCleanup.reason };
        return complete(id);
      }
      if (node.removalStage === 'close' && node.target === 'remote' && (node.serverGone || sshConnected(node))) {
        waitForBond(node);
        return { ok: true };
      }
      return { ok: false, error: node.removalError?.message ?? 'Could not be read just now' };
    },
    forgetServer(id: string) {
      const node = nodeAt(id);
      if (!node) return { ok: false, error: 'Node not found.' };
      const step = forgetServerStep({ target: node.target, removalStage: node.removalStage,
        pendingHostCleanup: Boolean(node.pendingHostCleanup), keyEmpty: !node.balanceDVPN && !node.balanceSOL });
      if (typeof step === 'object') return { ok: false, error: step.refuse };
      if (step === 'finish') return complete(id);
      const status = statusAt(id)!;
      if (!node.serverGone && status.answers && !isDown(node)) {
        return { ok: false, error: 'The server still answers. Reconnect to it, or switch it off and try again.' };
      }
      const withoutServer = { ...node, serverGone: true, removalError: undefined };
      if (['redeem', 'stop', 'delist', 'close'].includes(node.removalStage ?? '')) waitForBond(withoutServer);
      else {
        overrides.set(id, { node: withoutServer, status });
        changed();
      }
      return { ok: true, continues: true };
    },
    connect(host: string, port: number): AdoptHostResultView {
      const key = endpoint(host, port);
      const server = specAt(key);
      const listed = displayed().filter(node => node.target === 'remote' && !node.serverGone && node.host && endpoint(node.host, node.sshPort ?? 22) === key);
      const result: AdoptHostResultView = { host, outcome: 'no-node-found', message: '', adopted: [], alreadyListed: [], skipped: [] };
      if (listed.some(isDown) || (!server && listed.length === 0)) return { ...result, outcome: 'not-answering' };
      if (server) {
        const failure = (trusted.has(server) ? undefined : server.failure) ?? (!attempted.has(server) ? server.firstFailure : undefined);
        attempted.add(server);
        if (failure) return { ...result, outcome: failure, message: failure === 'error' ? 'Could not be read just now' : '' };
      }
      let cleanedUp = false;
      const restored: NodeLiveStatus[] = [];
      for (const node of listed) {
        if (node.pendingHostCleanup) {
          remove(node.id);
          cleanedUp = true;
          continue;
        }
        if (!sshConnected(node)) {
          const base = nodes.find(item => item.id === node.id)!;
          const next = sampleNodeState({ ...base, target: node.target, host: node.host, sshPort: node.sshPort,
            removalStage: node.removalStage, removalError: node.removalError, unbondsAt: node.unbondsAt },
            statuses.get(node.id)!, 'online', Date.now());
          overrides.set(node.id, next);
          restored.push(next.status);
        }
        result.alreadyListed.push(node.moniker);
      }
      for (const found of server?.nodes.splice(0) ?? []) {
        const id = `sample-recovered-${found.operatorAddress}`;
        nodes.unshift({ id, name: found.moniker, moniker: found.moniker, target: 'remote', host: found.host, sshPort: port,
          operatorAddress: found.operatorAddress, nodePda: found.nodePda, createdAt: found.fundedAt,
          region: found.city, country: found.country, status: 'online', port: found.port, serviceType: 'wireguard',
          balanceDVPN: 0, balanceSOL: 0, gigabytePriceDVPN: 1, hourlyPriceDVPN: 1, priceMode: 'flat', registeredOnChain: true });
        statuses.set(id, { nodeId: id, reachable: true, answers: true, chainStatus: 'listed', chainAddress: found.nodePda,
          checkedAt: Date.now(), sessions: 0, bytesIn: 0, bytesOut: 0, uptimeMs: 0, logTail: [], activeSubscriptions: [], linkedPlans: [] });
        result.adopted.push(found.moniker);
      }
      if (result.adopted.length || result.alreadyListed.length || cleanedUp) {
        result.outcome = 'reconnected';
        if (cleanedUp && !result.adopted.length && !result.alreadyListed.length) result.message = 'Server cleanup finished.';
        changed(restored);
      }
      return result;
    },
  };
}

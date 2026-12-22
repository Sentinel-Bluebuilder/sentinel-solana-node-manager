import { randomUUID } from 'node:crypto';
import type { DeployedNode, RecoveryHostOutcome, SSHCredentials, VpnServiceType, WalletState } from '../../shared/types';
import { baseToDisplay, blockSizeFor } from './chain';
import { ctl, decodeNode, type ChainNode, type Wrapped } from './dvpnctl';
import { keypairFromJson } from './keys';
import { log } from './logger';
import { encodeKeypairBackup } from './node-backup';
import { getKey } from './node-config';
import { advanceRemoval, ensureNodePersisted, getSSH, listNodes, reconnectHost, rememberSSH, setNodeHost, updateNode } from './node-manager';
import { openRuntime, type NodeRuntime } from './node-runtime';
import { PREBUILT_IMAGE_TAG } from './prebuilt-image';
import { ledgerNodes } from './earnings';
import { discoveredNodes, forgetDiscovered, payerOfKey } from './recovery';
import { testSSHConnection } from './ssh';
import { readStore, writeStore } from './store';
import { markNode, nameWallets, nodeBelongsTo, ownNodes } from './wallet-scope';
import { addEvent } from './events';
import { BrowserWindow } from 'electron';
import { IPC } from '../../shared/types';

function broadcast(channel: string, payload: unknown): void {
  for (const win of BrowserWindow.getAllWindows()) win.webContents.send(channel, payload);
}

/**
 * NM032 "Reconnect servers": take back the nodes a server runs when this app no longer lists them.
 *
 * Every node this app deploys keeps its whole home on its host, `~/.dvpnd-nodes/<node id>/`, with the
 * node key at `ctl/keys/owner.json` and its daemon config beside it (deploy.ts). With the user's SSH
 * login the app reads those, confirms the node on chain, and rebuilds the record it lost, keeping the
 * same node id so the container name and home path still line up. Nothing on the server is changed,
 * and nothing is ever deleted: a home without a key, or whose node is closed, is reported and left alone.
 */

const SERVICES: VpnServiceType[] = ['wireguard', 'amneziawg', 'v2ray', 'xray', 'openvpn', 'hysteria2'];

export type HostOutcome = RecoveryHostOutcome;

export interface AdoptHostResult {
  host: string;
  outcome: HostOutcome;
  message: string;
  /** Monikers of nodes added back to the list from this server. */
  adopted: string[];
  /** Nodes on this server the list already had (their login is attached now). */
  alreadyListed: string[];
  /** Listed nodes whose server came back at this new address: they follow it now (also in alreadyListed). */
  moved?: string[];
  /** Node homes left alone, with the reason. */
  skipped: Array<{ home: string; reason: string }>;
  saved?: boolean;
  saveError?: string;
}

/** Sort an SSH failure into what the Reconnect window shows. */
import { classifySshFailure, wrongLoginMessage } from './ssh-failure';
export { classifySshFailure };

/** Host part of a node's on-chain uri (`https://1.2.3.4:41000` → `1.2.3.4`). */
export function hostFromUri(uri: string | undefined): string | undefined {
  if (!uri) return undefined;
  try {
    return new URL(uri.includes('://') ? uri : `https://${uri}`).hostname || undefined;
  } catch (err) {
    log.debug('node uri is not a URL', { uri, err: (err as Error).message });
    return undefined;
  }
}

export interface AdoptInput {
  id: string;
  creds: Pick<SSHCredentials, 'host' | 'port' | 'username'>;
  operator: string;
  /** The daemon config (cb33 `config.toml` or older `node/config.toml`). */
  config: string;
  chain: ChainNode;
  image?: string;
  running: boolean;
  moniker?: string;
  createdAt?: string;
  /** Where the node's folder was found on the server: removal cleans that one, whichever login it gets later. */
  homeOnHost?: string;
}

/** Longest name kept from a server or a memo: a deploy's own name is at most 50 in its memo. */
export const RECOVERED_NAME_MAX = 64;

/**
 * A name read back from a server or the chain, as the app shows it: no control or direction characters (U+202A–E and
 * U+2066–9 turn the text around them, so a name could make another node's or address's text read differently), one
 * line, and not longer than RECOVERED_NAME_MAX. Empty when nothing is left.
 */
export function recoveredName(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const plain = raw.replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, ' ').replace(/\s+/g, ' ').trim();
  return [...plain].slice(0, RECOVERED_NAME_MAX).join('').trim();
}

/** The node record rebuilt from what its server and the chain say. Pure: unit-tested. */
export function buildAdoptedNode(i: AdoptInput): DeployedNode {
  const svc = (getKey(i.config, '', 'service') ?? '').replace(/"/g, '') as VpnServiceType;
  const serviceType: VpnServiceType = SERVICES.includes(svc) ? svc : 'wireguard';
  // A node serving several keeps `services = [...]`, primary first. Losing the list here made the app
  // think it serves one protocol on five ports (CLI test 2026-12-13).
  const names: string[] = (getKey(i.config, '', 'services') ?? '').match(/[a-z0-9]+/g) ?? [];
  const several = names.filter((s): s is VpnServiceType => SERVICES.includes(s as VpnServiceType));
  const serviceTypes: VpnServiceType[] | undefined = several.length > 1 ? [...new Set([serviceType, ...several])] : undefined;
  const apiPort = Number(getKey(i.config, 'api', 'port'));
  const port = Number.isInteger(apiPort) && apiPort > 0 ? apiPort : 0;
  const hns = (getKey(i.config, 'handshake_dns', 'enabled') ?? '').trim() === 'true';
  const moniker = recoveredName(i.moniker) || `Recovered node ${i.creds.host}${port ? `:${port}` : ''}`;
  return {
    id: i.id,
    name: moniker,
    moniker,
    target: 'remote',
    host: i.creds.host,
    sshPort: i.creds.port || 22,
    sshUser: i.creds.username,
    ...(i.homeOnHost ? { homeOnHost: i.homeOnHost, homeHost: i.creds.host } : {}),
    status: i.running ? 'online' : 'offline',
    region: i.creds.host,
    country: i.chain.country || undefined,
    createdAt: i.createdAt ?? (i.chain.openedAt ? new Date(i.chain.openedAt * 1000).toISOString() : new Date().toISOString()),
    operatorAddress: i.operator,
    balanceDVPN: 0,
    balanceSOL: 0,
    port,
    chainNodeId: i.chain.nodeIdHex,
    nodePda: i.chain.address,
    gigabytePriceDVPN: baseToDisplay(i.chain.prices.perGb),
    hourlyPriceDVPN: baseToDisplay(i.chain.prices.perHour),
    leaseHourlyPriceDVPN: baseToDisplay(i.chain.prices.leasePerHour),
    priceMode: 'flat',
    serviceType,
    ...(serviceTypes ? { serviceTypes, portCount: blockSizeFor(serviceTypes) } : {}),
    imageTag: i.image ?? PREBUILT_IMAGE_TAG,
    registeredOnChain: true,
    remoteUrl: hostFromUri(i.chain.uri) ?? i.creds.host,
    handshakeDns: hns,
    recoveredAt: new Date().toISOString(),
  };
}

/**
 * Where a node home keeps its key, most durable first (Q0588). The deploy writes the node key once
 * to <keysDir>/<name>.json, named by the daemon's init (`operator`; cb33 keysDir `keys`, older
 * `node/keys`), root-owned 0600. ctl/keys/owner.json exists only while a chain command runs.
 */
export const NODE_KEY_CANDIDATES = ['keys/operator.json', 'node/keys/operator.json', 'ctl/keys/owner.json'] as const;

// readScript (node-home-files.ts) answers "No such folder: keys" when the key's folder itself is missing.
const MISSING_FILE = /No such file or directory|No such folder|ENOENT/;

/**
 * The first candidate that holds a valid keypair (read with sudo by the remote runtime). 'none' when every
 * candidate is missing or not a key (a leftover folder), null when a read failed for another reason.
 */
async function readNodeKey(rt: NodeRuntime): Promise<{ keyJson: string; operator: string } | 'none' | null> {
  let unread = false;
  for (const rel of NODE_KEY_CANDIDATES) {
    let text: string;
    try {
      text = (await rt.readFile(rel)).trim();
    } catch (err) {
      const message = (err as Error).message;
      if (!MISSING_FILE.test(message) && (err as NodeJS.ErrnoException).code !== 'ENOENT') unread = true;
      log.debug('reconnect server: no node key here', { rel, err: message });
      continue;
    }
    try {
      return { keyJson: text, operator: keypairFromJson(text).publicKey.toBase58() };
    } catch (err) {
      log.warn('reconnect server: file is not a node key, skipped', { rel, err: (err as Error).message });
    }
  }
  return unread ? null : 'none';
}

async function readConfig(rt: NodeRuntime): Promise<string> {
  // cb33 keeps everything in <home>/config.toml; older layouts keep the node part in node/config.toml.
  const top = await rt.readFile('config.toml');
  if (getKey(top, 'api', 'port') !== undefined || getKey(top, '', 'service') !== undefined) return top;
  return rt.readFile('node/config.toml');
}

/** The chain node owned by `operator`, read with the dvpnctl in the node's own image. */
async function chainNodeOf(rt: NodeRuntime, operator: string): Promise<ChainNode | null> {
  const rows = await ctl<Array<Wrapped<unknown>>>(rt, ['node', 'search', '--owner', operator], 'searching the node by its key');
  const nodes = rows.map(decodeNode).filter((n) => n.owner === operator);
  // A key opens one node; prefer a listed one if the chain ever shows more.
  return nodes.find((n) => n.status === 1) ?? nodes[0] ?? null;
}

/**
 * Log in to `creds.host`, re-attach the login to the nodes the list already has there, and add back
 * every node home the list is missing. `remember` keeps the login (encrypted) when it worked.
 */
export async function adoptHost(creds: SSHCredentials, opts: { remember?: boolean } = {}, expected?: WalletState): Promise<AdoptHostResult> {
  const host = creds.host;
  const base: AdoptHostResult = { host, outcome: 'error', message: '', adopted: [], alreadyListed: [], skipped: [] };
  const session = (await readStore()).wallet;
  if (!session?.address) return { ...base, message: 'No wallet yet' };
  const wallet = session.address;
  const changed = 'The wallet was changed during recovery.';
  if (expected && session !== expected) return { ...base, message: changed };

  const re = await reconnectHost(creds, { ...opts, keepUnlinked: true }, session);
  if (!re.ok) {
    const reason = re.error ?? 'Could not connect to the server.';
    const outcome = classifySshFailure(reason);
    return { ...base, outcome, message: outcome === 'wrong-login' ? wrongLoginMessage(reason) : reason };
  }
  base.saved = re.saved;
  base.saveError = re.saveError;
  base.alreadyListed = re.nodes;

  const listed = await listNodes();
  const listedIds = new Set(listed.map((n) => n.id));
  const listedOwners = new Set(listed.map((n) => n.operatorAddress));
  const discovered = new Map((await discoveredNodes()).map((d) => [d.operatorAddress, d]));
  if ((await readStore()).wallet !== session) return { ...base, message: changed };

  // Any id opens a runtime on this host; listHomes reads the shared base. init() creates nothing.
  let homes: string[];
  const probe = await openRuntime({ id: randomUUID(), target: 'remote', host, runtimeId: undefined, imageTag: PREBUILT_IMAGE_TAG }, creds);
  try {
    homes = await probe.listHomes();
  } finally {
    await probe.close();
  }

  const adoptedOwners: string[] = [];
  let allRead = true;
  // A folder with no key file at all: a leftover that holds no node of anyone. It still cannot prove that a
  // recovered node's folder is gone from this server, so it holds back the step below.
  let keyless = false;
  for (const home of homes) {
    if (listedIds.has(home)) {
      const listedHere = listed.find((n) => n.id === home);
      if (listedHere) await movedHere(listedHere, creds, session, base);
      continue;
    }
    let rt: NodeRuntime | null = null;
    try {
      rt = await openRuntime({ id: home, target: 'remote', host, runtimeId: undefined, imageTag: PREBUILT_IMAGE_TAG }, creds);
      const key = await readNodeKey(rt);
      if (key === 'none') {
        keyless = true;
        base.skipped.push({ home, reason: 'no node key in this folder (left alone)' });
        log.info('reconnect server: home without a key left alone', { host, home });
        continue;
      }
      if (!key) {
        allRead = false; // it may be the one a recovered node is waiting for
        log.info('reconnect server: node key of a home unreadable, left alone', { host, home });
        continue;
      }
      const { keyJson, operator } = key;
      const unlinked = listedOwners.has(operator)
        ? (await ownNodes()).find((n) => n.needsServer && n.operatorAddress === operator)
        : undefined;
      if (listedOwners.has(operator) && !unlinked) {
        continue;
      }
      if (!unlinked && (await payerOfKey(operator)) !== wallet) continue;
      if ((await readStore()).wallet !== session) return { ...base, message: changed };
      const image = await rt.containerImage();
      if (image) rt.imageTag = image;
      const chain = await chainNodeOf(rt, operator);
      if (unlinked) {
        const full = chain && buildAdoptedNode({ id: home, creds, operator, config: await readConfig(rt), chain, image, running: await rt.isRunning(), homeOnHost: rt.homeOnHost });
        if (!(await linkRecovered(unlinked, home, creds, full, session, image))) {
          // The folder exists. A conflicting archive must not be treated as a missing folder.
          allRead = false;
          continue;
        }
        listedOwners.add(operator);
        base.adopted.push(unlinked.moniker);
        log.info('reconnect server: recovered node connected to its server', { host, id: home, operator, removal: unlinked.removalStage });
        continue;
      }
      if (!chain) {
        base.skipped.push({ home, reason: 'no open node on chain for this key (removed or never opened; left alone)' });
        continue;
      }
      const config = await readConfig(rt);
      const running = await rt.isRunning();
      const found = discovered.get(operator);
      const node = buildAdoptedNode({
        id: home,
        creds,
        operator,
        config,
        chain,
        image,
        running,
        moniker: found?.moniker,
        createdAt: found?.fundedAt,
        homeOnHost: rt.homeOnHost,
      });
      // Login first (a status poll in between warned "no SSH credentials"), then the key backup, then the
      // node: a crash between two writes must never leave a listed node without its key.
      const store = await readStore();
      if (store.wallet !== session) return { ...base, message: changed };
      if (store.nodes.some((n) => n.id === home || n.operatorAddress === operator)) continue;
      const retiredOperator = store.retiredNodeOwners?.[home];
      const recordedWallet = store.verifiedNodeWallets?.[home] ?? store.nodeWallets?.[home];
      if ((retiredOperator && retiredOperator !== operator) || (recordedWallet && recordedWallet !== wallet)) continue;
      rememberSSH(home, creds);
      store.nodeBackups[home] = encodeKeypairBackup(keyJson);
      await writeStore(store);
      await ensureNodePersisted(node, wallet);
      adoptedOwners.push(operator);
      listedOwners.add(operator);
      base.adopted.push(node.moniker);
      log.info('reconnect server: node recovered', { host, id: home, operator, pda: chain.address, running });
    } catch (err) {
      allRead = false;
      log.warn('reconnect server: node home unreadable', { host, home, err: (err as Error).message });
    } finally {
      await rt?.close();
    }
  }

  // Every folder was read and this node's is not there (a reinstalled server): nothing of it can be
  // running here, so its removal and the return of its bond must not wait for that folder.
  const waitsHere = (n: DeployedNode): boolean =>
    !!n.needsServer && n.host?.trim().toLowerCase() === host.trim().toLowerCase() && (n.sshPort === undefined || n.sshPort === creds.port);
  if (allRead && keyless && (await ownNodes()).some(waitsHere)) allRead = false;
  if (allRead) {
    for (const n of await ownNodes()) {
      if ((await readStore()).wallet !== session) break;
      if (!waitsHere(n)) continue;
      if (!(await linkRecovered(n, n.id, creds, null, session))) continue;
      base.alreadyListed.push(n.moniker);
      base.skipped.push({ home: n.moniker, reason: 'its files are no longer on this server; you can still withdraw from it and remove it' });
      log.warn('reconnect server: no folder of this recovered node on its server', { host, id: n.id });
    }
  }

  await forgetDiscovered(adoptedOwners, session);
  if (base.adopted.length) {
    await addEvent({
      kind: 'nodes-recovered',
      wallet,
      title: `Recovered ${base.adopted.length} node${base.adopted.length === 1 ? '' : 's'} from ${host}`,
      subtitle: base.adopted.join(', ').slice(0, 200),
    });
  }
  broadcast(IPC.NODES_CHANGED, null);

  const total = base.adopted.length + base.alreadyListed.length;
  if (!allRead) return { ...base, outcome: 'error', message: total ? 'Some nodes connected. Retry to check the remaining folders.' : 'Could not verify the node folders. Check server access and retry.' };
  const outcome: HostOutcome = total > 0 ? 'reconnected' : 'no-node-found';
  const moved = base.moved?.length ?? 0;
  const message =
    outcome === 'reconnected'
      ? `${total} node${total === 1 ? '' : 's'} under control${base.adopted.length ? ` (${base.adopted.length} recovered)` : ''}${moved ? ` (${moved} moved to this address)` : ''}`
      : 'Logged in, but this server runs no node of yours.';
  return { ...base, outcome, message };
}

/**
 * A listed node whose folder is on this server while its record names another address: the server came back
 * at a new IP (a cloud server restarted without a fixed address). The node follows it when the folder holds
 * this node's own key and the old address does not run it too. When users reached the node at the old
 * address, its public address follows as well (a restart and an update on chain). True when it moved.
 */
async function movedHere(n: DeployedNode, creds: SSHCredentials, session: WalletState, base: AdoptHostResult): Promise<boolean> {
  const host = creds.host.trim();
  const old = n.host?.trim();
  if (n.target !== 'remote' || !old || old.toLowerCase() === host.toLowerCase() || n.needsServer) return false;
  if (!(await ownNodes()).some((x) => x.id === n.id) || (await readStore()).wallet !== session) return false;
  const skip = (reason: string) => {
    base.skipped.push({ home: n.moniker, reason });
    log.warn('reconnect server: listed node found at a new address, left alone', { host, old, id: n.id, reason });
    return false;
  };
  let rt: NodeRuntime | null = null;
  try {
    rt = await openRuntime({ id: n.id, target: 'remote', host, runtimeId: undefined, imageTag: n.imageTag ?? PREBUILT_IMAGE_TAG }, creds);
    const key = await readNodeKey(rt);
    if (!key || key === 'none' || key.operator !== n.operatorAddress) return skip(`its folder here does not hold the key of ${n.moniker}`);
  } catch (err) {
    return skip(`its folder here could not be read: ${(err as Error).message}`);
  } finally {
    await rt?.close();
  }
  // The old address still runs this node (one copy of the server on two addresses): two daemons with one key.
  const oldCreds: SSHCredentials = { ...(getSSH(n.id) ?? creds), host: old, port: n.sshPort ?? creds.port };
  const t = await testSSHConnection(oldCreds);
  if (t.ok) {
    let there: string[] | null = null;
    let probe: NodeRuntime | null = null;
    try {
      probe = await openRuntime({ id: n.id, target: 'remote', host: old, runtimeId: undefined, imageTag: n.imageTag ?? PREBUILT_IMAGE_TAG }, oldCreds);
      there = await probe.listHomes();
    } catch (err) {
      log.warn('reconnect server: old address not read', { old, id: n.id, err: (err as Error).message });
    } finally {
      await probe?.close();
    }
    if (!there || there.includes(n.id)) return skip(`its old server ${old} still answers${there ? ' and still has this node' : ''}; stop the node there first`);
  }
  if ((await readStore()).wallet !== session) return false;
  const followPublic = !n.removalStage && n.remoteUrl?.trim().toLowerCase() === old.toLowerCase();
  rememberSSH(n.id, creds);
  await updateNode(n.id, { host, region: n.region === old ? host : n.region, sshPort: creds.port, sshUser: creds.username, serverGone: undefined });
  (base.moved ??= []).push(n.moniker);
  base.alreadyListed.push(n.moniker);
  log.info('reconnect server: node follows its server to a new address', { id: n.id, from: old, to: host, followPublic });
  await addEvent({ kind: 'nodes-recovered', wallet: session.address ?? undefined, title: `${n.moniker} moved to ${host}`, subtitle: `Its server was at ${old}`, relatedNodeId: n.id });
  if (n.removalStage) void advanceRemoval(n.id, { force: true }).catch((err: unknown) => log.warn('resume removal after a move failed', { id: n.id, err: (err as Error).message }));
  else if (followPublic) {
    void setNodeHost(n.id, host).then((r) => {
      if (!r.ok) log.warn('public address did not follow the server', { id: n.id, host, err: r.error });
    });
  }
  return true;
}

/**
 * A node rebuilt from the wallet phrase gets the folder it has on its server: the record takes over
 * that folder's id, with its key, in one save, so there is never a second record or a moment without it.
 */
async function linkRecovered(old: DeployedNode, home: string, creds: SSHCredentials, full: DeployedNode | null, session: WalletState, image?: string): Promise<boolean> {
  const store = await readStore();
  if (store.wallet !== session) throw new Error('The wallet was changed during recovery.');
  const current = store.nodes.find((n) => n.id === old.id);
  if (!current || !session.address || !nodeBelongsTo(current, session.address, store) || store.nodes.some((n) => n.id === home && n !== current)) return false;
  const previousOwner = store.verifiedNodeWallets?.[home] ?? store.nodeWallets?.[home];
  if (home !== old.id && ((previousOwner && previousOwner !== session.address) ||
      (store.retiredNodeOwners?.[home] && store.retiredNodeOwners[home] !== current.operatorAddress))) return false;
  const linked: DeployedNode = {
    ...current,
    ...full,
    id: home,
    name: current.name,
    moniker: current.moniker,
    createdAt: current.createdAt,
    host: creds.host,
    sshPort: creds.port || 22,
    sshUser: creds.username,
    imageTag: full?.imageTag ?? image ?? current.imageTag,
    ...(current.removalStage ? { status: current.status, registeredOnChain: current.registeredOnChain } : {}),
  };
  delete linked.needsServer;
  delete linked.serverGone;
  rememberSSH(home, creds);
  store.nodes = store.nodes.map((n) => (n.id === old.id ? linked : n));
  if (home !== old.id) {
    store.nodeBackups[home] = store.nodeBackups[old.id];
    delete store.nodeBackups[old.id];
    markNode(store, home, session.address);
    if (store.logs[old.id]) store.logs[home] = store.logs[old.id];
    delete store.logs[old.id];
  }
  await writeStore(store);
  if (linked.removalStage) {
    void advanceRemoval(home, { force: true }).catch((err: unknown) => log.warn('resume removal after reconnect failed', { id: home, err: (err as Error).message }));
  }
  return true;
}

export interface RecoveryServer {
  host: string;
  port: number;
  /** Nodes the list already has here that still wait for a login. */
  listedWaiting: number;
  pendingRemoval?: boolean;
  /** Nodes found from the wallet that advertise this host. */
  discovered: number;
  /** True once a login for this host is attached (nothing to do). */
  connected: boolean;
}

/**
 * Servers the Reconnect window offers: every server this app ever logged in to (known-hosts.json),
 * plus hosts advertised by nodes found from the wallet and hosts of listed nodes without a login.
 */
export async function recoveryServers(): Promise<RecoveryServer[]> {
  const { getSSH } = await import('./node-manager');
  const byHost = new Map<string, RecoveryServer>();
  const add = (host: string, port = 22) => {
    const k = host.trim().toLowerCase() + ':' + port;
    const cur = byHost.get(k) ?? { host, port, listedWaiting: 0, discovered: 0, connected: false };
    byHost.set(k, cur);
    return cur;
  };
  const own = await ownNodes();
  const { listSavedLogins } = await import('./ssh-vault');
  for (const login of await listSavedLogins()) add(login.host, login.port);
  const hasLogin = new Set<string>();
  for (const n of own) {
    if (n.target !== 'remote' || !n.host) continue;
    const s = add(n.host, n.sshPort ?? 22);
    if (n.removalStage) s.pendingRemoval = true;
    if (getSSH(n.id)) hasLogin.add(n.host.trim().toLowerCase() + ':' + s.port);
    else s.listedWaiting += 1;
  }
  for (const d of await discoveredNodes()) {
    if (!d.host) continue;
    const known = [...byHost.values()].filter(s => s.host.toLowerCase() === d.host!.toLowerCase());
    const server = known.length === 1 ? known[0] : add(d.host);
    server.discovered += 1;
  }
  // Connected = nothing left to do there: a login is held and no node on that server still waits for
  // one. Before, one node with a login hid the server even when its other nodes (or nodes found from
  // the wallet) still needed it, and the per-node Reconnect link opened with nothing to select.
  for (const [k, s] of byHost) s.connected = hasLogin.has(k) && s.listedWaiting === 0 && s.discovered === 0;
  return [...byHost.values()].sort((a, b) => Number(a.connected) - Number(b.connected) || b.discovered - a.discovered || a.host.localeCompare(b.host));
}

/**
 * Give every node from before 2026-12-14 its wallet: at once from the activity log, then surely from Solana.
 * Runs at every start; a question Solana did not answer is asked again at the next one.
 */
export async function nameEarlierNodes(): Promise<void> {
  const nodes = await ledgerNodes();
  for (const payer of [async () => undefined, payerOfKey]) {
    if (!(await nameWallets(nodes, payer))) continue;
    broadcast(IPC.NODES_CHANGED, null);
    broadcast(IPC.EVENTS_CHANGED, null);
  }
}

const discovering = new WeakSet<WalletState>();

/** Run "Find my nodes" once at a time; used at start-up (empty list) and after a wallet import. */
export function autoDiscover(reason: string): void {
  void readStore().then(async ({ wallet: session }) => {
    if (!session?.address || discovering.has(session)) return;
    discovering.add(session);
    log.info('find my nodes: automatic scan', { reason });
    try {
      await discoverWithRetries(reason, session);
    } finally {
      discovering.delete(session);
    }
  }).catch((err: unknown) => log.warn('find my nodes: automatic scan failed', { reason, err: (err as Error).message }));
}

const DISCOVER_RETRY_MS = [20_000, 60_000];

/** The user did not start this search, so one that cannot finish is retried, and then said out loud. */
async function discoverWithRetries(reason: string, session: WalletState): Promise<void> {
  if (!session.address) return;
  const { discoverNodes } = await import('./node-manager');
  for (let i = 0; ; i++) {
    if ((await readStore()).wallet !== session) return;
    const problem = await discoverNodes({}, session).then((r) => r.incomplete, (err: unknown) => (err as Error).message);
    if ((await readStore()).wallet !== session) return;
    broadcast(IPC.NODES_CHANGED, null);
    if (!problem) return;
    log.warn('find my nodes: automatic scan incomplete', { reason, attempt: i + 1, err: problem });
    if (i >= DISCOVER_RETRY_MS.length) break;
    await new Promise((r) => setTimeout(r, DISCOVER_RETRY_MS[i]));
  }
  await addEvent({
    kind: 'nodes-recovered',
    wallet: session.address,
    title: 'The search for your nodes did not finish',
    subtitle: 'Solana could not be read. Some nodes may be missing from the list: open Nodes and search again.',
  });
}

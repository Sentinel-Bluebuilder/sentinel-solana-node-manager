import { randomUUID } from 'node:crypto';
import { PublicKey } from '@solana/web3.js';
import type { DeployedNode, NodeKeySource, WalletState } from '../../shared/types';
import { baseToDisplay, blockSizeFor, protocolsFromBits } from './chain';
import { readAllNodeAccounts, readAllNodeUnbondings, readProgramParams } from './chain-read';
import { nodePda, type ChainNode, type ChainUnbonding } from './dvpnctl';
import { keypairFromJson, keypairToJson } from './keys';
import { log } from './logger';
import { encodeKeypairBackup } from './node-backup';
import { PREBUILT_IMAGE_TAG } from './prebuilt-image';
import { connection, withRetry, withRpcTimeout, RPC_QUERY_TIMEOUT_MS } from './solana-client';
import { openRuntime } from './node-runtime';
import { readStore, writeStore } from './store';
import { markNode } from './wallet-scope';
import { fetchBalances, nodeKeyring, type NodeKeyring } from './wallet';

/**
 * Node keys made from the wallet's recovery phrase (owner, 2026-12-14). Key number N of a wallet is
 * m/44'/501'/7368'/N' (keys.ts): the phrase alone gives back every node key, and with it the node's
 * bond and earnings.
 *
 * Two rules hold the money:
 *  - A number is taken only when the chain shows its key was never used, read twice: when the deploy
 *    starts and again right before the payment. A chain that cannot be read stops the deploy. The payment
 *    itself creates the key's account, which Solana does only once, so two computers can never share a key.
 *  - A search that could not read something fails as a whole. "Nothing found" is only ever said
 *    after every read succeeded.
 */

/** Unused keys in a row after which a search ends (BIP-44 account gap). */
export const KEY_GAP = 20;
/** How far past the gap keys are compared with the node owners on chain and with the wallet's payments. Needs no further reads. */
const FAR_MATCH_MAX = 500;
/** Money on a key without a node is only brought back when nothing touched it for this long: another computer may be deploying with it. */
const IDLE_KEY_MS = 60 * 60_000;
const SIGNATURE_READS_AT_ONCE = 5;

// ─── Is a key used? ───

async function latestActivity(address: string): Promise<{ at?: number } | undefined> {
  const [last] = await withRetry(
    () => withRpcTimeout(async () => (await connection()).getSignaturesForAddress(new PublicKey(address), { limit: 1 }), RPC_QUERY_TIMEOUT_MS, 'node key history'),
    'node key history',
  );
  return last && { at: last.blockTime ? last.blockTime * 1000 : undefined };
}

async function holdsAnything(address: string): Promise<boolean> {
  const b = await fetchBalances(address);
  return b.lamports > 0 || b.hasTokenAccount;
}

/** For each address: whether the chain ever saw it. Throws when any of it cannot be read. */
async function keysUsed(addresses: string[]): Promise<boolean[]> {
  const used = await Promise.all(addresses.map(holdsAnything));
  const rest = addresses.map((address, i) => ({ address, i })).filter(({ i }) => !used[i]);
  for (let at = 0; at < rest.length; at += SIGNATURE_READS_AT_ONCE) {
    await Promise.all(rest.slice(at, at + SIGNATURE_READS_AT_ONCE).map(async ({ address, i }) => {
      used[i] = (await latestActivity(address)) !== undefined;
    }));
  }
  return used;
}

// ─── Taking a number for a new node ───

/** Numbers of deploys that have not paid yet, so two deploys never pick the same one. */
const reserved = new Set<string>();
const slot = (wallet: string, index: number): string => `${wallet}:${index}`;
let picking: Promise<unknown> = Promise.resolve();

export interface ReservedNodeKey {
  source: NodeKeySource;
  address: string;
  keypair: ReturnType<NodeKeyring['at']>;
  /** Give the number back; does nothing once it was claimed (the store remembers those). */
  release: () => void;
}

/** The lowest free key number of the app wallet, held until `release`. Spends nothing. */
export function reserveNodeKey(): Promise<ReservedNodeKey> {
  const run = picking.then(async () => {
    const ring = await nodeKeyring();
    const store = await readStore();
    const listed = new Set(store.nodes.map((n) => n.operatorAddress));
    for (let index = store.nodeKeyNext?.[ring.wallet] ?? 0; ; index++) {
      if (reserved.has(slot(ring.wallet, index))) continue;
      const keypair = ring.at(index);
      const address = keypair.publicKey.toBase58();
      if (listed.has(address)) continue;
      let used: boolean;
      try {
        [used] = await keysUsed([address]);
      } catch (err) {
        throw new Error(`Could not check on Solana whether the next node key is free, so nothing was started or paid. Try again in a moment. Details: ${(err as Error).message}`);
      }
      if (used) continue;
      reserved.add(slot(ring.wallet, index));
      return {
        source: { kind: 'wallet' as const, wallet: ring.wallet, index },
        address,
        keypair,
        release: () => void reserved.delete(slot(ring.wallet, index)),
      };
    }
  });
  picking = run.catch((err: unknown) => log.debug('node key not reserved', { err: (err as Error).message }));
  return run;
}

/**
 * Right before the payment: the key must still be unused, and the number is written down as taken.
 * From here on it is never handed out again, whatever happens to the deploy.
 */
export async function claimNodeKey(source: NodeKeySource, address: string): Promise<void> {
  const store = await readStore();
  if (store.wallet?.address !== source.wallet) {
    throw new Error('The wallet was changed while this node was being set up. Nothing was paid. Start the deploy again.');
  }
  const [used] = await keysUsed([address]);
  if (used) {
    throw new Error(KEY_TAKEN_MESSAGE);
  }
  await markTaken(source.wallet, source.index);
}

export const KEY_TAKEN_MESSAGE = 'Another computer with the same recovery phrase just used this node key. Nothing was paid from here. Start the deploy again to get the next key.';

/**
 * The payment that creates the key's account was refused because the account exists. Solana runs one
 * such payment per key, so of two computers paying at the same moment exactly one gets it (test C13).
 */
export function keyTakenByPayment(err: unknown): boolean {
  return /already in use|"Custom":\s*0\b|custom program error: 0x0\b/.test((err as Error).message);
}

async function markTaken(wallet: string, index: number): Promise<void> {
  const store = await readStore();
  store.nodeKeyNext = { ...store.nodeKeyNext, [wallet]: Math.max(store.nodeKeyNext?.[wallet] ?? 0, index + 1) };
  await writeStore(store);
}

// ─── Finding nodes from the phrase ───

/**
 * Numbers of used keys, from 0 until `gap` unused ones in a row (and never before `atLeast`).
 * Any failed read fails the whole search.
 */
export async function scanUsedKeys(opts: {
  addressAt: (index: number) => string;
  used: (addresses: string[]) => Promise<boolean[]>;
  atLeast?: number;
  gap?: number;
}): Promise<number[]> {
  const gap = opts.gap ?? KEY_GAP;
  const found: number[] = [];
  let next = 0;
  let last = Math.max(-1, (opts.atLeast ?? 0) - 1);
  while (next <= last + gap) {
    const indexes = Array.from({ length: last + gap - next + 1 }, (_, i) => next + i).slice(0, gap);
    const used = await opts.used(indexes.map(opts.addressAt));
    if (used.length !== indexes.length) throw new Error('the key check came back incomplete');
    indexes.forEach((index, i) => {
      if (!used[i]) return;
      found.push(index);
      last = Math.max(last, index);
    });
    next += indexes.length;
  }
  return found;
}

function hostAndPort(uri: string): { host?: string; port: number } {
  try {
    const u = new URL(uri.includes('://') ? uri : `https://${uri}`);
    return { host: u.hostname.replace(/^\[|\]$/g, '') || undefined, port: Number(u.port) || 0 };
  } catch (err) {
    log.debug('node uri not a URL', { uri, err: (err as Error).message });
    return { port: 0 };
  }
}

/** The record of a node known only from the chain and its key. Its server is not connected yet. */
export function recordFromChain(chain: ChainNode, source: NodeKeySource, moniker?: string): DeployedNode {
  const { host, port } = hostAndPort(chain.uri);
  const types = protocolsFromBits(chain.protocols).map((p) => p.type);
  const name = moniker?.trim() || `Recovered node ${host ?? chain.address.slice(0, 6)}`;
  return {
    id: randomUUID(),
    name,
    moniker: name,
    target: 'remote',
    host,
    status: 'offline',
    region: host,
    country: chain.country || undefined,
    createdAt: new Date(chain.openedAt * 1000).toISOString(),
    operatorAddress: chain.owner,
    balanceDVPN: 0,
    balanceSOL: 0,
    port,
    chainNodeId: chain.nodeIdHex,
    nodePda: chain.address,
    gigabytePriceDVPN: baseToDisplay(chain.prices.perGb),
    hourlyPriceDVPN: baseToDisplay(chain.prices.perHour),
    leaseHourlyPriceDVPN: baseToDisplay(chain.prices.leasePerHour),
    priceMode: 'flat',
    serviceType: types[0] ?? 'wireguard',
    ...(types.length > 1 ? { serviceTypes: types, portCount: blockSizeFor(types) } : {}),
    imageTag: PREBUILT_IMAGE_TAG,
    registeredOnChain: true,
    remoteUrl: host,
    recoveredAt: new Date().toISOString(),
    keySource: source,
    needsServer: true,
  };
}

/** A removal another computer (or this one, before it was reset) started: only the money is left to bring back. */
function unfinishedRemoval(owner: string, source: NodeKeySource, moniker: string | undefined, unbonding: ChainUnbonding | undefined, unbondingSeconds: number): DeployedNode {
  const name = moniker?.trim() || `Removed node ${owner.slice(0, 6)}`;
  return {
    id: randomUUID(),
    name,
    moniker: name,
    // Nothing of it runs anywhere, so there is no server to clean up.
    target: 'local',
    status: 'offline',
    createdAt: new Date().toISOString(),
    operatorAddress: owner,
    balanceDVPN: 0,
    balanceSOL: 0,
    port: 0,
    gigabytePriceDVPN: 0,
    hourlyPriceDVPN: 0,
    serviceType: 'wireguard',
    registeredOnChain: false,
    recoveredAt: new Date().toISOString(),
    keySource: source,
    ...(unbonding
      ? {
          chainNodeId: unbonding.nodeIdHex,
          nodePda: nodePda(owner, unbonding.nodeIdHex),
          unbondingPda: unbonding.address,
          // Shown as the chain's time until the next status round; the lock is checked on the chain's clock.
          unbondsAt: new Date((unbonding.closedAt + unbondingSeconds) * 1000).toISOString(),
          unbondsAtChain: unbonding.closedAt + unbondingSeconds,
          removalStage: 'unbonding' as const,
        }
      : { removalStage: 'sweep' as const }),
  };
}

export interface PhraseRecovery {
  /** Names of nodes put back in the list. */
  recovered: string[];
  /** Names of removals picked up again: their bond or balance goes to the wallet. */
  finishing: string[];
  /** Keys with money but no node that were used within the last hour, left alone. */
  busyKeys: number;
}

/** Node folders still on this computer (the list was lost, the files were not): key address → folder name. */
async function localFolders(listedIds: Set<string>): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const local = (id: string) => openRuntime({ id, target: 'local', host: undefined, runtimeId: undefined, imageTag: PREBUILT_IMAGE_TAG });
  for (const id of await (await local(randomUUID())).listHomes()) {
    if (listedIds.has(id)) continue;
    try {
      out.set(keypairFromJson((await (await local(id)).readFile('keys/operator.json')).trim()).publicKey.toBase58(), id);
    } catch (err) {
      log.debug('node folder on this computer has no readable key', { id, err: (err as Error).message });
    }
  }
  return out;
}

const recovering = new WeakMap<WalletState, Promise<PhraseRecovery>>();

/** Every node, waiting bond and leftover balance that belongs to a key of the app wallet's phrase. */
export async function recoverNodesFromPhrase(expected?: WalletState): Promise<PhraseRecovery> {
  const session = (await readStore()).wallet;
  if (!session?.address || (expected && session !== expected)) throw new Error('The wallet was changed during the search.');
  const running = recovering.get(session);
  if (running) return running;
  const task = recover(session).finally(() => recovering.delete(session));
  recovering.set(session, task);
  return task;
}

async function recover(session: WalletState): Promise<PhraseRecovery> {
  const ring = await nodeKeyring();
  if (ring.wallet !== session.address || (await readStore()).wallet !== session) throw new Error('The wallet was changed during the search.');
  const [{ nodes: accounts, unreadable }, waiting, params] = await Promise.all([readAllNodeAccounts(), readAllNodeUnbondings(), readProgramParams()]);
  if (unreadable > 0) log.warn('some node accounts on chain have an unknown layout', { unreadable });
  const before = await readStore();
  const addresses = new Map<number, string>();
  const addressAt = (index: number): string => {
    let a = addresses.get(index);
    if (!a) addresses.set(index, (a = ring.at(index).publicKey.toBase58()));
    return a;
  };
  const owners = new Set([...accounts.map((n) => n.owner), ...waiting.map((u) => u.owner)]);
  const indexes = new Set(
    await scanUsedKeys({
      addressAt,
      atLeast: before.nodeKeyNext?.[ring.wallet],
      used: async (batch) => {
        const unknown = batch.filter((a) => !owners.has(a));
        const used = await keysUsed(unknown);
        return batch.map((a) => owners.has(a) || used[unknown.indexOf(a)]);
      },
    }),
  );
  // Past a gap, two more ways in. Servers drop old history, so many removed nodes in a row can look like
  // unused keys: a node or bond on chain still names its owner, and the wallet's payments name every key it funded.
  const paid = new Map((before.fundingScan?.wallet === ring.wallet ? before.fundingScan.fundings : []).flatMap((f) => (f.operator ? [[f.operator, f.moniker] as const] : [])));
  for (let i = 0; i < FAR_MATCH_MAX; i++) {
    if (owners.has(addressAt(i)) || paid.has(addressAt(i))) indexes.add(i);
    if (i % 25 === 24) await new Promise((r) => setImmediate(r)); // keep the window responsive
  }

  const out: PhraseRecovery = { recovered: [], finishing: [], busyKeys: 0 };
  const folders = indexes.size ? await localFolders(new Set(before.nodes.map((n) => n.id))) : new Map<string, string>();
  for (const index of [...indexes].sort((a, b) => a - b)) {
    const address = addressAt(index);
    const source: NodeKeySource = { kind: 'wallet', wallet: ring.wallet, index };
    const records: DeployedNode[] = [];
    const mine = accounts.filter((n) => n.owner === address);
    const bonds = waiting.filter((u) => u.owner === address);
    records.push(...mine.map((n) => recordFromChain(n, source, paid.get(address))));
    const folder = folders.get(address);
    if (folder && records.length === 1) {
      // Its files are on this computer: no server to connect, the node is managed at once.
      Object.assign(records[0], { id: folder, target: 'local' });
      delete records[0].needsServer;
    }
    if (!mine.length) {
      records.push(...bonds.map((u) => unfinishedRemoval(address, source, paid.get(address), u, params.unbondingSeconds)));
      if (!bonds.length && (await holdsAnything(address))) {
        const last = await latestActivity(address);
        if (last?.at !== undefined && Date.now() - last.at > IDLE_KEY_MS) records.push(unfinishedRemoval(address, source, paid.get(address), undefined, 0));
        else out.busyKeys += 1;
      }
    }
    // The list may have changed while the chain answered (a deploy, another search).
    const store = await readStore();
    if (store.wallet !== session) throw new Error('The wallet was changed during the search.');
    const listed = store.nodes.filter((n) => n.operatorAddress === address);
    if (listed.length) {
      // Made from this phrase: it belongs to this wallet, whoever put it in the list.
      for (const n of listed) markNode(store, n.id, ring.wallet);
      const keyless = listed.filter((n) => !store.nodeBackups[n.id]);
      for (const n of keyless) store.nodeBackups[n.id] = encodeKeypairBackup(keypairToJson(ring.at(index)));
      await writeStore(store);
      continue;
    }
    if (!records.length) continue;
    const backup = encodeKeypairBackup(keypairToJson(ring.at(index)));
    for (const r of records) {
      store.nodes.push(r);
      markNode(store, r.id, ring.wallet);
      store.nodeBackups[r.id] = backup; // one save: a listed node is never without its key
      (r.removalStage ? out.finishing : out.recovered).push(r.moniker);
    }
    const found = new Set(records.map((r) => r.operatorAddress));
    store.discoveredNodes = (store.discoveredNodes ?? []).filter((d) => !found.has(d.operatorAddress));
    await writeStore(store);
  }
  if ((await readStore()).wallet !== session) throw new Error('The wallet was changed during the search.');
  if (indexes.size) await markTaken(ring.wallet, Math.max(...indexes));
  log.info('nodes looked up from the wallet phrase', { keysUsed: indexes.size, recovered: out.recovered.length, finishing: out.finishing.length, busyKeys: out.busyKeys });
  return out;
}

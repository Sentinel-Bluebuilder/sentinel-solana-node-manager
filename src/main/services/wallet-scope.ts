import { AsyncLocalStorage } from 'node:async_hooks';
import type { AppEvent, DeployedNode } from '../../shared/types';
import { log } from './logger';
import { isChainAddress } from './node-ref';
import { readStore, writeStore } from './store';

/**
 * Which wallet a node, an event or a test deposit belongs to (owner, 2026-12-14): the app shows the nodes of
 * the wallet that is signed in, and nothing of another one. A node belongs to the wallet that paid for it, or
 * whose phrase made its key. Other wallets' nodes stay in the store and keep running, and the background jobs
 * still look after them; they come back on screen with their wallet.
 *
 * `store.nodeWallets` keeps the answer per node id, also after the node is gone, so its earnings stay with its
 * wallet. Short addresses from older logs are recovery hints. Only a full address grants access.
 */

const SHORT = /^([1-9A-HJ-NP-Za-km-z]{4,})…([1-9A-HJ-NP-Za-km-z]{4,})$/;

const isFull = (mark: string | null | undefined): mark is string => typeof mark === 'string' && isChainAddress(mark);

const ownershipHint = (mark: string | undefined) => isFull(mark) ? `${mark.slice(0, 6)}…${mark.slice(-6)}` : mark;

/** The wallet that was signed in at a moment, as the activity log tells it. */
export function signedInAt(events: readonly AppEvent[]): (at: number) => string | undefined {
  const turns = events
    .filter((e) => e.kind === 'wallet-created' || e.kind === 'wallet-restored' || e.kind === 'wallet-logout')
    .map((e) => ({ at: Date.parse(e.timestamp), mark: e.kind === 'wallet-logout' ? undefined : (e.wallet ?? (SHORT.test(e.subtitle) ? e.subtitle : undefined)) }))
    .sort((a, b) => a.at - b.at);
  return (at) => turns.filter((t) => t.at <= at).pop()?.mark;
}

type Marks = Record<string, string>;

/** The events explicitly attributed to a wallet or one of its nodes. */
export function eventsOf(address: string, events: readonly AppEvent[], marks: Marks): AppEvent[] {
  return events.filter((e) => (e.relatedNodeId ? marks[e.relatedNodeId] : e.wallet) === address);
}

// ─── What the window and the CLI ask ───

type Store = Awaited<ReturnType<typeof readStore>>;
type WalletScope = ReturnType<typeof scopeFor>;
const activeScope = new AsyncLocalStorage<WalletScope>();
const WALLET_CHANGED = 'The connected wallet changed. Check the wallet and try again.';

export function nodeWallet(node: DeployedNode, store: Pick<Store, 'verifiedNodeWallets' | 'nodeWallets'>): string | undefined {
  return node.keySource?.wallet ?? store.verifiedNodeWallets?.[node.id] ?? store.nodeWallets?.[node.id];
}

export function nodeBelongsTo(node: DeployedNode, address: string, store: Pick<Store, 'verifiedNodeWallets' | 'nodeWallets'>): boolean {
  return nodeWallet(node, store) === address;
}

export function knownNodeWallets(store: Store): Marks {
  // Earlier releases could turn a short address into a full archived assignment.
  // Only managed nodes and archived nodes with positive evidence are visible.
  const marks = { ...store.verifiedNodeWallets };
  for (const node of store.nodes) {
    const owner = nodeWallet(node, store);
    if (owner) marks[node.id] = owner;
  }
  return marks;
}

function scopeFor(store: Store) {
  const address = store.wallet?.address;
  const marks = knownNodeWallets(store);
  return { wallet: store.wallet, nodeIds: new Set(address ? Object.keys(marks).filter((id) => marks[id] === address) : []) };
}

async function scopeIsCurrent(scope: WalletScope): Promise<boolean> {
  const current = await readStore();
  if (current.wallet !== scope.wallet) return false;
  const marks = knownNodeWallets(current);
  return [...scope.nodeIds].every((id) => marks[id] === scope.wallet?.address);
}

/** Recheck after a save dialog or other awaited work, before releasing private data. */
export async function assertWalletScope(): Promise<void> {
  const scope = activeScope.getStore();
  // No wallet then and none now is not a change: say what is missing (cli-os.yml 12-21, every export said "changed").
  if (scope && !scope.wallet && !(await readStore()).wallet) throw new Error('No wallet yet.');
  if (!scope?.wallet?.address || !(await scopeIsCurrent(scope))) throw new Error(WALLET_CHANGED);
}

/** A saved node may be managed only with its owning wallet connected. */
export async function requireWalletNode(id: string): Promise<string> {
  const store = await readStore();
  const address = store.wallet?.address;
  const node = store.nodes.find((item) => item.id === id);
  const scope = activeScope.getStore();
  if (!address || !node || !nodeBelongsTo(node, address, store) ||
      (scope && (scope.wallet !== store.wallet || !scope.nodeIds.has(id)))) {
    throw new Error('Node not found in the connected wallet.');
  }
  return id;
}

/** The signed-in node IDs for the current ledger read. Internal bookkeeping has no read scope. */
export const scopedNodeIds = (): ReadonlySet<string> | undefined => activeScope.getStore()?.nodeIds;

export async function withWalletScope<T>(read: () => T | Promise<T>, expected?: Store['wallet']): Promise<T> {
  const existing = activeScope.getStore();
  if (existing) return read();
  const store = await readStore();
  if (expected !== undefined && store.wallet !== expected) throw new Error(WALLET_CHANGED);
  const scope = scopeFor(store);
  const result = await activeScope.run(scope, async () => settleRead(read));
  if (!(await scopeIsCurrent(scope))) throw new Error(WALLET_CHANGED);
  if (!result.ok) throw result.error;
  return result.value;
}

async function settleRead<T>(read: () => T | Promise<T>) {
  try {
    return { ok: true as const, value: await read() };
  } catch (error) {
    return { ok: false as const, error };
  }
}

/** Return the empty result if the window has no wallet or changes wallet during the read. */
export async function walletRead<T>(read: (address: string) => T | Promise<T>, empty: () => T): Promise<T> {
  const store = await readStore();
  const scope = activeScope.getStore() ?? scopeFor(store);
  const address = scope.wallet?.address;
  if (!address) return empty();
  if (scope.wallet !== store.wallet) return empty();
  const result = await activeScope.run(scope, () => settleRead(() => read(address)));
  if (!(await scopeIsCurrent(scope))) return empty();
  if (!result.ok) throw result.error;
  return result.value;
}

/** The nodes of the wallet that is signed in. */
export async function ownNodes(): Promise<DeployedNode[]> {
  const store = await readStore();
  const scope = activeScope.getStore() ?? scopeFor(store);
  if (!store.wallet?.address || scope.wallet !== store.wallet) return [];
  const address = store.wallet.address;
  return store.nodes.filter((node) => scope.nodeIds.has(node.id) && nodeBelongsTo(node, address, store));
}

/** Everything outside the wallet uses ports, slots and servers, including unassigned nodes. */
export async function otherNodes(): Promise<DeployedNode[]> {
  const store = await readStore();
  const { nodeIds } = activeScope.getStore() ?? scopeFor(store);
  return store.nodes.filter((node) => !nodeIds.has(node.id));
}

/** Where a node's money goes back to: the wallet that paid, when its whole address is known. */
export async function payoutAddress(nodeId: string): Promise<string | undefined> {
  const store = await readStore();
  const mark = knownNodeWallets(store)[nodeId];
  return isFull(mark) ? mark : undefined;
}

// ─── Writing it down ───

/** A node came into the list, or its payment was found: it belongs to this wallet. The caller saves the store. */
export function markNode(store: Pick<Store, 'nodeWallets' | 'verifiedNodeWallets'>, nodeId: string, wallet: string | null | undefined): void {
  if (!isFull(wallet)) return;
  store.nodeWallets = { ...store.nodeWallets, [nodeId]: wallet };
  store.verifiedNodeWallets = { ...store.verifiedNodeWallets, [nodeId]: wallet };
}

/**
 * Name the wallet of everything recorded before this was kept. `payer` asks Solana who paid for a node key; what
 * it cannot say comes from the activity log. Runs at every start, and asks nothing once all is named.
 */
export async function nameWallets(ledger: ReadonlyArray<{ id: string; at: number }>, payer: (owner: string) => Promise<string | undefined>): Promise<number> {
  const before = await readStore();
  const at = signedInAt(before.events);
  const marks = before.nodeWallets ?? {};
  const savedProof = before.verifiedNodeWallets ?? {};
  const listed = new Map(before.nodes.map((n) => [n.id, n]));
  const owners = new Map([...Object.entries(before.retiredNodeOwners ?? {}), ...before.nodes.map((n) => [n.id, n.operatorAddress] as [string, string])]);

  /** When each node was set up or first seen, oldest known moment. */
  const since = new Map<string, number>();
  const seen = (id: string, ms: number): void => {
    if (ms > 0 && ms < (since.get(id) ?? Infinity)) since.set(id, ms);
  };
  for (const l of ledger) seen(l.id, l.at);
  for (const n of before.nodes) seen(n.id, Date.parse(n.createdAt));
  const paidIn = new Map<string, string>();
  for (const e of before.events) {
    if (!e.relatedNodeId) continue;
    seen(e.relatedNodeId, Date.parse(e.timestamp));
    const mark = e.kind === 'deploy-started' && isFull(e.wallet) ? e.wallet : undefined;
    if (mark) paidIn.set(e.relatedNodeId, mark);
  }

  const found: Marks = {};
  const verified: Marks = {};
  for (const id of new Set([...owners.keys(), ...ledger.map((l) => l.id), ...since.keys()])) {
    let mark = listed.get(id)?.keySource?.wallet;
    // A derived key takes precedence over a recorded address.
    if (!mark && (savedProof[id] || (listed.has(id) && isFull(marks[id])))) continue;
    const owner = owners.get(id);
    if (!mark && owner) {
      try {
        mark = await payer(owner);
      } catch (err) {
        log.warn('could not ask Solana which wallet paid for a node', { id, err: (err as Error).message });
      }
    }
    const when = since.get(id);
    mark ??= paidIn.get(id);
    if (isFull(mark) && mark !== savedProof[id]) verified[id] = mark;
    mark ??= marks[id] ?? ownershipHint(when === undefined ? undefined : at(when));
    if (mark && mark !== marks[id]) found[id] = mark;
  }

  // The list may have changed while Solana answered: what was named meanwhile stays.
  const store = await readStore();
  const now = store.nodeWallets ?? {};
  const currentProof = store.verifiedNodeWallets ?? {};
  const derived = new Map(store.nodes.map((node) => [node.id, node.keySource?.wallet]));
  const proof = Object.entries(verified).filter(([id, mark]) =>
    (!currentProof[id] && now[id] === marks[id]) || (currentProof[id] !== mark && derived.get(id) === mark));
  const added = Object.entries(found).filter(([id]) => !isFull(now[id]));
  let deposits = 0;
  for (const c of store.testChannels ?? []) {
    const mark = c.wallet ?? ownershipHint(at(Date.parse(c.openedAt)));
    if (!mark || mark === c.wallet) continue;
    c.wallet = mark;
    deposits += 1;
  }
  if (!added.length && !proof.length && !deposits) return 0;
  store.nodeWallets = { ...now, ...Object.fromEntries(added) };
  for (const [id, wallet] of proof) markNode(store, id, wallet);
  await writeStore(store);
  const changed = new Set([...added, ...proof].map(([id]) => id)).size;
  log.info('wallets named for earlier nodes', { nodes: changed, testDeposits: deposits });
  return changed + deposits;
}

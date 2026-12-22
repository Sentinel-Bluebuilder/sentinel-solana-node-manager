import { PublicKey, type AccountInfo } from '@solana/web3.js';
import { connection, withRetry, withRpcTimeout, RPC_QUERY_TIMEOUT_MS } from './solana-client';
import { countCacheHit, currentLane, inLane, onLanded, type RpcLane } from './rpc-gateway';

/**
 * Every account this app looks at, read in groups of 100 and kept in memory. Reads asked for within 40 ms share
 * one call, so 1,000 nodes with their keys and token accounts cost 30 calls instead of 4,000.
 *
 * The caller says how old an answer may be. MONEY IS ALWAYS READ NOW: whatever decides or sizes a payment passes
 * no age, and then nothing from memory is used, not even a read that is already on its way.
 */

export interface AccountRead {
  /** Null when there is no account at the address. */
  info: AccountInfo<Buffer> | null;
  /** The slot the server answered from. */
  slot: number;
  readAt: number;
}

const BATCH = 100; // getMultipleAccounts limit
const GATHER_MS = 40;
const KEEP_MAX = 20_000;

interface Want {
  address: string;
  lane: RpcLane;
  resolve: (r: AccountRead) => void;
  reject: (e: unknown) => void;
}

const kept = new Map<string, AccountRead>();
/** Reads on their way, with the moment they were asked for. */
const coming = new Map<string, { at: number; read: Promise<AccountRead> }>();
/** Addresses a transaction changed: an answer asked for before that moment is out of date. */
const changedAt = new Map<string, number>();
/** The slot of this app's latest transaction: a server that is not there yet must not answer. */
let newestSlot = 0;
let wants: Want[] = [];
let timer: NodeJS.Timeout | undefined;

async function readBatch(group: Want[]): Promise<void> {
  const asked = Date.now();
  try {
    const addresses = [...new Set(group.map((w) => w.address))];
    const keys = addresses.map((a) => new PublicKey(a));
    const { context, value } = await withRetry(
      async () => {
        const conn = await connection();
        return withRpcTimeout(() => conn.getMultipleAccountsInfoAndContext(keys, newestSlot ? { commitment: 'confirmed', minContextSlot: newestSlot } : 'confirmed'), RPC_QUERY_TIMEOUT_MS, 'getMultipleAccounts');
      },
      'getMultipleAccounts',
    );
    const reads = new Map(addresses.map((a, i): [string, AccountRead] => [a, { info: value[i] ?? null, slot: context.slot, readAt: Date.now() }]));
    for (const [address, read] of reads) keep(address, read, asked);
    for (const w of group) w.resolve(reads.get(w.address)!);
  } catch (err) {
    for (const w of group) w.reject(err);
  }
}

function keep(address: string, read: AccountRead, asked: number): void {
  // A server that lags answers with an older state: it never replaces a newer one.
  if ((kept.get(address)?.slot ?? 0) > read.slot || (changedAt.get(address) ?? 0) > asked) return;
  kept.delete(address); // re-inserted, so the map stays ordered by last read
  kept.set(address, read);
  if (kept.size > KEEP_MAX) kept.delete(kept.keys().next().value!);
}

function flush(): void {
  timer = undefined;
  const all = wants;
  wants = [];
  for (let i = 0; i < all.length; i += BATCH) {
    const group = all.slice(i, i + BATCH);
    const lane = (['transaction', 'user', 'background'] as const).find((l) => group.some((w) => w.lane === l))!;
    void inLane(lane, () => readBatch(group));
  }
}

/** One account. Without `maxAgeMs` it is read from the chain now. */
export function readAccount(address: string, opts: { maxAgeMs?: number } = {}): Promise<AccountRead> {
  new PublicKey(address); // a bad address fails its own caller, not the whole batch
  const maxAge = opts.maxAgeMs ?? 0;
  if (maxAge > 0) {
    const now = Date.now();
    const have = kept.get(address);
    if (have && Math.abs(now - have.readAt) <= maxAge) { // "from the future" = the clock was set back: read again
      countCacheHit();
      return Promise.resolve(have);
    }
    const next = coming.get(address);
    if (next && next.at >= (changedAt.get(address) ?? 0)) {
      countCacheHit();
      return next.read;
    }
  }
  const read = new Promise<AccountRead>((resolve, reject) => {
    wants.push({ address, lane: currentLane(), resolve, reject });
    timer ??= setTimeout(flush, GATHER_MS);
  });
  const entry = { at: Date.now(), read };
  coming.set(address, entry);
  const done = (): void => {
    if (coming.get(address) === entry) coming.delete(address);
  };
  read.then(done, done);
  return read;
}

/** Several accounts, in the order asked. */
export const readAccounts = (addresses: readonly string[], opts: { maxAgeMs?: number } = {}): Promise<AccountRead[]> => Promise.all(addresses.map((a) => readAccount(a, opts)));

/** A transaction of this app changed these accounts: the next look reads them again. */
export function forgetAccounts(addresses: readonly string[]): void {
  const now = Date.now();
  for (const a of addresses) {
    kept.delete(a);
    changedAt.set(a, now);
  }
  if (changedAt.size > 5_000) for (const [a, at] of changedAt) if (now - at > 10 * 60_000) changedAt.delete(a);
}

onLanded((accounts, slot) => {
  newestSlot = Math.max(newestSlot, slot);
  forgetAccounts(accounts);
});

/** Another RPC list can mean another view of the chain. */
export function clearAccounts(): void {
  kept.clear();
  coming.clear();
  newestSlot = 0;
}

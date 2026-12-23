import {
  ComputeBudgetProgram,
  Connection,
  Transaction,
  type Keypair,
  type TransactionInstruction,
} from '@solana/web3.js';
import { DEVNET_GENESIS_HASH } from './chain';
import { getSettings } from './settings';
import { log } from './logger';
import { anyServerReady, byReadiness, currentLane, forgetServers, inLane, noteLanded, outsideDeadline, RpcServerError, serverFor, setMaxPerSecond, useServers, withDeadline, clockNow } from './rpc-gateway';
import { rpcHostOf, rpcIsLocalOnly } from './validate';
import { rpcIsThisComputer } from '../../shared/rpc-url';
import type { ChainHealth } from '../../shared/types';

/**
 * Solana JSON-RPC plumbing (replaces the Cosmos sentinel-client.ts).
 *
 *   • connection() returns the long-lived Connection of the first Settings RPC that is on devnet
 *     and not resting (rpc-gateway.ts). Ask for it inside a retried read, so the retry can land on
 *     another server.
 *   • pickRPC() returns that server's address, for dvpnctl and the node's own config.
 *   • sendTx() signs, sends and confirms with a priority fee, retrying on 429,
 *     transient network errors and blockhash expiry (the public devnet RPC
 *     rate-limits; one 429 must never fail a user action). It stays on one server.
 *   • healthAll() feeds the Settings screen's per-RPC reachability.
 */

const PROBE_TIMEOUT_MS = 4_000;
/** An answer this recent proves that a server is up: no extra call to check it. */
const PROVEN_MS = 50_000;
const RPC_CONNECT_TIMEOUT_MS = 6_000;
const RPC_QUERY_TIMEOUT_MS = 12_000;
const RPC_BROADCAST_TIMEOUT_MS = 90_000;

export { RPC_CONNECT_TIMEOUT_MS, RPC_QUERY_TIMEOUT_MS, RPC_BROADCAST_TIMEOUT_MS };

export async function withRpcTimeout<T>(op: () => Promise<T>, ms: number, label: string): Promise<T> {
  // The request itself is cancelled too; before, it ran on and the retries piled up on a slow server.
  return withDeadline(
    op,
    ms,
    () =>
      new Error(
        `RPC '${label}' timed out after ${Math.round(ms / 1000)}s. ` +
          `The endpoint may be unreachable — check Settings → RPC list.`,
      ),
  );
}

/**
 * Errors worth retrying: rate limits, flaky sockets, expired blockhashes, and a server that does not have a
 * fresh block yet (-32004). The program logs of a refused transaction are not looked at: their compute unit
 * counts can hold any number, also 429.
 */
export function isTransientRpcError(msg: string): boolean {
  // "did not confirm … within": the confirm deadline of sendTx, worded for translation (it said "timed out").
  return /\b429\b|Too Many Requests|timed out|did not confirm .* within|ETIMEDOUT|ECONNREFUSED|ECONNRESET|socket hang up|fetch failed|getaddrinfo|EAI_AGAIN|\b50[234]\b|Blockhash not found|block height exceeded|TransactionExpired|Block not available|Node is behind|moment behind the network|Minimum context slot/i.test(
    msg.split(/\bLogs:/)[0],
  );
}

/** No new attempt after this long, whatever the number of attempts left. */
const RETRY_WINDOW_MS = 60_000;

function worthRetrying(err: unknown): boolean {
  if (!(err instanceof RpcServerError)) return isTransientRpcError((err as Error)?.message ?? String(err));
  if (err.kind === 'skipped') return false;
  // Waiting does not add calls to a plan or turn a web page into an RPC: only another server helps.
  return err.kind === 'credits' || err.kind === 'not-rpc' ? canMove() : true;
}

/** Whether the next attempt can go to another server. A payment never moves (sendTx). */
const canMove = (): boolean => currentLane() !== 'transaction' && anyServerReady();

/** Retry `op` with backoff on transient RPC errors; at once when another server is ready to answer. */
export async function withRetry<T>(op: () => Promise<T>, label: string, attempts = 5): Promise<T> {
  let last: unknown;
  const started = Date.now();
  for (let i = 0; i < attempts; i++) {
    try {
      return await op();
    } catch (err) {
      last = err;
      const msg = (err as Error).message ?? String(err);
      if (!worthRetrying(err) || i === attempts - 1 || Date.now() - started > RETRY_WINDOW_MS) break;
      // Jitter: callers that failed together must not come back together.
      const delay = err instanceof RpcServerError && canMove() ? 50 + Math.random() * 200 : Math.min(8_000, 750 * 2 ** i) * (0.75 + Math.random() * 0.5);
      log.debug('rpc retry', { label, attempt: i + 1, delay, err: msg.slice(0, 160) });
      await new Promise((r) => setTimeout(r, delay));
    }
  }
  throw last;
}

/** The servers of Settings, with the limits a person chose. */
async function configured(): Promise<string[]> {
  const { rpcUrls, rpcMaxPerSecond } = await getSettings();
  setMaxPerSecond(rpcMaxPerSecond);
  useServers(rpcUrls);
  return rpcUrls;
}

type Server = ReturnType<typeof serverFor>;
const checks = new Map<string, Promise<string | undefined>>();

/**
 * Why a server cannot be used, or undefined when it is on devnet and answers. The genesis hash never changes,
 * so it is asked once; `fresh` adds one small call unless the server answered within the last minute.
 */
function problemOf(server: Server, fresh: boolean): Promise<string | undefined> {
  if (server.genesis === DEVNET_GENESIS_HASH && (!fresh || clockNow() - server.lastOkAt < PROVEN_MS)) return Promise.resolve(undefined);
  let check = checks.get(server.url);
  if (!check) {
    check = probe(server).finally(() => checks.delete(server.url));
    checks.set(server.url, check);
  }
  return check;
}

async function probe(server: Server): Promise<string | undefined> {
  const started = Date.now();
  try {
    if (server.genesis === undefined) {
      server.genesis = await withRetry(() => withRpcTimeout(() => server.connection.getGenesisHash(), PROBE_TIMEOUT_MS, `genesis ${server.host}`), `genesis ${server.host}`, 2);
    } else {
      await withRetry(() => withRpcTimeout(() => server.connection.getSlot(), PROBE_TIMEOUT_MS, `slot ${server.host}`), `slot ${server.host}`, 2);
    }
    if (server.genesis === DEVNET_GENESIS_HASH) return undefined;
    log.warn('RPC server is not on devnet', { host: server.host, genesis: server.genesis });
    return `not devnet: genesis ${server.genesis}`;
  } catch (err) {
    log.debug('RPC probe failed', { host: server.host, ms: Date.now() - started, err: (err as Error).message });
    return (err as Error).message;
  }
}

async function usableServer(urls: readonly string[], fresh: boolean): Promise<Server> {
  const why: string[] = [];
  for (const server of byReadiness(urls)) {
    // A server that only asked for a pause is fine; the call waits its turn.
    if (server.genesis === DEVNET_GENESIS_HASH && server.resting() && server.restKind === 'busy') return server;
    const problem = await problemOf(server, fresh || server.resting());
    if (problem === undefined) return server;
    why.push(`${server.host}: ${problem}`);
  }
  log.warn('no RPC server can be used', { why });
  throw new Error(
    `Could not connect to Solana devnet. We tried these servers and none responded: ${urls.map(rpcHostOf).join(', ')}. Please check your internet connection, or update the server list in Settings.`,
  );
}

export async function pickRPC(opts: { forRemoteHost?: boolean } = {}): Promise<string> {
  const rpcUrls = await configured();
  // A node or client on a VPS cannot reach this machine's loopback or LAN/VPC addresses, so a
  // gateway on 10.x/192.168.x serves only what runs here (FINAL check 2026-11-08: the remote
  // node got http://10.128.0.26 and could not read the program config).
  // Everything that gets its address here runs in a container, where 127.0.0.1 is the container itself.
  const usable = rpcUrls.filter((u) => !(opts.forRemoteHost ? rpcIsLocalOnly(u) : rpcIsThisComputer(u)));
  if (opts.forRemoteHost && !usable.length) {
    throw new Error(
      `Every RPC server in Settings is a local or private-network address (${rpcUrls.map(rpcHostOf).join(', ')}), which a node on another server cannot reach. Add a public https:// RPC in Settings.`,
    );
  }
  if (!usable.length) {
    throw new Error(`Nodes run in Docker and cannot reach ${rpcUrls.map(rpcHostOf).join(', ')}, which is only for programs on this computer. Add an https:// RPC server in Settings.`);
  }
  // The address goes to a program whose calls this app does not see, so it must be known to answer now.
  return (await usableServer(usable, true)).url;
}

export async function connection(): Promise<Connection> {
  return outsideDeadline(async () => (await usableServer(await configured(), false)).connection);
}

/** The other servers that can be used now: one may still have an old transaction that the first no longer keeps. */
export async function otherConnections(than: Connection): Promise<Connection[]> {
  const out: Connection[] = [];
  for (const server of byReadiness(await configured())) {
    if (server.connection !== than && !server.resting() && (await outsideDeadline(() => problemOf(server, false))) === undefined) out.push(server.connection);
  }
  return out;
}

let lastHealth: { urls: string; at: number; answer: Promise<ChainHealth[]> } | undefined;

/** How each server of Settings answers. Asked now, unless an answer of at most `maxAgeMs` is good enough. */
export async function healthAll(maxAgeMs = 0): Promise<ChainHealth[]> {
  const urls = await configured();
  const key = urls.join(' ');
  if (lastHealth && lastHealth.urls === key && Date.now() - lastHealth.at < maxAgeMs) return lastHealth.answer;
  lastHealth = { urls: key, at: Date.now(), answer: askAll(urls) };
  return lastHealth.answer;
}

function askAll(urls: readonly string[]): Promise<ChainHealth[]> {
  return Promise.all(
    urls.map(async (url): Promise<ChainHealth> => {
      const server = serverFor(url);
      let blockHeight: number | undefined;
      let error: string | undefined;
      const started = Date.now();
      try {
        if (server.genesis === undefined) error = await problemOf(server, true);
        else if (server.genesis !== DEVNET_GENESIS_HASH) error = `not devnet: genesis ${server.genesis}`;
        if (!error) blockHeight = await withRpcTimeout(() => server.connection.getSlot(), PROBE_TIMEOUT_MS, `slot ${server.host}`);
      } catch (err) {
        error = (err as Error).message;
      }
      return { rpcUrl: url, reachable: !error, latencyMs: error ? undefined : server.lastLatencyMs ?? Date.now() - started, chainId: server.genesis === undefined ? undefined : server.genesis === DEVNET_GENESIS_HASH ? 'devnet' : server.genesis, blockHeight, error };
    }),
  );
}

export function invalidateHealthCache(): void {
  lastHealth = undefined;
  forgetServers();
}

export interface SentTx {
  signature: string;
  slot: number;
  feeLamports: number;
  /** What left the fee payer's account in all, the fee included; undefined when it could not be read. */
  spentLamports?: number;
}

/** Nobody could be asked whether this transaction landed: neither a success nor a failure. */
export class UnsureTxError extends Error {
  constructor(readonly signature: string, message: string) {
    super(message);
  }
}

/**
 * Build, sign, send and confirm a transaction. A fresh blockhash is fetched
 * on every attempt, so a retry after expiry re-signs rather than replaying a
 * dead transaction. A signature that DID land is detected before retrying,
 * so a retry never double-spends: the signature is known from the moment of
 * signing, so a send the server took without answering is checked like any other.
 */
export async function sendTx(instructions: TransactionInstruction[], feePayer: Keypair, extraSigners: Keypair[] = [], label = 'tx'): Promise<SentTx> {
  const changed = [feePayer.publicKey.toBase58(), ...instructions.flatMap((ix) => ix.keys.filter((k) => k.isWritable).map((k) => k.pubkey.toBase58()))];
  try {
    const sent = await inLane('transaction', () => send(instructions, feePayer, extraSigners, label));
    noteLanded(changed, sent.slot);
    return sent;
  } catch (err) {
    noteLanded(changed, 0); // it may have landed all the same
    throw err;
  }
}

async function send(instructions: TransactionInstruction[], feePayer: Keypair, extraSigners: Keypair[], label: string): Promise<SentTx> {
  const { priorityFeeMicroLamports } = await getSettings();
  let conn = await connection();
  const ixs = [...instructions];
  if (priorityFeeMicroLamports > 0) {
    ixs.unshift(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: priorityFeeMicroLamports }));
  }

  let lastErr: unknown;
  let lastSig: string | undefined;
  let lastValidHeight: number | undefined;
  /** True once the chain was read as past the last transaction's validity: only then can "not found" be final. */
  let expired = false;
  for (let attempt = 0; attempt < 5; attempt++) {
    if (lastSig) {
      // A previous attempt may have landed even though confirmation failed. A new transaction is
      // signed only on two positive readings: the old one is not on chain, and it can no longer
      // get there. A reading that failed is not a "no": stopping is the only safe answer then.
      const was = await landedSlot(conn, lastSig, label);
      if (typeof was === 'number') return finish(conn, lastSig, was);
      if (was === 'unknown' || !expired) throw unsure(lastSig, lastErr);
    }
    try {
      // Nothing is signed yet: only now may another server take over. From the first signature on, all
      // questions about it go to the server that got it; another one can be behind and say "not known".
      if (!lastSig && attempt > 0) conn = await connection();
      const { blockhash, lastValidBlockHeight } = await withRetry(
        () => withRpcTimeout(() => conn.getLatestBlockhash('confirmed'), RPC_QUERY_TIMEOUT_MS, 'getLatestBlockhash'),
        'getLatestBlockhash',
      );
      const tx = new Transaction({ feePayer: feePayer.publicKey, blockhash, lastValidBlockHeight }).add(...ixs);
      tx.sign(feePayer, ...extraSigners);
      // Known before the send: if the server takes the transaction and never answers, the next
      // round still waits for this one to land or expire instead of signing a second payment.
      lastSig = base58(tx.signature!);
      lastValidHeight = lastValidBlockHeight;
      expired = false;
      const sig = await withRetry(
        () =>
          withRpcTimeout(
            () => conn.sendRawTransaction(tx.serialize(), { skipPreflight: false, maxRetries: 3 }),
            RPC_QUERY_TIMEOUT_MS,
            `send ${label}`,
          ),
        `send ${label}`,
      );
      return finish(conn, sig, await confirmed(conn, sig, tx.serialize(), lastValidBlockHeight, label));
    } catch (err) {
      lastErr = err;
      const msg = (err as Error).message ?? String(err);
      // "Already processed" answers a repeat of bytes the server took before the connection dropped:
      // the transaction is on its way, so this is a wait, not a failure.
      const repeat = /already been processed/i.test(msg);
      if (repeat && lastSig) {
        const was = await landedSlot(conn, lastSig, label);
        if (typeof was === 'number') return finish(conn, lastSig, was);
      }
      if (!repeat && !isTransientRpcError(msg)) throw err;
      log.warn('sendTx transient failure, retrying', { label, attempt: attempt + 1, err: msg.slice(0, 200) });
      if (lastSig && lastValidHeight !== undefined) {
        // Never re-sign while the previous transaction can still land: wait until
        // its blockhash has expired (then the status check at the top of the loop
        // is authoritative), so a slow confirm cannot turn into a double spend.
        const end = await waitForExpiry(conn, lastValidHeight, lastSig, label);
        if (typeof end === 'number') return finish(conn, lastSig, end);
        expired = end;
      }
      await new Promise((r) => setTimeout(r, 2_000 * (attempt + 1)));
    }
  }
  // The last attempt may have landed too.
  if (lastSig) {
    const was = await landedSlot(conn, lastSig, label);
    if (typeof was === 'number') return finish(conn, lastSig, was);
    if (was === 'unknown' || !expired) throw unsure(lastSig, lastErr);
  }
  throw lastErr;
}

/** The error for a transaction whose fate could not be read: it names the signature, so it can be checked before anything is sent again. */
function unsure(signature: string, cause: unknown): Error {
  const why = cause instanceof Error ? cause.message.slice(0, 160) : String(cause ?? '').slice(0, 160);
  return new UnsureTxError(
    signature,
    `The transaction may have been sent, but Solana could not be read to make sure. Check ${signature} before sending again.${why ? ` (${why})` : ''}`,
  );
}

/**
 * Where a transaction is: its slot when it is on chain without an error, 'absent' when the chain
 * answered that it does not know it (or that it failed), 'unknown' when the chain could not be asked.
 */
async function landedSlot(conn: Connection, signature: string, label: string): Promise<number | 'absent' | 'unknown'> {
  let own: 'absent' | 'unknown';
  try {
    const st = await withRetry(() => withRpcTimeout(() => conn.getSignatureStatus(signature, { searchTransactionHistory: true }), RPC_QUERY_TIMEOUT_MS, 'sigStatus'), 'sigStatus');
    const seen = st.value?.confirmationStatus;
    // Only "processed": one server has it in a block the others may still drop. Not a yes, and not a no either.
    if (st.value && seen !== 'confirmed' && seen !== 'finalized') own = 'unknown';
    else if (st.value && !st.value.err) return st.context.slot;
    else own = 'absent';
  } catch (err) {
    log.warn('signature status lookup failed', { label, signature, err: (err as Error).message });
    own = 'unknown';
  }
  return (await landedElsewhere(conn, signature, label)) ?? own;
}

/**
 * The slot another server of Settings has the transaction in. Only a "yes" counts (W43): another server can be
 * behind, so its "not known" says nothing, and the answer of the server that got the transaction stands.
 */
async function landedElsewhere(conn: Connection, signature: string, label: string): Promise<number | undefined> {
  try {
    for (const other of await otherConnections(conn)) {
      const st = await withRpcTimeout(() => other.getSignatureStatus(signature, { searchTransactionHistory: true }), RPC_QUERY_TIMEOUT_MS, 'sigStatus').catch((err: unknown) => {
        log.debug('another server could not be asked about a transaction', { label, err: (err as Error).message });
        return undefined;
      });
      const value = st?.value;
      if (value && !value.err && (value.confirmationStatus === 'confirmed' || value.confirmationStatus === 'finalized')) return value.slot ?? st.context.slot;
    }
  } catch (err) {
    log.debug('no other server to ask about a transaction', { label, err: (err as Error).message });
  }
  return undefined;
}

const BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

/** Base58 text of a signature, as Solana prints it. */
function base58(bytes: Uint8Array): string {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  let out = '';
  for (; n > 0n; n /= 58n) out = BASE58[Number(n % 58n)] + out;
  for (const b of bytes) {
    if (b !== 0) break;
    out = '1' + out;
  }
  return out;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const STATUS_EVERY_MS = 2_000;
const HEIGHT_EVERY_MS = 10_000;
const RESEND_EVERY_MS = 5_000;
/** Devnet makes a block in about 240 ms (measured December 2026); waiting a little short is safe, it is asked again. */
const BLOCK_MS = 200;

/**
 * The slot a transaction landed in. Asks for its status every 2 s and for the block height every 10 s;
 * web3.js opens a socket for each transaction and asks for the height every second.
 *
 * A busy network drops transactions, so the same signed bytes go out again every 5 s. They carry the same
 * signature: the chain takes them once, so this can never pay twice.
 */
async function confirmed(conn: Connection, signature: string, raw: Uint8Array, lastValidBlockHeight: number, label: string): Promise<number> {
  const deadline = Date.now() + RPC_BROADCAST_TIMEOUT_MS;
  let heightAt = Date.now();
  let sentAt = Date.now();
  for (;;) {
    await sleep(STATUS_EVERY_MS);
    const st = await withRpcTimeout(() => conn.getSignatureStatus(signature), RPC_QUERY_TIMEOUT_MS, `confirm ${label}`).catch((err: unknown) => {
      log.debug('transaction status not read; asked again', { label, err: (err as Error).message });
      return undefined;
    });
    if (!st) {
      const slot = await landedElsewhere(conn, signature, label);
      if (slot !== undefined) return slot;
    }
    const value = st?.value;
    if (value?.err) {
      const error = JSON.stringify(value.err);
      throw new Error(`Transaction ${signature} failed on chain: ${error}`);
    }
    if (value && (value.confirmationStatus === 'confirmed' || value.confirmationStatus === 'finalized')) return value.slot ?? st.context.slot;
    if (Date.now() > deadline) {
      const seconds = RPC_BROADCAST_TIMEOUT_MS / 1000;
      throw new Error(`The network did not confirm ${label} within ${seconds} seconds.`);
    }
    if (st && !value && Date.now() - sentAt >= RESEND_EVERY_MS) {
      sentAt = Date.now();
      await withRpcTimeout(() => conn.sendRawTransaction(raw, { skipPreflight: true, maxRetries: 0 }), RPC_QUERY_TIMEOUT_MS, `send ${label} again`).catch((err: unknown) => {
        log.debug('the same transaction could not be sent again; its status decides', { label, err: (err as Error).message });
      });
    }
    if (Date.now() - heightAt < HEIGHT_EVERY_MS) continue;
    heightAt = Date.now();
    const height = await withRpcTimeout(() => conn.getBlockHeight('confirmed'), RPC_QUERY_TIMEOUT_MS, 'getBlockHeight').catch((err: unknown) => {
      log.debug('block height not read while confirming', { err: (err as Error).message });
      return 0;
    });
    // Not proof that it failed: the caller reads the status once more before it signs anything new.
    if (height > lastValidBlockHeight) throw new Error(`TransactionExpired: block height exceeded for ${signature}`);
  }
}

/**
 * True when the block height was read as past the transaction's validity; false when that could not be established
 * in time; the slot when its own server is gone and another one has the transaction.
 */
async function waitForExpiry(conn: Connection, lastValidBlockHeight: number, signature: string, label: string): Promise<boolean | number> {
  const deadline = Date.now() + 150_000;
  while (Date.now() < deadline) {
    const h = await withRetry(() => withRpcTimeout(() => conn.getBlockHeight('confirmed'), RPC_QUERY_TIMEOUT_MS, 'getBlockHeight'), 'getBlockHeight', 3).catch((err: unknown) => {
      log.debug('getBlockHeight failed while waiting for expiry', { err: (err as Error).message });
      return undefined;
    });
    if (h !== undefined && h > lastValidBlockHeight) return true;
    if (h === undefined) {
      const slot = await landedElsewhere(conn, signature, label);
      if (slot !== undefined) return slot;
    }
    // Sleep for most of what is left instead of asking every 3 s.
    await sleep(h === undefined ? 3_000 : Math.min(20_000, Math.max(3_000, (lastValidBlockHeight - h) * BLOCK_MS)));
  }
  log.warn('blockhash expiry wait timed out; the transaction is not known to have expired');
  return false;
}

async function finish(conn: Connection, signature: string, slot: number): Promise<SentTx> {
  let feeLamports = 0;
  let spentLamports: number | undefined;
  try {
    const read = (c: Connection, attempts: number) => withRetry(
      () => withRpcTimeout(() => c.getTransaction(signature, { commitment: 'confirmed', maxSupportedTransactionVersion: 1 }), RPC_QUERY_TIMEOUT_MS, 'getTransaction'),
      'getTransaction',
      attempts,
    );
    let tx = await read(conn, 3).catch((err: unknown) => {
      log.debug('its own server could not be asked for the fee', { signature, err: (err as Error).message });
      return null;
    });
    // The server it was sent to may be gone: another one confirmed it and knows the fee too (W46).
    if (!tx) for (const other of await otherConnections(conn)) if ((tx = await read(other, 1).catch(() => null))) break;
    feeLamports = tx?.meta?.fee ?? 0;
    // The fee payer is always the first account.
    if (tx?.meta?.preBalances?.length && tx.meta.postBalances?.length) spentLamports = tx.meta.preBalances[0] - tx.meta.postBalances[0];
  } catch (err) {
    log.debug('fee lookup failed (non-fatal)', { signature, err: (err as Error).message });
  }
  return { signature, slot, feeLamports, spentLamports };
}

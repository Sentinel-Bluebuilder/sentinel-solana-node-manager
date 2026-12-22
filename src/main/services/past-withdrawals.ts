import { PublicKey, type ConfirmedSignatureInfo, type ParsedTransactionWithMeta } from '@solana/web3.js';
import { getAssociatedTokenAddressSync, TOKEN_2022_PROGRAM_ID } from '@solana/spl-token';
import { isLocked } from './app-password';
import { MINT, PROGRAM_ID } from './chain';
import { keepPastTx, pastNotRead, pastTry, pastTxRead, recordPastMoves, type PastMove } from './earnings';
import { log } from './logger';
import { connection, withRetry, withRpcTimeout, RPC_QUERY_TIMEOUT_MS } from './solana-client';
import { readStore } from './store';
import { limitConcurrency } from './validate';

/**
 * Earnings withdrawn before this computer knew the node. A node recovered from the chain or from a server is read
 * here for the first time, so the ledger starts at that moment: what the node earned and paid out before is only in
 * the history of its key on Solana. This reads that history once per node and files it (earnings.ts recordPastMoves).
 * Display only: nothing here signs or decides a transaction.
 */

/** Anchor writes the instruction's name in the program's log. */
const WITHDRAW_LOG = 'Program log: Instruction: WithdrawNodeRevenue';
const PAGE = 1000;
/** Transactions read per node at most; a key with more has its oldest moves left out. */
const MOST = 3000;
/** One look at most this often: the history is read only for nodes new to this computer. */
const EVERY_MS = 10 * 60_000;

/** A complete key history this short is read as it is (see moveSignatures). */
const SHORT = 10;

/** Looks at a history with transactions the server did not give before those are left out. */
const TRIES = 5;
/** Transactions asked for at once, in the background lane: the gateway paces them to the server's limit. */
const oneAtATime = limitConcurrency(3);

let busy = false;
let lastRun = 0;

const amountOf = (b: { uiTokenAmount: { amount: string } }): number => Number(b.uiTokenAmount.amount);

/**
 * The moves of tDVPN on the node key `operator` in one transaction:
 * - a withdraw_node_revenue: what left the node's other accounts is earned; what reached another owner is paid out;
 * - a transaction without the dvpn program that lowered the key's tDVPN: what reached another owner is paid out.
 * Other calls of the program (bond, closing) and failed transactions are not earnings.
 */
export function movesOfTx(tx: ParsedTransactionWithMeta, operator: string, sig: string): PastMove[] {
  const meta = tx.meta;
  if (!meta || meta.err || !tx.blockTime) return [];
  const logs = meta.logMessages ?? [];
  const program = logs.some((l) => l.startsWith(`Program ${PROGRAM_ID} invoke`));
  const withdraw = program && logs.includes(WITHDRAW_LOG);
  if (program && !withdraw) return [];
  const change = new Map<number, { owner: string; delta: number }>();
  for (const b of meta.preTokenBalances ?? []) {
    if (b.mint === MINT) change.set(b.accountIndex, { owner: b.owner ?? '', delta: -amountOf(b) });
  }
  for (const b of meta.postTokenBalances ?? []) {
    if (b.mint !== MINT) continue;
    const c = change.get(b.accountIndex) ?? { owner: b.owner ?? '', delta: 0 };
    change.set(b.accountIndex, { owner: c.owner || b.owner || '', delta: c.delta + amountOf(b) });
  }
  let key = 0;
  let left = 0;
  let reached = 0;
  let destination: string | undefined;
  let most = 0;
  for (const c of change.values()) {
    if (c.owner === operator) key += c.delta;
    else if (c.delta < 0) left -= c.delta;
    else if (c.delta > 0) {
      reached += c.delta;
      if (c.delta > most) [most, destination] = [c.delta, c.owner];
    }
  }
  const at = tx.blockTime * 1000;
  const out: PastMove[] = [];
  if (withdraw && left > 0) out.push({ sig, at, kind: 'earned', base: left });
  if (reached > 0 && (withdraw || key < 0)) out.push({ sig, at, kind: 'paid', base: reached, destination });
  return out;
}

/**
 * Every account where the key's DVPN moves: its token account (also when closed since) and any other it holds now.
 * A move is a change of the key's own DVPN balance (`movesOfTx`), so it is always in one of these histories, while
 * the key's own history is mostly the session transactions its node signs (devnet: 3,000+ against 121).
 */
async function dvpnAccountsOf(operator: string): Promise<string[]> {
  const key = new PublicKey(operator);
  const mint = new PublicKey(MINT);
  const out = new Set([getAssociatedTokenAddressSync(mint, key, true, TOKEN_2022_PROGRAM_ID).toBase58()]);
  const held = await withRetry(
    () => withRpcTimeout(async () => (await connection()).getTokenAccountsByOwner(key, { mint }), RPC_QUERY_TIMEOUT_MS, 'node key token accounts'),
    'node key token accounts',
  );
  for (const a of held.value) out.add(a.pubkey.toBase58());
  return [...out];
}

/** The key's DVPN transactions older than `before` (epoch ms), newest first, each once, at most `MOST`. */
export async function dvpnHistoryBefore(operator: string, before: number): Promise<ConfirmedSignatureInfo[]> {
  const seen = new Map<string, ConfirmedSignatureInfo>();
  for (const account of await dvpnAccountsOf(operator)) {
    for (const s of (await signaturesBefore(account, before)).sigs) seen.set(s.signature, s);
  }
  return [...seen.values()].sort((a, b) => (b.blockTime ?? 0) - (a.blockTime ?? 0)).slice(0, MOST);
}

/**
 * The transactions that can hold a move of the key, newest first: those in BOTH the key's own history and its DVPN
 * accounts' history. A move is a change of the key's own DVPN balance that the key authorised (a withdrawal it
 * signs, or tDVPN it sends), so the key is in it, and so is its token account. Each history alone can be the long
 * one: a node key signs every session (3,000+ against 121 on devnet), while some token accounts take hundreds of
 * program transactions the key is not in (271 against 10). Past the key's own window (`MOST`), the token account's
 * older transactions are all kept: the key's history no longer says which are its. A short complete key history is
 * read as it is.
 */
export async function moveSignatures(operator: string, before: number): Promise<ConfirmedSignatureInfo[]> {
  const own = await signaturesBefore(operator, before);
  // A short, complete history of the key holds every move and is the cheapest list: listing the token accounts
  // would cost more than it saves (devnet: 11 keys of 2 to 7 transactions).
  if (own.complete && own.sigs.length <= SHORT) return own.sigs;
  const dvpn = await dvpnHistoryBefore(operator, before);
  const mine = new Set(own.sigs.map((s) => s.signature));
  const oldestOwn = own.complete ? -Infinity : Math.min(...own.sigs.map((s) => s.blockTime ?? 0));
  return dvpn.filter((s) => mine.has(s.signature) || (s.blockTime ?? 0) < oldestOwn);
}

/** Signatures of `address` older than `before` (epoch ms), newest first; `complete` when none was left out. */
export async function signaturesBefore(address: string, before: number): Promise<{ sigs: ConfirmedSignatureInfo[]; complete: boolean }> {
  const key = new PublicKey(address);
  const sigs: ConfirmedSignatureInfo[] = [];
  let from: string | undefined;
  for (;;) {
    const page = await withRetry(
      () => withRpcTimeout(async () => (await connection()).getSignaturesForAddress(key, { before: from, limit: PAGE }), RPC_QUERY_TIMEOUT_MS, 'node key history'),
      'node key history',
    );
    for (const s of page) if (!s.err && s.blockTime && s.blockTime * 1000 < before) sigs.push(s);
    if (sigs.length >= MOST) return { sigs: sigs.slice(0, MOST), complete: false };
    if (page.length < PAGE) return { sigs, complete: true };
    from = page[page.length - 1].signature;
  }
}

/**
 * Read the history of one node key and file it. Returns the rows added.
 * Each transaction is fetched once (earnings.ts `keepPastTx`): a later look fetches only the ones still missing and
 * files the whole history again from what is kept, so payouts are still held to what was earned before them.
 * After `TRIES` looks that each found it missing, a transaction the server no longer has (old devnet blocks are
 * dropped) is left out for good; one that only failed to answer (refused, timed out) is always asked again,
 * instead of reading the whole history again every 10 minutes forever. A key over `MOST` transactions has its
 * oldest left out by design: that history counts as read too.
 */
export async function readPastOf(nodeId: string, operator: string, firstAt: number): Promise<number> {
  const sigs = await moveSignatures(operator, firstAt);
  const kept = pastTxRead(operator, sigs.map((s) => s.signature));
  const fresh: Array<[string, PastMove[]]> = [];
  /** null from the server: it no longer has the transaction. */
  let gone = 0;
  /** No answer (refused, timed out): always asked again, never given up on. */
  let failed = 0;
  await Promise.all(sigs.filter((s) => !kept.has(s.signature)).map((s) => oneAtATime(async () => {
    try {
      const tx = await withRetry(
        () => withRpcTimeout(async () => (await connection()).getParsedTransaction(s.signature, { maxSupportedTransactionVersion: 1 }), RPC_QUERY_TIMEOUT_MS, 'node key transaction'),
        'node key transaction',
      );
      if (!tx) {
        gone++;
        return;
      }
      fresh.push([s.signature, movesOfTx(tx, operator, s.signature)]);
    } catch (err) {
      failed++;
      log.debug('node key transaction unreadable, read again later', { nodeId, sig: s.signature, err: (err as Error).message });
    }
  })));
  keepPastTx(operator, fresh);
  const moves = [...[...kept.values()].flat(), ...fresh.flatMap(([, m]) => m)];
  const tries = gone && !failed ? pastTry(nodeId) : 0;
  const whole = !failed && (!gone || tries >= TRIES);
  if (gone && whole) log.warn('earlier withdrawals: transactions the server no longer has are left out', { nodeId, gone, transactions: sigs.length });
  const added = recordPastMoves(nodeId, moves, whole);
  if (added || fresh.length) log.info('earlier withdrawals filed', { nodeId, transactions: sigs.length, fetched: fresh.length, added, complete: whole });
  return added;
}

/**
 * The nodes new to this computer whose history is not read yet, one after another. Runs with the wallet job of the
 * scheduler, at most once every EVERY_MS, and not while the app is locked (nothing is written then).
 */
export async function readPastWithdrawals(now = Date.now()): Promise<void> {
  if (busy || isLocked() || now - lastRun < EVERY_MS) return;
  busy = true;
  lastRun = now;
  try {
    const nodes = (await readStore()).nodes.filter((n) => n.operatorAddress);
    const due = pastNotRead(nodes.map((n) => n.id));
    for (const { id, firstAt } of due) {
      if (isLocked()) break;
      const node = nodes.find((n) => n.id === id);
      if (node) await readPastOf(id, node.operatorAddress, firstAt);
    }
  } catch (err) {
    log.debug('earlier withdrawals not read, tried again later', { err: (err as Error).message });
  } finally {
    busy = false;
  }
}

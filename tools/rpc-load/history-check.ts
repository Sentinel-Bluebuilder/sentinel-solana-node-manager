// ─── Do the old and the new earlier-withdrawal readers file the same moves, on every real devnet node key? ───
// OLD (v0.4.0-rc1): the signatures of the node key itself, at most 3,000.
// NEW (f4906b4): the signatures of the key's DVPN token accounts (past-withdrawals.ts dvpnHistoryBefore).
// Both feed the same movesOfTx. NEW must hold every move OLD finds (no data loss); it may find more (a deposit
// that names only the token account, or a move older than OLD's 3,000 cap). Reads only, no key, no money.
//   RPC_LOAD_HOME=/tmp/hc RPC_URL=https://api.devnet.solana.com OUT=hc.json \
//     npx vite-node -c tools/rpc-load/vite.config.mts tools/rpc-load/history-check.ts
// FULL_UP_TO (500): keys with at most this many own transactions are compared whole.
// CAPPED (5): the largest keys past that are compared too, inside OLD's window (its 3,000 newest).
// KEYS (0 = all): stop after this many keys. Prints key prefixes only, never the server address.
import fs from 'node:fs';
import path from 'node:path';
import type { ConfirmedSignatureInfo, ParsedTransactionWithMeta } from '@solana/web3.js';

const home = process.env.RPC_LOAD_HOME!;
const rpcUrl = process.env.RPC_URL || 'https://api.devnet.solana.com';
const fullUpTo = Number(process.env.FULL_UP_TO ?? 500);
const cappedMost = Number(process.env.CAPPED ?? 5);
const keyLimit = Number(process.env.KEYS ?? 0);
const MOST = 3000;
/** Stop starting new keys after this many minutes, so the report is always written before the job's limit. */
const budgetMin = Number(process.env.BUDGET_MIN ?? 90);
const t0 = Date.now();
const overBudget = (): boolean => Date.now() - t0 > budgetMin * 60_000;

interface Move { sig: string; at: number; kind: string; base: number; destination?: string }
interface KeyResult {
  key: string;
  nodes: number;
  ownTxs: number;
  capped: boolean;
  old: { sigPages: number; txs: number; moves: number };
  new: { accounts: number; sigPages: number; txs: number; moves: number };
  /** moveSignatures (after rc3): only what is in both histories, plus the token account's past the key's window. */
  final: { accounts: number; sigPages: number; txs: number; moves: number };
  missing: Move[];
  missingFinal: Move[];
  extra: number;
  gone: number;
}

const short = (k: string): string => `${k.slice(0, 6)}…`;
const id = (m: Move): string => `${m.sig}|${m.kind}|${m.base}|${m.destination ?? ''}`;

async function main(): Promise<void> {
  if (!home) throw new Error('RPC_LOAD_HOME is not set');
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ rpcUrls: [rpcUrl] }));

  const web3 = await import('@solana/web3.js');
  // Count what each reader asks for. The gateway hands out Connection objects, so the prototype sees every call.
  // Calls, not accounts: tokenAccounts counts getTokenAccountsByOwner calls (a reader that skips it costs 0 there).
  const tally = { sigPages: 0, tokenAccounts: 0 };
  const proto = web3.Connection.prototype as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
  const wrap = (name: string, on: () => void): void => {
    const real = proto[name];
    proto[name] = function (this: unknown, ...a: unknown[]) {
      on();
      return real.apply(this, a);
    };
  };
  wrap('getSignaturesForAddress', () => tally.sigPages++);
  wrap('getTokenAccountsByOwner', () => tally.tokenAccounts++);

  const { readAllNodeAccounts } = await import('../../src/main/services/chain-read');
  const pw = await import('../../src/main/services/past-withdrawals');
  const { connection, withRetry, withRpcTimeout, RPC_QUERY_TIMEOUT_MS } = await import('../../src/main/services/solana-client');

  const { nodes } = await readAllNodeAccounts();
  const byKey = new Map<string, number>();
  for (const n of nodes) byKey.set(n.owner, (byKey.get(n.owner) ?? 0) + 1);
  console.log(`node accounts on devnet: ${nodes.length}, distinct node keys: ${byKey.size}`);

  // One fetch per transaction for both readers; the call counts below are what each reader alone would make.
  const txs = new Map<string, ParsedTransactionWithMeta | null>();
  const fetchTx = async (sig: string): Promise<ParsedTransactionWithMeta | null> => {
    if (txs.has(sig)) return txs.get(sig)!;
    const tx = await withRetry(
      () => withRpcTimeout(async () => (await connection()).getParsedTransaction(sig, { maxSupportedTransactionVersion: 1 }), RPC_QUERY_TIMEOUT_MS, 'history check transaction'),
      'history check transaction',
    );
    txs.set(sig, tx);
    return tx;
  };
  const movesOf = async (key: string, sigs: ConfirmedSignatureInfo[]): Promise<{ moves: Move[]; gone: number }> => {
    const moves: Move[] = [];
    let gone = 0;
    for (let i = 0; i < sigs.length; i += 8) {
      const part = await Promise.all(sigs.slice(i, i + 8).map((s) => fetchTx(s.signature)));
      part.forEach((tx, j) => {
        if (!tx) gone++;
        else moves.push(...pw.movesOfTx(tx, key, sigs[i + j].signature));
      });
    }
    return { moves, gone };
  };

  const now = Date.now();
  // The largest keys first, so the capped ones are always compared; then the whole ones.
  // Size every key first (own history, one page past the limit at most) to pick the whole and the capped ones.
  const sized: Array<{ key: string; own: ConfirmedSignatureInfo[]; complete: boolean; pages: number }> = [];
  for (const key of byKey.keys()) {
    if (Date.now() - t0 > budgetMin * 20_000) break; // a third of the budget for sizing at most
    tally.sigPages = 0;
    const r = await pw.signaturesBefore(key, now);
    sized.push({ key, own: r.sigs, complete: r.complete, pages: tally.sigPages });
  }
  const whole = sized.filter((s) => s.complete && s.own.length <= fullUpTo);
  const large = sized.filter((s) => !whole.includes(s)).sort((a, b) => b.own.length - a.own.length).slice(0, cappedMost);
  let picked = [...large, ...whole];
  if (keyLimit) picked = picked.slice(0, keyLimit);
  console.log(`keys compared: ${picked.length} (${whole.length} whole up to ${fullUpTo} own txs, ${large.length} large, inside the old reader's window)`);

  const results: KeyResult[] = [];
  for (const s of picked) {
    if (overBudget()) {
      console.log(`time budget of ${budgetMin} min reached: ${results.length} of ${picked.length} keys compared`);
      break;
    }
    const old = await movesOf(s.key, s.own);
    tally.sigPages = 0;
    tally.tokenAccounts = 0;
    const newSigs = await pw.dvpnHistoryBefore(s.key, now);
    const newPages = tally.sigPages;
    const accounts = tally.tokenAccounts;
    const fresh = await movesOf(s.key, newSigs);
    tally.sigPages = 0;
    tally.tokenAccounts = 0;
    const finalSigs = await pw.moveSignatures(s.key, now);
    const finalPages = tally.sigPages;
    const finalAccounts = tally.tokenAccounts;
    const last = await movesOf(s.key, finalSigs);
    const capped = !s.complete || s.own.length >= MOST;
    // A capped old read only covers its newest 3,000: compare inside that window.
    const from = capped ? Math.min(...s.own.map((x) => (x.blockTime ?? 0) * 1000)) : 0;
    const have = new Set(fresh.moves.map(id));
    const missing = old.moves.filter((m) => m.at >= from && !have.has(id(m)));
    const haveFinal = new Set(last.moves.map(id));
    // The final reader must hold every move of both others.
    const missingFinal = [...old.moves.filter((m) => m.at >= from), ...fresh.moves].filter((m, i, a) => !haveFinal.has(id(m)) && a.findIndex((x) => id(x) === id(m)) === i);
    const oldIds = new Set(old.moves.map(id));
    const extra = fresh.moves.filter((m) => !oldIds.has(id(m))).length;
    const r: KeyResult = {
      key: short(s.key), nodes: byKey.get(s.key) ?? 0, ownTxs: s.own.length, capped,
      old: { sigPages: s.pages, txs: s.own.length, moves: old.moves.length },
      new: { accounts, sigPages: newPages, txs: newSigs.length, moves: fresh.moves.length },
      final: { accounts: finalAccounts, sigPages: finalPages, txs: finalSigs.length, moves: last.moves.length },
      missingFinal: missingFinal.map((m) => ({ ...m, sig: `${m.sig.slice(0, 8)}…`, destination: m.destination && short(m.destination) })),
      missing: missing.map((m) => ({ ...m, sig: `${m.sig.slice(0, 8)}…`, destination: m.destination && short(m.destination) })),
      extra, gone: old.gone + fresh.gone,
    };
    results.push(r);
    console.log(`${r.key} own ${r.ownTxs}${capped ? ' (capped)' : ''}: old ${r.old.sigPages}+${r.old.txs} calls ${r.old.moves} moves | new ${r.new.accounts}+${r.new.sigPages}+${r.new.txs} calls ${r.new.moves} moves | final ${r.final.accounts}+${r.final.sigPages}+${r.final.txs} calls ${r.final.moves} moves, missing ${missingFinal.length} | missing ${missing.length} extra ${extra} gone ${r.gone}`);
  }

  const sum = (f: (r: KeyResult) => number): number => results.reduce((a, r) => a + f(r), 0);
  const oldCalls = sum((r) => r.old.sigPages + r.old.txs);
  const newCalls = sum((r) => r.new.accounts + r.new.sigPages + r.new.txs);
  const finalCalls = sum((r) => r.final.accounts + r.final.sigPages + r.final.txs);
  const lost = results.filter((r) => r.missing.length || r.missingFinal.length);
  const summary = {
    keys: results.length, keysPicked: picked.length, keysSized: sized.length, nodeKeysOnDevnet: byKey.size, oldCalls, newCalls, finalCalls,
    saved: oldCalls ? Math.round((1 - newCalls / oldCalls) * 1000) / 10 : 0,
    savedFinal: oldCalls ? Math.round((1 - finalCalls / oldCalls) * 1000) / 10 : 0,
    finalMoves: sum((r) => r.final.moves), keysWhereNewCostsMore: results.filter((r) => r.new.accounts + r.new.sigPages + r.new.txs > r.old.sigPages + r.old.txs).length,
    keysWhereFinalCostsMore: results.filter((r) => r.final.accounts + r.final.sigPages + r.final.txs > r.old.sigPages + r.old.txs).length,
    missingFinalMoves: sum((r) => r.missingFinal.length),
    oldMoves: sum((r) => r.old.moves), newMoves: sum((r) => r.new.moves), extraMoves: sum((r) => r.extra),
    keysWithMissingMoves: lost.length, missingMoves: sum((r) => r.missing.length), gone: sum((r) => r.gone),
  };
  console.log(`RESULT ${JSON.stringify(summary)}`);
  if (process.env.OUT) fs.writeFileSync(process.env.OUT, JSON.stringify({ summary, results }, null, 2));
  if (process.env.GITHUB_STEP_SUMMARY) {
    const rows = results.map((r) => `| ${r.key} | ${r.ownTxs}${r.capped ? ' (cap)' : ''} | ${r.old.sigPages + r.old.txs} | ${r.new.accounts + r.new.sigPages + r.new.txs} | ${r.final.accounts + r.final.sigPages + r.final.txs} | ${r.old.moves} | ${r.new.moves} | ${r.final.moves} | ${r.missing.length + r.missingFinal.length} |`);
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, [
      '## Earlier withdrawals: old reader (node key) vs new (DVPN token account), real devnet keys', '',
      `${summary.keys} keys; calls rc1 ${oldCalls} -> rc3 ${newCalls} (${summary.saved}% fewer) -> both-histories ${finalCalls} (${summary.savedFinal}% fewer); moves ${summary.oldMoves} -> ${summary.newMoves} -> ${summary.finalMoves}; keys with a missing move: **${lost.length}**`, '',
      '| key | own txs | rc1 calls | rc3 calls | final calls | rc1 moves | rc3 moves | final moves | missing |', '|---|---|---|---|---|---|---|---|---|', ...rows, '',
    ].join('\n'));
  }
  if (lost.length) {
    console.error(`FAIL: ${lost.length} key(s) where the new reader misses a move the old one files`);
    process.exit(1);
  }
  process.exit(0);
}

// Awaited: vite-node closes its module server once this file's top level finishes, and later imports would fail.
await main().catch((err: Error) => {
  console.error(`history check failed: ${err.stack ?? err.message}`);
  process.exit(1);
});

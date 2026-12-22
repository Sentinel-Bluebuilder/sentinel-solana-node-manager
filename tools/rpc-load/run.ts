// ─── How many RPC calls (and other data work) the app makes with N nodes ───
// Starts the real background services on a throwaway profile whose nodes are real devnet accounts, sends
// every call through proxy.mjs and prints the proxy's count. Reads only: the profile holds no key.
//   RPC_LOAD_HOME=/tmp/rl NODES=2 MINUTES=10 npx vite-node -c tools/rpc-load/vite.config.mts tools/rpc-load/run.ts
// PAGES=1  adds what an open window asked for every minute (the 2026-12-14 set, kept for old comparisons).
// PAGES=all calls every read handler the window's pages use (src/main/ipc.ts), each node's ones per node, every minute:
//          every page open at once, the most a window can ask for.
// AWAY=1   nobody at the computer (idle 1 h): the scheduler's away pace.
// SETTINGS='{"…":…}' patches settings.json. OUT=<file> writes the RESULT line as JSON. SEED=normal fills the ledgers.
// Everything is counted from here, so the same file measures any version of the app without changing it:
// SQLite statements and commits, store.json writes, outside HTTP, IPC handler calls.
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';

const home = process.env.RPC_LOAD_HOME!;
const count = Number(process.env.NODES ?? 2);
const minutes = Number(process.env.MINUTES ?? 5);
const proxy = process.env.PROXY ?? 'http://127.0.0.1:18899';
const pages = process.env.PAGES ?? '';
const away = process.env.AWAY === '1';
const background = path.resolve('src/main/services/background.ts');
const gateway = fs.existsSync(background);
/** Since the gateway the app knows the public server by name: it keeps that name and is led through the proxy here. */
const rpcUrl = process.env.RPC_URL ?? (gateway ? 'https://api.devnet.solana.com' : proxy);

// ─── Counters ───
const counted = {
  httpOut: 0,
  httpHosts: Object.create(null) as Record<string, number>,
  sqlStatements: 0,
  sqlCommits: 0,
  storeWrites: 0,
  ipcCalls: 0,
  ipcFailed: 0,
  ipcByChannel: Object.create(null) as Record<string, number>,
};
const outside = (host: string): void => {
  counted.httpOut += 1;
  counted.httpHosts[host] = (counted.httpHosts[host] ?? 0) + 1;
};

const direct = globalThis.fetch;
globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  if (gateway && url === rpcUrl) return direct(proxy, init);
  if (!url.startsWith(proxy)) outside(new URL(url).host);
  return direct(input, init);
}) as typeof fetch;
const httpsGet = https.get;
(https as { get: unknown }).get = (...args: Parameters<typeof https.get>) => {
  const a = args[0] as { host?: string; hostname?: string } | string | URL;
  outside(typeof a === 'string' ? new URL(a).host : a instanceof URL ? a.host : String(a.host ?? a.hostname));
  return httpsGet(...args);
};

/** better-sqlite3 as the app loads it: every statement run and every transaction that commits. */
function countSqlite(): void {
  const require = createRequire(path.resolve('package.json'));
  const Database = require('better-sqlite3') as { prototype: Record<string, (...a: unknown[]) => unknown> };
  const proto = Database.prototype;
  const prepare = proto.prepare;
  proto.prepare = function (this: unknown, ...a: unknown[]) {
    const st = prepare.apply(this, a) as Record<string, (...b: unknown[]) => unknown>;
    for (const m of ['run', 'get', 'all', 'iterate'] as const) {
      const f = st[m];
      if (typeof f === 'function') st[m] = (...b: unknown[]) => { counted.sqlStatements += 1; return f.apply(st, b); };
    }
    return st;
  };
  const exec = proto.exec;
  proto.exec = function (this: unknown, ...a: unknown[]) {
    counted.sqlStatements += 1;
    if (/\bCOMMIT\b/i.test(String(a[0]))) counted.sqlCommits += 1;
    return exec.apply(this, a);
  };
  const transaction = proto.transaction;
  proto.transaction = function (this: unknown, ...a: unknown[]) {
    const tx = transaction.apply(this, a) as ((...b: unknown[]) => unknown) & Record<string, unknown>;
    const wrapped = Object.assign((...b: unknown[]) => { const r = tx(...b); counted.sqlCommits += 1; return r; }, tx);
    return wrapped;
  };
}

/** store.json is replaced by a rename on every save. */
function countStoreWrites(): void {
  fs.watch(home, (event, file) => {
    if (file === 'store.json' && event === 'rename') counted.storeWrites += 1;
  });
}

/** The harness's own calls to the proxy, asked once more: an idle kept-alive socket (after seeding) can be reset. */
async function toProxy(route: string, init?: RequestInit): Promise<Response> {
  try {
    return await direct(`${proxy}${route}`, init);
  } catch (err) {
    console.warn(`proxy ${route} asked again: ${(err as Error).message}`);
    return direct(`${proxy}${route}`, { ...init, headers: { connection: 'close' } });
  }
}
const stats = async (): Promise<Record<string, unknown>> => (await toProxy('/stats')).json() as Promise<Record<string, unknown>>;

// ─── Every page open: the read handlers the window's pages call ───
// IPC key names (src/shared/types.ts), arguments as the pages send them. A handler a version does not have is skipped and named in the result.
type Handler = (event: unknown, ...args: unknown[]) => unknown;
const handlers = (globalThis as { __rpcLoadHandlers?: Map<string, Handler> }).__rpcLoadHandlers ?? new Map<string, Handler>();
(globalThis as { __rpcLoadHandlers?: Map<string, Handler> }).__rpcLoadHandlers = handlers;

const PAGE_READS: Array<[string, unknown[]]> = [
  // Not WALLET_GET: it reads only the local vault, and this profile has no key, so it would sign the profile out.
  ['SETTINGS_GET', []], ['SECURITY_STATUS', []], ['EVENTS_LIST', [200]],
  ['CHAIN_HEALTH', []], ['RPC_USAGE', []], ['RPC_OLD_NODES', []], ['PROGRAM_STATUS', []],
  ['NETWORK_STATUS', []], ['NETWORK_NODES', []], ['RELAY_STATUS', []], ['VERIFY_STATUS', []],
  ['NODES_LIST', []], ['NODES_DISCOVERED', []], ['NODES_OTHER_LOCAL', []], ['TEST_ESCROW_STATUS', []],
  ['EARNINGS_SUMMARY', [{ range: '7d' }, undefined]], ['EARNINGS_NODES', ['7d', undefined]], ['EARNINGS_PAYOUTS', ['7d']],
  ['EARNINGS_MONTHS', []], ['EARNINGS_PAYMENTS', [{ range: '7d', type: 'p2p', limit: 50 }]], ['EARNINGS_PAYMENTS', [{ range: '7d', type: 'subscription', limit: 50 }]], ['EARNINGS_FEES', [{ range: '7d' }, undefined]],
  ['EARNINGS_SUBSCRIPTIONS', [false]],
  ['USAGE_SUMMARY', [{ range: '7d' }, undefined]], ['USAGE_NODES', [{ range: '7d' }, undefined]],
  ['USAGE_SESSIONS', [{ range: '7d' }, 0, undefined]], ['USAGE_USERS', [{ range: '7d' }, 0, undefined]], ['USAGE_MONTHS', [{}]],
];
const NODE_READS: Array<[string, (id: string) => unknown[]]> = [
  ['NODES_STATUS', (id) => [id]], ['NODES_HISTORY', (id) => [id, '24h']], ['NODES_LEASES', (id) => [id]],
  ['NODES_SESSIONS', (id) => [id]], ['NODES_SSH_STATUS', (id) => [id]],
];

async function channelNames(): Promise<Record<string, string>> {
  const { IPC } = (await import('../../src/shared/types')) as { IPC: Record<string, string> };
  return IPC;
}

async function visitAllPages(nodeIds: string[], missing: Set<string>): Promise<void> {
  const IPC = await channelNames();
  const call = async (key: string, args: unknown[]): Promise<void> => {
    const channel = IPC[key];
    const h = channel === undefined ? undefined : handlers.get(channel);
    if (!h) {
      missing.add(key);
      return;
    }
    counted.ipcCalls += 1;
    counted.ipcByChannel[channel] = (counted.ipcByChannel[channel] ?? 0) + 1;
    try {
      await h({ sender: { id: 1 } }, ...args);
    } catch (err) {
      counted.ipcFailed += 1;
      console.error('ipc', channel, (err as Error).message.slice(0, 160));
    }
  };
  await Promise.all([
    ...PAGE_READS.map(([c, a]) => call(c, a)),
    ...nodeIds.flatMap((id) => NODE_READS.map(([c, a]) => call(c, a(id)))),
  ]);
}

async function main(): Promise<void> {
  fs.rmSync(home, { recursive: true, force: true });
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ rpcUrls: [rpcUrl], ...(JSON.parse(process.env.SETTINGS ?? '{}') as object) }));
  countSqlite();

  const { readAllNodeAccounts } = await import('../../src/main/services/chain-read');
  const { nodes: chain } = await readAllNodeAccounts();
  if (!chain.length) throw new Error('no node accounts on devnet');
  // One wallet owns every node of the profile, as on a real computer: the wallet-scoped pages then show them.
  const owner = chain[0].owner;
  const mine = chain.filter((c) => c.owner === owner);
  const source = mine.length >= Math.min(count, 2) ? mine : chain;
  // SEED=normal|large: the Earnings/Usage/payments ledgers of a busy operator (tools/report-simulation/seed.ts,
  // 180 days), under the ids of these real devnet nodes. Chain reads stay real; page reads meet real-sized ledgers.
  let ids: string[] = [];
  if (process.env.SEED) {
    const sim = (await import('../report-simulation/seed')) as { seed: (v: string) => Promise<{ nodes: Array<{ id: string }>; db: { prepare: (q: string) => { run: (...a: unknown[]) => { changes: number } } } }> };
    const seeded = await sim.seed(process.env.SEED);
    ids = seeded.nodes.map((n) => n.id);
    // Only the nodes of this profile are scanned for payments: the simulated ones have made-up addresses, and
    // scanning those would be chain work no real profile does.
    const keep = ids.slice(0, count);
    const dropped = seeded.db.prepare(`DELETE FROM earn_scan WHERE node_id NOT IN (${keep.map(() => '?').join(',') || "''"})`).run(...keep).changes;
    console.log(`ledgers seeded: ${process.env.SEED}, ${ids.length} nodes, payment scans kept for ${keep.length} (${dropped} dropped)`);
    // The seeding itself is not the app's work.
    counted.sqlStatements = 0;
    counted.sqlCommits = 0;
  }
  const nodes = Array.from({ length: count }, (_, i) => {
    const c = source[i % source.length];
    return {
      id: ids[i] ?? randomUUID(), name: `load-${i}`, moniker: `load-${i}`, target: 'local', status: 'online', createdAt: new Date().toISOString(),
      operatorAddress: c.owner, balanceDVPN: 0, port: 20_000 + i * 5, nodePda: c.address, chainNodeId: c.nodeIdHex, registeredOnChain: true,
      serviceType: 'wireguard', gigabytePriceDVPN: 1, hourlyPriceDVPN: 1, leaseHourlyPriceDVPN: 1, remoteUrl: '203.0.113.1',
    };
  });
  const wallet = { address: owner, balanceDVPN: 0, balanceSOL: 0 };
  const marks = Object.fromEntries(nodes.map((n) => [n.id, owner]));
  fs.writeFileSync(path.join(home, 'store.json'), JSON.stringify({ wallet, nodes, events: [], logs: {}, nodeBackups: {}, nodeWallets: marks, verifiedNodeWallets: marks }));
  countStoreWrites();
  await toProxy('/reset', { method: 'POST' });

  const nm = await import('../../src/main/services/node-manager');
  const w = await import('../../src/main/services/wallet');
  const opts = away ? { online: () => true, idleSec: () => 3_600 } : { online: () => true, idleSec: () => 0 };
  if (gateway) await ((await import(background)) as { startBackground: (o: typeof opts) => Promise<void> }).startBackground(opts);
  else {
    nm.startPoller();
    setInterval(() => void w.refreshWalletBalance(), 60_000); // what index.ts did before there was a scheduler
  }

  const missing = new Set<string>();
  if (pages === '1') {
    const { healthAll } = await import('../../src/main/services/solana-client');
    const { readSubscriptions } = await import('../../src/main/services/subscriptions');
    const visit = (): void => {
      void (healthAll as (maxAgeMs?: number) => Promise<unknown>)(50_000);
      void nm.networkNodes().catch((e: Error) => console.error('network', e.message));
      void readSubscriptions().catch((e: Error) => console.error('subs', e.message));
      for (const n of nodes) void nm.liveStatus(n.id).catch((e: Error) => console.error('status', e.message));
    };
    setTimeout(visit, 8_000);
    setInterval(visit, 60_000);
  } else if (pages === 'all') {
    const ipc = (await import('../../src/main/ipc')) as { registerIpcHandlers: () => void };
    ipc.registerIpcHandlers();
    console.log(`read handlers registered: ${handlers.size}`);
    const ids = nodes.map((n) => n.id);
    const visit = (): void => void visitAllPages(ids, missing).catch((e: Error) => console.error('pages', e.message));
    setTimeout(visit, 8_000);
    setInterval(visit, 60_000);
  }

  for (let m = 1; m <= minutes; m++) {
    await new Promise((r) => setTimeout(r, 60_000));
    const s = await stats();
    console.log(`min ${m}: calls ${s.calls} credits ${s.credits} refused ${s.refused} sql ${counted.sqlStatements} http ${counted.httpOut}`);
  }
  const s = await stats();
  const mins = Number(s.minutes);
  const result = {
    nodes: count, pages: pages || 'none', away, seed: process.env.SEED ?? 'none', minutes: mins,
    perMinute: +(Number(s.calls) / mins).toFixed(2), creditsPerMonth: Math.round((Number(s.credits) / mins) * 43_200),
    ...s,
    sqlStatementsPerMinute: +(counted.sqlStatements / mins).toFixed(1), sqlCommitsPerMinute: +(counted.sqlCommits / mins).toFixed(2),
    storeWritesPerMinute: +(counted.storeWrites / mins).toFixed(2), httpOutPerMinute: +(counted.httpOut / mins).toFixed(2),
    counted, missingHandlers: [...missing],
  };
  console.log('RESULT', JSON.stringify(result));
  if (process.env.OUT) fs.writeFileSync(process.env.OUT, JSON.stringify(result, null, 1));
  const store = JSON.parse(fs.readFileSync(path.join(home, 'store.json'), 'utf8')) as { nodes: Array<{ balanceSOL?: number; balanceDVPN: number; chainRevenueDVPN?: number }> };
  console.log('SAMPLE', JSON.stringify(store.nodes.slice(0, 2).map((n) => ({ sol: n.balanceSOL, dvpn: n.balanceDVPN, revenue: n.chainRevenueDVPN }))));
  process.exit(0);
}

// Awaited here: vite-node closes as soon as this file has finished loading.
await main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});

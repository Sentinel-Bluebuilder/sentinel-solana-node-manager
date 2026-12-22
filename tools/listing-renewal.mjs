// ─── Listing renewal, read from chain history (FINAL-TEST-PLAN phase 6) ───
// For each node: every list_node in its history, the gaps between them against the program's listing length,
// and whether the listing is fresh now. A node passes when no gap was longer than the listing length while it ran.
//   RPC=https://api.devnet.solana.com node tools/listing-renewal.mjs <node address> [...]
//   no address: the 5 nodes of the program that have run longest and are still listed.
// Reads only. RPC may carry a key: only its host is ever printed. Exit 1 when a listing lapsed while the node ran.
const rpcUrl = process.env.RPC || 'https://api.devnet.solana.com';
const PROGRAM = 'J52dyXW3a6mkatvrQct3fo6dA9vqUtcsdBt5gGqrTBXs';
const NODE_SIZE = 337;
const CONFIG_SIZE = 277;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DAEMON = new Set(['ListNode', 'RedeemChannelVouchers', 'RedeemLeaseVouchers', 'SweepNodeFees']);
const iso = (s) => new Date(s * 1000).toISOString().slice(0, 16).replace('T', ' ');

async function rpc(method, params) {
  let last = '';
  for (let i = 0; i < 8; i++) {
    const res = await fetch(rpcUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(30_000) })
      .catch((e) => ({ ok: false, status: String(e.name) }));
    if (res.ok) {
      const body = await res.json();
      if (!body.error) return body.result;
      last = `${body.error.code} ${body.error.message}`;
      if (body.error.code !== 429 && body.error.code !== -32429) throw new Error(`${method}: ${last}`);
    } else last = `HTTP ${res.status}`;
    await sleep(1000 * 2 ** Math.min(i, 4));
  }
  throw new Error(`${method} failed at ${new URL(rpcUrl).host}: ${last}`);
}

const i64 = (b, o) => Number(b.readBigInt64LE(o));
function node(b) {
  // discriminator 8, node id 32, owner 32, status 1, listedAt 8, ... rentPayer ends at 296, openedAt 8
  return { status: b[72], listedAt: i64(b, 73), openedAt: i64(b, 296) };
}

async function listingTtl() {
  const rows = await rpc('getProgramAccounts', [PROGRAM, { encoding: 'base64', filters: [{ dataSize: CONFIG_SIZE }] }]);
  if (rows.length !== 1) throw new Error(`expected one program settings account, found ${rows.length}`);
  // discriminator 8, authorities 64, mint 32, decimals 1, vault 32, treasury 32, fee 2, bonds 16, unbonding 4, grace 4+4
  return Buffer.from(rows[0].account.data[0], 'base64').readUInt32LE(8 + 64 + 32 + 1 + 32 + 32 + 2 + 16 + 4 + 4 + 4);
}

async function longestRunning(now, ttl) {
  const rows = await rpc('getProgramAccounts', [PROGRAM, { encoding: 'base64', filters: [{ dataSize: NODE_SIZE }] }]);
  return rows.map((r) => ({ address: r.pubkey, ...node(Buffer.from(r.account.data[0], 'base64')) }))
    .filter((n) => n.status === 1 && n.listedAt + ttl > now)
    .sort((a, b) => a.openedAt - b.openedAt).slice(0, 5).map((n) => n.address);
}

async function history(address) {
  const sigs = [];
  let before;
  for (;;) {
    const page = await rpc('getSignaturesForAddress', [address, { limit: 1000, ...(before ? { before } : {}) }]);
    sigs.push(...page);
    if (page.length < 1000) break;
    before = page.at(-1).signature;
  }
  const out = [];
  for (const s of sigs.filter((x) => !x.err).reverse()) {
    const tx = await rpc('getTransaction', [s.signature, { maxSupportedTransactionVersion: 1, encoding: 'json' }]);
    if (!tx) throw new Error(`transaction ${s.signature} not found`);
    const names = (tx.meta.logMessages ?? []).filter((l) => l.startsWith('Program log: Instruction: ')).map((l) => l.slice(26));
    out.push({ at: tx.blockTime, names });
    await sleep(250);
  }
  return out;
}

const now = Math.floor(Date.now() / 1000);
const ttl = await listingTtl();
const addresses = process.argv.slice(2).length ? process.argv.slice(2) : await longestRunning(now, ttl);
console.log(`listing length ${ttl / 3600} h, RPC ${new URL(rpcUrl).host}, ${addresses.length} node(s)`);
let bad = 0;
for (const address of addresses) {
  const info = await rpc('getAccountInfo', [address, { encoding: 'base64' }]);
  const n = info?.value ? node(Buffer.from(info.value.data[0], 'base64')) : null;
  const txs = await history(address);
  const lists = txs.filter((t) => t.names.includes('ListNode')).map((t) => t.at);
  // A node ran until the last transaction its daemon sent (list, redeem, fee sweep); after that it was stopped.
  // App-side moves (withdraw, update, removal) do not count: they happen with the daemon off too.
  const lastActivity = Math.max(...txs.filter((t) => t.names.some((x) => DAEMON.has(x))).map((t) => t.at));
  const ends = [...lists, now];
  const gaps = lists.map((t, i) => ({ from: t, g: Math.min(ends[i + 1], lastActivity) - t }));
  const lapses = gaps.filter((x) => x.g > ttl);
  const longest = Math.max(0, ...lists.slice(1).map((t, i) => t - lists[i]));
  const fresh = n && n.status === 1 && n.listedAt + ttl > now;
  console.log(`${address}: ${txs.length} txs, ${lists.length} list_node ${lists.length ? `${iso(lists[0])} .. ${iso(lists.at(-1))}` : ''}, `
    + `longest gap ${longest} s, last activity ${iso(lastActivity)}, now ${n ? (fresh ? 'listed' : 'lapsed') : 'gone'}`);
  console.log(`  gaps s: ${lists.slice(1).map((t, i) => t - lists[i]).join(' ')}`);
  for (const l of lapses) console.log(`  LAPSED: listed ${iso(l.from)}, the daemon was still active ${(l.g / 3600).toFixed(1)} h later without a new list_node`);
  if (lapses.length) bad++;
}
console.log(bad ? `LISTING RENEWAL BAD: ${bad} node(s)` : 'LISTING RENEWAL OK');
process.exit(bad ? 1 : 0);

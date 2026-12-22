#!/usr/bin/env node
/**
 * Checks the numbers of a RUNNING app against the chain, without any code of the app.
 *
 *   node scripts/verify-numbers.mjs [--socket PATH] [--rpc URL] [--json]
 *
 * The account layouts below come from the program's Rust sources (programs/dvpn/src/state), not from
 * src/main/services/chain-read.ts. Every amount is compared in whole base units. Read only: it signs nothing.
 * Exit code 1 when anything differs.
 */
import net from 'node:net';
import os from 'node:os';
import process from 'node:process';
import { createHash } from 'node:crypto';

const argv = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : fallback;
};
const SOCKET = opt('socket', process.platform === 'win32'
  ? `\\\\.\\pipe\\sentinel-node-manager-solana-${os.userInfo().username || 'default'}`
  : `${os.homedir()}/.sentinel-node-manager-solana/cli.sock`);
const RPC = opt('rpc', 'https://api.devnet.solana.com');
const PROGRAM = 'J52dyXW3a6mkatvrQct3fo6dA9vqUtcsdBt5gGqrTBXs';
const MINT = 'Hen2LVP6KooGaXEvdSyCHWghsEY4gLLn7wix8z6zHFSa';

// ─── Chain ───

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function rpc(method, params) {
  for (let wait = 1000; ; wait *= 2) {
    await sleep(250);
    const res = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    if (res.status === 429 && wait <= 32_000) {
      await sleep(wait);
      continue;
    }
    const body = await res.json();
    if (body.error) throw new Error(`${method}: ${JSON.stringify(body.error)}`);
    return body.result;
  }
}

const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function base58(bytes) {
  let n = BigInt(`0x${Buffer.from(bytes).toString('hex') || '0'}`);
  let out = '';
  for (; n > 0n; n /= 58n) out = ALPHABET[Number(n % 58n)] + out;
  for (const b of bytes) {
    if (b !== 0) break;
    out = `1${out}`;
  }
  return out;
}

const disc = (name) => createHash('sha256').update(`account:${name}`).digest().subarray(0, 8);

/** Reads fields in the order the Rust struct declares them. */
function fields(data, spec) {
  let at = 8;
  const out = {};
  for (const [name, type] of spec) {
    if (type === 'key') { out[name] = base58(data.subarray(at, at + 32)); at += 32; }
    else if (type === 'u8') { out[name] = data[at]; at += 1; }
    else if (type === 'u16') { out[name] = data.readUInt16LE(at); at += 2; }
    else if (type === 'u32') { out[name] = data.readUInt32LE(at); at += 4; }
    else if (type === 'u64') { out[name] = data.readBigUInt64LE(at); at += 8; }
    else if (type === 'i64') { out[name] = Number(data.readBigInt64LE(at)); at += 8; }
    else { out[name] = data.subarray(at, at + type); at += type; }
  }
  return out;
}

const NODE = [['id', 32], ['owner', 'key'], ['status', 'u8'], ['listedAt', 'i64'], ['perGb', 'u64'], ['perHour', 'u64'], ['leasePerHour', 'u64'],
  ['protocols', 'u32'], ['country', 2], ['uriLen', 'u8'], ['uri', 128], ['bond', 'u64'], ['revenue', 'u64'], ['fees', 'u64'], ['rentPayer', 'key'], ['openedAt', 'i64']];
// The lease of the program deployed on devnet has a voucher signer that its source no longer has.
const LEASE = [['id', 32], ['provider', 'key'], ['node', 'key'], ['owner', 'key'], ['operator', 'key'], ['mode', 'u8'], ['voucherSigner', 'key'], ['rate', 'u64'], ['streamBase', 'u64'], ['streamAt', 'i64'],
  ['escrow', 'u64'], ['redeemed', 'u64'], ['openedAt', 'i64'], ['closeAt', 'i64'], ['status', 'u8']];
const CONFIG = [['authority', 'key'], ['pending', 'key'], ['mint', 'key'], ['decimals', 'u8'], ['vault', 'key'], ['treasury', 'key'], ['feeBps', 'u16'],
  ['minNodeBond', 'u64'], ['minProviderBond', 'u64'], ['unbonding', 'u32'], ['channelGrace', 'u32'], ['leaseGrace', 'u32'], ['listingTtl', 'u32'], ['paused', 'u8']];

async function account(address) {
  const { value } = await rpc('getAccountInfo', [address, { encoding: 'base64', commitment: 'confirmed' }]);
  return value ? Buffer.from(value.data[0], 'base64') : null;
}

async function tokens(owner) {
  const { value } = await rpc('getTokenAccountsByOwner', [owner, { mint: MINT }, { encoding: 'jsonParsed', commitment: 'confirmed' }]);
  return value.reduce((sum, a) => sum + BigInt(a.account.data.parsed.info.tokenAmount.amount), 0n);
}
const lamports = async (owner) => BigInt((await rpc('getBalance', [owner, { commitment: 'confirmed' }])).value);

// ─── App ───

async function app() {
  const socket = net.createConnection(SOCKET);
  const pending = new Map();
  let buf = '';
  let id = 0;
  let welcome;
  socket.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      if (msg.type === 'welcome') welcome?.();
      else if (msg.type === 'result') {
        pending.get(msg.id)?.(msg);
        pending.delete(msg.id);
      }
    }
  });
  await new Promise((resolve, reject) => {
    socket.once('error', reject);
    welcome = resolve;
    socket.once('connect', () => socket.write(`${JSON.stringify({ type: 'hello', client: 'agent' })}\n`));
  });
  return {
    async call(line) {
      const msg = await new Promise((resolve) => {
        pending.set(++id, resolve);
        socket.write(`${JSON.stringify({ type: 'run', line, id })}\n`);
      });
      if (!msg.ok) throw new Error(`${line}: ${msg.error}`);
      return JSON.parse(msg.text);
    },
    close: () => socket.end(),
  };
}

// ─── Comparison ───

const rows = [];
/** A display amount as whole base units; NaN text when the app has no number. */
const base = (shown, decimals = 6) => (typeof shown === 'number' && Number.isFinite(shown) ? BigInt(Math.round(shown * 10 ** decimals)) : shown === undefined || shown === null ? 'not read' : String(shown));
/** A missing field on both sides is not agreement. */
const real = (v) => typeof v === 'bigint' || (typeof v === 'number' && Number.isFinite(v)) || (typeof v === 'string' && v !== '' && v !== 'not read');
const same = (what, shown, chain) => rows.push({ what, app: String(shown), chain: String(chain), ok: real(shown) && real(chain) && String(shown) === String(chain) });
/** Two figures of the app that must be one. */
const agree = same;

const client = await app();
try {
  const config = fields(await account((await client.call('program.status')).address ?? await configAddress()), CONFIG);
  const program = await client.call('program.status');
  same('program fee (bps)', program.feeBps ?? program.params?.feeBps, config.feeBps);
  same('node bond', program.minNodeBond ?? program.params?.minNodeBond, config.minNodeBond);

  const wallet = await client.call('wallet.refreshBalance');
  if (wallet.address) {
    same('wallet tDVPN', base(wallet.balanceDVPN), await tokens(wallet.address));
    same('wallet SOL', base(wallet.balanceSOL, 9), await lamports(wallet.address));
  }

  const nodes = await client.call('nodes.list');
  let unpaid = 0n;
  for (const listed of nodes) {
    if (!listed.nodePda) continue;
    const name = listed.moniker;
    const status = await client.call(`nodes.status ${listed.id}`);
    const node = (await client.call('nodes.list')).find((n) => n.id === listed.id) ?? listed;
    const data = await account(listed.nodePda);
    if (!data || !data.subarray(0, 8).equals(disc('Node'))) {
      same(`${name}: node account`, status.chainStatus, 'not-found');
      continue;
    }
    const chain = fields(data, NODE);
    unpaid += chain.revenue;
    same(`${name}: revenue`, base(status.revenueDVPN), chain.revenue);
    same(`${name}: protocol fees`, base(status.feesAccruedDVPN), chain.fees);
    same(`${name}: bond`, base(status.bondDVPN ?? node.bondDVPN), chain.bond);
    same(`${name}: price per GB`, base(node.gigabytePriceDVPN), chain.perGb);
    same(`${name}: price per hour`, base(node.hourlyPriceDVPN), chain.perHour);
    same(`${name}: lease price per hour`, base(node.leaseHourlyPriceDVPN ?? node.hourlyPriceDVPN), chain.leasePerHour);
    same(`${name}: node key tDVPN`, base(node.balanceDVPN), await tokens(chain.owner));
    same(`${name}: node key SOL`, base(node.balanceSOL, 9), await lamports(chain.owner));
    same(`${name}: listing ends (s)`, status.listingExpiresAt ? Math.round(Date.parse(status.listingExpiresAt) / 1000) : 'not read', chain.status === 0 && chain.listedAt === 0 ? 'not listed' : chain.listedAt + config.listingTtl);
  }

  for (const listed of nodes) {
    if (!listed.nodePda || listed.removalStage) continue;
    const s = await client.call(`nodes.status ${listed.id}`);
    if (!s.sessionsUnread && s.answers) {
      agree(`${listed.moniker}: open sessions = sessions listed`, s.sessions, s.activeSubscriptions.length);
      agree(`${listed.moniker}: bytes = sum of the sessions listed`, s.bytesIn + s.bytesOut, s.activeSubscriptions.reduce((n, x) => n + x.bytesIn + x.bytesOut, 0));
    }
    for (const l of await client.call(`nodes.leases ${listed.id}`)) {
      const data = await account(l.id);
      if (!data) continue; // closed between the two reads
      const lease = fields(data, LEASE);
      same(`${listed.moniker}: lease ${l.id.slice(0, 6)} deposit`, base(l.escrowDVPN), lease.escrow);
      same(`${listed.moniker}: lease ${l.id.slice(0, 6)} collected`, base(l.redeemedDVPN), lease.redeemed);
      same(`${listed.moniker}: lease ${l.id.slice(0, 6)} left`, base(l.price), lease.escrow - lease.redeemed);
    }
  }

  // ─── The app against itself ───
  // A status check in the middle of these reads changes the record, so a set is used only when nothing moved during it.
  let set;
  for (let tries = 0; tries < 10; tries++) {
    const before = await client.call('usage.summary --range all');
    const summary = await client.call('earnings.summary --range all');
    const months = await client.call('earnings.months');
    const perNode = await client.call('earnings.nodes --range all');
    const payouts = await client.call('earnings.payouts --range all');
    const usageNodes = await client.call('usage.nodes --range all');
    const usageMonths = await client.call('usage.months');
    const users = await client.call('usage.users --range all');
    const usage = await client.call('usage.summary --range all');
    const again = await client.call('earnings.summary --range all');
    if (before.updatedAt === usage.updatedAt && summary.earned === again.earned && summary.bytes === again.bytes) {
      set = { summary, months, perNode, payouts, usageNodes, usageMonths, users, usage };
      break;
    }
    await sleep(2000);
  }
  if (!set) throw new Error('The record changed during every read; run this again.');
  const { summary, months, perNode, payouts, usageNodes, usageMonths, users, usage } = set;
  const total = (list, key) => list.reduce((sum, r) => sum + (base(r[key]) === 'not read' ? 0n : base(r[key])), 0n);
  const bytes = (r) => r.rx + r.tx + (r.mixed ?? 0);
  const add = (list, pick) => list.reduce((sum, r) => sum + pick(r), 0);
  agree('earned: summary = sum of nodes', base(summary.earned), total(perNode, 'earned'));
  agree('earned: summary = sum of months', base(summary.earned), total(months, 'earned'));
  agree('earned = p2p + subscriptions + not sorted', base(summary.earned), base(summary.byType.p2p) + base(summary.byType.subscription) + base(summary.byType.unsorted));
  agree('earned = sum of chart bars', base(summary.earned), summary.bars.reduce((sum, b) => sum + b.values.reduce((s, v) => s + base(v), 0n), 0n));
  agree('earned = total on record', base(summary.earned), base(summary.lifetime));
  for (const type of ['p2p', 'subscription']) {
    const { total: n, rows } = await client.call(`earnings.payments --range all --type ${type}`);
    agree(`payments ${type}: all listed`, n, rows.length);
    agree(`payments ${type}: fee is 2% rounded down, on every one`, rows.filter((r) => base(r.fee) !== (base(r.paid) * BigInt(config.feeBps)) / 10_000n || base(r.net) !== base(r.paid) - base(r.fee)).length, 0);
    agree(`payments ${type}: sum = earned of that type`, total(rows, 'net'), base(summary.byType[type]));
  }
  agree('withdrawn: months = payouts', total(months, 'paid'), total(payouts, 'amount'));
  if (months.length) {
    const keys = (await client.call('nodes.list')).reduce((s, n) => s + (base(n.balanceDVPN) === 'not read' ? 0n : base(n.balanceDVPN)), 0n);
    agree('unpaid at month end = revenue on chain + node keys', base(months[0].closing), unpaid + keys);
  }
  agree('bytes: summary = sum of nodes', bytes(usage), add(usageNodes, bytes));
  agree('bytes: summary = sum of months', bytes(usage), add(usageMonths, bytes));
  agree('bytes: summary = sum of users', bytes(usage), add(users.rows, bytes) + bytes(users.unnamed));
  agree('bytes: summary = sum of chart bars', bytes(usage), add(usage.bars, (b) => add(b.values, (v) => v)));
  agree('bytes: usage = "data sold"', bytes(usage), summary.bytes);
  agree('connected seconds: summary = sum of nodes', usage.seconds, add(usageNodes, (r) => r.seconds));
  agree('connected seconds: summary = sum of users', usage.seconds, add(users.rows, (r) => r.seconds) + users.unnamed.seconds);
  agree('sessions: summary = sum of nodes', usage.sessions, add(usageNodes, (r) => r.sessions));
  agree('sessions: summary = sum of users', usage.sessions, add(users.rows, (r) => r.sessions) + users.unnamed.sessions);
} finally {
  client.close();
}

/** The settings account: the one account of the program with the Config discriminator. */
async function configAddress() {
  const found = await rpc('getProgramAccounts', [PROGRAM, { commitment: 'confirmed', encoding: 'base64', dataSlice: { offset: 0, length: 0 }, filters: [{ memcmp: { offset: 0, bytes: base58(disc('Config')) } }] }]);
  if (found.length !== 1) throw new Error(`expected one settings account, found ${found.length}`);
  return found[0].pubkey;
}

const wrong = rows.filter((r) => !r.ok);
if (argv.includes('--json')) console.log(JSON.stringify(rows, null, 2));
else for (const r of rows) console.log(`${r.ok ? 'ok   ' : 'WRONG'} ${r.what}: ${r.app}${r.ok ? '' : `   chain/expected: ${r.chain}`}`);
console.log(`${rows.length - wrong.length} of ${rows.length} agree`);
process.exitCode = wrong.length ? 1 : 0;

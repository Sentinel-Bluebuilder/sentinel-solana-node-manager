import { createHash } from 'node:crypto';
import { PublicKey, type AccountInfo, type ConfirmedSignatureInfo, type Connection, type VersionedTransactionResponse } from '@solana/web3.js';
import { readAccount } from './account-cache';
import { MINT, PROGRAM_ID } from './chain';
import { log } from './logger';
import { connection, otherConnections, withRetry, withRpcTimeout, RPC_QUERY_TIMEOUT_MS } from './solana-client';
import type { ChainNode, ChainUnbonding, ProgramParams } from './dvpnctl';
import type { ChainPayment, PaymentType } from '../../shared/payments';
import { noteChainClockOffset } from './clock-offset';

/**
 * Display reads of the dvpn program over plain RPC: no Docker, no SSH, no key (owner, 2026-12-12).
 * READ ONLY. Everything that signs, and every read a removal or deploy decides on, stays on dvpnctl.
 * The one exception is withdrawing a node's earnings (program-tx.ts), which must work with Docker off.
 * The layout is the DEPLOYED one. An account of another type, size or with values that cannot be
 * right throws `LayoutError`, so a program change shows as "could not be read", never as a wrong figure.
 */

export class LayoutError extends Error {}

const NODE_SIZE = 337;
const CONFIG_SIZE = 277;
const PROGRAM = new PublicKey(PROGRAM_ID);
const discriminator = (name: string): Buffer => createHash('sha256').update(`account:${name}`).digest().subarray(0, 8);
const NODE_DISC = discriminator('Node');
const CONFIG_DISC = discriminator('Config');

/** Cursor over account data; amounts fit a JS number (tDVPN supply is far below 2^53 base units). */
/** Reads fields in order, from `start` (8 = after the discriminator; 0 for a slice without it). */
function reader(data: Buffer, start = 8) {
  let at = start;
  const step = (n: number): number => (at += n) - n;
  return {
    bytes: (n: number) => { const o = step(n); return data.subarray(o, o + n); },
    key: () => { const o = step(32); return new PublicKey(data.subarray(o, o + 32)).toBase58(); },
    u8: () => data.readUInt8(step(1)),
    u16: () => data.readUInt16LE(step(2)),
    u32: () => data.readUInt32LE(step(4)),
    u64: () => Number(data.readBigUInt64LE(step(8))),
    i64: () => Number(data.readBigInt64LE(step(8))),
  };
}

function check(data: Buffer, disc: Buffer, size: number, what: string): void {
  if (data.length !== size || !data.subarray(0, 8).equals(disc)) {
    throw new LayoutError(`The ${what} on chain has a layout this version does not know. Update the app.`);
  }
}

export function decodeNodeAccount(address: string, data: Buffer): ChainNode {
  check(data, NODE_DISC, NODE_SIZE, 'node account');
  const r = reader(data);
  const nodeIdHex = r.bytes(32).toString('hex');
  const owner = r.key();
  const status = r.u8();
  const listedAt = r.i64();
  const prices = { perGb: r.u64(), perHour: r.u64(), leasePerHour: r.u64() };
  const protocols = r.u32();
  const country = r.bytes(2).toString('latin1').replace(/\0/g, '');
  const uriLen = r.u8();
  const uri = r.bytes(128).subarray(0, uriLen).toString('utf8');
  const bond = r.u64();
  const revenue = r.u64();
  const feesAccrued = r.u64();
  const rentPayer = r.key();
  const openedAt = r.i64();
  if (status > 1 || uriLen > 128 || openedAt < 1_600_000_000 || openedAt > 4_000_000_000) {
    throw new LayoutError('The node account on chain has values this version cannot read. Update the app.');
  }
  return { address, nodeIdHex, owner, status, listedAt, prices, protocols, country, uri, bond, revenue, feesAccrued, rentPayer, openedAt };
}

export function decodeConfigAccount(data: Buffer): ProgramParams {
  check(data, CONFIG_DISC, CONFIG_SIZE, 'program settings account');
  const r = reader(data);
  r.bytes(64); // authority, pending authority
  const mint = r.key();
  r.u8(); // decimals
  const vault = r.key();
  const treasury = r.key();
  const feeBps = r.u16();
  const minNodeBond = r.u64();
  r.u64(); // provider bond
  const unbondingSeconds = r.u32();
  const channelCloseGraceSeconds = r.u32();
  r.u32(); // lease close grace
  const nodeListingTtlSeconds = r.u32();
  const paused = r.u8();
  if (mint !== MINT || feeBps > 10_000) throw new LayoutError('The program settings on chain do not match this version. Update the app.');
  return { mint, vault, treasury, feeBps, minNodeBond, unbondingSeconds, channelCloseGraceSeconds, nodeListingTtlSeconds, paused };
}

// ─── Reads ───

async function rpc<T>(what: string, fn: (c: Awaited<ReturnType<typeof connection>>) => Promise<T>): Promise<T> {
  // Asked for inside the retry: the next attempt can land on another server.
  return withRetry(async () => {
    const conn = await connection();
    return withRpcTimeout(() => fn(conn), RPC_QUERY_TIMEOUT_MS, what);
  }, what);
}

const CLOCK_SYSVAR = 'SysvarC1ock11111111111111111111111111111111';

function clockOf(info: AccountInfo<Buffer> | null): number {
  if (!info || info.data.length !== 40) throw new LayoutError('The clock on chain could not be read.');
  return Number(info.data.readBigInt64LE(32)) * 1000;
}

/** The time (ms) the program itself goes by. This computer's clock may be hours off; the bond lock is not. */
export async function readChainTime(): Promise<number> {
  return clockOf((await readAccount(CLOCK_SYSVAR)).info);
}

let clockOffsetMs = 0;

/**
 * How far the chain's clock runs ahead of this computer's, in ms (negative: behind). A listing's end is a chain
 * time: compared with this computer's clock as it is, a clock 3 h fast read a healthy node as unlisted and down
 * (round 3). One read of the clock account, batched with the others; the last known offset when it fails.
 */
export async function chainClockOffset(opts: ReadAge = {}): Promise<number> {
  try {
    const read = await readAccount(CLOCK_SYSVAR, opts);
    clockOffsetMs = clockOf(read.info) - read.readAt;
    noteChainClockOffset(clockOffsetMs);
  } catch (err) {
    log.debug('chain clock not read; the last offset is kept', { offsetMs: clockOffsetMs, err: (err as Error).message });
  }
  return clockOffsetMs;
}

/** A chain time (unix seconds) on this computer's clock, as an ISO string. */
export const chainSecondsAsLocal = (seconds: number, offsetMs: number): string => new Date(seconds * 1000 - offsetMs).toISOString();

export interface NodeRead {
  /** Null when no account exists at the address. */
  node: ChainNode | null;
  slot: number;
  readAt: number;
}

/** How old an answer may be. Left out: read from the chain now. */
export interface ReadAge {
  maxAgeMs?: number;
}

function fromInfo(address: string, info: AccountInfo<Buffer> | null | undefined): ChainNode | null {
  if (!info) return null;
  if (!info.owner.equals(PROGRAM)) throw new LayoutError(`${address} is not a node account.`);
  return decodeNodeAccount(address, Buffer.from(info.data));
}

/** One node account. Reads asked for together share their RPC calls (account-cache.ts). */
export async function readNodeAccount(address: string, age: ReadAge = {}): Promise<NodeRead> {
  const { info, slot, readAt } = await readAccount(address, age);
  return { node: fromInfo(address, info), slot, readAt };
}

/** What the network snapshot shows of a node: bytes 40-111 of its account (owner .. country). */
export interface NetworkNodeAccount { address: string; owner: string; status: number; listedAt: number; protocols: number; country: string }
const NETWORK_SLICE = { offset: 40, length: 71 };

/**
 * Every node account of the program, only the part the network snapshot shows (data efficiency pass 3): 71 of 337
 * bytes, so a fleet of 1,100 nodes is about 220 KB a read instead of 600 KB. The server still checks the account type
 * (discriminator) and size before it slices; the values are checked here as in decodeNodeAccount. Display only.
 */
export async function readNetworkNodeAccounts(): Promise<{ nodes: NetworkNodeAccount[]; unreadable: number }> {
  const rows = await rpc('getProgramAccounts(nodes, sliced)', (c) => c.getProgramAccounts(PROGRAM, {
    commitment: 'confirmed',
    dataSlice: NETWORK_SLICE,
    filters: [{ dataSize: NODE_SIZE }, { memcmp: { offset: 0, bytes: NODE_DISC.toString('base64'), encoding: 'base64' } }],
  }));
  const nodes: NetworkNodeAccount[] = [];
  let unreadable = 0;
  for (const { pubkey, account } of rows) {
    const data = Buffer.from(account.data);
    if (data.length !== NETWORK_SLICE.length) {
      unreadable += 1;
      continue;
    }
    const r = reader(data, 0);
    const owner = r.key();
    const status = r.u8();
    const listedAt = r.i64();
    r.bytes(24); // prices
    const protocols = r.u32();
    const country = r.bytes(2).toString('latin1').replace(/\0/g, '');
    if (status > 1) throw new LayoutError('The node account on chain has values this version cannot read. Update the app.');
    nodes.push({ address: pubkey.toBase58(), owner, status, listedAt, protocols, country });
  }
  return { nodes, unreadable };
}

/** Every node account of the program. */
export async function readAllNodeAccounts(): Promise<{ nodes: ChainNode[]; unreadable: number }> {
  const rows = await rpc('getProgramAccounts(nodes)', (c) => c.getProgramAccounts(PROGRAM, { commitment: 'confirmed', filters: [{ memcmp: { offset: 0, bytes: NODE_DISC.toString('base64'), encoding: 'base64' } }] }));
  const nodes: ChainNode[] = [];
  for (const { pubkey, account } of rows) {
    try {
      nodes.push(decodeNodeAccount(pubkey.toBase58(), Buffer.from(account.data)));
    } catch (err) {
      if (!(err instanceof LayoutError)) throw err;
    }
  }
  if (rows.length > 0 && nodes.length === 0) throw new LayoutError('The node accounts on chain have a layout this version does not know. Update the app.');
  return { nodes, unreadable: rows.length - nodes.length };
}

const UNBONDING_SIZE = 153;
const UNBONDING_DISC = discriminator('NodeUnbonding');

export function decodeUnbondingAccount(address: string, data: Buffer): ChainUnbonding {
  check(data, UNBONDING_DISC, UNBONDING_SIZE, 'returning bond account');
  const r = reader(data);
  const nodeIdHex = r.bytes(32).toString('hex');
  const owner = r.key();
  const amount = r.u64();
  const closedAt = r.i64();
  if (closedAt < 1_600_000_000 || closedAt > 4_000_000_000) {
    throw new LayoutError('A returning bond on chain has values this version cannot read. Update the app.');
  }
  return { address, nodeIdHex, owner, amount, closedAt };
}

/** One bond waiting to be returned; undefined when there is none at the address (not closed yet, or withdrawn). */
export async function readUnbonding(address: string, age: ReadAge = {}): Promise<ChainUnbonding | undefined> {
  const { info } = await readAccount(address, age);
  return info ? decodeUnbondingAccount(address, info.data) : undefined;
}

/** Every bond waiting to be returned. One that cannot be read fails the call: it may be the user's. */
export async function readAllNodeUnbondings(): Promise<ChainUnbonding[]> {
  const rows = await rpc('getProgramAccounts(unbondings)', (c) => c.getProgramAccounts(PROGRAM, { commitment: 'confirmed', filters: [{ memcmp: { offset: 0, bytes: UNBONDING_DISC.toString('base64'), encoding: 'base64' } }] }));
  return rows.map(({ pubkey, account }) => decodeUnbondingAccount(pubkey.toBase58(), Buffer.from(account.data)));
}

const PARAMS_TTL_MS = 60 * 60_000;
export const CONFIG_ADDRESS = PublicKey.findProgramAddressSync([Buffer.from('config')], PROGRAM)[0].toBase58();

/** Program settings (bond, fee, listing length), read once an hour. */
export async function readProgramParams(): Promise<ProgramParams> {
  const { info } = await readAccount(CONFIG_ADDRESS, { maxAgeMs: PARAMS_TTL_MS });
  if (!info) throw new Error('The program settings account was not found on this network.');
  return decodeConfigAccount(Buffer.from(info.data));
}

// ─── Subscriptions: leases, plans, subscribers, providers ───
// A provider puts a node into its plans and pays for it through one lease per node. Sizes are the deployed
// ones (Desktop/sentinel-solana/docs/14-DEVNET-LAYOUT-COMPAT.md): a lease has a voucher signer the source lacks.

const LEASE_SIZE = 331;
const PLAN_SIZE = 155;
const SUBSCRIPTION_SIZE = 198;
const PROVIDER_SIZE = 313;
const GRANT_SIZE = 201;
const LEASE_DISC = discriminator('Lease');
const PLAN_DISC = discriminator('Plan');
const SUBSCRIPTION_DISC = discriminator('Subscription');
const PROVIDER_DISC = discriminator('Provider');
const GRANT_DISC = discriminator('Grant');

export interface LeaseAccount {
  address: string;
  provider: string;
  node: string;
  /** 0 = paid by vouchers, 1 = paid by time. */
  mode: number;
  /** Base units per hour; 0 for a lease paid by vouchers. */
  ratePerHour: number;
  escrow: number;
  redeemed: number;
  /** Whole seconds since 1970. */
  openedAt: number;
  closing: boolean;
  /** When the provider ended it, while it is closing. */
  closeStartedAt?: number;
}

export interface PlanAccount {
  address: string;
  provider: string;
  price: number;
  durationSeconds: number;
  dataCapGb: number;
  status: number;
}

export interface ProviderAccount {
  address: string;
  owner: string;
  uri: string;
}

const sane = (seconds: number): boolean => seconds > 1_600_000_000 && seconds < 4_000_000_000;

export function decodeLeaseAccount(address: string, data: Buffer): LeaseAccount {
  check(data, LEASE_DISC, LEASE_SIZE, 'lease');
  const r = reader(data);
  r.bytes(32); // lease id
  const provider = r.key();
  const node = r.key();
  r.bytes(64); // owner, opener
  const mode = r.u8();
  r.bytes(32); // voucher signer
  const ratePerHour = r.u64();
  r.u64(); // stream base
  r.i64(); // stream start
  const escrow = r.u64();
  const redeemed = r.u64();
  const openedAt = r.i64();
  const closeStart = r.i64();
  const status = r.u8();
  if (mode > 1 || status > 1 || redeemed > escrow || !sane(openedAt)) {
    throw new LayoutError('The lease on chain has values this version cannot read. Update the app.');
  }
  return { address, provider, node, mode, ratePerHour, escrow, redeemed, openedAt, closing: status === 1, ...(status === 1 && sane(closeStart) ? { closeStartedAt: closeStart } : {}) };
}

export function decodePlanAccount(address: string, data: Buffer): PlanAccount {
  check(data, PLAN_DISC, PLAN_SIZE, 'plan');
  const r = reader(data);
  r.bytes(32); // plan id
  const provider = r.key();
  const price = r.u64();
  const durationSeconds = r.u32();
  const dataCapGb = r.u32();
  r.u8(); // connections at once
  return { address, provider, price, durationSeconds, dataCapGb, status: r.u8() };
}

export function decodeSubscriptionAccount(data: Buffer): { plan: string; expiresAt: number } {
  check(data, SUBSCRIPTION_DISC, SUBSCRIPTION_SIZE, 'subscription');
  const r = reader(data);
  r.bytes(32); // owner
  const plan = r.key();
  r.bytes(64); // provider, rent
  r.u64(); // price
  const openedAt = r.i64();
  const expiresAt = r.i64();
  if (!sane(openedAt) || expiresAt < openedAt) throw new LayoutError('The subscription on chain has values this version cannot read. Update the app.');
  return { plan, expiresAt };
}

export function decodeProviderAccount(address: string, data: Buffer): ProviderAccount {
  check(data, PROVIDER_DISC, PROVIDER_SIZE, 'provider');
  const r = reader(data);
  r.bytes(32); // provider id
  const owner = r.key();
  r.u8(); // status
  const uriLen = r.u8();
  if (uriLen > 128) throw new LayoutError('The provider on chain has values this version cannot read. Update the app.');
  return { address, owner, uri: r.bytes(128).subarray(0, uriLen).toString('utf8') };
}

const keyAt = (offset: number, key: string) => ({ memcmp: { offset, bytes: new PublicKey(key).toBase58() } });

/** Every account of one type. One that cannot be read is left out, unless none can: then the layout changed. */
async function readAll<T>(what: string, disc: Buffer, size: number, decode: (address: string, data: Buffer) => T, more: Array<ReturnType<typeof keyAt>> = []): Promise<T[]> {
  const rows = await rpc(`getProgramAccounts(${what})`, (c) => c.getProgramAccounts(PROGRAM, {
    commitment: 'confirmed',
    filters: [{ dataSize: size }, { memcmp: { offset: 0, bytes: disc.toString('base64'), encoding: 'base64' } }, ...more],
  }));
  const out: T[] = [];
  for (const { pubkey, account } of rows) {
    try {
      out.push(decode(pubkey.toBase58(), Buffer.from(account.data)));
    } catch (err) {
      if (!(err instanceof LayoutError)) throw err;
    }
  }
  if (rows.length > 0 && out.length === 0) throw new LayoutError(`The ${what} on chain have a layout this version does not know. Update the app.`);
  return out;
}

/** One lease; undefined when its account is gone, which is some time after it was closed. */
export async function readLease(address: string, age: ReadAge = {}): Promise<LeaseAccount | undefined> {
  const { info } = await readAccount(address, age);
  return info ? decodeLeaseAccount(address, Buffer.from(info.data)) : undefined;
}

/** All leases of the program in one call; the caller keeps those of its nodes. */
export const readLeases = (): Promise<LeaseAccount[]> => readAll('leases', LEASE_DISC, LEASE_SIZE, decodeLeaseAccount);

export const readPlans = (provider: string): Promise<PlanAccount[]> => readAll('plans', PLAN_DISC, PLAN_SIZE, decodePlanAccount, [keyAt(40, provider)]);

/** Subscriptions of a provider's plans that have not expired, per plan. */
export async function readSubscribers(provider: string, now = Date.now()): Promise<Map<string, number>> {
  const rows = await readAll('subscriptions', SUBSCRIPTION_DISC, SUBSCRIPTION_SIZE, (_address, data) => decodeSubscriptionAccount(data), [keyAt(72, provider)]);
  const count = new Map<string, number>();
  for (const s of rows) if (s.expiresAt * 1000 > now) count.set(s.plan, (count.get(s.plan) ?? 0) + 1);
  return count;
}

/** A provider's address changes rarely. */
const PROVIDER_TTL_MS = 10 * 60_000;

export async function readProvider(address: string): Promise<ProviderAccount | null> {
  const { info } = await readAccount(address, { maxAgeMs: PROVIDER_TTL_MS });
  if (!info) return null;
  if (!info.owner.equals(PROGRAM)) throw new LayoutError(`${address} is not a provider account.`);
  return decodeProviderAccount(address, Buffer.from(info.data));
}

const PERM_UPDATE_PROVIDER = 1n << 8n;

/** Whether `granter` lets `grantee` speak for the provider `target` (its operator key), and that right has not expired. */
export async function hasGrant(granter: string, grantee: string, target: string, now = Date.now()): Promise<boolean> {
  // A grant without a target is for everything the owner has.
  const targets = [target, PublicKey.default.toBase58()];
  const grants = await readAll('grants', GRANT_DISC, GRANT_SIZE, (_address, data) => ({ target: new PublicKey(data.subarray(72, 104)).toBase58(), can: (data.readBigUInt64LE(104) & PERM_UPDATE_PROVIDER) !== 0n, until: Number(data.readBigInt64LE(112)) }), [keyAt(8, granter), keyAt(40, grantee)]);
  return grants.some((g) => g.can && targets.includes(g.target) && (g.until === 0 || g.until * 1000 > now));
}

// ─── Payments ───
// Every payment a node collects is an event in the logs of its transaction. The events say what the
// account does not: how much of the revenue came from users and how much from providers, and when.

const eventDisc = (name: string): string => createHash('sha256').update(`event:${name}`).digest().subarray(0, 8).toString('hex');
const CHANNEL_STREAM = eventDisc('ChannelStreamRedeemed');
const PAID_EVENTS = new Map<string, PaymentType>([
  [eventDisc('ChannelVoucherRedeemed'), 'p2p'],
  [CHANNEL_STREAM, 'p2p'],
  [eventDisc('LeaseVoucherRedeemed'), 'subscription'],
  [eventDisc('LeaseStreamRedeemed'), 'subscription'],
]);
const OPEN_EVENTS = new Map<string, PaymentType>([
  [eventDisc('ChannelOpened'), 'p2p'],
  [eventDisc('LeaseOpened'), 'subscription'],
]);
const PAID_EVENT_SIZE = 112;
const NODE_CLOSED_DISC = eventDisc('NodeClosed');
const NODE_CLOSED_SIZE = 168;
const NODE_OPENED_DISC = eventDisc('NodeOpened');

/** Only process data emitted directly by the dVPN program. */
function* programData(logs: readonly string[]): Iterable<Buffer> {
  const running: string[] = [];
  for (const line of logs) {
    const start = /^Program (\w+) invoke \[\d+\]$/.exec(line);
    if (start) running.push(start[1]);
    else if (/^Program \w+ (success$|failed)/.test(line)) running.pop();
    if (line.startsWith('Program data: ') && running.at(-1) === PROGRAM_ID) yield Buffer.from(line.slice(14), 'base64');
  }
}

/** Recover an archived node's exact account from a confirmed close transaction. */
export function closedNodeAddress(owner: string, logs: readonly string[]): string | undefined {
  if (logs.includes('Log truncated')) return undefined;
  const operator = new PublicKey(owner);
  const found = new Set<string>();
  for (const data of programData(logs)) {
    if (data.length !== NODE_CLOSED_SIZE || data.subarray(0, 8).toString('hex') !== NODE_CLOSED_DISC) continue;
    if (!operator.toBuffer().equals(data.subarray(72, 104))) continue;
    const [address] = PublicKey.findProgramAddressSync([Buffer.from('node'), operator.toBuffer(), data.subarray(40, 72)], PROGRAM);
    if (address.toBuffer().equals(data.subarray(8, 40))) found.add(address.toBase58());
  }
  return found.size === 1 ? found.values().next().value : undefined;
}

/** The authenticated lifecycle event establishes the start of a node account's returned history. */
export function hasNodeOpening(node: string, logs: readonly string[]): boolean {
  for (const data of programData(logs)) {
    if (data.length < 104 || data.subarray(0, 8).toString('hex') !== NODE_OPENED_DISC) continue;
    if (new PublicKey(data.subarray(8, 40)).toBase58() !== node) continue;
    const [address] = PublicKey.findProgramAddressSync([Buffer.from('node'), data.subarray(72, 104), data.subarray(40, 72)], PROGRAM);
    if (address.toBase58() === node) return true;
  }
  return false;
}

export interface OpenedPosition {
  position: string;
  type: PaymentType;
  /** The user who opened the channel, or the provider who opened the lease. */
  payer: string;
}

/** The payments to `node` (any node when undefined), and the channels and leases opened on it, in the logs of one transaction. */
export function decodePaymentLogs(node: string | undefined, signature: string, at: number, logs: readonly string[]): { payments: ChainPayment[]; opened: OpenedPosition[]; cut: boolean } {
  const payments: ChainPayment[] = [];
  const opened: OpenedPosition[] = [];
  let index = 0;
  for (const data of programData(logs)) {
    const key = (offset: number): string => new PublicKey(data.subarray(offset, offset + 32)).toBase58();
    const disc = data.subarray(0, 8).toString('hex');
    const type = PAID_EVENTS.get(disc);
    if (type) {
      if (data.length !== PAID_EVENT_SIZE) throw new LayoutError('A payment on chain has a layout this version does not know. Update the app.');
      const n = index++;
      if (node !== undefined && key(40) !== node) continue;
      const u64 = (offset: number): number => Number(data.readBigUInt64LE(offset));
      const [paid, fee, cumulative] = [u64(72), u64(80), u64(88)];
      if (fee > paid || ![paid, fee, cumulative].every(Number.isSafeInteger)) throw new LayoutError('A payment on chain has values this version cannot read. Update the app.');
      payments.push({ signature, index: n, type, position: key(8), node: key(40), at, paid, fee, net: paid - fee, cumulative, ...(disc === CHANNEL_STREAM ? { hourlyStream: true as const } : {}) });
      continue;
    }
    const openType = OPEN_EVENTS.get(disc);
    if (openType && data.length >= 136 && (node === undefined || key(104) === node)) opened.push({ position: key(8), type: openType, payer: key(72) });
  }
  return { payments, opened, cut: logs.includes('Log truncated') };
}

const SIGNATURES_PAGE = 1000;

/** Successful transactions of an account after `until` (a signature already read), oldest first. */
export async function readSignatures(address: string, until?: string): Promise<string[]> {
  return (await readSignatureHistory(address, until)).map(({ signature }) => signature);
}

export async function readSignatureHistory(address: string, until?: string, check?: () => Promise<void>): Promise<Array<{ signature: string; at?: number }>> {
  const out: Array<{ signature: string; at?: number }> = [];
  let before: string | undefined;
  for (;;) {
    await check?.();
    let page: ConfirmedSignatureInfo[];
    try {
      page = await rpc('getSignaturesForAddress', (c) => c.getSignaturesForAddress(new PublicKey(address), { limit: SIGNATURES_PAGE, before, until }, 'confirmed'));
    } catch (err) {
      // -32020: this server no longer knows the last transaction read, so all it still lists came after it.
      if (until === undefined || before !== undefined || (err as { code?: number }).code !== -32020) throw err;
      log.info('the last payment read is not known to this server; reading all it has', { address });
      until = undefined;
      continue;
    }
    for (const s of page) if (!s.err) out.push({ signature: s.signature, at: s.blockTime == null ? undefined : s.blockTime * 1000 });
    if (page.length < SIGNATURES_PAGE) return out.reverse();
    if (page[page.length - 1].signature === before) throw new Error('The RPC returned the same transaction page twice.');
    before = page[page.length - 1].signature;
  }
}

/** The log lines and time of one transaction; null when the RPC does not have it (any more, or yet). */
export async function readTransactionLogs(signature: string): Promise<{ logs: string[]; at: number } | null> {
  // No pause here: rpc-gateway.ts keeps every read inside what the server allows.
  // Version 1: the node image signs version-1 transactions, and the RPC refuses a reader that accepts only 0.
  let asked: Connection | undefined;
  const ask = (c: Connection): Promise<VersionedTransactionResponse | null> => c.getTransaction(signature, { commitment: 'confirmed', maxSupportedTransactionVersion: 1 });
  const recorded = (tx: VersionedTransactionResponse | null) => {
    const logs = tx?.meta?.logMessages;
    return tx?.meta && !tx.meta.err && tx.blockTime != null && logs?.length ? { logs, at: tx.blockTime * 1000 } : null;
  };
  let read = recorded(await rpc('getTransaction', (c) => ask((asked = c))));
  // Another server may have the transaction logs when the first server only has the transaction.
  if (!read && asked) {
    for (const other of await otherConnections(asked)) {
      const tx = await withRpcTimeout(() => ask(other), RPC_QUERY_TIMEOUT_MS, 'getTransaction').catch((err: unknown) => {
        log.debug('another server could not be asked for a transaction', { signature, err: (err as Error).message });
        return null;
      });
      read = recorded(tx);
      if (read) break;
    }
  }
  return read;
}

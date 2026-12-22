import type Database from 'better-sqlite3';
import { log } from './logger';
import { readStore } from './store';
import { readLease, readLeases, readNodeAccount, readPlans, readProgramParams, readProvider, readSubscribers, type LeaseAccount } from './chain-read';
import { cell, earningsDb, withEarningsScope } from './earnings';
import { walletView } from './wallet-db';
import { ownNodes } from './wallet-scope';
import { savePayer } from './payments';
import { everyMs } from './scheduler';
import { askPlanNodes } from './provider-api';
import { afterFee, filterProviders, fundedUntil, leaseRate, subscriptionsForNode, type LeaseRow, type LeaseState, type PlanRow, type ProviderRow, type SubscriptionsView } from '../../shared/payments';
import type { DeployedNode } from '../../shared/types';
import { lastChainClockOffset } from './clock-offset';

/**
 * Subscription income: which plans have which of this app's nodes, and what their providers pay for them.
 *
 * A provider pays a node by the hour through ONE lease, however many of its plans have the node and however
 * many people subscribe. So income belongs to the lease, and plans are only listed beside it.
 *
 *   sub_leases      every lease seen on a node of this app; kept after it ends
 *   sub_plans       plans of the providers that lease a node
 *   sub_plan_nodes  plan → node address, as the provider last confirmed it
 *   sub_providers   when a provider was asked and when it last answered
 *
 * Display only: nothing here signs or decides a transaction.
 */

const BASE = 1_000_000;
const display = (base: number): number => base / BASE;
const HOURS_30_DAYS = 720;
/** "Refresh" scans again only when the last scan is older than this: one scan costs as much as 10 other calls. */
const SCAN_GAP_MS = 30_000;
const RETRY_MAX_MS = 10 * 60_000;
/** A provider that is down takes seconds to give up on. The window gets what is on record instead of waiting for it. */
const PATIENCE_MS = 2500;

const made = new WeakSet<Database.Database>();

function db(): Database.Database | null {
  const handle = earningsDb();
  if (!handle || made.has(handle)) return handle;
  handle.exec(`
    CREATE TABLE IF NOT EXISTS sub_leases (
      address TEXT PRIMARY KEY, node_id TEXT NOT NULL, provider TEXT NOT NULL, opened INTEGER NOT NULL,
      stored_rate INTEGER NOT NULL, first_price INTEGER NOT NULL, escrow INTEGER NOT NULL, redeemed INTEGER NOT NULL,
      closing INTEGER NOT NULL, ended_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS sub_plans (
      address TEXT PRIMARY KEY, provider TEXT NOT NULL, price INTEGER NOT NULL, duration INTEGER NOT NULL, cap_gb INTEGER NOT NULL,
      open INTEGER NOT NULL, subscribers INTEGER
    );
    CREATE TABLE IF NOT EXISTS sub_plan_nodes (plan TEXT NOT NULL, node TEXT NOT NULL, confirmed_at INTEGER NOT NULL, PRIMARY KEY (plan, node));
    CREATE TABLE IF NOT EXISTS sub_providers (address TEXT PRIMARY KEY, asked_at INTEGER NOT NULL, answered_at INTEGER);
  `);
  if (!handle.prepare("SELECT 1 FROM pragma_table_info('sub_leases') WHERE name='first_price_at'").get()) {
    handle.exec('ALTER TABLE sub_leases ADD COLUMN first_price_at INTEGER');
  }
  made.add(handle);
  return handle;
}

/** For the page: without the leases of other wallets' nodes. */
function viewDb(): Database.Database | null {
  const handle = db();
  return handle && walletView(handle);
}

const metaSet = (handle: Database.Database, key: string, value: number): void => {
  handle.prepare('INSERT OR REPLACE INTO earn_meta (key, value) VALUES (?, ?)').run(key, String(value));
};
const metaGet = (handle: Database.Database, key: string): number | undefined => {
  const v = (handle.prepare('SELECT value v FROM earn_meta WHERE key = ?').get(key) as { v: string } | undefined)?.v;
  return v === undefined ? undefined : Number(v);
};

// ─── Reading ───

let reading: Promise<void> | undefined;
let readAt = 0;
let scannedAt = 0;
let failed = false;
let failures = 0;
let retryAt = 0;

/** The node names a lease that is not on record: look for new ones at the next reading. */
export function noticeLeases(positions: readonly unknown[]): void {
  const handle = db();
  if (!handle || scannedAt === 0) return;
  const known = handle.prepare('SELECT 1 FROM sub_leases WHERE address = ?');
  for (const p of positions) {
    const raw = (p ?? {}) as Record<string, unknown>;
    const address = raw.address ?? raw.Address;
    if (String(raw.kind ?? raw.Kind ?? '').toLowerCase() !== 'lease' || typeof address !== 'string' || known.get(address)) continue;
    scannedAt = 0;
    readAt = 0;
    return;
  }
}

/**
 * Bring the leases on record up to date, in one call. Looking for new ones, with the plans and subscribers of
 * their providers, takes program scans and is done less often. Shared by callers; a failure waits longer each time.
 */
export function refreshSubscriptions(force = false): Promise<void> {
  if (reading) return reading;
  const now = Date.now();
  if (!force && (now < retryAt || (!failed && now - readAt < everyMs('leases')))) return Promise.resolve();
  const scan = now - scannedAt > (force ? SCAN_GAP_MS : everyMs('scan'));
  reading = (scan ? refresh() : refreshKnown())
    .then(() => {
      readAt = Date.now();
      if (scan) scannedAt = readAt;
      failed = false;
      failures = 0;
      retryAt = 0;
    })
    .catch((err: unknown) => {
      failed = true;
      failures += 1;
      retryAt = Date.now() + Math.min(RETRY_MAX_MS, everyMs('leases') * 2 ** (failures - 1));
      log.warn('subscriptions not read; the last known ones are shown', { err: (err as Error).message });
    })
    .finally(() => {
      reading = undefined;
    });
  return reading;
}

async function refresh(): Promise<void> {
  const handle = db();
  if (!handle) return;
  const nodes = (await readStore()).nodes.filter((n) => n.nodePda);
  const byAddress = new Map(nodes.map((n) => [n.nodePda!, n]));
  const [all, params] = await Promise.all([nodes.length ? readLeases() : [], readProgramParams()]);
  const mine = all.filter((l) => byAddress.has(l.node));
  const known = new Set((handle.prepare('SELECT address a FROM sub_leases WHERE first_price>0 OR stored_rate>0 OR first_price_at IS NOT NULL').all() as Array<{ a: string }>).map((r) => r.a));
  // A lease paid by vouchers keeps the node's price from when it opened and does not store it: noted the first time it is seen.
  const prices = new Map<string, number>();
  const unpriced = [...new Set(mine.filter((l) => !known.has(l.address)).map((l) => l.node))];
  await Promise.all(unpriced.map(async (address) => {
    const { node } = await readNodeAccount(address);
    if (node) prices.set(address, node.prices.leasePerHour);
  }));
  // Before the leases: income shown without it would be the amount before the fee.
  metaSet(handle, 'sub_fee_bps', params.feeBps);
  saveLeases(handle, mine, byAddress, prices);
  await Promise.all([...new Set(mine.map((l) => l.provider))].map((p) => refreshProvider(handle, p)));
  metaSet(handle, 'sub_read_at', Date.now());
}

/** The leases on record that have not ended: what they hold and paid out now. One that is gone has ended. */
async function refreshKnown(): Promise<void> {
  const handle = db();
  if (!handle) return;
  const byAddress = new Map((await readStore()).nodes.filter((n) => n.nodePda).map((n) => [n.nodePda!, n]));
  const open = handle.prepare('SELECT address a FROM sub_leases WHERE ended_at IS NULL').all() as Array<{ a: string }>;
  const leases = await Promise.all(open.map(({ a }) => readLease(a)));
  saveLeases(handle, leases.filter((l): l is LeaseAccount => l !== undefined && byAddress.has(l.node)), byAddress, new Map());
  metaSet(handle, 'sub_read_at', Date.now());
}

function saveLeases(handle: Database.Database, leases: readonly LeaseAccount[], byAddress: ReadonlyMap<string, DeployedNode>, prices: ReadonlyMap<string, number>): void {
  handle.transaction(() => {
    const save = handle.prepare(
      `INSERT INTO sub_leases (address, node_id, provider, opened, stored_rate, first_price, escrow, redeemed, closing, first_price_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(address) DO UPDATE SET stored_rate = excluded.stored_rate, escrow = excluded.escrow,
         first_price = CASE WHEN first_price=0 AND first_price_at IS NULL THEN excluded.first_price ELSE first_price END,
         first_price_at = CASE WHEN first_price=0 AND first_price_at IS NULL THEN excluded.first_price_at ELSE first_price_at END,
         redeemed = excluded.redeemed, closing = excluded.closing, ended_at = NULL`,
    );
    for (const l of leases) {
      save.run(l.address, byAddress.get(l.node)!.id, l.provider, l.openedAt, l.ratePerHour, prices.get(l.node) ?? 0, l.escrow, l.redeemed, l.closing ? 1 : 0, prices.has(l.node) ? Date.now() : null);
      savePayer(handle, { position: l.address, type: 'subscription', payer: l.provider });
    }
    const open = new Set(leases.map((l) => l.address));
    const before = handle.prepare('SELECT address a FROM sub_leases WHERE ended_at IS NULL').all() as Array<{ a: string }>;
    for (const { a } of before) if (!open.has(a)) handle.prepare('UPDATE sub_leases SET ended_at = ? WHERE address = ?').run(Date.now(), a);
  })();
}

async function refreshProvider(handle: Database.Database, address: string): Promise<void> {
  const [plans, subscribers] = await Promise.all([readPlans(address), readSubscribers(address)]);
  handle.transaction(() => {
    // A plan that was closed on chain is gone from this list; its row stays, marked closed and without subscribers.
    handle.prepare('UPDATE sub_plans SET open = 0, subscribers = 0 WHERE provider = ?').run(address);
    const save = handle.prepare('INSERT OR REPLACE INTO sub_plans (address, provider, price, duration, cap_gb, open, subscribers) VALUES (?, ?, ?, ?, ?, ?, ?)');
    for (const p of plans) save.run(p.address, address, p.price, p.durationSeconds, p.dataCapGb, p.status === 1 ? 1 : 0, subscribers.get(p.address) ?? 0);
  })();
  const now = Date.now();
  const asked = handle.prepare('INSERT INTO sub_providers (address, asked_at, answered_at) VALUES (?, ?, ?) ON CONFLICT(address) DO UPDATE SET asked_at = excluded.asked_at, answered_at = COALESCE(excluded.answered_at, answered_at)');
  try {
    const account = await readProvider(address);
    if (!account) throw new Error('The provider account is closed.');
    const links = await askPlanNodes(account, plans.map((p) => p.address));
    handle.transaction(() => {
      handle.prepare('DELETE FROM sub_plan_nodes WHERE plan IN (SELECT address FROM sub_plans WHERE provider = ?)').run(address);
      const save = handle.prepare('INSERT OR REPLACE INTO sub_plan_nodes (plan, node, confirmed_at) VALUES (?, ?, ?)');
      for (const [plan, nodes] of links) for (const node of nodes) save.run(plan, node, now);
      asked.run(address, now, now);
    })();
  } catch (err) {
    asked.run(address, now, null);
    log.info('provider did not confirm its plans', { provider: address, err: (err as Error).message });
  }
}

// ─── The view ───

interface LeaseDbRow {
  address: string;
  nodeId: string;
  provider: string;
  opened: number;
  stored: number;
  firstPriceAt: number | null;
  price: number;
  escrow: number;
  redeemed: number;
  closing: number;
  endedAt: number | null;
  moniker: string | null;
  country: string | null;
  earned: number;
  lastAt: number | null;
}

/** Built from what is on record, so it is the same with the chain or a provider out of reach. */
export function subscriptionsView(nodes: readonly DeployedNode[], now = Date.now()): SubscriptionsView {
  const empty: SubscriptionsView = { providers: [], unleased: [], next30Days: 0, funded: 0, paying: 0, stale: failed, reading: reading !== undefined };
  const handle = viewDb();
  if (!handle) return empty;
  const feeBps = metaGet(handle, 'sub_fee_bps');
  const managed = new Map(nodes.map((n) => [n.id, n]));
  const idOf = new Map(nodes.filter((n) => n.nodePda).map((n) => [n.nodePda!, n.id]));
  const leases = handle
    .prepare(
      `SELECT l.address, l.node_id nodeId, l.provider, l.opened, l.stored_rate stored, l.first_price price, l.first_price_at firstPriceAt, l.escrow, l.redeemed, l.closing, l.ended_at endedAt, n.moniker, n.country,
         COALESCE((SELECT SUM(net) FROM earn_payments p WHERE p.position = l.address), 0) earned,
         (SELECT MAX(ts) FROM earn_payments p WHERE p.position = l.address) lastAt
       FROM sub_leases l LEFT JOIN earn_nodes n ON n.node_id = l.node_id ORDER BY l.opened DESC`,
    )
    .all() as LeaseDbRow[];

  const toRow = (l: LeaseDbRow): LeaseRow => {
    const node = managed.get(l.nodeId);
    const { rate, measured } = leaseRate({ stored: l.stored, nodePrice: l.price, redeemed: l.redeemed, redeemedAt: l.lastAt ? l.lastAt / 1000 : undefined, openedAt: l.opened });
    // The lease's funds run out at a chain time; this computer's clock may be hours off it (round 3, S1).
    const chainUntil = fundedUntil(l.opened, l.escrow, rate);
    const until = chainUntil === undefined ? undefined : chainUntil - lastChainClockOffset();
    const state: LeaseState =
      l.endedAt !== null || !node ? 'ended'
      : l.closing ? 'closing'
      : node.removalStage ? 'node-removing'
      : node.status === 'offline' ? 'node-stopped'
      : node.status === 'error' ? 'node-down'
      : until !== undefined && until <= now ? 'unfunded'
      : 'paying';
    const perHour = state === 'paying' ? afterFee(rate, feeBps ?? 0) : 0;
    return {
      address: l.address,
      nodeId: l.nodeId,
      moniker: node?.moniker || node?.name || l.moniker || l.nodeId.slice(0, 8),
      country: node?.country || l.country || undefined,
      provider: l.provider,
      state,
      perHour: display(rate),
      measured,
      rateSource: l.stored > 0 ? 'contract' : measured ? 'receipts' : l.price > 0 || l.firstPriceAt !== null ? 'observed-price' : 'unknown',
      rateObservedAt: l.stored > 0 ? l.opened * 1000 : measured ? l.lastAt ?? undefined : l.firstPriceAt ?? undefined,
      openedAt: l.opened * 1000,
      earned: display(l.earned),
      perDay: display(perHour * 24),
      next30Days: display(perHour * HOURS_30_DAYS),
      // A lease that closes gives what is left back to the provider: no more income comes out of it.
      funded: state === 'ended' || state === 'closing' ? 0 : display(afterFee(Math.max(0, l.escrow - l.redeemed), feeBps ?? 0)),
      fundedUntil: state === 'ended' || state === 'closing' ? undefined : until,
    };
  };

  const asked = new Map(
    (handle.prepare('SELECT address, asked_at asked, answered_at answered FROM sub_providers').all() as Array<{ address: string; asked: number; answered: number | null }>).map((r) => [r.address, r]),
  );
  const links = new Map<string, { nodeIds: string[]; at: number }>();
  for (const r of handle.prepare('SELECT plan, node, confirmed_at at FROM sub_plan_nodes').all() as Array<{ plan: string; node: string; at: number }>) {
    const id = idOf.get(r.node);
    if (!id) continue;
    const link = links.get(r.plan) ?? { nodeIds: [], at: r.at };
    link.nodeIds.push(id);
    links.set(r.plan, link);
  }
  const plans = handle.prepare('SELECT address, provider, price, duration, cap_gb cap, open, subscribers FROM sub_plans').all() as Array<{ address: string; provider: string; price: number; duration: number; cap: number; open: number; subscribers: number | null }>;

  const providers = new Map<string, ProviderRow>();
  for (const l of leases) {
    const row = toRow(l);
    // An ended lease that never paid says nothing about income.
    if (row.state === 'ended' && !(row.earned > 0)) continue;
    let p = providers.get(l.provider);
    if (!p) {
      const a = asked.get(l.provider);
      providers.set(l.provider, (p = { address: l.provider, answered: a ? a.answered === a.asked : undefined, plans: [], leases: [], next30Days: 0 }));
    }
    p.leases.push(row);
    p.next30Days += row.next30Days;
  }
  for (const plan of plans) {
    const p = providers.get(plan.provider);
    const link = links.get(plan.address);
    if (!p || !link) continue;
    const row: PlanRow = {
      address: plan.address,
      provider: plan.provider,
      price: display(plan.price),
      durationSeconds: plan.duration,
      dataCapGb: plan.cap,
      open: Boolean(plan.open),
      subscribers: plan.subscribers ?? undefined,
      nodeIds: link.nodeIds,
      confirmedAt: link.at,
      current: Boolean(p.answered),
    };
    p.plans.push(row);
  }
  const list = [...providers.values()].sort((a, b) => b.next30Days - a.next30Days || a.address.localeCompare(b.address));
  for (const p of list) p.plans.sort((a, b) => (b.subscribers ?? 0) - (a.subscribers ?? 0) || a.address.localeCompare(b.address));
  const rows = list.flatMap((p) => p.leases);
  const leased = new Set(rows.filter((l) => l.state !== 'ended').map((l) => l.nodeId));
  return {
    providers: list,
    unleased: nodes
      .filter((n) => n.nodePda && n.registeredOnChain && !n.removalStage && !leased.has(n.id))
      .map((n) => ({ nodeId: n.id, moniker: n.moniker || n.name, country: n.country, address: n.nodePda!, perHour: n.leaseHourlyPriceDVPN ?? n.hourlyPriceDVPN })),
    next30Days: rows.reduce((sum, l) => sum + l.next30Days, 0),
    funded: rows.reduce((sum, l) => sum + l.funded, 0),
    feeBps,
    paying: rows.filter((l) => l.state === 'paying').length,
    readAt: metaGet(handle, 'sub_read_at'),
    stale: failed,
    reading: reading !== undefined,
  };
}

/** `patient` waits until the chain and the providers were read; otherwise the answer says it is still `reading`. */
export async function readSubscriptions(force = false, patient = true): Promise<SubscriptionsView> {
  return withEarningsScope(async () => {
    const read = refreshSubscriptions(force);
    await (patient ? read : Promise.race([read, new Promise((r) => setTimeout(r, PATIENCE_MS))]));
    return subscriptionsView(await ownNodes());
  });
}

/** One row per lease, with the plans that have its node. */
export async function leasesCsv(nodeId?: string, search?: string): Promise<string> {
  const view = await readSubscriptions();
  return subscriptionRowsCsv(view, nodeId, search);
}

export function subscriptionRowsCsv(view: SubscriptionsView, nodeId?: string, search = ''): string {
  const lines = [['provider', 'node', 'lease', 'state', 'per_hour_tdvpn', 'earned_tdvpn', 'expected_per_day_tdvpn', 'expected_30_days_tdvpn',
    'funded_tdvpn', 'funded_until', 'plans', 'node_id', 'fee_basis', 'fee_bps', 'lease_observed_at_utc', 'rate_source', 'rate_observed_at_utc'].join(',')];
  const scoped = nodeId ? subscriptionsForNode(view, nodeId) : view;
  for (const p of filterProviders(scoped.providers, search)) {
    for (const l of p.leases) {
      const plans = p.plans.filter((x) => x.nodeIds.includes(l.nodeId)).map((x) => x.address).join(' ');
      lines.push([p.address, cell(l.moniker), l.address, l.state, l.perHour.toFixed(6), l.earned.toFixed(6),
        l.perDay.toFixed(6), l.next30Days.toFixed(6), l.funded.toFixed(6), l.fundedUntil ? new Date(l.fundedUntil).toISOString() : '',
        plans, cell(l.nodeId), view.feeBps === undefined ? 'before_fees' : 'estimated_after_fee', view.feeBps ?? '',
        view.readAt ? new Date(view.readAt).toISOString() : '', l.rateSource ?? 'unknown',
        l.rateObservedAt ? new Date(l.rateObservedAt).toISOString() : ''].join(','));
    }
  }
  return `${lines.join('\n')}\n`;
}

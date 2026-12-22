// ─── Payments of a node, by how they were made ───
// A node is paid in two ways: by users directly, from a payment channel (P2P), and by the provider of a
// subscription plan, from a lease. The node's revenue on chain is one number; only the payment
// transactions say which is which. All amounts here are base units.

export type PaymentType = 'p2p' | 'subscription';
export const PAYMENT_TYPES: readonly PaymentType[] = ['p2p', 'subscription'];

/** One payment collected on chain: one event of a redeem (or stream close) transaction. */
export interface ChainPayment {
  /** A stream redemption is always billed by time. A voucher can use either basis. */
  hourlyStream?: true;
  signature: string;
  /** Position of the event in its transaction: one transaction can collect many payments. */
  index: number;
  type: PaymentType;
  /** The channel or lease the payment came from. */
  position: string;
  /** Account of the node that was paid. */
  node: string;
  /** Time of the block (epoch ms). */
  at: number;
  /** What the payer paid, the protocol's fee, and what the node received (paid − fee). */
  paid: number;
  fee: number;
  net: number;
  /** Everything collected from this channel or lease so far, this payment included. */
  cumulative: number;
}

// ─── Which ledger entry a payment belongs to ───
// The ledger files what the node earned under the quarter hour it was READ in. To split those amounts by
// type, each payment is matched to the entry that holds it. The entries stay the authority: the two types
// never add up to more than the entry, and what no known payment explains is left over ("not sorted yet").

export interface EarnedSlot {
  slot: number;
  earned: number;
}

export interface SortedSlot {
  slot: number;
  p2p: number;
  subscription: number;
}

/**
 * Split the ledger entries of one node by payment type. `slots` and `payments` may be in any order.
 * A payment goes to the first entry read at or after it. Payments older than the first entry are taken
 * newest first: the first reading holds what had not been withdrawn yet, which is the latest of them.
 */
export function sortSlots<P extends Pick<ChainPayment, 'at' | 'net' | 'type'>>(slots: readonly EarnedSlot[], payments: readonly P[], slotMs: number, onAllocated?: (slot: number, payment: P, amount: number) => void): SortedSlot[] {
  const list = slots.filter((s) => s.earned > 0).sort((a, b) => a.slot - b.slot).map((s) => ({ slot: s.slot, left: s.earned, p2p: 0, subscription: 0 }));
  if (!list.length) return [];
  const put = (i: number, p: P, most: number): number => {
    const take = Math.min(list[i].left, most);
    list[i].left -= take;
    list[i][p.type] += take;
    if (take > 0) onAllocated?.(list[i].slot, p, take);
    return most - take;
  };
  const firstEnd = list[0].slot + slotMs;
  const early = payments.filter((p) => p.at < firstEnd).sort((a, b) => b.at - a.at);
  for (const p of early) {
    const rest = put(0, p, p.net);
    // Collected in the last minutes of the first quarter hour, read in the next one.
    if (rest > 0 && list.length > 1 && p.at >= list[0].slot) put(1, p, rest);
  }
  let i = 0;
  for (const p of payments.filter((p) => p.at >= firstEnd).sort((a, b) => a.at - b.at)) {
    while (i < list.length && (list[i].slot + slotMs <= p.at || list[i].left === 0)) i++;
    if (i >= list.length) break;
    let rest = p.net;
    for (let k = i; rest > 0 && k < list.length && k < i + 2; k++) rest = put(k, p, rest);
  }
  return list.filter((s) => s.p2p > 0 || s.subscription > 0).map(({ slot, p2p, subscription }) => ({ slot, p2p, subscription }));
}

// ─── What a lease pays ───

const HOUR_S = 3600;
/** The provider pays one hour ahead (leaseVoucherPrepaySeconds in the provider daemon). */
const PREPAID_S = 3600;

export interface LeaseRateInput {
  /** Rate stored in the lease; 0 for a lease paid by vouchers. */
  stored: number;
  /** The node's lease price, as read now. */
  nodePrice: number;
  /** Collected so far, and when the last collection happened (epoch seconds); undefined when unknown. */
  redeemed: number;
  redeemedAt?: number;
  openedAt: number;
}

/**
 * Base units per hour a lease pays. A lease paid by vouchers does not store its rate: it keeps the node's
 * price from the time it opened, even when the node changes its price later. What was really collected
 * shows which one it is.
 */
export function leaseRate(l: LeaseRateInput): { rate: number; measured: boolean } {
  if (l.stored > 0) return { rate: l.stored, measured: false };
  if (!(l.redeemed > 0) || !l.redeemedAt) return { rate: l.nodePrice, measured: false };
  const most = Math.max(0, l.redeemedAt - l.openedAt) + PREPAID_S;
  // Collected = rate × (time of the voucher + one hour). The voucher can be up to about an hour older than its collection.
  const least = Math.max(PREPAID_S, most - PREPAID_S);
  const low = (l.redeemed * HOUR_S) / most;
  const high = (l.redeemed * HOUR_S) / least;
  if (l.nodePrice >= low * 0.98 && l.nodePrice <= high * 1.02) return { rate: l.nodePrice, measured: false };
  return { rate: Math.round((low + high) / 2), measured: true };
}

/** What the node receives of an amount the payer paid. */
export const afterFee = (amount: number, feeBps: number): number => (amount * (10_000 - feeBps)) / 10_000;

/** Until when (epoch ms) the money locked in a lease pays for the node; undefined without a rate. */
export function fundedUntil(openedAt: number, escrow: number, rate: number): number | undefined {
  return rate > 0 ? Math.round((openedAt + (escrow * HOUR_S) / rate) * 1000) : undefined;
}

/** 'node-stopped' = the owner stopped it; 'node-removing' = it is being removed; 'node-down' = it should be online and is not. */
export type LeaseState = 'paying' | 'closing' | 'unfunded' | 'node-stopped' | 'node-removing' | 'node-down' | 'ended';

// ─── What the window and the CLI get (amounts in tDVPN) ───

export interface PaymentRow {
  eventIndex?: number;
  id: string;
  signature: string;
  type: PaymentType;
  at: number;
  nodeId: string;
  moniker: string;
  country?: string;
  /** The channel or lease. */
  position: string;
  /** The user (P2P) or the provider (subscription); undefined when it is not known. */
  payer?: string;
  paid: number;
  fee: number;
  net: number;
}

export interface LeaseRow {
  rateSource?: 'contract' | 'receipts' | 'observed-price' | 'unknown';
  /** Contract opening, latest receipt used, or first observed node price, in epoch milliseconds. */
  rateObservedAt?: number;
  address: string;
  nodeId: string;
  moniker: string;
  country?: string;
  provider: string;
  state: LeaseState;
  /** tDVPN per hour before the fee, and whether it was worked out from what was collected. */
  perHour: number;
  measured: boolean;
  openedAt: number;
  /** Received from this lease on record, after the fee. */
  earned: number;
  /** Conditional income if the lease continues. See the view's fee basis. */
  perDay: number;
  next30Days: number;
  /** Remaining escrow available to the node, using the view's fee basis. */
  funded: number;
  fundedUntil?: number;
}

export interface PlanRow {
  address: string;
  provider: string;
  /** What a subscriber pays the provider for one period. Not income of the node. */
  price: number;
  durationSeconds: number;
  dataCapGb: number;
  open: boolean;
  /** Subscriptions that have not expired; undefined when they could not be read. */
  subscribers?: number;
  nodeIds: string[];
  /** When the provider last confirmed these nodes (epoch ms), and whether that was the latest answer. */
  confirmedAt?: number;
  current: boolean;
}

export interface ProviderRow {
  address: string;
  /** The provider answered the last time it was asked; undefined before the first answer or failure. */
  answered?: boolean;
  plans: PlanRow[];
  leases: LeaseRow[];
  next30Days: number;
}

/** Match a provider as a whole so its plans and lease totals stay together. */
export function filterProviders(providers: ProviderRow[], search: string): ProviderRow[] {
  const term = search.trim();
  if (!term) return providers;
  const exact = providers.find(p => p.address === term);
  if (exact) return [exact];
  const query = term.toLowerCase().replace(/\.{3}/g, '…');
  const addressMatches = (address: string) => {
    const value = address.toLowerCase();
    return value.includes(query) || (value.slice(0, 4) + '…' + value.slice(-4)).includes(query);
  };
  return providers.filter(p => addressMatches(p.address)
    || p.plans.some(plan => addressMatches(plan.address))
    || p.leases.some(lease => lease.moniker.toLowerCase().includes(query) || addressMatches(lease.nodeId)));
}

export interface SubscriptionsView {
  providers: ProviderRow[];
  /** Managed nodes that no provider leases, with their lease price: these can be offered to a provider. */
  unleased: Array<{ nodeId: string; moniker: string; country?: string; address: string; perHour: number }>;
  next30Days: number;
  funded: number;
  /** Latest recorded program fee used by estimates. Without it, figures are shown before fees. */
  feeBps?: number;
  /** Leases that pay now, and the nodes they pay. */
  paying: number;
  /** When the chain was read for this answer; undefined when it never was. */
  readAt?: number;
  /** The chain could not be read now: these are the last known values. */
  stale: boolean;
  /** The chain is being read: a newer answer is seconds away. */
  reading: boolean;
}

/** Scope lease revenue independently of which nodes a provider advertises in its plans. */
export function subscriptionsForNode(view: SubscriptionsView, nodeId: string): SubscriptionsView {
  const providers=view.providers.map(provider=>{
    const leases=provider.leases.filter(l=>l.nodeId===nodeId);
    return {...provider,leases,plans:provider.plans.filter(p=>p.nodeIds.includes(nodeId)),next30Days:leases.reduce((s,l)=>s+l.next30Days,0)};
  }).filter(p=>p.leases.length||p.plans.length);
  const leases=providers.flatMap(p=>p.leases);
  return {...view,providers,unleased:view.unleased.filter(n=>n.nodeId===nodeId),funded:leases.reduce((s,l)=>s+l.funded,0),
    paying:leases.filter(l=>l.state==='paying').length,next30Days:leases.reduce((s,l)=>s+l.next30Days,0)};
}

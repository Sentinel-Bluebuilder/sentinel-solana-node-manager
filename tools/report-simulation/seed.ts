import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import { earningsDb, prepareEarnings, rebuildEarningsDays, sortEarnings } from '../../src/main/services/earnings';
import { prepareUsage, recordLeases, recordUsage, type UsageSessionInput } from '../../src/main/services/usage';
import { subscriptionsView } from '../../src/main/services/subscriptions';
import { readStore, writeStore } from '../../src/main/services/store';
import { PREBUILT_IMAGE_TAG } from '../../src/main/services/prebuilt-image';
import type { DeployedNode, WalletState } from '../../src/shared/types';

const bs58: { encode(bytes: Uint8Array): string } = require('bs58');
const DAY = 86_400_000;
const DAYS = 180;
const BASE = 1_000_000;
const PRICE_SCALE = 500;
const TRAFFIC_SCALE = 12;
const EXAMPLE_OPEN_SECONDS = [12, 35, 54, 125, 360, 660, 1080, 1860, 3300, 4200, 8880, 172800];
const ACTIVE_SESSIONS_PER_NODE = EXAMPLE_OPEN_SECONDS.length;
const baseRates = { gb: 250_000 * PRICE_SCALE, hour: 480_000 * PRICE_SCALE, subscription: 750_000 * PRICE_SCALE };
const places = [
  ['DE', 'Frankfurt'],
  ['US', 'New York'],
  ['JP', 'Tokyo'],
  ['NL', 'Amsterdam'],
  ['SG', 'Singapore'],
  ['IN', 'Mumbai'],
  ['BR', 'São Paulo'],
  ['AU', 'Sydney'],
];
const protocols = ['wireguard', 'v2ray', 'xray', 'openvpn', 'amneziawg', 'hysteria2'] as const;
const directBilling = ['gb', 'hour'] as const;
const billing = [...directBilling, 'subscription'] as const;
export const address = (label: string) =>
  bs58.encode(
    createHash('sha256')
      .update('simulation/' + label)
      .digest(),
  );
const archived = (n: number) => n % 16 === 15;
const hasProviderLease = (n: number) => n % 5 !== 4;
export const signature = (label: string) => bs58.encode(createHash('sha512').update(label).digest());

export const sampleSpecs = { cpu: 'AMD Ryzen 7 5700G', c: 16, cr: 3800, r: 32768, rr: 3200 };

function sessionSeconds(index: number, openIndex: number, nodeIndex: number): number {
  if (openIndex < 0) return 120 + ((index * 53) % 3000);
  // The newest page is sorted by start time. A small set of short sessions lets longer ones appear there too.
  if (nodeIndex === 0) return EXAMPLE_OPEN_SECONDS[openIndex];
  return (60 + ((index * 53) % (12 * 60))) * 60;
}

/** Data sets for screen inspection (`ui.data`). `normal` is the simulation as it always was. */
export type SeedVariant = 'normal' | 'large' | 'tiny' | 'empty' | 'errors' | 'long';
const VARIANTS: Record<SeedVariant, { nodes: number; sessions: number; scale: number; ports: number }> = {
  normal: { nodes: 128, sessions: 1024, scale: 1, ports: 5 },
  // Amounts in millions and billions, 1,000+ rows, 12+ ports.
  large: { nodes: 1100, sessions: 48, scale: 4000, ports: 14 },
  // Values below 0.01.
  tiny: { nodes: 4, sessions: 24, scale: 0.00001, ports: 1 },
  empty: { nodes: 0, sessions: 0, scale: 1, ports: 5 },
  errors: { nodes: 40, sessions: 64, scale: 1, ports: 5 },
  long: { nodes: 24, sessions: 64, scale: 1, ports: 5 },
};
const LONG_NAME = 'Extraordinarily long operator node name that keeps going past any column width';
// J5 (memory/TEST-LIST.md): long names in other scripts too: right-to-left, mixed direction with digits, CJK with emoji.
const LONG_NAMES = [
  LONG_NAME,
  'عقدة المشغل ذات الاسم الطويل جدا التي تتجاوز عرض أي عمود في الجدول',
  'צומת 42 של המפעיל עם שם ארוך מאוד node-west 7',
  '非常に長いオペレーターノード名前が列の幅を超えて続きます 🚀🌏',
];

export function seedVariant(value: string | undefined): SeedVariant {
  return value && Object.hasOwn(VARIANTS, value) ? value as SeedVariant : 'normal';
}

export async function seed(variant: SeedVariant = 'normal'): Promise<{
  db: Database.Database; wallet: WalletState; nodes: DeployedNode[]; end: number;
}> {
  const { nodes: nodeCount, sessions: sessionsPerNode, scale, ports } = VARIANTS[variant];
  const db = earningsDb();
  if (!db) throw new Error('Simulation database did not open');
  const previous = db.prepare("SELECT value FROM earn_meta WHERE key='simulation_cutoff'").pluck().get() as
    string | undefined;
  const end = previous ? Number(previous) : Math.floor(Date.now() / 60_000) * 60_000;
  const start = end - DAYS * DAY;
  const wallet: WalletState = {
    address: address('operator'),
    balanceDVPN: variant === 'empty' ? 0 : variant === 'tiny' ? 0.004213 : 1_234_567_890.123456 * (variant === 'large' ? 1000 : 1),
    balanceSOL: variant === 'tiny' ? 0.0042 : 12,
    hasMnemonic: false,
    createdAt: new Date(start).toISOString(),
    balanceReadAt: end,
  };
  const rates = { gb: Math.max(1, Math.round(baseRates.gb * scale)), hour: Math.max(1, Math.round(baseRates.hour * scale)), subscription: Math.max(1, Math.round(baseRates.subscription * scale)) };
  const sharedServers = new Map<number, Pick<DeployedNode, 'host' | 'sshPort' | 'port'>>();
  if (variant === 'normal' || variant === 'large') {
    // Keep the existing node identities and give every node on a shared server its own VPN port range.
    const groups = [
      { host: '192.0.2.2', sshPort: 2222, indices: [1, 8, 9] },
      { host: '192.0.2.3', sshPort: 22, indices: [2, 10] },
    ];
    for (const { host, sshPort, indices } of groups) {
      indices.forEach((index, slot) => sharedServers.set(index, { host, sshPort, port: 20010 + slot * ports }));
    }
  }
  const fleet: DeployedNode[] = Array.from({ length: nodeCount }, (_, i) => {
    const [placeCountry, city] = places[i % places.length];
    // `long`: long names, no flag, an unknown country.
    const country = variant === 'long' ? (i % 3 === 0 ? '' : i % 3 === 1 ? 'XX' : placeCountry) : placeCountry;
    const name = variant === 'long'
      ? `${LONG_NAMES[i % LONG_NAMES.length]} ${city} ${String(i + 1).padStart(3, '0')}`
      : city + (i % 11 === 0 ? ', Regional transit ' : ' ') + String(i + 1).padStart(3, '0');
    return {
      id: String(i + 1).padStart(8, '0') + '-0000-4000-8000-000000000000',
      name,
      moniker: name,
      country,
      target: i % 7 ? 'remote' : 'local',
      host: i % 7 ? '192.0.2.' + (i + 1) : undefined,
      remoteUrl: i % 14 === 0 ? '198.51.100.44' : undefined,
      port: i % 7 ? 20010 : 20010 + Math.floor(i / 7) * 10,
      ...sharedServers.get(i),
      portCount: ports,
      status: variant === 'errors' ? (['online', 'offline', 'loading', 'error'] as const)[i % 4] : i % 17 === 16 ? 'offline' : 'online',
      ...(variant === 'errors' && i % 4 === 3 ? { lastError: { what: 'Status check', message: 'Sample failure: the server refused the connection.', at: end - 3_600_000 } } : {}),
      createdAt: new Date(start).toISOString(),
      nodePda: address('node' + i),
      chainNodeId: createHash('sha256').update('sample-chain-node/' + i).digest('hex'),
      openTx: signature('open' + i),
      tlsSha256: createHash('sha256').update('sample-tls/' + i).digest('hex'),
      specs: sampleSpecs,
      specsTxHash: signature('specs' + i),
      specsPublishedAt: end - (i % 6 + 1) * DAY,
      operatorAddress: address('operator' + i),
      registeredOnChain: true,
      balanceDVPN: (1_234_567 + i * 123.456789) * scale,
      keyBalanceReadAt: end,
      balanceSOL: 0.12,
      serviceType: protocols[i % 6],
      imageTag: PREBUILT_IMAGE_TAG,
      serviceTypes: [...protocols],
      gigabytePriceDVPN: rates.gb / BASE,
      hourlyPriceDVPN: rates.hour / BASE,
      leaseHourlyPriceDVPN: rates.subscription / BASE * (hasProviderLease(i) ? 1 : (6 + i % 9) / 10),
    };
  });
  const nodes = fleet.filter((_, i) => !archived(i));
  const marks = Object.fromEntries(fleet.map((n) => [n.id, wallet.address!]));
  await writeStore({ ...(await readStore()), nodes, wallet, nodeWallets: marks, verifiedNodeWallets: marks });
  await prepareEarnings();
  await prepareUsage();
  subscriptionsView(nodes, end);
  if (!previous) {
    const nodeMeta = db.prepare(
      'INSERT OR REPLACE INTO earn_nodes(node_id,moniker,country,target,host,first_ts,removed_at) VALUES(?,?,?,?,?,?,?)',
    );
    const position = db.prepare('INSERT OR IGNORE INTO earn_positions VALUES(?,?,?)');
    const receipt = db.prepare(
      'INSERT INTO earn_payments(node_id,signature,idx,ts,type,position,paid,fee,net,cumulative) VALUES(?,?,0,?,?,?,?,?,?,?)',
    );
    const stream = db.prepare('INSERT INTO earn_stream_receipts VALUES(?,?,0)');
    const slot = db.prepare(
      'INSERT INTO earn_slots(node_id,slot_ts,earned) VALUES(?,?,?) ON CONFLICT(node_id,slot_ts) DO UPDATE SET earned=earned+excluded.earned',
    );
    const state = db.prepare('INSERT INTO earn_state(node_id,total,last,last_at) VALUES(?,?,?,?)');
    const payout = db.prepare(
      "INSERT INTO earn_payouts(id,node_id,ts,amount,tx,kind,destination) VALUES(?,?,?,?,?,'withdraw',?)",
    );
    const lease = db.prepare(
      'INSERT INTO sub_leases(address,node_id,provider,opened,stored_rate,first_price,escrow,redeemed,closing,ended_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
    );
    const plan = db.prepare('INSERT OR IGNORE INTO sub_plans VALUES(?,?,?,2592000,?,1,?)');
    const link = db.prepare('INSERT INTO sub_plan_nodes VALUES(?,?,?)');
    const provider = db.prepare('INSERT OR IGNORE INTO sub_providers VALUES(?,?,?)');
    const users = Array.from({ length: Math.min(65_536, Math.max(1, nodeCount * sessionsPerNode)) }, (_, i) => address('user' + i));
    // A first open filed 131,072 sessions one by one into a dozen lookup indexes and took 80 s on an Intel
    // Mac. Indexes that no insert needs are built once at the end, in the same transaction, with a big cache.
    const lookups = db.prepare(
      "SELECT name, sql FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL AND sql NOT LIKE 'CREATE UNIQUE%'",
    ).all() as Array<{ name: string; sql: string }>;
    const cacheSize = db.pragma('cache_size', { simple: true });
    db.pragma('cache_size = -262144');
    db.transaction(() => {
      for (const { name } of lookups) db.exec(`DROP INDEX "${name.replaceAll('"', '""')}"`);
      for (const [n, node] of fleet.entries()) {
        const cutoff = archived(n) ? end - 5 * DAY : end;
        const span = cutoff - start;
        const providerId = address('provider' + (n % 32));
        const leaseId = address('lease' + n);
        const planId = address('plan' + (n % 64));
        const nodeBilling = hasProviderLease(n) ? billing : directBilling;
        let total = 0,
          withdrawn = 0,
          leasePaid = 0;
        const sessions: UsageSessionInput[] = [];
        nodeMeta.run(
          node.id,
          node.moniker,
          node.country,
          node.target,
          node.host ?? null,
          start,
          archived(n) ? cutoff : null,
        );
        for (let j = 0; j < sessionsPerNode; j++) {
          const index = n * sessionsPerNode + j;
          const paidBy = nodeBilling[(j + n) % nodeBilling.length];
          const openIndex = j - (sessionsPerNode - ACTIVE_SESSIONS_PER_NODE);
          const live = openIndex >= 0 && !archived(n) && node.status === 'online';
          const repeat = j > 48 && (j % 5 === 0 || (live && openIndex % 3 === 0));
          const user = users[((repeat ? index - 48 : index) * 13) % users.length];
          const seconds = sessionSeconds(index, live ? openIndex : -1, n);
          // Keep a recent run of completed sessions for each payment type on every node, including stopped nodes.
          const recent = j >= sessionsPerNode - 24;
          const at = live ? cutoff - 1000 : recent
            ? cutoff - (sessionsPerNode - j) * 45 * 60_000
            : start + Math.floor(((j + 0.25 + (n % 7) / 12) * span) / sessionsPerNode);
          const tx = (5_000_000 + ((index * 79_019_749) % 3_000_000_000)) * TRAFFIC_SCALE,
            rx = Math.floor(tx / 7);
          const channel = paidBy === 'subscription' ? leaseId : address('channel' + index);
          sessions.push({
            id: 'session-' + index,
            paidBy,
            protocol: protocols[(j + Math.floor(n / 3)) % 6],
            user: paidBy === 'subscription' && (index % 29 === 0 || (live && openIndex === 1)) ? undefined : user,
            channel: paidBy === 'subscription' ? undefined : channel,
            provider: paidBy === 'subscription' ? providerId : undefined,
            lease: paidBy === 'subscription' ? leaseId : undefined,
            startedAt: Math.floor(at / 1000) - seconds,
            updatedAt: Math.floor(at / 1000),
            seconds,
            rx,
            tx,
            closed: !live,
          });
          const type = paidBy === 'subscription' ? 'subscription' : 'p2p';
          const paid = Math.max(
            1,
            Math.round(
              (paidBy === 'gb' ? (rx + tx) / 1e9 : seconds / 3600) * rates[paidBy],
            ),
          );
          const fee = Math.floor(paid * 0.02),
            net = paid - fee;
          const sig = signature('receipt' + index);
          if (type === 'subscription') leasePaid += paid;
          position.run(channel, type, type === 'subscription' ? providerId : user);
          receipt.run(node.id, sig, at, type, channel, paid, fee, net, type === 'subscription' ? leasePaid : paid);
          if (paidBy === 'hour') stream.run(node.id, sig);
          slot.run(node.id, Math.floor(at / 900000) * 900000, net);
          total += net;
          if (j % 43 === 42 || j === sessionsPerNode - 4) {
            const amount = Math.floor((total - withdrawn) * 0.8);
            const withdrawal = signature('withdrawal' + index);
            payout.run(withdrawal, node.id, at, amount, withdrawal, wallet.address);
            withdrawn += amount;
          }
        }
        if (!recordUsage(node.id, cutoff, sessions, { complete: true }))
          throw new Error('Could not record ' + node.name);
        state.run(node.id, total, total - withdrawn, cutoff);
        if (!hasProviderLease(n)) continue;
        recordLeases(node.id, cutoff, [
          { id: leaseId, provider: providerId, openedAt: Math.floor(start / 1000), open: !archived(n) },
        ]);
        provider.run(providerId, end, end);
        plan.run(planId, providerId, Math.max(1, Math.round((2_500_000 + (n % 64) * 75_000) * PRICE_SCALE * scale)), 50 + (n % 64), 300 + n);
        link.run(planId, node.nodePda, end);
        lease.run(
          leaseId,
          node.id,
          providerId,
          Math.floor(start / 1000),
          rates.subscription,
          rates.subscription,
          n % 13 === 12 ? leasePaid : 4_000_000_000 * PRICE_SCALE,
          leasePaid,
          n % 19 === 18 ? 1 : 0,
          archived(n) ? Math.floor(cutoff / 1000) : null,
        );
      }
      rebuildEarningsDays();
      for (const node of fleet) sortEarnings(node.id);
      const meta = db.prepare('INSERT OR REPLACE INTO earn_meta VALUES(?,?)');
      meta.run('sub_fee_bps', '200');
      meta.run('simulation_cutoff', String(end));
      for (const { sql } of lookups) db.exec(sql);
    })();
    db.pragma(`cache_size = ${Number(cacheSize)}`);
    db.pragma('wal_checkpoint(TRUNCATE)');
  }
  // Without table statistics SQLite scanned whole tables, and one slow report held up every other read of this
  // single process: screens loaded for 1 to 2 seconds. Done once per ledger, existing ones included.
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'sqlite_stat1'").get()) db.exec('ANALYZE');
  return { wallet, nodes, end, db };
}

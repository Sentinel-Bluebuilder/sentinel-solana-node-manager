/**
 * Types shared between the Electron main process, the preload bridge,
 * and the React renderer. Nothing in this file should import Node/Electron
 * or DOM APIs so it can be safely consumed by either side.
 */

import type { ServerReach } from './network';
import type { PaymentRow, PaymentType } from './payments';

export type NodeStatus = 'online' | 'offline' | 'loading' | 'error';

export type NodeDeployTarget = 'local' | 'remote';

/** The six tunnel protocols the Solana dvpn program advertises as a bitmask. */
export type VpnServiceType = 'wireguard' | 'amneziawg' | 'v2ray' | 'xray' | 'openvpn' | 'hysteria2';

/**
 * The Solana dvpn program has no price oracle: prices are flat base units
 * (6 decimals). `'flat'` is the only mode; the type is kept so old records
 * and the USD input helper still type-check.
 */
export type PriceMode = 'flat';

/**
 * Stages of removing a node. Each is idempotent and persisted so a removal
 * interrupted by an app restart resumes where it stopped.
 *   redeem → stop → close (bond to unbonding; `delist` is left over from older versions and goes straight on) → unbonding (wait
 *   `unbondsAt`) → withdraw-bond → sweep (node key funds back to the wallet)
 */
export type RemovalStage =
  | 'redeem'
  | 'stop'
  | 'delist'
  | 'close'
  | 'unbonding'
  | 'withdraw-bond'
  | 'sweep'
  | 'done';

/**
 * Hardware snapshot captured at deploy time and published on-chain as an
 * SPL Memo signed by the node key (`specs:v1:{…}`). Operator-reported, NOT
 * consensus-validated.
 *
 * Compact field names keep the memo small.
 *   cpu  – cpu model (truncated to 64 chars)
 *   c    – total logical host cores
 *   cr   – cores available to the dvpn-node container (Docker/WSL2 VM view)
 *   r    – total host RAM (MiB)
 *   rr   – RAM available to the dvpn-node container (Docker/WSL2 VM, MiB)
 *
 * `cr`/`rr` are "available to the container", not "reserved": the node
 * container runs uncapped (no HostConfig Memory/NanoCpus), so these report the
 * Docker engine's ceiling (on Windows = the WSL2 VM allocation, which is below
 * the host total). See node-specs.ts for the full rationale.
 */
export interface NodeSpecsSnapshot {
  cpu: string;
  c: number;
  cr: number;
  r: number;
  rr: number;
}

/** A node key made from the app wallet's recovery phrase: key number `index` of that wallet. */
export interface NodeKeySource {
  kind: 'wallet';
  wallet: string;
  index: number;
}

export interface DeployedNode {
  id: string;
  name: string;
  moniker: string;
  target: NodeDeployTarget;
  host?: string;
  region?: string;
  /** ISO-3166-1 alpha-2 country code resolved via geoip (e.g. 'US', 'DE'). */
  country?: string;
  /** Human-readable country name matching `country` (e.g. 'United States'). */
  countryName?: string;
  status: NodeStatus;
  /** In-memory override on sample nodes in the desktop simulation. */
  simulationState?: import('./simulation-states').SimulationState;
  createdAt: string;
  /**
   * The node key (base58). It is the node's on-chain OWNER: it signs
   * open_node, holds the bond and receives revenue. The daemon signs with it.
   */
  operatorAddress: string;
  /** Last observed tDVPN balance of the node key's token account. */
  balanceDVPN: number;
  /** When the node key's token balance was read, in epoch milliseconds. */
  keyBalanceReadAt?: number;
  /** Last observed SOL balance of the node key (fees + rent). */
  balanceSOL?: number;
  /** API port = first port of the node's block (`port`..`port+4`). */
  port: number;
  /** 32-byte hex node id written by `dvpnd init` and passed to open_node. */
  chainNodeId?: string;
  /** Node PDA `["node", owner, node_id]`. */
  nodePda?: string;
  /** SHA-256 of the node's TLS certificate (clients pin it). */
  tlsSha256?: string;
  /** Per-lease hourly price (display units). Solana has three node prices. */
  leaseHourlyPriceDVPN?: number;
  /** Signature of the open_node transaction. */
  openTx?: string;
  /** Present while a removal is in flight. */
  removalStage?: RemovalStage;
  /** ISO time the bond can be withdrawn (close_node + unbonding period), on this computer's clock: for display. */
  unbondsAt?: string;
  /**
   * The same moment on the chain's clock (unix s): what the lock is checked against. A record without it is from
   * before round 3, when `unbondsAt` held the chain's time (a clock 3 h slow read "unlocks in 4 h" for 1 h).
   */
  unbondsAtChain?: number;
  /** Unbonding PDA `["node_unbonding", owner, node_id]`. */
  unbondingPda?: string;
  /**
   * Why the last removal step failed (e.g. Docker Desktop not running), shown on the
   * removal card. Cleared when a step advances. Without it the card said "Working
   * through the removal steps" while every retry failed.
   */
  removalError?: { stage: RemovalStage; message: string; at: number };
  /** The user said this node's server no longer exists: its removal goes on without it. Cleared by a Reconnect that works. */
  serverGone?: boolean;
  /**
   * A change of prices, protocols, address or HNS was sent to the server and not seen through to the end.
   * Set before the server is touched, so a cut connection or a killed app leaves it; cleared once the
   * node's config and the chain say the same.
   */
  changePending?: boolean;
  /** HNS resolver: `[handshake_dns] enabled` in the node config (the daemon runs hnsd). */
  handshakeDns?: boolean;
  /** Why hnsd is not running although `handshakeDns` is on (cleared once it runs). */
  hnsdError?: string;
  /**
   * Last background failure the user must see (fix F): repeated status-check failures, a node
   * key left on a helper server. Cleared when the same job next succeeds. Removal errors
   * use removalError, HNS uses hnsdError.
   */
  lastError?: { what: string; message: string; at: number };
  /** Hardware snapshot captured at deploy time. Populated for new launches. */
  specs?: NodeSpecsSnapshot;
  /** Signature of the memo transaction that published `specs`. */
  specsTxHash?: string;
  /** Unix ms when `specsTxHash` was confirmed. */
  specsPublishedAt?: number;
  /** True between deploy success and successful spec broadcast. Cleared on success. */
  specsPublishPending?: boolean;
  /** Channel prices (display tDVPN units): per GB and per hour. */
  gigabytePriceDVPN: number;
  hourlyPriceDVPN: number;
  priceMode?: PriceMode;
  usdGigabytePrice?: number;
  usdHourlyPrice?: number;
  /** The primary protocol (the one old clients connect to). Always `serviceTypes[0]` when that is set. */
  serviceType: VpnServiceType;
  /** Every protocol the node serves, primary first. Absent = `[serviceType]` (deployed before multi-protocol). */
  serviceTypes?: VpnServiceType[];
  /** Ports in the node's block starting at `port`. Absent = 5 (every single-protocol node). */
  portCount?: number;
  /** Docker container id (local) OR container name (remote). */
  runtimeId?: string;
  /** Which RPC address the node's config holds: a hash, because an address can hold a key. */
  rpcId?: string;
  /** Node image tag the node was deployed with (absent = deployed before the source was part of the tag). */
  imageTag?: string;
  /** SSH port / user used at deploy (non-secret) so Reconnect can offer them again. */
  sshPort?: number;
  sshUser?: string;
  /**
   * The node's folder on its server (`<home>/.dvpnd-nodes/<id>`), saved at deploy, and the server it is on. The folder
   * belongs to the login of the deploy: a later login as another user found no folder, "removed" nothing and left the
   * node key there. Absent on records from before 2026-12-16: the folder of the login then.
   */
  homeOnHost?: string;
  homeHost?: string;
  /** The app opened the node's port block in the host firewall (ufw) at deploy; closed again at removal. */
  firewallOpened?: boolean;
  /**
   * Host cleanup (ufw rules + node home) that removal could not finish, usually because
   * the SSH credentials were gone by then. Chain and funds are already settled; only the
   * remote box still holds our leftovers. Kept so Reconnect can finish the job — without
   * it the record is dropped and the leftovers become unreachable orphans.
   */
  pendingHostCleanup?: {
    /** Why it could not run (shown to the user). */
    reason: string;
    /** Unix ms of the last attempt. */
    at: number;
    /** Port block to remove from the host firewall, when the app opened it. */
    ports?: number[];
    /** The server is switched off or deleted: a login would not help now. */
    serverDown?: boolean;
  };
  /** True once open_node landed on chain. */
  registeredOnChain: boolean;
  /** Last revenue read from chain (display tDVPN) and when (ISO): shown when the chain can't be read. */
  chainRevenueDVPN?: number;
  chainRevenueAt?: string;
  /** Publicly reachable URL of the node's API (for wallet clients). */
  remoteUrl?: string;
  /** ISO timestamp of when the node process most recently started (persisted). */
  startedAt?: string;
  /** NM032: set when this record was rebuilt from the node's server (adopt.ts), not created by a deploy here. */
  recoveredAt?: string;
  /** Set when the node key comes from the wallet phrase. Absent: the node has its own phrase or key file. */
  keySource?: NodeKeySource;
  /** Rebuilt from the wallet phrase and the chain; its folder on the server is unknown until that server is reconnected. */
  needsServer?: boolean;
}

export interface UpdateNodePricingRequest {
  nodeId: string;
  /** Display tDVPN units. All three are sent together (program rule). */
  gigabytePriceDVPN: number;
  hourlyPriceDVPN: number;
  leaseHourlyPriceDVPN?: number;
  priceMode?: PriceMode;
  usdGigabytePrice?: number;
  usdHourlyPrice?: number;
}

export interface SetProtocolRequest {
  nodeId: string;
  serviceType: VpnServiceType;
}

/** Change the set of protocols a node serves (multi-protocol node image only). Primary first. */
export interface SetProtocolsRequest {
  nodeId: string;
  serviceTypes: VpnServiceType[];
}

export interface SetHandshakeDnsRequest {
  nodeId: string;
  enabled: boolean;
}

/** A new wallet that is not saved yet: its phrase is on screen and still has to be checked. */
export interface WalletDraft {
  address: string;
  mnemonic: string;
}

export interface WalletState {
  address: string | null;
  /** tDVPN (display units). */
  balanceDVPN: number;
  balanceSOL?: number;
  /**
   * Epoch ms of the last balance read from chain. Undefined until the first one succeeds (a wallet
   * just created or restored with Solana unreachable): the balance is then shown as a dash, not as 0.
   */
  balanceReadAt?: number;
  createdAt: string | null;
  /** True if an encrypted secret (mnemonic or key file) exists on disk. */
  hasMnemonic: boolean;
  /** How the wallet was created: a 24-word phrase, or an imported key file. */
  secretKind?: 'mnemonic' | 'keyfile';
  /** The person has shown that they hold the phrase: typed it in, or typed some of its words back. */
  phraseChecked?: boolean;
  /** No wallet is signed in, and a wallet file that does not open is in the way of a new one. */
  vaultUnreadable?: boolean;
  /** The wallet file is there but the OS keychain gave no key for it (macOS: Deny). Reopen and allow; never set it aside. */
  keychainRefused?: boolean;
}

/** The addresses one recovery phrase can open (keys.ts WALLET_PATHS). */
export interface PhraseWallets {
  /** False: Solana did not answer, so the balances are unknown. */
  read: boolean;
  wallets: { path: string; account?: number; address: string; standard: boolean; balanceSOL: number; balanceDVPN: number }[];
}

/** Result of the in-app "Test node" paid session. */
export interface NodeTestResult {
  ok: boolean;
  nodeId: string;
  serviceType: VpnServiceType;
  /** Voucher channel opened by the app wallet for this test. */
  channel?: string;
  sessionId?: string;
  /** Bytes fetched through the tunnel by curl. */
  downloadedBytes?: number;
  /** HNS on + tunnel protocol: an HNS name resolved through the node (1.1.1.1 asked, node redirects). */
  hnsDns?: boolean;
  /** Same probe: an ICANN name still resolved. */
  icannDns?: boolean;
  /** Bytes the client daemon metered (rx+tx). */
  clientBytes?: number;
  /** Node revenue (base units) before / after the test redemption. */
  revenueBefore?: number;
  revenueAfter?: number;
  durationMs: number;
  /** Human-readable step log. */
  steps: string[];
  error?: string;
  /** Client daemon log tail (diagnostics on failure). */
  clientLog?: string;
  /** Set when the client cannot run on this host (kernel capability), not a node defect. */
  unsupported?: string;
  /** Where the paying client ran: on the node's host (hairpin allowed) or on this machine (a real outside client). */
  clientOn?: 'host' | 'here';
  /** True when the client reached the node's public URI directly (no hairpin). */
  directReach?: boolean;
  /**
   * Set (instead of opening a channel) when this machine cannot reach the node's
   * public URI while the node answers on its own host: the block is upstream of
   * the host (provider / cloud firewall), which the app cannot change.
   */
  blockedUpstream?: string;
}

export type HnsSyncState = 'unknown' | 'starting' | 'syncing' | 'synced' | 'stalled';

export interface NodeLiveStatus {
  nodeId: string;
  /** A deployment owns the runtime, so the ordinary status check was skipped. */
  deploying?: boolean;
  /** The configured runtime or lifecycle changed before this scan finished. */
  superseded?: boolean;
  /** The advertised node endpoint refused connections. The daemon's state may still be unknown. */
  publicEndpointDown?: boolean;
  /** The local Docker driver reported that its engine is unavailable. */
  dockerUnavailable?: boolean;
  /** Provider leases on this node that are open on record: a restart can end them (W9). */
  openLeases?: number;
  /** The node uses a relay whose tunnel could not be checked. */
  relayUnknown?: boolean;
  deploymentVerification?: DeploymentVerification;
  /** When this check was made (epoch ms): what it says about now is only true for a short time after. */
  checkedAt?: number;
  /** The node itself answers, and the chain does not say it is unlisted. Users can connect. */
  reachable: boolean;
  /**
   * The node itself, whatever the chain says: true = its container runs or its port accepts a
   * connection, false = proven not running, undefined = could not be checked.
   */
  answers?: boolean;
  /** Open sessions at this check. Means nothing while `sessionsUnread` is set. */
  sessions: number;
  /** The node answers, but its sessions could not be read: the counts and bytes here are unknown, not 0. */
  sessionsUnread?: boolean;
  bytesOut: number;
  bytesIn: number;
  /** Uptime (ms) of the node process, persisted across app restarts. */
  uptimeMs: number;
  /** Current Solana slot (replaces Cosmos block height). */
  chainHeight?: number;
  /** When the RPC actually read the listing, which may be earlier than the status scan. */
  chainCheckedAt?: number;
  /** Probe latency from the app to the on-chain data source. */
  apiLatencyMs?: number;
  /** Tail of the container / node logs (~last 200 lines). */
  logTail: string[];
  /** On-chain listing status: `listed` | `delisted` | `not-found`. */
  chainStatus?: string;
  /** Node PDA. */
  chainAddress?: string;
  /** ISO time of the last list/heartbeat (`listedAt`). */
  lastStatusAt?: string;
  /** ISO time the listing drops out of discovery unless re-listed. */
  listingExpiresAt?: string;
  /** Unredeemed-to-wallet revenue held for the node on chain (display tDVPN). */
  revenueDVPN?: number;
  /** Bond held in the node account now (display tDVPN). */
  bondDVPN?: number;
  /** Set when the chain could not be read now: `revenueDVPN` is the last value read, at this time (ISO). */
  revenueReadAt?: string;
  /** All revenue earned since this app first read the node; withdrawals do not lower it (display tDVPN). */
  earnedDVPN?: number;
  /**
   * Payments the node holds as vouchers and has not collected on chain yet (display tDVPN, before the
   * protocol fee). Undefined when the node's daemon could not be asked.
   */
  uncollectedDVPN?: number;
  /** Observation time of the daemon's voucher and payment-channel data, in epoch milliseconds. */
  vouchersReadAt?: number;
  /** The part of `uncollectedDVPN` that providers owe through leases; the rest is owed by users. */
  uncollectedLeaseDVPN?: number;
  /** Wallets of the users with a payment channel open at this node, each once; undefined when the daemon could not be asked. */
  payers?: string[];
  /** Fees accrued to the protocol, swept by the daemon (display tDVPN). */
  feesAccruedDVPN?: number;
  /** Protocol bitmask as stored on chain. */
  protocolBits?: number;
  /** The same, as protocol names (the bit table lives in the main process). */
  chainProtocols?: VpnServiceType[];
  /** Prices as stored on chain (display tDVPN). */
  chainPrices?: { perGb: number; perHour: number; leasePerHour: number };
  /** URI as stored on chain. */
  chainUri?: string;
  /** Wallets with an open session, each once, from the usage ledger; undefined when the sessions could not be read. */
  users?: string[];
  /** Open sessions that do not say who the user is. */
  unnamedSessions?: number;
  /** Live sessions served by the daemon. */
  activeSubscriptions: NodeSession[];
  /** Leases (provider pre-paid positions) on this node. */
  linkedPlans: NodePlanLink[];
  /** hnsd process seen in the node container (only probed when the HNS resolver is on). */
  hnsdRunning?: boolean;
  /**
   * Users' DNS goes through the node's split resolver (dnsmasq + the nm_hns redirect, node image
   * 0.3.1+). False with hnsd running = an older image: HNS names work on the node only.
   */
  hnsRouting?: boolean;
  /**
   * hnsd's chain sync from the supervisor's status file (image 0.3.5+). 'unknown' = older image;
   * 'stalled' = no new Handshake header for 45 min (or none ever): HNS names fail for users.
   */
  hnsSync?: { state: HnsSyncState; percent?: number; height?: number; ageSec?: number };
  /**
   * A config change running on this node right now ('A protocol switch', 'A restart', …). The
   * container is being recreated, so 'not reachable' is expected and not an expired listing.
   */
  configChange?: string;
  /**
   * HNS is on and the node runs an older prebuilt image than the app pins (NM-C9-4): HNS fixes in
   * the newer image (e.g. HNS names over Hysteria2, 0.3.7) only arrive with a Restart.
   */
  hnsImageOutdated?: boolean;
  /**
   * A server node the app holds no SSH access to (after an app restart; credentials are never
   * stored). Its health can't be read from here, which is not the same as an expired listing.
   */
  sshDisconnected?: boolean;
  /** The node publishes the address of this computer's relay, and the relay is not connected. */
  relayDown?: boolean;
  /** The node publishes this connection's own address, and nobody outside gets through to it. */
  usersBlocked?: boolean;
  /** The node's server answers neither over SSH nor on the node's port (checked within the last minute). */
  serverDown?: boolean;
  /** Null when everything is fine. */
  error?: string;
}

/**
 * Push payload from main → renderer whenever a node's live status is
 * resampled (fast-poll while a node is registering, or the regular 60s
 * sweep). Lets the renderer keep `liveStatuses` fresh without polling.
 */
export interface NodeLiveStatusUpdate {
  wallet: string;
  nodeId: string;
  status: NodeLiveStatus;
}

/** A lease on this node: a provider pre-paying the node per hour. */
export interface NodePlanLink {
  /** Lease account address. */
  id: string;
  /** Token symbol (`tDVPN`). */
  denom: string;
  /** Escrow remaining in the lease (display units). */
  price: number;
  /** Daemon-reported escrow and cumulative redemptions, in display units. */
  escrowDVPN?: number;
  redeemedDVPN?: number;
  /** Unix milliseconds when the position opened. */
  openedAtMs?: number;
  paymentMode?: 'Voucher' | 'Stream';
  owner?: string;
  /** Days since the lease opened. */
  durationDays: number;
  /** Provider that opened the lease (base58), when known. */
  provider?: string;
  /** Daemon-side status (open / closing / closed) or on-chain status code. */
  status?: string;
}

export interface NodeSession {
  protocol?: string;
  id: string;
  /** Wallet of the user, when the node or the usage ledger knows it. */
  user?: string;
  peerId?: string;
  position?: string;
  meteredSeconds?: number;
  subscriber: string;
  subscriberShort: string;
  bytesIn: number;
  bytesOut: number;
  durationSeconds: number;
  status?: string;
}

export interface SSHCredentials {
  host: string;
  port: number;
  username: string;
  /** Exactly one of password / privateKey is required. */
  password?: string;
  privateKey?: string;
  passphrase?: string;
}

export interface HostCapacity {
  cpuModel?: string;
  hostCores?: number;
  hostMemoryMb?: number;
  dockerCores?: number;
  dockerMemoryMb?: number;
}

export interface SSHTestResult {
  ok: boolean;
  message: string;
  osInfo?: string;
  latencyMs?: number;
  capacity?: HostCapacity;
  /** Whether users can reach the node's ports there, when ports were given. */
  reach?: ServerReach;
}

/** The ports to look at during a login test: the node's block and the address it will publish (default: the server's). */
export interface ReachRequest {
  address?: string;
  first: number;
  count: number;
  /** A batch does not ask the services outside: they allow a limited number an hour. */
  batch?: boolean;
}

export type DeployPhase =
  | 'connecting'
  | 'preflight'
  | 'docker-check'
  | 'image-build'
  | 'fund'
  | 'keygen'
  | 'configure'
  | 'starting'
  | 'verifying'
  | 'done'
  | 'error'
  | 'cancelled';

export interface DeploymentVerification {
  checkedAt: number;
  listedAt: string;
  listingExpiresAt?: string;
  publicReachable?: boolean;
}

export const DEPLOY_PHASE_ORDER: readonly DeployPhase[] = [
  'connecting', 'docker-check', 'preflight', 'image-build', 'fund', 'keygen', 'configure', 'starting', 'verifying', 'done',
];

export interface DeployProgress {
  /** With phase `done`: the node is listed and its address does not answer. */
  unreachable?: boolean;
  verification?: DeploymentVerification;
  wallet?: string;
  jobId: string;
  nodeId: string;
  phase: DeployPhase;
  percent: number;
  message: string;
  log: string;
  /** Populated on the keygen phase so the UI can prompt the user to write it down. */
  mnemonicForBackup?: string;
  operatorAddress?: string;
  /** Signature of the most recent transaction this phase sent (explorer link). */
  txSig?: string;
}

export type DockerUnreachableReason =
  | 'desktop-not-installed'
  | 'desktop-not-running'
  | 'engine-not-running'
  | 'windows-containers';

export interface DockerDesktopStatus {
  /** Docker Desktop is installed on disk (Windows/macOS). Always false on Linux. */
  installed: boolean;
  launchPath?: string;
  /** True if we can start it from the app (Windows/macOS only). */
  startable: boolean;
}

export interface SentinelContainerSummary {
  id: string;
  name: string;
  state: string;
  status: string;
  image: string;
  createdUnix: number;
  publishedPorts?: string[];
}

export interface SentinelImageSummary {
  id: string;
  tag: string;
  sizeBytes: number;
  createdUnix: number;
  containerCount?: number;
}

export type DockerDiskSpace = Record<'images' | 'containers' | 'volumes' | 'buildCache', {
  count?: number;
  bytes?: number;
  reclaimable?: number;
}>;

export interface DockerOverview {
  reachable: boolean;
  version?: string;
  apiVersion?: string;
  os?: string;
  arch?: string;
  kernel?: string;
  serverTime?: string;
  totalMemoryMb?: number;
  ncpu?: number;
  rootDir?: string;
  storageDriver?: string;
  loggingDriver?: string;
  defaultRuntime?: string;
  containers: { total: number; running: number; paused: number; stopped: number };
  images: { count: number; sizeBytes: number };
  sentinelContainers: SentinelContainerSummary[];
  sentinelImages: SentinelImageSummary[];
  desktop?: DockerDesktopStatus;
  error?: string;
  reason?: DockerUnreachableReason;
}

export interface LocalSystemReport {
  osCompatible: boolean;
  osLabel: string;
  /** 'win32' | 'darwin' | 'linux' | other — surfaced verbatim from `os.platform()`. */
  platform: string;
  /** 'x64' | 'arm64' | etc. */
  arch: string;
  memoryMb: number;
  memoryOk: boolean;
  /** Identity shared by the installed memory modules, when the host reports it. */
  memoryHardware?: { manufacturer?: string; type?: string };
  /** Free RAM at probe time. Snapshot, not a live reading. */
  freeMemoryMb: number;
  /** Reported by `os.cpus()[0].model`. */
  cpuModel: string;
  /** Logical core count. */
  cpuCores: number;
  /** Reported max clock; some VMs report 0 — UI should hide when falsy. */
  cpuSpeedMhz: number;
  /** Undefined when the disk could not be read. */
  diskFreeGb?: number;
  diskOk: boolean;
  dockerInstalled: boolean;
  dockerVersion?: string;
  dockerReachable: boolean;
  dockerError?: string;
  /** Why the daemon isn't reachable, if !dockerReachable. Lets UI show the right recovery action. */
  dockerReason?: DockerUnreachableReason;
  /** Install / launch state for Docker Desktop, if applicable. */
  dockerDesktop?: DockerDesktopStatus;
  /**
   * True when the host is Windows AND Docker Desktop is using the WSL2
   * backend (most installs). Lets the UI surface the `vmmemwsl` /
   * `.wslconfig` tuning callout.
   */
  wsl2Backend: boolean;
  /**
   * CQAP (capacity-measurement on-node software) detection.
   *   • 'enabled'  — running and reachable.
   *   • 'disabled' — explicitly off / not installed.
   *   • 'unknown'  — detection mechanism not yet wired up; UI shows a
   *     placeholder pending product decision on how to detect.
   */
  cqap: 'enabled' | 'disabled' | 'unknown';
  /** Optional one-line context for the CQAP chip ("Detection coming soon", "Sidecar not running", etc.). */
  cqapDetail?: string;
}

/**
 * Live system telemetry sample pushed from main → renderer at ~1 Hz while
 * the user has the System page's "Live Specs" toggle enabled. The renderer
 * subscribes by calling `system.startLiveStats()` and unsubscribes via
 * `system.stopLiveStats()`; the main process refcounts subscriptions so
 * multiple windows can share one timer.
 */
export interface LiveSystemStats {
  /** Unix ms when the sample was taken. */
  ts: number;
  /** Free RAM in MB at sample time. */
  freeMemoryMb: number;
  /** Used RAM in MB (totalMb - freeMb). */
  usedMemoryMb: number;
  /** Total RAM in MB. Repeated each tick so the renderer can render without the static report. */
  totalMemoryMb: number;
  /** CPU load 0-100 averaged across all cores since the last sample. */
  cpuLoadPct: number;
  /** Per-core CPU load 0-100 since the last sample. Length = logical core count. */
  cpuPerCorePct: number[];
}

export interface DeployRequest {
  /** Wallet that authorized deployment before the node setup began. */
  walletAddress?: string;
  target: NodeDeployTarget;
  moniker: string;
  /** Channel price per GB (display tDVPN). */
  gigabytePriceDVPN: number;
  /** Channel price per hour (display tDVPN). */
  hourlyPriceDVPN: number;
  /** Lease price per hour (display tDVPN). Defaults to `hourlyPriceDVPN`. */
  leaseHourlyPriceDVPN?: number;
  priceMode?: PriceMode;
  usdGigabytePrice?: number;
  usdHourlyPrice?: number;
  /** The primary protocol. With `serviceTypes`, must equal `serviceTypes[0]`. */
  serviceType: VpnServiceType;
  /** Serve several protocols at once, primary first (needs a multi-protocol node image). */
  serviceTypes?: VpnServiceType[];
  /** First port of the node's block (api = port, service = port+1..); 5 ports for one protocol. */
  port: number;
  /** Public host (IP or DNS) clients dial. Defaults to the LAN IP / SSH host. */
  remoteUrl?: string;
  /** Two-letter country code put on chain. Defaults to geoip of the host. */
  country?: string;
  /** Required when target === 'remote'. */
  ssh?: SSHCredentials;
  /** Run the HNS resolver (hnsd) with the node. Default off. */
  handshakeDns?: boolean;
  /** Deploy although users cannot get in: closed ports on a server, or a blocked connection here. */
  skipPortCheck?: boolean;
  /** 'separate' (default): a new key with its own 24 words. 'wallet': the next key of the app wallet's phrase. */
  nodeKey?: 'separate' | 'wallet';
  /**
   * Remote: keep the SSH login on this computer, encrypted by the OS keychain (ssh-vault.ts), so the node stays
   * manageable after the app restarts. Before this a deployed server lost its login at every restart until Reconnect.
   */
  rememberLogin?: boolean;
}

export type EventKind =
  | 'wallet-created'
  | 'wallet-restored'
  | 'wallet-logout'
  | 'deploy-started'
  | 'deploy-succeeded'
  | 'deploy-failed'
  | 'node-started'
  | 'node-stopped'
  | 'node-restarted'
  | 'node-removed'
  | 'node-unreachable'
  | 'node-online'
  | 'node-registered'
  | 'specs-reported'
  | 'specs-publish-failed'
  | 'withdraw-sent'
  | 'withdraw-failed'
  /** Sent, and nobody could be asked whether it arrived. */
  | 'withdraw-unsure'
  | 'balance-refreshed'
  | 'node-repriced'
  | 'node-protocol-changed'
  | 'node-hns-changed'
  | 'node-redeemed'
  | 'node-delisted'
  | 'node-closed'
  | 'bond-withdrawn'
  | 'funds-swept'
  | 'node-test-passed'
  | 'node-test-failed'
  | 'store-recovered'
  | 'nodes-recovered';

export interface AppEvent {
  /** Actual node outflow, independent of the amount received by the app wallet. */
  nodeOutflowDVPN?: number;
  destination?: string;
  id: string;
  kind: EventKind;
  title: string;
  subtitle: string;
  timestamp: string;
  amountDVPN?: number;
  /** SOL sent from the app wallet by hand, with the sign of `amountDVPN`. */
  amountSOL?: number;
  relatedNodeId?: string;
  txHash?: string;
  /** The wallet signed in when this happened. Absent on entries from before 2026-12-14. */
  wallet?: string;
}

export interface SendTxRequest {
  to: string;
  /** Wallet shown when the transfer was reviewed. */
  from?: string;
  /** tDVPN (display units). 0 allowed when `amountSOL` is set. */
  amountDVPN: number;
  /** Optional SOL to send in the same transaction. */
  amountSOL?: number;
  memo?: string;
}

export interface NodeWithdrawRequest {
  nodeId: string;
  /** Defaults to the app wallet's own address. */
  to?: string;
  /** If omitted, the full node balance minus gas is withdrawn. */
  amountDVPN?: number;
}

/** `amountDVPN` is what was really sent: it can differ from the figure on screen, which is as old as the last check. */
export type NodeWithdrawResult = SendTxResult & { amountDVPN?: number };

export interface SendTxResult {
  ok: boolean;
  /** Transaction signature (base58). */
  txHash?: string;
  /** Slot the transaction landed in. */
  height?: number;
  /** Fee paid, in lamports. */
  gasUsed?: number;
  /** Lamports Solana charged for opening the recipient's tDVPN account; absent when it existed. */
  accountRent?: number;
  error?: string;
  /** Classified error code so the UI can show a helpful message. */
  errorCode?:
    | 'insufficient-funds'
    | 'invalid-amount'
    /** Longer than MEMO_MAX_BYTES (shared/memo.ts). */
    | 'invalid-memo'
    | 'invalid-address'
    | 'timeout'
    /** It may have arrived: `txHash` names it, look before sending again. */
    | 'unconfirmed'
    | 'rpc-unavailable'
    | 'chain-mismatch'
    | 'gas-estimation-failed'
    | 'program-error'
    | 'unknown';
}

export interface ChainHealth {
  rpcUrl: string;
  reachable: boolean;
  latencyMs?: number;
  /** `devnet` when the genesis hash matches; otherwise the hash itself. */
  chainId?: string;
  /** Current slot. */
  blockHeight?: number;
  error?: string;
}

export type NodeImageSource = 'prebuilt' | 'source';
export const NODE_IMAGE_SOURCES: readonly NodeImageSource[] = ['prebuilt', 'source'];

export interface AppSettings {
  /** Solana JSON-RPC URLs, tried in order. */
  rpcUrls: string[];
  /** Most calls a second to each RPC server; 0 = automatic (rpc-gateway.ts knows the limits). */
  rpcMaxPerSecond: number;
  /** Compute-unit price of every transaction this app or its dvpnctl sends. 0 = none / dvpnctl decides. */
  priorityFeeMicroLamports: number;
  /**
   * Where the node image comes from. `prebuilt` (default): the release's checksum-pinned
   * image file is downloaded and loaded into Docker — no source, no build. `source`: built
   * from the sentinel-solana tree in `upstreamDir` (developers).
   */
  nodeImageSource: NodeImageSource;
  /** sentinel-solana source tree used as the node image build context (source mode only). */
  upstreamDir: string;
  /** Explicit override — if blank the app probes the Docker daemon. */
  dockerSocket: string;
  /** Cosmetic toggle only; persisted across launches. */
  seenOnboarding: boolean;
  /**
   * When true, closing the window hides it to the system tray instead of
   * quitting. The user explicitly picks "Quit" from the tray to exit.
   * Containers are never touched by close/hide — they follow their own
   * lifecycle so earnings aren't interrupted when the dashboard is closed.
   */
  minimizeToTrayOnClose: boolean;
  /**
   * When true, quitting the app in any way also docker-stops every
   * running node before exiting. Off by default because most operators
   * want the node to keep earning even when the manager isn't running.
   */
  stopNodesOnQuit: boolean;
  /**
   * One-time flag — set to true once we've shown the "still running in
   * the tray" toast, so we don't nag the user every close.
   */
  trayHintShown: boolean;
  /** No effect since 0.3.12: the server runs inside the app and ends with it. Still accepted from old scripts. */
  stopCliServerOnQuit: boolean;
  /** Settings → Developer → Screen inspection: a loopback control port for read-only screen checks. Off by default. */
  screenInspection?: boolean;
  /**
   * How often (seconds) the main process re-queries the chain for the
   * app wallet's DVPN balance. Lower = fresher numbers, more RPC traffic.
   * Clamped to [10, 600] at the service layer.
   */
  walletRefreshIntervalSec: number;
  /**
   * How often (seconds) the main process samples each deployed node's
   * on-chain status (sessions, earnings, reachability) and pushes the
   * update to the renderer. Clamped to [15, 600].
   */
  nodeRefreshIntervalSec: number;
  // The other paces of src/shared/poll.ts, in seconds.
  hiddenRefreshIntervalSec: number;
  leaseRefreshIntervalSec: number;
  scanIntervalSec: number;
  networkRefreshIntervalSec: number;
  leaseEndIntervalSec: number;
  rpcCheckIntervalSec: number;
}

export interface MetricsSample {
  /** Observed per-session byte increments since the previous successful poll. */
  transfer?: { received: number; sent: number };
  nodeId: string;
  ts: number; // unix ms
  peers: number;
  bytesIn: number;
  bytesOut: number;
  /** Node revenue on chain, base units. */
  earningsUdvpn: number;
  /** Solana slot. */
  chainHeight?: number;
  reachable: boolean;
}

export type MetricsWindow = '1h' | '24h' | '7d' | '30d';

// ─── Earnings ───
// Amounts are display tDVPN, net of the protocol fee, unless a field says otherwise.

export type EarningsRange = '24h' | '7d' | '30d' | '90d' | 'all';
export const EARNINGS_RANGES: readonly EarningsRange[] = ['24h', '7d', '30d', '90d', 'all'];
export type EarningsSplit = 'payment' | 'hosting' | 'country' | 'none';
export const EARNINGS_SPLITS: readonly EarningsSplit[] = ['payment', 'hosting', 'country', 'none'];
export type EarningsBucket = 'hour' | 'day' | 'week';

export interface EarningsQuery {
  range: EarningsRange;
  split?: EarningsSplit;
  /** Only what came from P2P payments, or only from subscriptions. */
  payment?: PaymentType;
  /** Only this node (the node page). */
  nodeId?: string;
}

export interface EarningsBar {
  /** Local-time start and end of the bar (epoch ms). */
  start: number;
  end: number;
  /** One amount per entry of `EarningsSummary.keys`. */
  values: number[];
  /** Part of the amount was earned before this bar: the app was not reading the node then. */
  gap: boolean;
}

/** Amounts in display tDVPN from recorded receipts. */
export interface ReceiptAmounts {
  count: number;
  paid: number;
  fee: number;
  net: number;
}

export interface ReceiptTotals extends ReceiptAmounts {
  nodes: number;
  gaps: { inPeriod: number; undated: number };
}

export interface ReceiptFeeSource {
  /** P2P receipts without verified per-GB or hourly terms keep the broad direct-payment type. */
  method: 'subscription' | 'gb' | 'hour' | 'p2p' | 'unknown';
  fee: number;
  count: number;
}

export interface ReceiptFeeReport {
  receipts: ReceiptTotals;
  bucket: EarningsBucket;
  keys: Array<'p2p' | 'subscription' | 'unknown'>;
  /** Fees per bar, one amount per entry of `keys`. */
  bars: EarningsBar[];
  /** Everything recorded in each bar, in the order of `bars`. */
  amounts: ReceiptAmounts[];
  byPayment: Array<ReceiptAmounts & { type: ReceiptFeeReport['keys'][number] }>;
  /** Direct payment fees in tDVPN, including fees whose billing basis could not be verified. */
  directFeesByBilling?: { gb: number; hour: number; unknown: number };
  directAmountsByBilling?: Record<'gb' | 'hour' | 'unknown', ReceiptAmounts>;
  byNode: Array<ReceiptAmounts & { nodeId: string; moniker: string; removedAt?: number; sources?: ReceiptFeeSource[] }>;
}

export interface EarningsSummary {
  /** Recorded payment events in the selected block-time window. Amounts in tDVPN. */
  receipts?: ReceiptTotals;
  /** Counts of nodes whose all-time ledger and receipt amounts agree to the base unit. */
  receiptReconciliation?: { matchedNodes: number; nodes: number };
  range: EarningsRange;
  start: number;
  end: number;
  bucket: EarningsBucket;
  /** Series of the chart: 'cloud' / 'local', country codes (then 'other'), or 'all'. */
  keys: string[];
  bars: EarningsBar[];
  earned: number;
  /** Everything earned in the range by payment type; the three always add up to it. */
  byType: { p2p: number; subscription: number; unsorted: number };
  /** The same length of time just before `start`; undefined for 'all' or when nothing was recorded then. */
  previousEarned?: number;
  /** Bytes served in the range, as observed by the app. */
  bytes: number;
  /** Earned in the range while the data sold was recorded too: what an average per GB is worked out from. */
  earnedWithData?: number;
  paid: number;
  payouts: number;
  /** Everything on record, removed nodes included. */
  lifetime: number;
  /** First reading on record (epoch ms); undefined when there is none. */
  firstAt?: number;
  /** Protocol fee in basis points, when the program settings could be read. */
  feeBps?: number;
  /** When a node was last read into the ledger; undefined before the first reading. */
  updatedAt?: number;
  /** Earned in the range by local hour of day, 24 values, midnight first. */
  hours: number[];
  /** True when the record reaches back to the start of the range, so averages and estimates are fair. */
  coversRange: boolean;
}

export interface ReceiptVerificationNode {
  nodeId: string;
  name: string;
  history: 'checked' | 'unlinked' | 'opening-missing' | 'logs-missing' | 'rpc-unavailable';
  unreadable: number;
  matched: number;
  chainOnly: number;
  recordOnly: number;
  different: number;
  /** Fees in base units on the chain receipts that were read. */
  fees: number;
}

export interface ReceiptVerification {
  from: number;
  through: number;
  nodes: ReceiptVerificationNode[];
}

export interface ReceiptCheckProgress {
  checked: number;
  total: number;
  transactions?: { read: number; total: number };
}

export interface EarningsNodeRow {
  nodeId: string;
  moniker: string;
  country?: string;
  /** Undefined for a node removed before earnings were recorded: only its payouts are known. */
  target?: NodeDeployTarget;
  host?: string;
  /** Epoch ms the node was removed from this app; undefined while it is managed. */
  removedAt?: number;
  earned: number;
  /** Parts of `earned`; the rest is not sorted yet. */
  p2p: number;
  /** Net P2P earnings matched to a billing basis. Unmatched P2P stays in the total. */
  directBilling?: { gb: number; hour: number };
  subscription: number;
  bytes: number;
  /** Earned in the range while the data sold was recorded too: what an average per GB is worked out from. */
  earnedWithData?: number;
  lifetime: number;
  /** Epoch ms of the last earning on record. */
  lastEarnedAt?: number;
  /** Earned in equal steps across the range, oldest first (TREND_STEPS values). */
  trend: number[];
}

/** How many steps the per-node trend line has. */
export const TREND_STEPS = 12;

/** One calendar month of the ledger, in local time. */
export interface EarningsMonth {
  /** 'YYYY-MM'. */
  month: string;
  earned: number;
  bytes: number;
  /** Withdrawn to the wallet in the month, and in how many payouts. */
  paid: number;
  payouts: number;
  /** Earned and not yet withdrawn when the month began, and when it ended (closing = opening + earned − paid). */
  opening: number;
  closing: number;
  /** Nodes that earned something in the month. */
  nodes: number;
}

export type EarningsExport = 'earnings' | 'payouts' | 'months' | 'p2p' | 'subscription' | 'leases';
export const EARNINGS_EXPORTS: readonly EarningsExport[] = ['earnings', 'payouts', 'months', 'p2p', 'subscription', 'leases'];

/** The tables that come from the ledger alone. */
export type LedgerExport = Exclude<EarningsExport, PaymentType | 'leases'>;

export interface PaymentsQuery {
  limit?: number;
  offset?: number;
  search?: string;
  range: EarningsRange;
  type: PaymentType;
  /** Only this node. */
  nodeId?: string;
}

export interface PaymentsAnswer {
  /** Full receipt amounts by lease when the initial subscription page is truncated. */
  leaseTotals?: Array<{ position: string; nodeId: string; payer?: string | null; net: number }>;
  /** Cutoff used to select receipts, reused by subsequent pages and export. */
  end?: number;
  /** Complete node choices when the initial result spans multiple database pages. */
  nodes?: Array<{nodeId:string;moniker:string}>;
  /** Newest first; the newest 5,000 at most. */
  rows: PaymentRow[];
  /** All payments of the query. */
  total: number;
}

export interface EarningsExportResult {
  ok: boolean;
  path?: string;
  cancelled?: boolean;
  error?: string;
}

/** The optional app password: whether there is one, and whether it must be entered now. */
export interface AppLockStatus {
  on: boolean;
  locked: boolean;
}

export type PayoutKind = 'withdraw' | 'sweep';

export interface Payout {
  country?: string;
  destination?: string;
  id: string;
  nodeId: string;
  moniker: string;
  /** Epoch ms. */
  at: number;
  amount: number;
  txHash?: string;
  kind: PayoutKind;
}

export interface DiagnosticsArtifact {
  path: string;
  sizeBytes: number;
}

export type NodeLogExportFormat = 'txt' | 'json' | 'log';

export interface NodeLogExportRequest {
  nodeId: string;
  format: NodeLogExportFormat;
  /** Raw log lines captured by the renderer (ANSI-stripped by the writer). */
  lines: string[];
}

export interface NodeLogExportResult {
  ok: boolean;
  path?: string;
  cancelled?: boolean;
  error?: string;
}

export interface MnemonicExportResult {
  ok: boolean;
  path?: string;
  cancelled?: boolean;
  error?: string;
}

/** Channel names used for all renderer <-> main IPC. */
export const IPC = {
  SIMULATION_SWITCH: 'simulation:switch',
  INSPECT_STATE: 'inspect:state',
  SIMULATION_CONNECT_SERVER: 'simulation:connect-server',
  SIMULATION_NODE_STATE: 'simulation:node-state',
  // System / environment
  SYSTEM_REPORT: 'system:report',
  SYSTEM_LOW_GRAPHICS: 'system:low-graphics',
  SYSTEM_FORGET_CLIPBOARD: 'system:forget-clipboard',
  /** The window's console errors and warnings, and its uncaught errors, for app.log (scrubbed, capped, rate limited). */
  SYSTEM_RENDERER_LOG: 'system:renderer-log',
  SYSTEM_SET_LANGUAGE: 'system:set-language',
  SYSTEM_ONLINE: 'system:online',
  SYSTEM_DIAGNOSTICS: 'system:diagnostics',
  SYSTEM_LIVE_STATS_START: 'system:live-stats-start',
  SYSTEM_LIVE_STATS_STOP: 'system:live-stats-stop',
  SYSTEM_LIVE_STATS: 'system:live-stats', // main -> renderer push (~1 Hz)
  VERIFY_STATUS: 'verify:status',
  VERIFY_RUN: 'verify:run',
  NETWORK_STATUS: 'network:status',
  NETWORK_CHECK_PORT: 'network:check-port',
  NETWORK_CHECK_NODE: 'network:check-node',
  NETWORK_NODE: 'network:node',
  NETWORK_OPEN_PORTS: 'network:open-ports',
  NETWORK_CLOSE_PORTS: 'network:close-ports',
  RELAY_STATUS: 'relay:status',
  RELAY_CHECK_SERVER: 'relay:check-server',
  RELAY_SETUP: 'relay:setup',
  RELAY_RECHECK: 'relay:recheck',
  RELAY_REPAIR: 'relay:repair',
  RELAY_USE_FOR: 'relay:use-for',
  RELAY_REMOVE: 'relay:remove',
  RELAY_PROGRESS: 'relay:progress', // main -> renderer push
  DOCKER_START: 'docker:start',
  DOCKER_OVERVIEW: 'docker:overview',
  DOCKER_DISK_SPACE: 'docker:disk-space',
  DOCKER_QUIT: 'docker:quit',
  DOCKER_FORCE_QUIT: 'docker:force-quit',
  DOCKER_STOP_ALL_SENTINEL: 'docker:stop-all-sentinel',
  DOCKER_PRUNE: 'docker:prune',
  DOCKER_OPEN_SETTINGS: 'docker:open-settings',

  // Settings
  SETTINGS_GET: 'settings:get',
  SETTINGS_SET: 'settings:set',
  SETTINGS_CHANGED: 'settings:changed',
  CHAIN_HEALTH: 'chain:health',
  RPC_USAGE: 'rpc:usage',
  RPC_OLD_NODES: 'rpc:old-nodes',

  // Wallet
  WALLET_GET: 'wallet:get',
  WALLET_DRAFT: 'wallet:draft',
  WALLET_DRAFT_DISCARD: 'wallet:draft-discard',
  WALLET_CREATE: 'wallet:create',
  WALLET_REVEAL_PHRASE: 'wallet:reveal-phrase',
  WALLET_PHRASE_CHECKED: 'wallet:phrase-checked',
  WALLET_PHRASE_WALLETS: 'wallet:phrase-wallets',
  WALLET_SET_ASIDE: 'wallet:set-aside',
  WALLET_RESTORE: 'wallet:restore',
  WALLET_REFRESH_BALANCE: 'wallet:refresh-balance',
  WALLET_SEND: 'wallet:send',
  WALLET_QR: 'wallet:qr',
  WALLET_LOGOUT: 'wallet:logout',
  WALLET_IMPORT_KEY: 'wallet:import-key',
  SECURITY_STATUS: 'security:status',
  SECURITY_UNLOCK: 'security:unlock',
  SECURITY_LOCK: 'security:lock',
  SECURITY_SET_PASSWORD: 'security:set-password',
  SECURITY_REMOVE_PASSWORD: 'security:remove-password',
  SECURITY_FORGET_PASSWORD: 'security:forget-password',
  SECURITY_CHANGED: 'security:changed', // main -> renderer push (locked, unlocked, password set or removed)
  WALLET_CHANGED: 'wallet:changed', // main -> renderer push (balance refreshed / wallet replaced)

  // Events
  EVENTS_LIST: 'events:list',
  EVENTS_CHANGED: 'events:changed', // main -> renderer push

  // Earnings ledger
  EARNINGS_SUMMARY: 'earnings:summary',
  EARNINGS_NODES: 'earnings:nodes',
  EARNINGS_PAYOUTS: 'earnings:payouts',
  EARNINGS_MONTHS: 'earnings:months',
  EARNINGS_EXPORT: 'earnings:export',
  EARNINGS_PAYMENTS: 'earnings:payments',
  EARNINGS_FEES: 'earnings:fees',
  EARNINGS_VERIFY_RECEIPTS: 'earnings:verifyReceipts',
  EARNINGS_CANCEL_RECEIPT_CHECK: 'earnings:cancelReceiptCheck',
  EARNINGS_RECEIPT_CHECK_PROGRESS: 'earnings:receiptCheckProgress',
  EARNINGS_SUBSCRIPTIONS: 'earnings:subscriptions',
  REPORT_HISTORY: 'report:history',
  REPORT_TABLE_EXPORT: 'report:table-export',
  USAGE_SUMMARY: 'usage:summary',
  USAGE_NODES: 'usage:nodes',
  USAGE_SESSIONS: 'usage:sessions',
  USAGE_USERS: 'usage:users',
  USAGE_MONTHS: 'usage:months',
  USAGE_EXPORT: 'usage:export',

  // SSH helpers for remote deploy
  SSH_TEST: 'ssh:test',
  SSH_FORGET_HOST_KEY: 'ssh:forget-host-key',

  // Deploy lifecycle
  DEPLOY_START: 'deploy:start',
  DEPLOY_CAPABILITIES: 'deploy:capabilities',
  DEPLOY_CANCEL: 'deploy:cancel',
  DEPLOY_STATUS: 'deploy:status',
  DEPLOY_PROGRESS: 'deploy:progress', // main -> renderer push

  // Node management
  NODES_LIST: 'nodes:list',
  NODES_OTHER_LOCAL: 'nodes:other-local',
  NODES_GET: 'nodes:get',
  NODES_RESTART: 'nodes:restart',
  NODES_STOP: 'nodes:stop',
  NODES_START: 'nodes:start',
  NODES_REMOVE: 'nodes:remove',
  NODES_LOGS: 'nodes:logs',
  /** The node page shown in the window (or null): background rounds read only that node's log tail. */
  NODES_VIEWING: 'nodes:viewing',
  NODES_EXPORT_LOGS: 'nodes:export-logs',
  NODES_STATUS: 'nodes:status',
  NODES_HISTORY: 'nodes:history',
  NODES_WITHDRAW: 'nodes:withdraw',
  NODES_BACKUP_MNEMONIC: 'nodes:backup-mnemonic',
  NODES_EXPORT_KEY: 'nodes:export-key',
  NODES_EXPORT_MNEMONIC: 'nodes:export-mnemonic',
  NODES_REVEAL_MNEMONIC: 'nodes:reveal-mnemonic',
  NODES_UPDATE_PRICING: 'nodes:update-pricing',
  NODES_PUBLISH_SPECS: 'nodes:publish-specs',
  NODES_REAP_STUCK: 'nodes:reap-stuck',
  NODES_SET_PROTOCOL: 'nodes:set-protocol',
  NODES_SET_PROTOCOLS: 'nodes:set-protocols',
  NODES_SET_HANDSHAKE_DNS: 'nodes:set-handshake-dns',
  CHAIN_HOST_SET: 'chain-host:set',
  CHAIN_HOST_GET: 'chain-host:get',
  NODES_REDEEM: 'nodes:redeem',
  NODES_RELIST: 'nodes:relist',
  NODES_WITHDRAW_BOND: 'nodes:withdraw-bond',
  NODES_RETRY_REMOVAL: 'nodes:retry-removal',
  NODES_FORGET_SERVER: 'nodes:forget-server',
  NODES_TEST: 'nodes:test',
  NODES_SWEEP_TEST_CHANNELS: 'nodes:sweep-test-channels',
  TEST_ESCROW_STATUS: 'test-escrow:status',
  TEST_ESCROW_RECLAIM: 'test-escrow:reclaim',
  NODES_SESSIONS: 'nodes:sessions',
  NODES_CLOSE_SESSION: 'nodes:close-session',
  NODES_POSITIONS: 'nodes:positions',
  NODES_REDEMPTIONS: 'nodes:redemptions',
  NODES_INSPECT: 'nodes:inspect',
  NODES_DAEMON: 'nodes:daemon',
  PROGRAM_STATUS: 'program:status',
  NODES_RECONNECT: 'nodes:reconnect',
  SSH_LOGINS_LIST: 'ssh-logins:list',
  SSH_LOGINS_FORGET: 'ssh-logins:forget',
  NODES_DISCOVER: 'nodes:discover',
  NODES_DISCOVERED: 'nodes:discovered',
  NETWORK_NODES: 'network:nodes',
  NODES_ADOPT_HOST: 'nodes:adopt-host',
  NODES_RECOVERY_SERVERS: 'nodes:recovery-servers',
  NODES_SSH_STATUS: 'nodes:ssh-status',
  NODES_LEASES: 'nodes:leases',
  NODES_CHANGED: 'nodes:changed', // main -> renderer push
  NODES_LIVE_STATUS: 'nodes:live-status', // main -> renderer push (per-node)

  // CLI server (local pipe / unix socket)
  CLI_STATUS: 'cli:status',
  CLI_START: 'cli:start',
  CLI_STOP: 'cli:stop',
  CLI_RUN: 'cli:run',
  CLI_COMMANDS: 'cli:commands',
  CLI_EXEC: 'cli:exec',
  CLI_OPEN_POWERSHELL: 'cli:open-powershell',
  CLI_STATE_CHANGED: 'cli:state-changed', // main -> renderer push
  CLI_STREAM: 'cli:stream', // main -> renderer push
} as const;

export type IPCChannel = (typeof IPC)[keyof typeof IPC];

/** Who currently holds the single-active-client lock on the CLI server. */
export type CliClientKind = 'app' | 'shell' | 'agent';

export type CliServerStatus = 'off' | 'app-active' | 'shell-active' | 'agent-active';

export interface CliServerState {
  status: CliServerStatus;
  /** Filesystem path to the named pipe / unix socket, when running. */
  endpoint: string | null;
  /** When the active session was opened (ISO). */
  sessionStartedAt: string | null;
  /** Path to the discovery file the binary reads to find the endpoint. */
  discoveryPath: string | null;
  /** Last error from the server (start failure, etc.). */
  error: string | null;
}

/**
 * Stream events broadcast to the in-app CLI screen. Mirrors what an
 * external PowerShell / agent client sees on stdout.
 */
export interface CliStreamEvent {
  /** Wallet connected when the command started, for the in-app console. */
  wallet?: string | null;
  /** Monotonic per-session id so clients can dedupe. */
  seq: number;
  /** ISO timestamp. */
  ts: string;
  /** Originating client. `system` is the server itself (state changes). */
  source: CliClientKind | 'system';
  /** What the line represents. */
  kind: 'input' | 'ok' | 'err' | 'info';
  /** Already-formatted text. JSON is pretty-printed before broadcast. */
  text: string;
}

export interface CliRunRequest {
  /** Raw command line, e.g. `nodes.history abc --window 1h`. */
  line: string;
}

export interface CliRunResult {
  ok: boolean;
  /** Pretty-printed response text. Empty when ok===false. */
  text: string;
  error?: string;
}

// ─── NM032: Recover nodes (views shared with the renderer) ───

/** A node found from the wallet's funding history that the list does not hold (view only). */
export interface DiscoveredNodeView {
  country?: string;
  operatorAddress: string;
  moniker: string;
  fundTx: string;
  fundedAt: string;
  nodePda?: string;
  chainNodeIdHex?: string;
  chainStatus?: number;
  host?: string;
  noNodeOnChain?: boolean;
  /** Listed, but its node account could not be read (RPC busy, or history check only): not confirmed live. */
  unverified?: boolean;
  checkedAt?: string;
}

export interface RecoveryServerView {
  pendingRemoval?: boolean;
  simulationExample?: string;
  host: string;
  port: number;
  listedWaiting: number;
  discovered: number;
  connected: boolean;
}

export type RecoveryHostOutcome = 'reconnected' | 'wrong-login' | 'not-answering' | 'host-key-changed' | 'no-node-found' | 'error';

export interface AdoptHostResultView {
  host: string;
  outcome: RecoveryHostOutcome;
  message: string;
  adopted: string[];
  alreadyListed: string[];
  skipped: Array<{ home: string; reason: string }>;
  saved?: boolean;
  saveError?: string;
}

/** One node account on chain, as the homepage globe needs it. */
export interface NetworkNode {
  /** Node PDA. */
  address: string;
  owner: string;
  /** Two-letter country the node put on chain ('' when unset). */
  country: string;
  listed: boolean;
  /** Protocol bitmask as stored on chain. */
  protocols: number;
}

/** Every node account the program holds, read in one chain call. */
export interface NetworkSnapshot {
  nodes: NetworkNode[];
  /** Epoch ms of the chain read. */
  fetchedAt: number;
}

/** What the window gets of the snapshot (shared/network-view.ts): listed nodes; owner and address on its own only. */
export interface NetworkView {
  nodes: Array<Pick<NetworkNode, 'country' | 'listed'> & Partial<Pick<NetworkNode, 'address' | 'owner'>>>;
  fetchedAt: number;
  /** Node accounts read, listed or not. */
  accounts: number;
}

export interface DiscoverResultView {
  found: DiscoveredNodeView[];
  fundedOnly: number;
  alreadyManaged: number;
  scannedTxs: number;
  /** Names of nodes put back in the list with their key, from the wallet phrase. */
  recovered?: string[];
  /** Names of removals picked up again: their bond or balance returns to the wallet. */
  finishing?: string[];
  /** Part of the search could not be read. What was found is right, but there may be more. */
  incomplete?: string;
}

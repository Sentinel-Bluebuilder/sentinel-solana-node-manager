/**
 * Sentinel dVPN on Solana — devnet constants + small helpers.
 *
 * The dvpn program and the tDVPN mint (Token-2022, 6 decimals) are fixed for
 * the devnet build of the node image (`docker/dvpnd.Dockerfile` link-time
 * ldflags). The app never re-implements the program: instructions go through
 * `dvpnctl` inside the image (see dvpnctl.ts). These constants exist for the
 * parts the app does natively — balances, transfers, PDAs, explorer links.
 */

import { MULTI_PROTOCOL_MIN_IMAGE, imageRunsMultiProtocol, prebuiltImageVersion } from '../../shared/node-image';
import { PREBUILT_IMAGE_TAG } from './prebuilt-image';

export const CLUSTER = 'devnet' as const;
export const PROGRAM_ID = 'J52dyXW3a6mkatvrQct3fo6dA9vqUtcsdBt5gGqrTBXs';
export const MINT = 'Hen2LVP6KooGaXEvdSyCHWghsEY4gLLn7wix8z6zHFSa';
export const TOKEN_2022_PROGRAM = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
export const MEMO_PROGRAM = 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr';
/** Solana devnet genesis hash — the chain-identity check (replaces Cosmos chain-id). */
export const DEVNET_GENESIS_HASH = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';

export const DISPLAY = 'tDVPN';
export const DECIMALS = 6;
export const LAMPORTS_PER_SOL = 1_000_000_000;

/** Bond the program requires per node (`minNodeBond` = 1 tDVPN). */
export const NODE_BOND_BASE = 1_000_000;

export const DEFAULT_PRIORITY_FEE_MICRO_LAMPORTS = 0;

/**
 * Public devnet RPC. Every sentinel-solana devnet suite passed on it; it 429s
 * under bursts, so every call site retries with backoff (solana-client.ts).
 * Settings can add dedicated endpoints in front of it.
 */
export const DEFAULT_RPC_POOL: readonly string[] = ['https://api.devnet.solana.com'];

// ─── Protocols ───

export type ServiceType = 'wireguard' | 'amneziawg' | 'v2ray' | 'xray' | 'openvpn' | 'hysteria2';

export interface ProtocolInfo {
  type: ServiceType;
  label: string;
  /**
   * On-chain protocol bit: each driver's `protocolBit` in sentinel-go-sdk (cb33 / public
   * 26de5240: wireguard 1<<0, v2ray 1<<1, openvpn 1<<2, amneziawg 1<<3, xray 1<<4,
   * hysteria2 1<<5). The daemon writes its own value at start-up, and protocol switches
   * wait for it, so this must match the daemon's build.
   */
  bit: number;
  /** One-line description for the picker. */
  blurb: string;
  /**
   * How the public listener(s) are declared in `<home>/node/<type>/config.toml`:
   * `listen_port` → a single top-level key; `inbounds` → each `[[inbounds]] port`.
   */
  portLayout: 'listen_port' | 'inbounds';
}

export const PROTOCOLS: readonly ProtocolInfo[] = [
  { type: 'wireguard', label: 'WireGuard', bit: 1, portLayout: 'listen_port', blurb: 'Fast kernel VPN over UDP. The default choice.' },
  { type: 'amneziawg', label: 'AmneziaWG', bit: 8, portLayout: 'listen_port', blurb: 'WireGuard with obfuscated handshakes, harder for censors to fingerprint.' },
  { type: 'v2ray', label: 'V2Ray', bit: 2, portLayout: 'inbounds', blurb: 'Proxy over TCP / WebSocket / gRPC. Looks like ordinary web traffic.' },
  { type: 'xray', label: 'Xray', bit: 16, portLayout: 'inbounds', blurb: 'Faster V2Ray fork (VLESS / VMess / Trojan over TCP, WS, gRPC).' },
  { type: 'openvpn', label: 'OpenVPN', bit: 4, portLayout: 'listen_port', blurb: 'The classic VPN, supported by almost every device.' },
  { type: 'hysteria2', label: 'Hysteria2', bit: 32, portLayout: 'listen_port', blurb: 'QUIC-based, built for lossy and long-distance links.' },
];

export function protocolInfo(type: string): ProtocolInfo {
  const p = PROTOCOLS.find((x) => x.type === type);
  if (!p) throw new Error(`Unknown protocol "${type}". Expected one of: ${PROTOCOLS.map((x) => x.type).join(', ')}.`);
  return p;
}

export function protocolFromBits(bits: number): ProtocolInfo | undefined {
  return PROTOCOLS.find((p) => (bits & p.bit) !== 0);
}

/** Ports per node: api + up to 3 public service listeners (Xray renders 3 inbounds) + spare. */
export const PORT_BLOCK_SIZE = 5;

// ─── Several protocols on one node ───
// A node can serve several protocols at once once its dvpnd reads `services = [...]` (plan
// `playful-sleeping-blossom`, daemon tag fork-cb33-5-multiproto, node image 0.3.8). The chain needs
// no change: `protocols` is a bitmask. Until that image is pinned the app offers one protocol only.

export { MULTI_PROTOCOL_MIN_IMAGE, imageRunsMultiProtocol, prebuiltImageVersion };

/**
 * True when this build deploys several protocols per node: the pinned node image runs them.
 * `SNM_MULTI_PROTOCOL=1` turns it on for a test build running against a multi-protocol dev image.
 */
export const MULTI_PROTOCOL_READY = process.env.SNM_MULTI_PROTOCOL === '1' || imageRunsMultiProtocol(PREBUILT_IMAGE_TAG);

/**
 * Why `node` cannot take several protocols, or null when it can. A node on an older prebuilt image
 * can: the protocol change recreates it on the pinned image. A source-built image cannot be judged.
 */
export function multiProtocolBlocker(node: { imageTag?: string }): string | null {
  if (!MULTI_PROTOCOL_READY) return 'This version runs one protocol per node.';
  if (process.env.SNM_MULTI_PROTOCOL === '1') return null;
  if (prebuiltImageVersion(node.imageTag)) return null;
  return `This node runs a source-built image (${node.imageTag ?? 'unknown'}). Several protocols need the prebuilt node image ${MULTI_PROTOCOL_MIN_IMAGE} or later: redeploy the node with the prebuilt image first.`;
}

/**
 * Public ports a protocol takes in a multi-protocol node's block: one for a `listen_port` protocol,
 * three for an `inbounds` protocol (Xray renders three inbounds; REALITY is stripped, so two are used).
 */
export function protocolPortNeed(type: ServiceType): number {
  return protocolInfo(type).portLayout === 'listen_port' ? 1 : 3;
}

/**
 * The protocols a node is asked to serve, checked: known names, no repeats, at least one. Order is
 * kept: the first is the primary, which old clients connect to.
 */
export function normalizeProtocols(types: readonly string[]): ServiceType[] {
  if (!Array.isArray(types) || types.length === 0) throw new Error('Pick at least one protocol.');
  const out: ServiceType[] = [];
  for (const t of types) {
    const info = protocolInfo(t);
    if (out.includes(info.type)) throw new Error(`${info.label} is listed twice.`);
    out.push(info.type);
  }
  return out;
}

/** `wireguard,v2ray` (CLI form) as a checked protocol list, primary first. */
export function parseProtocolList(raw: string): ServiceType[] {
  return normalizeProtocols(raw.split(',').map((x) => x.trim()).filter(Boolean));
}

/** On-chain `protocols` mask for a set of protocols. */
export function protocolMask(types: readonly ServiceType[]): number {
  return types.reduce((mask, t) => mask | protocolInfo(t).bit, 0);
}

/** Every protocol an on-chain mask carries, in `PROTOCOLS` order. */
export function protocolsFromBits(bits: number): ProtocolInfo[] {
  return PROTOCOLS.filter((p) => (bits & p.bit) !== 0);
}

/** True when the port blocks [a, a+aSize) and [b, b+bSize) share a port. */
export function blocksOverlap(a: number, aSize: number, b: number, bSize: number): boolean {
  return a < b + bSize && b < a + aSize;
}

/** The protocols a stored node serves, primary first (older records carry only `serviceType`). */
export function nodeProtocols(node: { serviceType: ServiceType; serviceTypes?: ServiceType[] }): ServiceType[] {
  return node.serviceTypes?.length ? node.serviceTypes : [node.serviceType];
}

/** Ports in a stored node's block (older records: the five-port block). */
export function nodeBlockSize(node: { portCount?: number }): number {
  return node.portCount ?? PORT_BLOCK_SIZE;
}

/**
 * Size of a node's port block: api + the protocols' public ports. One protocol keeps today's
 * five-port block, so a single-protocol node can still switch to any other protocol in place.
 */
export function blockSizeFor(types: readonly ServiceType[]): number {
  if (types.length <= 1) return PORT_BLOCK_SIZE;
  return 1 + types.reduce((n, t) => n + protocolPortNeed(t), 0);
}

// ─── Units ───

export const baseToDisplay = (u: string | number | bigint): number => Number(u) / 10 ** DECIMALS;

export const displayToBase = (d: number): bigint => BigInt(Math.round(d * 10 ** DECIMALS));

export const lamportsToSol = (l: number | bigint): number => Number(l) / LAMPORTS_PER_SOL;

export const solToLamports = (s: number): number => Math.round(s * LAMPORTS_PER_SOL);

export function explorerTx(sig: string): string {
  return `https://explorer.solana.com/tx/${sig}?cluster=${CLUSTER}`;
}

export function explorerAddress(addr: string): string {
  return `https://explorer.solana.com/address/${addr}?cluster=${CLUSTER}`;
}

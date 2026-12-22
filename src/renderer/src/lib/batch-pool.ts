// ─── Batch deploy scheduling ───
// Several servers deploy at the same time; one server never runs two deploys at once (the main
// process refuses a second deploy to a host that is mid-deploy, deploy.ts lockKey). Solana has no
// per-wallet sequence numbers, so funding transactions from one wallet may go out side by side.

/** Parallel deploy choices offered on the batch screen. 1 = the old one-at-a-time behaviour. */
export const PARALLEL_CHOICES = [1, 5, 10, 20] as const;
export const DEFAULT_PARALLEL = 10;
/** SSH tests at once for "Test all" (a handshake is cheap, but not 1,000 at a time). */
export const TEST_PARALLEL = 20;

/** What one node takes from the app wallet (deploy.ts: NODE_SEED_SOL 0.05 + DEPLOY_SOL_BUFFER 0.01, 1 tDVPN bond). */
export const SOL_PER_NODE = 0.06;
export const DVPN_PER_NODE = 1;

export interface PoolItem {
  id: string;
  /** Hosts compare case-insensitively, whitespace trimmed. */
  host: string;
}

/**
 * Run `run(item)` for every item, at most `limit` at a time and never two items with the same host
 * at once. Items keep their order as far as the host rule allows. `stopped()` is checked before each
 * start: a stop lets running items finish and starts nothing new. Resolves when everything started has
 * settled; a rejected `run` does not stop the others (the caller records the failure on its row).
 */
export async function runHostPool<T extends PoolItem>(
  items: readonly T[],
  limit: number,
  run: (item: T) => Promise<void>,
  stopped: () => boolean = () => false,
): Promise<void> {
  const max = Math.max(1, Math.floor(limit));
  const pending = [...items];
  const busyHosts = new Set<string>();
  const running = new Set<Promise<void>>();
  const hostOf = (item: T) => item.host.trim().toLowerCase();

  const startable = (): T | undefined => {
    const idx = pending.findIndex((item) => !busyHosts.has(hostOf(item)));
    return idx < 0 ? undefined : pending.splice(idx, 1)[0];
  };

  for (;;) {
    while (!stopped() && running.size < max) {
      const item = startable();
      if (!item) break;
      const host = hostOf(item);
      busyHosts.add(host);
      const task: Promise<void> = Promise.resolve()
        .then(() => run(item))
        .catch((err: unknown) => {
          console.warn('[batch] deploy failed', item.id, (err as Error)?.message ?? err);
        })
        .finally(() => {
          busyHosts.delete(host);
          running.delete(task);
        });
      running.add(task);
    }
    if (running.size === 0) return;
    await Promise.race(running);
  }
}

/** What a batch of `nodes` needs from the wallet, and whether the balances cover it. A balance that was not read (undefined) does not stop a batch: each deploy checks again. */
export function batchFunding(nodes: number, sol: number | undefined, dvpn: number | undefined): {
  needSol: number;
  needDvpn: number;
  ok: boolean;
  /** How many of the batch's nodes the wallet covers (the smaller of the two limits). */
  affordable: number;
} {
  const needSol = Number((nodes * SOL_PER_NODE).toFixed(9));
  const needDvpn = nodes * DVPN_PER_NODE;
  const solOk = sol === undefined || sol >= needSol;
  const affordable = Math.min(
    nodes,
    sol === undefined ? nodes : Math.floor(sol / SOL_PER_NODE),
    dvpn === undefined ? nodes : Math.floor(dvpn / DVPN_PER_NODE),
  );
  return { needSol, needDvpn, ok: solOk && (dvpn === undefined || dvpn >= needDvpn), affordable: Math.max(0, affordable) };
}

/** Most rows (nodes) one batch takes, by paste or Add host. */
export const MAX_BATCH_ROWS = 1000;

const hostKey = (host: string) => host.trim().toLowerCase();

/** First port of the first node on a server; each further node on that server takes the next block. */
export const FIRST_NODE_PORT = 41000;

/** A port block already in use on a server: a node deployed there, with its own size (5 for one protocol). */
export interface PortBlock {
  port: number;
  size: number;
}
export interface ServerBlock extends PortBlock {
  host: string;
}

/** Removal stages before the container is stopped: the node still holds its ports. */
const HOLDS_PORTS = new Set<string | undefined>([undefined, 'redeem', 'stop']);

/**
 * The port blocks of the nodes already on servers (phase 4b-D, D1): before, batch rows counted only each other, so the
 * first row on a server that already ran a node got 41000 and the deploy refused it. Each block keeps its own size: an
 * old single-protocol node takes 5 ports, a multi-protocol one its `portCount`.
 */
export function serverBlocks(
  nodes: ReadonlyArray<{ target: string; host?: string; port: number; portCount?: number; removalStage?: string }>,
): ServerBlock[] {
  return nodes
    .filter((n) => n.target === 'remote' && !!n.host?.trim() && HOLDS_PORTS.has(n.removalStage))
    .map((n) => ({ host: hostKey(n.host!), port: n.port, size: n.portCount ?? 5 }));
}

const overlaps = (a: number, aSize: number, b: number, bSize: number) => a < b + bSize && b < a + aSize;

/**
 * Default first port for a new row: blocks count per server, not across the whole list, so the 900th
 * row on a fresh server still starts at 41000. `taken` is the first ports of other rows on that host (each
 * `blockSize` long); `existing` the blocks of nodes already deployed there, each with its own size.
 */
export function nextPortForHost(taken: readonly number[], blockSize: number, existing: readonly PortBlock[] = []): number {
  const used: PortBlock[] = [...taken.map((port) => ({ port, size: blockSize })), ...existing];
  for (let port = FIRST_NODE_PORT; port + blockSize - 1 <= 65535; port += blockSize) {
    if (!used.some((b) => overlaps(port, blockSize, b.port, b.size))) return port;
  }
  return FIRST_NODE_PORT;
}

/**
 * The one-server SSH deploy (phase 4b-D, D2): before, it always offered 41000, so on a server already running a node
 * the deploy was refused ("Ports overlap") with nothing said beforehand. `suggested` is the first free block there;
 * `clash` the node block a typed `port` overlaps, if any.
 */
export function singleServerPort(
  nodes: Parameters<typeof serverBlocks>[0],
  host: string,
  blockSize: number,
  port?: number,
): { suggested: number; clash?: PortBlock } {
  const key = hostKey(host);
  const onServer: PortBlock[] = key ? serverBlocks(nodes).filter((b) => b.host === key).map(({ port: p, size }) => ({ port: p, size })) : [];
  const clash = port === undefined ? undefined : onServer.find((b) => overlaps(port, blockSize, b.port, b.size));
  return { suggested: nextPortForHost([], blockSize, onServer), ...(clash ? { clash } : {}) };
}

/** Highest first port a block fits under: 65535 is the last port, so a bigger block starts lower. */
export function maxFirstPort(blockSize: number): number {
  return 65535 - blockSize + 1;
}

export interface PortRow {
  id: string;
  host: string;
  nodePort: number;
}

/** Rows whose port blocks overlap another row on the same server (rows without a server are not compared). */
export function overlappingRowIds(rows: readonly PortRow[], blockSize: number, existing: readonly ServerBlock[] = []): Set<string> {
  const out = new Set<string>();
  // A row on the ports of a node already deployed on that server.
  for (const r of rows) {
    const key = hostKey(r.host);
    if (key && existing.some((b) => b.host === key && overlaps(r.nodePort, blockSize, b.port, b.size))) out.add(r.id);
  }
  for (let i = 0; i < rows.length; i++) {
    for (let j = i + 1; j < rows.length; j++) {
      const a = rows[i];
      const b = rows[j];
      if (!hostKey(a.host) || hostKey(a.host) !== hostKey(b.host)) continue;
      if (a.nodePort < b.nodePort + blockSize && b.nodePort < a.nodePort + blockSize) {
        out.add(a.id);
        out.add(b.id);
      }
    }
  }
  return out;
}

/**
 * New first ports for rows whose block now overlaps an earlier row on the same server, or no longer fits under 65535:
 * more protocols make every block bigger (5 ports for one protocol, 11 for all six), and a server typed into a row
 * may already carry other rows. Earlier rows keep their ports; `movable` says which rows may move (not ones deploying
 * or deployed). Returns only the rows that move.
 */
export function respacePorts(
  rows: readonly PortRow[],
  blockSize: number,
  movable: (id: string) => boolean = () => true,
  existing: readonly ServerBlock[] = [],
): Map<string, number> {
  const moved = new Map<string, number>();
  const taken = new Map<string, number[]>();
  rows.forEach((row, i) => {
    const key = hostKey(row.host);
    if (!key) return;
    const used = taken.get(key) ?? [];
    const onServer = existing.filter((b) => b.host === key);
    const clash = used.some((p) => overlaps(row.nodePort, blockSize, p, blockSize)) || onServer.some((b) => overlaps(row.nodePort, blockSize, b.port, b.size));
    const tooHigh = row.nodePort > maxFirstPort(blockSize);
    let port = row.nodePort;
    if ((clash || tooHigh) && movable(row.id)) {
      // Clear of the rows above and of the rows below too, which keep their ports when they fit.
      const later = rows.slice(i + 1).filter((r) => hostKey(r.host) === key).map((r) => r.nodePort);
      port = nextPortForHost([...used, ...later], blockSize, onServer);
      moved.set(row.id, port);
    }
    used.push(port);
    taken.set(key, used);
  });
  return moved;
}

/** Above this many nodes in one batch, the free public devnet RPC rate-limits the deploys. */
export const PUBLIC_RPC_BATCH_LIMIT = 20;
const PUBLIC_RPC_HOSTS = ['api.devnet.solana.com'];

/** True when every configured RPC is the free public one (or none is set, which means it). */
export function usesOnlyPublicRpc(urls: readonly string[] | undefined): boolean {
  if (!urls || urls.length === 0) return true;
  return urls.every((u) => PUBLIC_RPC_HOSTS.some((h) => u.toLowerCase().includes(h)));
}

// ─── CSV import ───

export interface BatchLine {
  host: string;
  username: string;
  sshPort: number;
  moniker?: string;
  /** Undefined = the app picks the next free range on that server. */
  nodePort?: number;
}

export interface BatchLineProblem {
  /** Line number in the pasted text, counted from 1 with empty lines included. */
  line: number;
  kind: 'host' | 'ssh-port' | 'node-port';
  value: string;
}

const wholeNumber = (text: string, min: number, max: number): number | undefined => {
  const n = /^\d+$/.test(text) ? Number(text) : NaN;
  return n >= min && n <= max ? n : undefined;
};

/**
 * One CSV line into trimmed cells, as spreadsheets write it: a cell in double quotes may hold commas, and "" inside
 * it is one quote (H4: a quoted export imported nothing, "22" was read with its quotes).
 */
function csvCells(line: string): string[] {
  const cells: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quoted) {
      if (c === '"' && line[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"' && !cell.trim()) {
      cell = '';
      quoted = true;
    } else if (c === ',') {
      cells.push(cell.trim());
      cell = '';
    } else cell += c;
  }
  cells.push(cell.trim());
  return cells;
}

/**
 * Read pasted lines of "host, user, sshPort, moniker, nodePort". Only the host is required. A value
 * that is there but cannot be used is reported, never replaced by a default.
 */
export function parseBatchCsv(text: string, maxNodePort: number): { lines: BatchLine[]; problems: BatchLineProblem[] } {
  const lines: BatchLine[] = [];
  const problems: BatchLineProblem[] = [];
  let first = true;
  text.split(/\r?\n/).forEach((raw, index) => {
    if (!raw.trim()) return;
    const [host = '', username = '', ssh = '', moniker = '', port = ''] = csvCells(raw.replace(/^\uFEFF/, ''));
    const header = first && host.toLowerCase() === 'host' && (username === '' || /^user(name)?$/i.test(username));
    first = false;
    if (header) return;
    const line = index + 1;
    const sshPort = ssh === '' ? 22 : wholeNumber(ssh, 1, 65535);
    const nodePort = port === '' ? undefined : wholeNumber(port, 1024, maxNodePort);
    if (!host) problems.push({ line, kind: 'host', value: raw.trim() });
    else if (sshPort === undefined) problems.push({ line, kind: 'ssh-port', value: ssh });
    else if (port !== '' && nodePort === undefined) problems.push({ line, kind: 'node-port', value: port });
    else lines.push({ host, username: username || 'root', sshPort, moniker: moniker || undefined, nodePort });
  });
  return { lines, problems };
}

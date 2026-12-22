import type Database from 'better-sqlite3';
import type {
  AppEvent, ChainHealth, DeployedNode, LiveSystemStats, LocalSystemReport, MetricsSample, MetricsWindow,
} from '../../src/shared/types';
import type { RpcUsage } from '../../src/shared/rpc-usage';

const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;
const slot = 15 * minute;
const windows: Record<MetricsWindow, number> = { '1h': hour, '24h': day, '7d': 7 * day, '30d': 30 * day };
export const sampleSlot = 432_615_882;
export const sampleDockerDesktop = { installed: true, startable: true };

export function sampleSystemReport(platform: NodeJS.Platform, dockerReachable: boolean): LocalSystemReport {
  return {
    osCompatible: true,
    osLabel: platform === 'win32' ? 'Windows 11 Pro' : platform === 'darwin' ? 'macOS 15' : 'Ubuntu 24.04 LTS',
    arch: platform === 'darwin' ? 'arm64' : 'x64',
    platform,
    memoryMb: 32_768,
    memoryOk: true,
    memoryHardware: platform === 'darwin' ? { type: 'LPDDR5' }
      : platform === 'win32' ? { manufacturer: 'Timetec', type: 'DDR4' }
      : { manufacturer: 'Corsair', type: 'DDR4' },
    freeMemoryMb: 21_504,
    cpuModel: platform === 'darwin' ? 'Apple M2 Pro' : 'AMD Ryzen 7 5700G',
    cpuCores: platform === 'darwin' ? 12 : 16,
    cpuSpeedMhz: 3_800,
    diskFreeGb: 281.6,
    diskOk: true,
    dockerInstalled: true,
    dockerVersion: '28.5.1',
    dockerReachable,
    dockerReason: dockerReachable ? undefined : 'desktop-not-running',
    dockerDesktop: sampleDockerDesktop,
    wsl2Backend: platform === 'win32',
    cqap: 'enabled',
  };
}

export function sampleSystemStats(report: LocalSystemReport, now: number): LiveSystemStats {
  const tick = Math.floor(now / 1_000);
  const usedMemoryMb = report.memoryMb - report.freeMemoryMb + tick % 240;
  const cpuPerCorePct = Array.from({ length: report.cpuCores }, (_, i) => 12 + (tick + i * 13) % 46);
  return {
    ts: now, usedMemoryMb, freeMemoryMb: report.memoryMb - usedMemoryMb, totalMemoryMb: report.memoryMb,
    cpuPerCorePct, cpuLoadPct: cpuPerCorePct.reduce((sum, value) => sum + value, 0) / cpuPerCorePct.length,
  };
}

export const sampleChainHealth = (urls: string[]): ChainHealth[] => urls.map((rpcUrl, index) => ({
  rpcUrl, reachable: true, latencyMs: 37 + index * 12, chainId: 'devnet', blockHeight: sampleSlot - index,
}));

export function sampleRpcUsage(urls: string[], now: number): RpcUsage {
  return {
    fromMemory: 748,
    servers: urls.map((url, index) => {
      const methods = {
        getMultipleAccounts: { calls: 60 + index * 4, refused: 0, failed: 0 },
        getBalance: { calls: 14 + index, refused: 0, failed: 0 },
        getLatestBlockhash: { calls: 8, refused: 0, failed: 0 },
      };
      const calls = Object.values(methods).reduce((total, method) => total + method.calls, 0);
      return {
        host: new URL(url).host, day: new Date(now).toISOString().slice(0, 10),
        calls, refused: 0, failed: 0, credits: calls, methods,
        lanes: { transaction: methods.getLatestBlockhash.calls, user: methods.getBalance.calls, background: methods.getMultipleAccounts.calls },
        lastOkAt: now - 2_000, latencyMs: 37 + index * 12,
      };
    }),
  };
}

export function sampleNodeEvents(node: DeployedNode, wallet: string | undefined): AppEvent[] {
  const common = { relatedNodeId: node.id, subtitle: node.moniker, wallet };
  const events: AppEvent[] = [
    { ...common, id: node.id + '-deploy', kind: 'deploy-succeeded', title: 'Node deployed', timestamp: node.createdAt, txHash: node.openTx },
  ];
  if (node.specsTxHash && node.specsPublishedAt) {
    const timestamp = new Date(node.specsPublishedAt).toISOString();
    events.push(
      { ...common, id: node.id + '-specs', kind: 'specs-reported', title: 'Hardware specs published', timestamp, txHash: node.specsTxHash },
      { ...common, id: node.id + '-test', kind: 'node-test-passed', title: 'Node connection test passed', timestamp },
    );
  }
  return events;
}

export function sampleNodeLogs(node: DeployedNode, end: number, sessions: number): string[] {
  const started = end - 36 * minute;
  const entry = (at: number, level: string, message: string, fields = {}) =>
    JSON.stringify({ time: new Date(at).toISOString(), level, message, ...fields });
  const lines = [
    entry(started, 'info', 'Node configuration loaded', { port: node.port, node: node.moniker }),
    entry(started + 650, 'info', 'Solana devnet node account read', { slot: sampleSlot }),
    entry(started + 1_500, 'info', 'VPN listeners initialized', { protocols: node.serviceTypes ?? [node.serviceType] }),
  ];
  for (let check = 0; check < 6; check += 1) {
    const at = started + (check * 5 + 1) * minute;
    lines.push(
      entry(at, 'debug', 'Status requested', { 'grpc.method': 'QueryNodeStatus', 'grpc.code': 'OK', 'grpc.time_ms': 9 + check }),
      entry(at + 20_000, 'info', 'Transfer counters collected', { sessions }),
      entry(at + 40_000, 'debug', 'Payment channels read', { checked: sessions + 2 }),
      entry(at + minute, 'info', 'Solana listing refreshed', { slot: sampleSlot - (6 - check) * 750 }),
      entry(at + 2 * minute, 'debug', 'Metrics sample written', { port: node.port }),
    );
  }
  lines.push(node.status === 'online'
    ? entry(end, 'info', 'VPN listeners ready', { sessions, protocols: node.serviceTypes ?? [node.serviceType] })
    : entry(end, 'info', 'Node container stopped'));
  return lines;
}

/** Keep the graph on the ledger clock. Read only the selected node and aggregate longer windows on demand. */
export function sampleNodeHistory(db: Database.Database, node: DeployedNode, window: MetricsWindow, end: number): MetricsSample[] {
  const duration = windows[window];
  if (!duration) return [];
  const start = end - duration;
  const firstSlot = Math.ceil(start / slot) * slot;
  const rows = db.prepare(`
    WITH traffic AS (
      SELECT slot_ts, SUM(rx) rx, SUM(tx) tx FROM use_slots
      WHERE node_id = @id AND slot_ts >= @start AND slot_ts <= @end GROUP BY slot_ts
    )
    SELECT t.slot_ts ts, t.rx, t.tx, COALESCE(e.earned, 0) earned
    FROM traffic t LEFT JOIN earn_slots e ON e.node_id = @id AND e.slot_ts = t.slot_ts
    ORDER BY t.slot_ts
  `).all({ id: node.id, start: firstSlot, end }) as { ts: number; rx: number; tx: number; earned: number }[];
  const sessions = db.prepare(`
    SELECT started, time_to FROM use_sessions WHERE node_id = ? AND time_to >= ? AND started <= ?
  `).all(node.id, Math.floor(start / 1_000), Math.floor(end / 1_000)) as { started: number; time_to: number }[];
  let received = 0;
  let sent = 0;
  let earnings = 0;
  return rows.map(row => {
    received += row.rx;
    sent += row.tx;
    earnings += row.earned;
    const through = Math.min(row.ts + slot, end) / 1_000;
    const peers = sessions.filter(session => session.started <= through && session.time_to >= row.ts / 1_000).length;
    return {
      nodeId: node.id, ts: row.ts, peers, bytesIn: received, bytesOut: sent, earningsUdvpn: earnings,
      reachable: node.status === 'online', chainHeight: sampleSlot - Math.floor((end - row.ts) / 400),
      transfer: { received: row.rx, sent: row.tx },
    };
  });
}

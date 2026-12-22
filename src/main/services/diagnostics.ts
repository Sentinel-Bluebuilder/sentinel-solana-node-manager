import { app } from 'electron';
import fs from 'node:fs/promises';
import path from 'node:path';
import AdmZip from 'adm-zip';
import { readStore } from './store';
import { rpcUsageToday } from './background';
import { getSettings, redactSettings } from './settings';
import { log, redactText } from './logger';
import { eventsOf, knownNodeWallets, nodeBelongsTo } from './wallet-scope';
import type { NodeLogExportRequest, WalletState } from '../../shared/types';

/**
 * Diagnostics bundle shared by the GUI (save dialog) and the CLI (temp dir):
 * The connected wallet's sanitized records, redacted settings, and build metadata.
 * Device-wide logs have no wallet ownership and are left out.
 */
export async function writeDiagnosticsZip(targetZip: string, expected?: WalletState | null): Promise<void> {
  const store = await readStore();
  const session = store.wallet;
  if (expected !== undefined && session !== expected) throw new Error('The connected wallet changed. Check the wallet and try again.');
  const wallet = store.wallet?.address;
  const marks = knownNodeWallets(store);
  const sanitizedStore = {
    wallet: session ? { address: session.address, createdAt: session.createdAt, secretKind: session.secretKind } : null,
    nodes: (wallet ? store.nodes.filter((node) => nodeBelongsTo(node, wallet, store)) : []).map((n) => ({
      id: n.id,
      moniker: n.moniker,
      target: n.target,
      status: n.status,
      operatorAddress: n.operatorAddress,
      nodePda: n.nodePda,
      serviceType: n.serviceType,
      removalStage: n.removalStage,
      createdAt: n.createdAt,
      host: n.host,
      port: n.port,
    })),
    testChannels: wallet ? (store.testChannels ?? []).filter((channel) => channel.wallet === wallet) : [],
    eventsLast50: wallet ? eventsOf(wallet, store.events, marks).slice(0, 50) : [],
  };
  const settings = await getSettings();
  const zip = new AdmZip();
  zip.addFile(
    'meta.json',
    Buffer.from(
      JSON.stringify(
        {
          version: app.getVersion(),
          platform: process.platform,
          arch: process.arch,
          electron: process.versions.electron,
          node: process.versions.node,
          chromium: process.versions.chrome,
          ts: new Date().toISOString(),
        },
        null,
        2,
      ),
    ),
  );
  // Event texts hold raw error messages (a failed deploy quotes the RPC URL it called, API key included): the
  // bundle is made to be sent to someone else, so every text in it gets the log's scrub.
  zip.addFile('store.json', Buffer.from(JSON.stringify(sanitizedStore, (_key, value: unknown) => typeof value === 'string' ? redactText(value) : value, 2)));
  zip.addFile('rpc-usage.json', Buffer.from(JSON.stringify(await rpcUsageToday(), null, 2)));
  zip.addFile('settings.json', Buffer.from(JSON.stringify(redactSettings(settings), null, 2)));
  const current = await readStore();
  const currentMarks = knownNodeWallets(current);
  if (current.wallet !== session || (wallet && sanitizedStore.nodes.some((node) => currentMarks[node.id] !== wallet)) ||
      (wallet && sanitizedStore.eventsLast50.some((event) => event.relatedNodeId && currentMarks[event.relatedNodeId] !== wallet))) {
    throw new Error('The connected wallet changed. Check the wallet and try again.');
  }
  // Only the person who exported it may read it; writeZip makes a file that every user can change.
  await fs.rm(targetZip, { force: true });
  await fs.writeFile(targetZip, zip.toBuffer(), { mode: 0o600 });
}

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;]*[A-Za-z]|\[[0-9]{1,3}(?:;[0-9]{1,3})*m/g;

export function stripAnsi(s: string): string {
  return s.replace(ANSI_RE, '');
}

/** Parse one dvpnd / docker log line: JSON lines first, then "ts level msg k=v" text. */
export function parseLineForJson(raw: string): {
  raw: string;
  timestamp: string | null;
  level: string | null;
  message: string;
  fields: Record<string, string>;
} {
  const line = stripAnsi(raw).replace(/\s+$/u, '');
  if (line.startsWith('{')) {
    try {
      const obj = JSON.parse(line) as Record<string, unknown>;
      const fields: Record<string, string> = {};
      for (const [k, v] of Object.entries(obj)) if (!['time', 'level', 'message', 'msg'].includes(k)) fields[k] = typeof v === 'string' ? v : JSON.stringify(v);
      return {
        raw,
        timestamp: typeof obj.time === 'string' ? obj.time : null,
        level: typeof obj.level === 'string' ? obj.level.toUpperCase() : null,
        message: String(obj.message ?? obj.msg ?? ''),
        fields,
      };
    } catch (err) {
      log.debug('log line looked like JSON but is not', { err: (err as Error).message });
    }
  }
  let timestamp: string | null = null;
  let rest = line;
  const tsMatch = rest.match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)\s+(.*)$/u);
  if (tsMatch) {
    timestamp = tsMatch[1];
    rest = tsMatch[2];
  }
  let level: string | null = null;
  const lvlMatch = rest.match(/^\[?(ERROR|ERR|WARN(?:ING)?|INFO|INF|DEBUG|DBG|TRACE|TRC|FATAL|FTL)\]?[:\s]\s*(.*)$/iu);
  if (lvlMatch) {
    level = lvlMatch[1].toUpperCase();
    rest = lvlMatch[2];
  }
  const fields: Record<string, string> = {};
  const kvRe = /([A-Za-z_][\w.-]*)=("(?:[^"\\]|\\.)*"|\[[^\]]*\]|\S+)/g;
  let firstIdx = -1;
  let m: RegExpExecArray | null;
  while ((m = kvRe.exec(rest))) {
    if (firstIdx < 0) firstIdx = m.index;
    let value = m[2];
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    fields[m[1]] = value;
  }
  const message = firstIdx < 0 ? rest.trim() : rest.slice(0, firstIdx).trim();
  return { raw, timestamp, level, message, fields };
}

/** File body for a node log export (same for GUI and CLI). */
export function renderLogExport(req: NodeLogExportRequest, moniker: string | null): string {
  if (req.format === 'json') {
    const parsed = req.lines.map(parseLineForJson);
    return JSON.stringify({ nodeId: req.nodeId, moniker, exportedAt: new Date().toISOString(), lineCount: parsed.length, lines: parsed }, null, 2);
  }
  return req.lines.map((l) => stripAnsi(l).replace(/\s+$/u, '')).join('\n') + '\n';
}

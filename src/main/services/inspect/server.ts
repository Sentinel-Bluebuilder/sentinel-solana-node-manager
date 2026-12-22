// ─── Screen inspection control port ───
// 127.0.0.1 only, random free port, one token per run in <userData>/inspect/port.json, no CORS. In the live window clicks
// and keys reach only the simulation and nothing is captured while a phrase is on screen (commands.ts).
// On when Settings → Developer → Screen inspection is on, or for one run with --inspect-headless / SNM_HEADLESS=1.
import { app } from 'electron';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { INSPECT_COMMANDS } from '../../../shared/inspect';
import { log } from '../logger';
import { restoreWindow, runCommand, type InspectHost } from './commands';

const MAX_BODY = 64 * 1024;

let server: Server | undefined;
let state: { port: number; token: string; file: string; host: InspectHost } | undefined;
let starting: Promise<{ port: number }> | undefined;
/** One command at a time: each one waits for the page to settle. */
let queue: Promise<unknown> = Promise.resolve();

export const inspectDir = () => path.join(app.getPath('userData'), 'inspect');
export const inspectState = () => ({ on: !!state, port: state?.port, headless: state?.host.headless ?? false });

function stamp(): string {
  return new Date().toISOString().replace(/[:.]/g, '-').replace('T', '_').slice(0, 19);
}

function sameToken(given: string, token: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const parts: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY) { reject(new Error('Request too large')); req.destroy(); return; }
      parts.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(parts).toString('utf8')));
    req.on('error', reject);
  });
}

export function startInspect(window: InspectHost['window'], headless: boolean): Promise<{ port: number }> {
  if (state) return Promise.resolve({ port: state.port });
  if (starting) return starting;
  starting = (async () => {
    const token = randomBytes(32).toString('hex');
    const host: InspectHost = { window, headless, runDir: path.join(inspectDir(), stamp()) };
    const srv = createServer(async (req, res) => {
      const send = (code: number, body: unknown) => {
        res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(JSON.stringify(body));
      };
      try {
        // Browsers send Origin: a web page must never drive this port (no CORS, and refused outright).
        if (req.headers.origin) return send(403, { ok: false, error: 'Refused' });
        const port = state?.port;
        if (req.headers.host !== `127.0.0.1:${port}` && req.headers.host !== `localhost:${port}`) return send(403, { ok: false, error: 'Refused' });
        const auth = req.headers.authorization ?? '';
        if (!auth.startsWith('Bearer ') || !sameToken(auth.slice(7), token)) return send(401, { ok: false, error: 'Token required' });
        if (req.method !== 'POST') return send(405, { ok: false, error: 'POST {"cmd": "...", "args": {...}}' });
        const parsed = JSON.parse(await readBody(req)) as { cmd?: unknown; args?: unknown };
        const cmd = typeof parsed.cmd === 'string' ? parsed.cmd : '';
        if (!(INSPECT_COMMANDS as readonly string[]).includes(cmd)) return send(400, { ok: false, error: `Unknown command. Known: ${INSPECT_COMMANDS.join(', ')}` });
        const args = parsed.args && typeof parsed.args === 'object' && !Array.isArray(parsed.args) ? parsed.args as Record<string, unknown> : {};
        const run = queue.then(() => runCommand(host, cmd, args));
        queue = run.catch(() => undefined);
        send(200, { ok: true, value: await run });
      } catch (err) {
        log.warn('inspect command failed', { err: (err as Error).message });
        send(200, { ok: false, error: (err as Error).message });
      }
    });
    const port = await new Promise<number>((resolve, reject) => {
      srv.once('error', reject);
      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address();
        if (addr && typeof addr === 'object') resolve(addr.port);
        else reject(new Error('No port'));
      });
    });
    await fs.mkdir(inspectDir(), { recursive: true });
    const file = path.join(inspectDir(), 'port.json');
    await fs.writeFile(file, JSON.stringify({ port, token, pid: process.pid, headless, runDir: host.runDir, userData: app.getPath('userData') }, null, 2), { mode: 0o600 });
    server = srv;
    state = { port, token, file, host };
    log.info('screen inspection on', { port, headless });
    return { port };
  })().finally(() => { starting = undefined; });
  return starting;
}

export async function stopInspect(): Promise<void> {
  const open = state;
  const srv = server;
  state = undefined;
  server = undefined;
  if (!open || !srv) return;
  srv.closeAllConnections();
  await new Promise<void>(resolve => srv.close(() => resolve()));
  await fs.rm(open.file, { force: true }).catch((err: unknown) => log.warn('inspect port file not removed', { err: String(err) }));
  await restoreWindow(open.host).catch((err: unknown) => log.warn('inspect: window not put back', { err: String(err) }));
  log.info('screen inspection off');
}

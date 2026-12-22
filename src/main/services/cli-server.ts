/**
 * Local CLI server.
 *
 * Speaks newline-delimited JSON over a Windows named pipe
 * (`\\.\pipe\sentinel-node-manager-<userid>`) or a unix domain socket
 * (`~/.sentinel-node-manager-solana/cli.sock`). Single-active-client lock model: at most
 * one client (the in-app prompt OR a PowerShell session OR an AI agent)
 * can execute commands at a time. Other parties become read-only watchers
 * via the in-app stream view.
 *
 * Protocol (each line is a JSON object terminated by '\n'):
 *   client → server:
 *     { type: 'hello', client: 'shell' | 'agent' }
 *     { type: 'run',   line: string, id?: string | number }   (id is echoed in the result)
 *     { type: 'bye' }
 *   server → client:
 *     { type: 'welcome', endpoint, sessionStartedAt }
 *     { type: 'event', event: CliStreamEvent }
 *     { type: 'result', ok, text?, error?, id? }
 *     { type: 'busy', holder: 'app' | 'shell' | 'agent' }
 *     { type: 'goodbye' }
 *
 * The in-app prompt does NOT connect over the pipe — it calls runFromApp()
 * directly and gets the same broadcast events. This keeps round-trip
 * latency for the GUI low and avoids a self-loopback when the renderer is
 * the active client.
 */

import { BrowserWindow, app } from 'electron';
import net from 'node:net';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import { randomBytes } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import path from 'node:path';
import os from 'node:os';
import { IPC, type CliClientKind, type CliServerState, type CliStreamEvent, type WalletState } from '../../shared/types';
import { log } from './logger';
import { writeWholeFile } from './atomic-file';
import { redactPhrases, redactUrlKeys } from './redact-phrase';
import { runCommand, type RunResult } from './cli-registry';
import { readStore } from './store';
import { checkPassword, onSignOut, passwordOn } from './app-password';

/** Wrong app passwords one connection may give before it is closed (app-password.ts also slows every guess). */
const LOGIN_TRIES = 3;

let server: net.Server | null = null;
let endpoint: string | null = null;
let discoveryPath: string | null = null;
let sessionStartedAt: string | null = null;
let activeHolder: CliClientKind | null = null;
let activeShellSocket: net.Socket | null = null;
let lastError: string | null = null;
let seq = 0;
/** Goes up at every sign-out: a login that was still being checked then does not count. */
let signOuts = 0;
/** The connection whose command is running now: a sign-out it causes waits until its answer is written. */
let runningSocket: net.Socket | null = null;
let signOutAfterAnswer = false;
const watcherSockets = new Map<net.Socket, WalletState | null>();

function broadcastState(): void {
  const state = currentState();
  for (const win of BrowserWindow.getAllWindows()) {
    win.webContents.send(IPC.CLI_STATE_CHANGED, state);
  }
}

function broadcastEvent(ev: Omit<CliStreamEvent, 'seq' | 'ts'>, wallet?: WalletState | null): void {
  const event: CliStreamEvent = { ...ev, seq: ++seq, ts: new Date().toISOString() };
  // Renderer (read-only when shell-active, live mirror always)
  for (const win of BrowserWindow.getAllWindows()) {
    win.webContents.send(IPC.CLI_STREAM, wallet === undefined ? event : { ...event, wallet: wallet?.address ?? null });
  }
  // Watcher pipe sockets get the same stream so AI agents can passively tail.
  for (const [sock, connected] of watcherSockets) {
    if (wallet !== undefined && (!wallet?.address || connected !== wallet)) continue;
    try {
      sock.write(JSON.stringify({ type: 'event', event }) + '\n');
    } catch (err) {
      log.debug('watcher write failed (socket closing)', { err: (err as Error).message });
    }
  }
  // The active shell socket also gets the event so its terminal stays in sync
  // with what the in-app screen would have printed.
  if (activeShellSocket && activeHolder !== 'app') {
    try {
      activeShellSocket.write(JSON.stringify({ type: 'event', event }) + '\n');
    } catch (err) {
      log.debug('shell write failed (socket closing)', { err: (err as Error).message });
    }
  }
}

function currentState(): CliServerState {
  const status = !server
    ? 'off'
    : activeHolder === 'app'
      ? 'app-active'
      : activeHolder === 'shell'
        ? 'shell-active'
        : activeHolder === 'agent'
          ? 'agent-active'
          : 'off';
  return {
    status,
    endpoint,
    sessionStartedAt,
    discoveryPath,
    error: lastError,
  };
}

export function getCliState(): CliServerState {
  return currentState();
}

// ─── endpoint paths ──────────────────────────────────────────────────────────

function defaultEndpoint(): string {
  if (process.platform === 'win32') {
    // Pipe names are shared by all users of the computer. With a fixed name another user could open
    // it first and receive what the command line sends, a recovery phrase included.
    return `\\\\.\\pipe\\sentinel-node-manager-solana-${os.userInfo().username || 'default'}-${randomBytes(16).toString('hex')}`;
  }
  const inHome = path.join(os.homedir(), '.sentinel-node-manager-solana', 'cli.sock');
  if (Buffer.byteLength(inHome) <= SOCKET_PATH_MAX) return inHome;
  // A long or non-ASCII home (each such letter is 2-3 bytes) does not fit: Node cuts the name or fails with
  // EINVAL / EILSEQ, and there is no CLI at all (C9, Mac, 12-22). Use a short folder of this user's own instead;
  // clients find it through cli-endpoint.json as always.
  const name = `snm-cli-${process.getuid?.() ?? 0}`;
  const inTemp = path.join(os.tmpdir(), name, 'cli.sock');
  return Buffer.byteLength(inTemp) <= SOCKET_PATH_MAX ? inTemp : path.join('/tmp', name, 'cli.sock');
}

/** Longest Unix socket path in bytes, without the closing NUL (sun_path: 104 on macOS and BSD, 108 on Linux). */
const SOCKET_PATH_MAX = process.platform === 'linux' ? 107 : 103;

/**
 * The socket's folder outside the home may sit in a shared place (/tmp): it must be a real folder (not a link),
 * owned by this user and closed to others, or another user could read what the command line sends.
 */
async function checkPrivateFolder(dir: string): Promise<void> {
  if (dir === path.join(os.homedir(), '.sentinel-node-manager-solana')) return;
  const st = await fs.lstat(dir);
  const uid = process.getuid?.();
  if (!st.isDirectory() || (uid !== undefined && st.uid !== uid) || (st.mode & 0o077) !== 0) {
    throw new Error(`CLI socket folder ${dir} is not a private folder of this user; remove it and start again`);
  }
}

function discoveryFile(): string {
  return path.join(app.getPath('userData'), 'cli-endpoint.json');
}

async function writeDiscovery(): Promise<void> {
  if (!endpoint) return;
  const file = discoveryFile();
  // Whole or not at all: a client that read it mid-write got half a file (macOS CLI run 50877795029, phase 4b).
  await writeWholeFile(
    file,
    JSON.stringify(
      {
        endpoint,
        platform: process.platform,
        pid: process.pid,
        startedAt: sessionStartedAt,
      },
      null,
      2,
    ),
    { mode: 0o600 },
  );
  // writeFile mode is only honoured on file *create*; tighten unconditionally.
  if (process.platform !== 'win32') {
    try {
      fsSync.chmodSync(file, 0o600);
    } catch (err) {
      log.warn('discovery file chmod failed', { err: (err as Error).message });
    }
  }
  discoveryPath = file;
}

async function clearDiscovery(): Promise<void> {
  discoveryPath = null;
  try {
    await fs.unlink(discoveryFile());
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') log.warn('discovery file unlink failed', { err: (err as Error).message });
  }
}

// ─── server lifecycle ────────────────────────────────────────────────────────

export async function startCliServer(): Promise<CliServerState> {
  if (server) return currentState();

  endpoint = defaultEndpoint();
  sessionStartedAt = new Date().toISOString();
  lastError = null;
  seq = 0;
  activeHolder = 'app'; // in-app prompt always becomes the initial holder
  activeShellSocket = null;
  watcherSockets.clear();

  // On unix, stale socket file would block bind.
  if (process.platform !== 'win32') {
    try {
      await fs.mkdir(path.dirname(endpoint), { recursive: true, mode: 0o700 });
      // Before the chmod below, which would follow a planted link.
      await checkPrivateFolder(path.dirname(endpoint));
    } catch (err) {
      lastError = (err as Error).message;
      log.warn('cli server listen failed', { err: String(err), endpoint });
      activeHolder = null;
      sessionStartedAt = null;
      endpoint = null;
      broadcastState();
      throw err;
    }
    try {
      // 0o700 on the parent so peers can't enumerate the socket name.
      await fs.chmod(path.dirname(endpoint), 0o700).catch((err: unknown) => log.debug('socket dir chmod failed', { err: (err as Error).message }));
      await fs.unlink(endpoint);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') log.warn('stale socket unlink failed', { err: (err as Error).message });
    }
  }

  await new Promise<void>((resolve, reject) => {
    const s = net.createServer(handleConnection);
    s.on('error', (err) => {
      lastError = err.message;
      reject(err);
    });
    s.listen(endpoint as string, () => {
      server = s;
      // On Unix, lock the socket inode to the current user. The default
      // umask leaves it world-connectable; without this anyone on the
      // same box could call wallet.send / nodes.withdraw / etc.
      if (process.platform !== 'win32') {
        try {
          fsSync.chmodSync(endpoint as string, 0o600);
        } catch (err) {
          log.warn('cli socket chmod failed', { err: String(err) });
        }
      }
      resolve();
    });
  }).catch(async (err) => {
    log.warn('cli server listen failed', { err: String(err), endpoint });
    server = null;
    activeHolder = null;
    sessionStartedAt = null;
    endpoint = null;
    broadcastState();
    throw err;
  });

  await writeDiscovery();
  log.info('cli server listening', { endpoint });
  broadcastState();
  broadcastEvent({
    source: 'system',
    kind: 'info',
    text: `CLI server listening on ${endpoint}. Active holder: app.`,
  });
  return currentState();
}

/** The app was locked or its password set or changed: every command-line connection must log in again. */
function signOutClients(): void {
  signOuts += 1;
  const signedOut = [...watcherSockets.keys(), ...(activeShellSocket ? [activeShellSocket] : [])];
  // The right to run commands goes now, not when the connection closes: on Linux and macOS a client may keep its own
  // side open after our goodbye and go on sending, also after the next unlock (audit 2026-12-19).
  watcherSockets.clear();
  if (activeShellSocket) {
    activeShellSocket = null;
    activeHolder = server ? 'app' : null;
    broadcastState();
  }
  for (const sock of signedOut) {
    // The client that ran security.setPassword or security.lock gets its answer first (live lane 2026-12-21: it was
    // cut off mid-request and could not tell whether the password was set). Its right to run commands is gone now.
    if (sock === runningSocket) {
      signOutAfterAnswer = true;
      continue;
    }
    sayGoodbye(sock);
  }
  if (signedOut.length) log.info('command-line clients signed out', { count: signedOut.length });
}

function sayGoodbye(sock: net.Socket): void {
  try {
    sock.write(JSON.stringify({ type: 'auth-required', error: 'The app was locked or its password changed. Connect again and enter the password.', retry: false }) + '\n');
    sock.end();
    setTimeout(() => sock.destroy(), 2_000).unref();
  } catch (err) {
    log.debug('cli sign-out write failed', { err: (err as Error).message });
  }
}
onSignOut(signOutClients);

export async function stopCliServer(): Promise<CliServerState> {
  if (!server) return currentState();
  // Politely tell the active shell client we're shutting down.
  if (activeShellSocket) {
    try {
      activeShellSocket.write(JSON.stringify({ type: 'goodbye' }) + '\n');
      activeShellSocket.end();
    } catch (err) {
      log.debug('goodbye to shell failed', { err: (err as Error).message });
    }
    activeShellSocket = null;
  }
  for (const sock of watcherSockets.keys()) {
    try {
      sock.end();
    } catch (err) {
      log.debug('watcher end failed', { err: (err as Error).message });
    }
  }
  watcherSockets.clear();

  await new Promise<void>((resolve) => {
    server?.close(() => resolve());
  });
  server = null;
  activeHolder = null;
  endpoint = null;
  sessionStartedAt = null;
  await clearDiscovery();
  broadcastEvent({ source: 'system', kind: 'info', text: 'CLI server stopped.' });
  broadcastState();
  return currentState();
}

// ─── connection handling ─────────────────────────────────────────────────────

interface PendingClient {
  client: CliClientKind | null;
  /** Wrong app passwords given on this connection. */
  wrongLogins: number;
  buf: string;
  /** Keeps the first bytes of a letter until the rest arrives in the next piece. */
  utf8: StringDecoder;
  /** Lines run strictly in order per socket: results are matched FIFO by the clients. */
  queue: Promise<void>;
}

// Hard cap on the per-connection line buffer. A peer that opens the
// pipe and never sends '\n' would otherwise consume unbounded memory
// (trivial local DoS). 1 MiB is well above any legitimate CLI line.
const CLI_LINE_BUFFER_MAX = 1 * 1024 * 1024;

function handleConnection(socket: net.Socket): void {
  const meta: PendingClient = { client: null, wrongLogins: 0, buf: '', utf8: new StringDecoder('utf8'), queue: Promise.resolve() };

  socket.on('data', (chunk) => {
    meta.buf += meta.utf8.write(chunk);
    if (meta.buf.length > CLI_LINE_BUFFER_MAX) {
      try {
        socket.write(
          JSON.stringify({ type: 'result', ok: false, error: 'line buffer overflow' }) + '\n',
        );
      } catch (err) {
        log.debug('overflow notice write failed', { err: (err as Error).message });
      }
      socket.destroy();
      return;
    }
    let nl: number;
    while ((nl = meta.buf.indexOf('\n')) >= 0) {
      const line = meta.buf.slice(0, nl);
      meta.buf = meta.buf.slice(nl + 1);
      meta.queue = meta.queue.then(() =>
        handleLine(socket, meta, line).catch((err) => {
          log.warn('cli connection error', { err: String(err) });
        }),
      );
    }
  });

  socket.on('close', () => {
    watcherSockets.delete(socket);
    if (socket === activeShellSocket) {
      activeShellSocket = null;
      activeHolder = 'app';
      broadcastEvent({
        source: 'system',
        kind: 'info',
        text: 'Shell disconnected. In-app prompt re-enabled.',
      });
      broadcastState();
    }
  });

  socket.on('error', (err) => {
    log.debug('cli socket error', { err: String(err) });
  });
}

async function handleLine(
  socket: net.Socket,
  meta: PendingClient,
  rawLine: string,
): Promise<void> {
  const line = rawLine.trim();
  if (!line) return;
  let msg: { type?: string; client?: CliClientKind; line?: string; id?: unknown; password?: unknown };
  try {
    msg = JSON.parse(line) as typeof msg;
  } catch (err) {
    log.debug('cli line is not JSON', { err: (err as Error).message.slice(0, 40), length: line.length });
    socket.write(
      JSON.stringify({ type: 'result', ok: false, error: 'Malformed JSON.' }) + '\n',
    );
    return;
  }

  if (msg.type === 'hello') {
    if (meta.client) {
      socket.write(JSON.stringify({ type: 'result', ok: false, error: 'Already said hello on this connection.' }) + '\n');
      return;
    }
    const signOutsBefore = signOuts;
    // The OS keeps other users out of the pipe/socket, but not other programs of this user. With an app
    // password the person chose to keep those out too: the command line then asks for it before anything runs
    // (wallet.send, nodes.revealMnemonic, nodes.exportKey … would otherwise be open to any program).
    if (passwordOn()) {
      const refused = await checkPassword(msg.password).then(() => undefined, (err: Error) => err.message);
      if (socket.destroyed) return;
      if (refused) {
        meta.wrongLogins += typeof msg.password === 'string' && msg.password ? 1 : 0;
        const last = meta.wrongLogins >= LOGIN_TRIES;
        socket.write(JSON.stringify({ type: 'auth-required', error: msg.password === undefined ? 'This app has a password. Enter it to use the command line.' : refused, retry: !last }) + '\n');
        if (last) socket.end();
        return;
      }
    }
    const wallet = (await readStore()).wallet;
    if (socket.destroyed) return;
    if (signOuts !== signOutsBefore) {
      socket.write(JSON.stringify({ type: 'auth-required', error: 'The app was locked or its password changed. Connect again and enter the password.', retry: false }) + '\n');
      socket.end();
      return;
    }
    const kind = msg.client === 'agent' ? 'agent' : 'shell';
    meta.client = kind;
    // Single-active-client lock: shell/agent takes over from the in-app prompt,
    // but only one shell/agent at a time. Any extra connections become
    // read-only watchers.
    if (activeHolder === 'shell' || activeHolder === 'agent') {
      watcherSockets.set(socket, wallet);
      socket.write(
        JSON.stringify({
          type: 'busy',
          holder: activeHolder,
        }) + '\n',
      );
      socket.write(
        JSON.stringify({
          type: 'welcome',
          endpoint,
          sessionStartedAt,
          mode: 'watcher',
        }) + '\n',
      );
      return;
    }
    activeHolder = kind;
    activeShellSocket = socket;
    socket.write(
      JSON.stringify({
        type: 'welcome',
        endpoint,
        sessionStartedAt,
        mode: 'active',
      }) + '\n',
    );
    broadcastEvent({
      source: 'system',
      kind: 'info',
      text: `${kind === 'shell' ? 'Terminal session' : 'AI agent'} connected. In-app prompt is now read-only.`,
    });
    broadcastState();
    return;
  }

  if (msg.type === 'bye') {
    // The right to run commands goes with the goodbye, not when the socket finishes closing: a script that says bye
    // and connects again at once was made a read-only watcher of itself (Mac lane 11, run 50849681426).
    watcherSockets.delete(socket);
    if (socket === activeShellSocket) {
      activeShellSocket = null;
      activeHolder = 'app';
      broadcastEvent({ source: 'system', kind: 'info', text: 'Shell disconnected. In-app prompt re-enabled.' });
      broadcastState();
    }
    socket.write(JSON.stringify({ type: 'goodbye' }) + '\n');
    socket.end();
    return;
  }

  if (msg.type === 'run') {
    if (socket !== activeShellSocket) {
      socket.write(
        JSON.stringify({
          type: 'result',
          ok: false,
          error: 'Not the active client (read-only watcher).',
        }) + '\n',
      );
      return;
    }
    if (typeof msg.line !== 'string') {
      socket.write(JSON.stringify({ type: 'result', ok: false, error: 'run.line must be a string' }) + '\n');
      return;
    }
    const cmdLine = msg.line;
    const wallet = (await readStore()).wallet;
    broadcastEvent({
      source: meta.client ?? 'shell',
      kind: 'input',
      text: `$ ${scrubSecrets(cmdLine)}`,
    }, wallet);
    runningSocket = socket;
    signOutAfterAnswer = false;
    let result: Awaited<ReturnType<typeof runCommand>>;
    try {
      result = await runCommand(cmdLine, wallet?.address ?? null);
    } finally {
      runningSocket = null;
    }
    const goodbyeAfter = signOutAfterAnswer;
    signOutAfterAnswer = false;
    const sameWallet = (await readStore()).wallet === wallet;
    if (sameWallet && result.ok) {
      broadcastEvent({
        source: meta.client ?? 'shell',
        kind: 'ok',
        text: scrubSecrets(result.text),
      }, wallet);
    } else if (sameWallet) {
      broadcastEvent({
        source: meta.client ?? 'shell',
        kind: 'err',
        text: scrubSecrets(result.error ?? 'Unknown error'),
      }, wallet);
    }
    // An optional request id is echoed so a client can drop a late reply to a request it timed out.
    const id = typeof msg.id === 'string' || typeof msg.id === 'number' ? { id: msg.id } : {};
    socket.write(JSON.stringify({ type: 'result', ...result, ...id }) + '\n');
    if (goodbyeAfter) sayGoodbye(socket);
    return;
  }

  socket.write(
    JSON.stringify({ type: 'result', ok: false, error: `Unknown message type: ${msg.type}` }) +
      '\n',
  );
}

// ─── in-app entry point ──────────────────────────────────────────────────────

/**
 * Called by the renderer's CLI screen via IPC. The in-app prompt only
 * works when the server is running and the holder is `app`. When a shell
 * is connected, the prompt is locked and this throws — the renderer
 * disables the input in that state, but we double-check here.
 */
export async function runFromApp(line: string): Promise<RunResult> {
  if (!server) {
    return { ok: false, text: '', error: 'CLI server is off. Start it first.' };
  }
  if (activeHolder !== 'app') {
    return {
      ok: false,
      text: '',
      error: `CLI is held by ${activeHolder}. Disconnect them to use the in-app prompt.`,
    };
  }
  const wallet = (await readStore()).wallet;
  broadcastEvent({ source: 'app', kind: 'input', text: `$ ${scrubSecrets(line)}` }, wallet);
  const result = await runCommand(line, wallet?.address ?? null);
  if ((await readStore()).wallet !== wallet) return { ok: false, text: '', error: 'The connected wallet changed. Check the wallet and try again.' };
  if (result.ok) {
    broadcastEvent({ source: 'app', kind: 'ok', text: scrubSecrets(result.text) }, wallet);
  } else {
    broadcastEvent({
      source: 'app',
      kind: 'err',
      text: scrubSecrets(result.error ?? 'Unknown error'),
    }, wallet);
  }
  return result;
}

/**
 * Replace the value of any secret-bearing CLI flag (and the values right
 * after them in JSON-ish blobs) with `***` before broadcasting to other
 * connected watchers. Watchers must never see another holder's secrets.
 *
 * Patterns covered:
 *   --mnemonic "abandon abandon …"
 *   --mnemonic=abandon
 *   --password ____
 *   --privateKey/-PrivateKey/-private_key/-passphrase/-seed/-secret …
 *   "mnemonic":"…"  (JSON forms)
 */
const SECRET_FLAGS = ['mnemonic', 'password', 'privatekey', 'private-key', 'private_key', 'passphrase', 'seed', 'secret', 'api-key', 'apikey', 'api_key', 'token'];

export function scrubSecrets(text: string): string {
  if (!text) return text;
  let out = text;
  for (const flag of SECRET_FLAGS) {
    // --flag=VALUE or --flag VALUE, also --some-flag-name variants (--ssh-password, --mnemonics, --Private_Key)
    out = out.replace(
      new RegExp(`(--?[\\w-]*${flag}[\\w-]*)(\\s*[= ]\\s*)(?:"(?:[^"\\\\]|\\\\.)*"|'[^']*'|\\S+)`, 'gi'),
      '$1$2***',
    );
    // JSON: "flag":"value" (escaped quotes inside the value included)
    out = out.replace(new RegExp(`("[\\w-]*${flag}[\\w-]*"\\s*:\\s*)("(?:[^"\\\\]|\\\\.)*"|'[^']*')`, 'gi'), '$1"***"');
  }
  // RPC provider keys live in URL query strings (…?api-key=…): keep the host, drop the query.
  out = out.replace(/(https?:\/\/[^\s?'"\\]+)\?[^\s'"\\]*/gi, '$1?***');
  return redactPhrases(redactUrlKeys(out));
}

export function isCliServerRunning(): boolean {
  return server !== null;
}

#!/usr/bin/env node
/* eslint-disable no-console */
/**
 * sentinel-node-manager — standalone CLI client for the running desktop app.
 *
 * Connects to the local CLI server exposed by Sentinel Node Manager over a
 * Windows named pipe or a unix domain socket. The app must be running
 * AND have the CLI server enabled (the in-app CLI screen has a "Start
 * server" button, or pre-enable it from settings).
 *
 * Usage:
 *   sentinel-node-manager            # interactive shell (default)
 *   sentinel-node-manager --agent    # connect as an AI agent
 *   sentinel-node-manager -e "cmd"   # run one command and exit
 *
 * Discovery:
 *   The app writes a JSON descriptor to its userData directory:
 *     Win:  %APPDATA%\sentinel-node-manager-solana\cli-endpoint.json
 *     mac:  ~/Library/Application Support/sentinel-node-manager-solana/cli-endpoint.json
 *     lin:  ~/.config/sentinel-node-manager-solana/cli-endpoint.json
 *   Override with SENTINEL_NODE_MANAGER_CLI_ENDPOINT=<pipe|socket-path>.
 */

'use strict';

const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const readline = require('node:readline');

const APP_NAME = 'sentinel-node-manager-solana';

const argv = process.argv.slice(2);
const flags = {
  agent: argv.includes('--agent'),
  help: argv.includes('-h') || argv.includes('--help'),
  oneShot: null,
};
{
  const i = argv.findIndex((a) => a === '-e' || a === '--exec');
  if (i >= 0) flags.oneShot = argv[i + 1] ?? '';
}

if (flags.help) {
  console.log(
    [
      'sentinel-node-manager — CLI client for Sentinel Node Manager',
      '',
      'Usage:',
      '  sentinel-node-manager              interactive shell',
      '  sentinel-node-manager --agent      connect as agent (single-active lock still applies)',
      '  sentinel-node-manager -e "cmd"     run one command then exit',
      '  sentinel-node-manager --help       this help',
      '',
      'Env:',
      '  SENTINEL_NODE_MANAGER_CLI_ENDPOINT  override the discovered pipe/socket path',
      '  SNM_APP_PASSWORD                    the app password, when the app has one (else asked at the keyboard)',
    ].join('\n'),
  );
  process.exit(0);
}

// ─── colors (no deps) ────────────────────────────────────────────────────────

const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
const c = (code, s) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : s);
const dim = (s) => c('2', s);
const red = (s) => c('31', s);
const green = (s) => c('32', s);
const yellow = (s) => c('33', s);
const cyan = (s) => c('36', s);
const bold = (s) => c('1', s);

// ─── endpoint discovery ──────────────────────────────────────────────────────

function userDataDir() {
  if (process.platform === 'win32') {
    return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), APP_NAME);
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', APP_NAME);
  }
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), APP_NAME);
}

function discover() {
  const override =
    process.env.SENTINEL_NODE_MANAGER_CLI_ENDPOINT ||
    process.env.SENTINEL_DVPN_CLI_ENDPOINT;
  if (override) return { endpoint: override, source: 'env' };
  const file = path.join(userDataDir(), 'cli-endpoint.json');
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const parsed = JSON.parse(raw);
    if (typeof parsed.endpoint === 'string' && parsed.endpoint.length > 0) {
      return { endpoint: parsed.endpoint, source: file };
    }
  } catch (err) {
    if (err.code !== 'ENOENT') console.error(dim(`discovery file unreadable: ${err.message}`));
  }
  return null;
}

// ─── connect ─────────────────────────────────────────────────────────────────

const found = discover();
if (!found) {
  console.error(red('error:'), 'CLI server not running.');
  console.error('Open the desktop app, go to the CLI screen, and click "Start server".');
  console.error('Or set SENTINEL_NODE_MANAGER_CLI_ENDPOINT to the pipe/socket path.');
  process.exit(2);
}

console.error(dim(`connecting to ${found.endpoint}…`));

const socket = net.createConnection(found.endpoint);
let mode = null; // 'active' | 'watcher'
let exiting = false;
let pending = false; // a 'run' is in flight
const queued = []; // lines received while a run is in flight (piped stdin)
let leaving = false; // `exit` or end of input seen: finish what was asked, then leave
let rl = null;

socket.on('error', (err) => {
  console.error(red('connection error:'), err.message);
  if (err.code === 'ENOENT' || err.code === 'ECONNREFUSED') {
    console.error('Is the desktop app running with the CLI server started?');
  }
  process.exit(1);
});

// An app with a password lets the command line in only with it (scripts: SNM_APP_PASSWORD; else asked here).
let appPassword = process.env.SNM_APP_PASSWORD || undefined;
const hello = () => send({ type: 'hello', client: flags.agent ? 'agent' : 'shell', ...(appPassword ? { password: appPassword } : {}) });

socket.on('connect', hello);

/** Reads a line without showing it. */
function askHidden(question) {
  return new Promise((resolve) => {
    const ask = readline.createInterface({ input: process.stdin, output: process.stderr, terminal: true });
    const write = ask._writeToOutput;
    ask._writeToOutput = (text) => {
      if (text.includes(question)) write.call(ask, text);
    };
    ask.question(question, (answer) => {
      ask._writeToOutput = write;
      process.stderr.write('\n');
      ask.close();
      resolve(answer);
    });
  });
}

// ─── line buffer ─────────────────────────────────────────────────────────────

let buf = '';
socket.on('data', (chunk) => {
  buf += chunk.toString('utf8');
  let nl;
  while ((nl = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (line.trim()) handleMessage(line);
  }
});

socket.on('close', () => {
  if (!exiting) console.error(dim('\nconnection closed.'));
  if (rl) rl.close();
  process.exit(exiting ? (process.exitCode ?? 0) : 1);
});

function send(obj) {
  try {
    socket.write(JSON.stringify(obj) + '\n');
  } catch (err) {
    console.error(red('write failed:'), err.message);
  }
}

// ─── message handlers ────────────────────────────────────────────────────────

function handleMessage(raw) {
  let msg;
  try {
    msg = JSON.parse(raw);
  } catch {
    console.error(red('malformed message from server:'), raw);
    return;
  }

  if (msg.type === 'welcome') {
    mode = msg.mode === 'watcher' ? 'watcher' : 'active';
    const banner =
      mode === 'active'
        ? bold(green('● active')) + dim(` — session ${msg.sessionStartedAt || ''}`)
        : bold(yellow('● watcher')) + dim(' — another client holds the lock; commands disabled');
    console.error(banner);
    if (flags.oneShot != null && mode === 'active') {
      send({ type: 'run', line: flags.oneShot });
      pending = true;
      return;
    }
    if (flags.oneShot != null && mode === 'watcher') {
      console.error(red('cannot exec: another client is active.'));
      exiting = true;
      process.exitCode = 3;
      send({ type: 'bye' });
      return;
    }
    startRepl();
    return;
  }

  if (msg.type === 'auth-required') {
    console.error(yellow(msg.error || 'This app has a password.'));
    if (!msg.retry || !process.stdin.isTTY) {
      if (!process.stdin.isTTY) console.error('Set SNM_APP_PASSWORD to the app password to run commands from a script.');
      exiting = true;
      process.exitCode = 4;
      socket.end();
      return;
    }
    void askHidden('App password: ').then((answer) => {
      appPassword = answer;
      hello();
    });
    return;
  }

  if (msg.type === 'busy') {
    console.error(yellow(`busy: held by ${msg.holder}. you are read-only.`));
    return;
  }

  if (msg.type === 'event') {
    printEvent(msg.event);
    return;
  }

  if (msg.type === 'result') {
    pending = false;
    // Our own output comes from the result (unscrubbed — the broadcast events are
    // redacted for watchers, which would turn a freshly created mnemonic into ***).
    if (msg.ok) {
      if (msg.text) console.log(msg.text);
    } else {
      console.log(red(msg.error || 'error'));
    }
    if (flags.oneShot != null) {
      exiting = true;
      send({ type: 'bye' });
      process.exitCode = msg.ok && !actionFailed(msg.text) ? 0 : 1;
      return;
    }
    if (queued.length > 0) {
      pending = true;
      send({ type: 'run', line: queued.shift() });
      return;
    }
    if (leaving) {
      leave();
      return;
    }
    if (rl) rl.prompt();
    return;
  }

  if (msg.type === 'goodbye') {
    exiting = true;
    return;
  }
}

/** A command that ran but reports { "ok": false } (a refused send, a failed withdraw) is a failure to a script. */
function actionFailed(text) {
  if (typeof text !== 'string' || !text.startsWith('{')) return false;
  try {
    const r = JSON.parse(text);
    // docker.start answers `started`, docker.quit and docker.forceQuit answer `quit`.
    return r.ok === false || r.started === false || r.quit === false;
  } catch (err) {
    console.error(dim(`reply is not JSON: ${err.message}`));
    return false;
  }
}

function printEvent(ev) {
  if (!ev) return;
  const tag = `[${ev.source}]`;
  const own = mode === 'active' && ev.source === (flags.agent ? 'agent' : 'shell');
  switch (ev.kind) {
    case 'input':
      // Don't echo our own input back.
      if (own || (mode !== 'watcher' && ev.source !== 'system')) return;
      console.log(dim(tag), cyan(ev.text));
      return;
    case 'ok':
      if (own) return; // printed from the result
      if (ev.text) console.log(dim(tag), ev.text);
      return;
    case 'err':
      if (own) return;
      console.log(dim(tag), red(ev.text || 'error'));
      return;
    case 'info':
    default:
      // Status lines go to stderr, so `-e` and piped output stay plain JSON.
      console.error(dim(tag), dim(ev.text));
      return;
  }
}

// ─── repl ────────────────────────────────────────────────────────────────────

function leave() {
  if (exiting) return;
  exiting = true;
  send({ type: 'bye' });
  socket.end();
}

/** Piped input ends long before its commands do: their replies must not be lost. At a keyboard, leave at once. */
function leaveWhenDone() {
  leaving = true;
  if (process.stdin.isTTY || (!pending && queued.length === 0)) leave();
}

function startRepl() {
  if (mode === 'watcher') {
    // Watchers just stream — no prompt. Ctrl+C exits.
    process.on('SIGINT', () => {
      exiting = true;
      send({ type: 'bye' });
      socket.end();
    });
    return;
  }

  rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: bold(cyan('sentinel> ')),
    terminal: process.stdout.isTTY,
  });

  rl.on('line', (raw) => {
    if (leaving) return; // nothing after `exit` runs
    const line = raw.trim();
    if (!line) {
      rl.prompt();
      return;
    }
    if (line === 'exit' || line === 'quit') {
      leaveWhenDone();
      rl.close();
      return;
    }
    if (pending) {
      // Piped input arrives faster than results: queue and drain in order.
      queued.push(line);
      return;
    }
    pending = true;
    send({ type: 'run', line });
  });

  rl.on('SIGINT', () => {
    console.error(dim('\n(use exit/quit to leave)'));
    rl.prompt();
  });

  rl.on('close', () => leaveWhenDone());

  rl.prompt();
}

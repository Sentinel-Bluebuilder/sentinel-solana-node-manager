// ─── Shared by the GitHub Actions live checks (.github/workflows/live-checks.yml) ───
// The running app's CLI server over its unix socket, the same protocol as cli-e2e.mjs, plus independent devnet reads.
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** $XDG_CONFIG_HOME: the workflow points it at a fresh folder per job, else ~/.config. */
export const configRoot = () => process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');

/**
 * Wait for the app to write its CLI endpoint, then return it. The profile folder is named after the app: the package
 * name from source, possibly the product name when packaged, so every folder of the (fresh) config root is looked at.
 */
export async function waitEndpoint(timeoutMs = 180_000) {
  if (process.env.SENTINEL_NODE_MANAGER_CLI_ENDPOINT) return process.env.SENTINEL_NODE_MANAGER_CLI_ENDPOINT;
  const root = configRoot();
  const deadline = Date.now() + timeoutMs;
  let last = 'nothing written yet';
  while (Date.now() < deadline) {
    const dirs = await fs.readdir(root).catch((err) => {
      last = err.message;
      return [];
    });
    for (const d of dirs) {
      try {
        return JSON.parse(await fs.readFile(path.join(root, d, 'cli-endpoint.json'), 'utf8')).endpoint;
      } catch (err) {
        if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') last = `${d}: ${err.message}`;
      }
    }
    await sleep(2_000);
  }
  throw new Error(`the app wrote no CLI endpoint under ${root} in ${timeoutMs / 1000} s (${last})`);
}

export class AppCli {
  constructor(endpoint) {
    this.endpoint = endpoint;
    this.buf = '';
    this.pending = [];
    this.nextId = 0;
  }

  /** `password`: the app password, for an app that has one (sent in the hello, as the CLI client does). */
  connect(password) {
    return new Promise((resolve, reject) => {
      this.socket = net.createConnection(this.endpoint);
      this.socket.once('error', reject);
      this.socket.once('connect', () => {
        this.socket.removeListener('error', reject);
        this.socket.on('error', (err) => console.error('cli socket error:', err.message));
        this.socket.on('data', (b) => this.onData(b));
        this.socket.on('close', () => {
          for (const p of this.pending) p.reject(new Error('cli socket closed mid-request'));
          this.pending = [];
        });
        const t = setTimeout(() => reject(new Error('no welcome from the CLI server')), 10_000);
        this.onWelcome = (msg) => {
          clearTimeout(t);
          if (msg.type === 'auth-required') reject(new Error(`CLI server wants the app password: ${msg.error}`));
          else if (msg.mode === 'watcher') reject(new Error(`CLI server held by ${msg.holder}`));
          else resolve(msg);
        };
        this.socket.write(JSON.stringify({ type: 'hello', client: 'agent', ...(password ? { password } : {}) }) + '\n');
      });
    });
  }

  onData(chunk) {
    this.buf += chunk.toString('utf8');
    let nl;
    while ((nl = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, nl);
      this.buf = this.buf.slice(nl + 1);
      if (!line.trim()) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch (err) {
        console.error('unparseable server line:', line.slice(0, 120), err.message);
        continue;
      }
      if ((msg.type === 'welcome' || msg.type === 'auth-required') && this.onWelcome) {
        this.onWelcome(msg);
        this.onWelcome = null;
      } else if (msg.type === 'result') {
        const i = msg.id === undefined ? 0 : this.pending.findIndex((p) => p.id === msg.id);
        if (i < 0) continue; // a reply for a request that already timed out
        const [p] = this.pending.splice(i, 1);
        clearTimeout(p.timer);
        p.resolve(msg);
      }
    }
  }

  run(line, timeoutMs = 120_000) {
    return new Promise((resolve, reject) => {
      const id = ++this.nextId;
      const timer = setTimeout(() => {
        this.pending = this.pending.filter((p) => p.id !== id);
        reject(new Error(`timed out after ${timeoutMs / 1000} s: ${line.split(' ')[0]}`));
      }, timeoutMs);
      this.pending.push({ id, resolve, reject, timer });
      this.socket.write(JSON.stringify({ type: 'run', line, id }) + '\n');
    });
  }

  /** Parsed JSON (or text) of a command that worked; throws with the app's message otherwise. */
  async call(line, timeoutMs) {
    const r = await this.run(line, timeoutMs);
    if (!r.ok) throw new Error(`${line.split(' ')[0]}: ${r.error || 'command failed'}`);
    if (r.text === '(ok — no value)') return undefined;
    try {
      return JSON.parse(r.text);
    } catch (err) {
      if (err instanceof SyntaxError) return r.text;
      throw err;
    }
  }

  close() {
    this.socket?.write(JSON.stringify({ type: 'bye' }) + '\n');
    this.socket?.end();
  }
}

// ─── Independent devnet reads (never the app's own answer) ───

const PUBLIC_RPC = 'https://api.devnet.solana.com';
export const RPC = process.env.DEVNET_RPC_URL || PUBLIC_RPC;
let lastRpcAt = 0;

export async function rpc(method, params) {
  for (let delay = 1_000; ; delay *= 2) {
    const wait = lastRpcAt + 250 - Date.now();
    if (wait > 0) await sleep(wait);
    lastRpcAt = Date.now();
    const res = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    if (res.status === 429 && delay <= 30_000) {
      await sleep(delay);
      continue;
    }
    const j = await res.json();
    if (j.error) throw new Error(`${method}: ${JSON.stringify(j.error)}`);
    return j.result;
  }
}

export const MINT = 'Hen2LVP6KooGaXEvdSyCHWghsEY4gLLn7wix8z6zHFSa';
export const PROGRAM_ID = 'J52dyXW3a6mkatvrQct3fo6dA9vqUtcsdBt5gGqrTBXs';
export const TOKEN_2022 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';

/** SOL in lamports and tDVPN in base units held by an address, read at 'confirmed'. */
export async function balances(address) {
  const lamports = (await rpc('getBalance', [address, { commitment: 'confirmed' }])).value;
  const accts = await rpc('getTokenAccountsByOwner', [address, { mint: MINT }, { encoding: 'jsonParsed', commitment: 'confirmed' }]);
  const dvpn = accts.value.reduce((s, a) => s + BigInt(a.account.data.parsed.info.tokenAmount.amount), 0n);
  return { lamports, dvpn, tokenAccounts: accts.value.length };
}

export async function accountInfo(address) {
  return (await rpc('getAccountInfo', [address, { encoding: 'base64', commitment: 'confirmed' }])).value;
}

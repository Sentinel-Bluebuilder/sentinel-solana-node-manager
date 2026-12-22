// Drives the test copy through its command pipe and reads Solana without the app.
import { createRequire } from 'node:module';
import { spawn, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const RIG = path.dirname(fileURLToPath(import.meta.url));
const P = process.env.SNM_PROJECT;
const require = createRequire(P + 'package.json');
export const web3 = require('@solana/web3.js');
export const spl = require('@solana/spl-token');
export const MINT = new web3.PublicKey('Hen2LVP6KooGaXEvdSyCHWghsEY4gLLn7wix8z6zHFSa');
export const PROGRAM = new web3.PublicKey('J52dyXW3a6mkatvrQct3fo6dA9vqUtcsdBt5gGqrTBXs');
const conn = new web3.Connection('https://api.devnet.solana.com', 'confirmed');
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export async function chain(fn, tries = 8) {
  for (let i = 0; ; i++) {
    try { return await fn(conn); } catch (e) { if (i >= tries) throw e; await sleep(1500 * (i + 1)); }
  }
}
export const ata = (a) => spl.getAssociatedTokenAddressSync(MINT, new web3.PublicKey(a), true, spl.TOKEN_2022_PROGRAM_ID);
export async function bal(a) {
  const [k, t] = await chain((c) => c.getMultipleAccountsInfo([new web3.PublicKey(a), ata(a)]));
  return { sol: (k?.lamports ?? 0) / 1e9, dvpn: t ? Number(t.data.readBigUInt64LE(64)) / 1e6 : 0, ata: !!t };
}
const disc = (n) => crypto.createHash('sha256').update('account:' + n).digest().subarray(0, 8).toString('base64');
export const rowsOf = (n) => chain((c) => c.getProgramAccounts(PROGRAM, { filters: [{ memcmp: { offset: 0, bytes: disc(n), encoding: 'base64' } }] }));
export const sigs = (a, limit = 20) => chain((c) => c.getSignaturesForAddress(new web3.PublicKey(a), { limit }));

// ─── The test copy ───
export const dataDir = (p = 'p1') => path.join(RIG, 'data-' + p);
const pipe = (p = 'p1') => JSON.parse(fs.readFileSync(path.join(dataDir(p), 'cli-endpoint.json'), 'utf8')).endpoint; // a new name at each start
const pidFile = (p) => path.join(RIG, `pid-${p}.txt`);
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
export const readStoreFile = (p = 'p1') => JSON.parse(fs.readFileSync(path.join(dataDir(p), 'store.json'), 'utf8'));

const ELECTRON = P + 'node_modules/electron/dist/' + ({ win32: 'electron.exe', darwin: 'Electron.app/Contents/MacOS/Electron' }[process.platform] ?? 'electron');
export async function start(p = 'p1', env = {}) {
  if (fs.existsSync(pidFile(p)) && alive(Number(fs.readFileSync(pidFile(p), 'utf8')))) return;
  fs.mkdirSync(dataDir(p), { recursive: true });
  const log = fs.openSync(path.join(RIG, `app-${p}.log`), 'a');
  const child = spawn(ELECTRON,
    [...(process.platform === 'linux' ? ['--no-sandbox', '--password-store=gnome-libsecret'] : []), '-r', path.join(RIG, 'hook.cjs'), path.join(RIG, 'app'), `--user-data-dir=${dataDir(p)}`, `--remote-debugging-port=${24500 + Number(p.replace(/\D/g, '') || 0)}`],
    { cwd: path.join(RIG, 'app'), detached: true, stdio: ['ignore', log, log],
      env: { ...process.env, RIG_PROFILE: p, SNM_AUTO_START_CLI: '1', SNM_AUTO_START_CLI_TOKEN: 'i-understand-this-opens-a-local-control-channel', ...env } });
  child.unref();
  fs.writeFileSync(pidFile(p), String(child.pid));
  for (let i = 0; i < 90; i++) {
    try { await raw('help', 5000, p); return; } catch { await sleep(1000); } // not up yet
  }
  throw new Error('the test copy did not start, see app-' + p + '.log');
}
/** Ends only the process this file started, and its children. */
export async function stop(p = 'p1') {
  if (!fs.existsSync(pidFile(p))) return;
  const pid = Number(fs.readFileSync(pidFile(p), 'utf8'));
  if (alive(pid)) {
    const win = process.platform === 'win32';
    const cmd = win ? execFileSync('powershell', ['-NoProfile', '-Command', `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`], { encoding: 'utf8' }) : execFileSync('ps', ['-ww', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8' });
    if (!cmd.includes('data-' + p)) throw new Error('pid ' + pid + ' is not the test copy');
    if (win) execFileSync('taskkill', ['/F', '/T', '/PID', String(pid)]); else process.kill(-pid, 'SIGKILL'); // its own process group
    while (alive(pid)) await sleep(200);
  }
  fs.unlinkSync(pidFile(p));
  await sleep(1000);
}
function raw1(line, ms = 180000, p = 'p1') {
  return new Promise((resolve, reject) => {
    const s = net.createConnection(pipe(p)); let buf = ''; const id = crypto.randomUUID();
    const t = setTimeout(() => { s.destroy(); reject(new Error('timeout: ' + line.slice(0, 60))); }, ms);
    const end = (f, v) => { clearTimeout(t); s.destroy(); f(v); };
    s.on('error', (e) => end(reject, e));
    s.on('close', () => end(reject, new Error('the app closed the connection')));
    s.on('connect', () => s.write(JSON.stringify({ type: 'hello', client: 'agent' }) + '\n'));
    s.on('data', (d) => {
      buf += d; let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const l = buf.slice(0, i); buf = buf.slice(i + 1); if (!l.trim()) continue;
        const m = JSON.parse(l);
        if (m.type === 'welcome') { if (m.mode === 'watcher') { end(reject, new Error('busy: ' + m.holder)); return; } s.write(JSON.stringify({ type: 'run', line, id }) + '\n'); }
        else if (m.type === 'result' && m.id === id) { s.write(JSON.stringify({ type: 'bye' }) + '\n'); clearTimeout(t); s.removeAllListeners('close'); const free = setTimeout(() => s.destroy(), 1500); s.on('close', () => { clearTimeout(free); resolve(m); }); s.end(); return; }
      }
    });
  });
}
const once = raw1;
/** The app frees the connection a moment after the one before: wait for it. */
export async function raw(line, ms, p) {
  for (let i = 0; ; i++) { try { return await once(line, ms, p); } catch (e) { if (!/^busy/.test(e.message) || i > 40) throw e; await sleep(150); } }
}
const parse = (t) => { try { return JSON.parse(t); } catch { return t; } };
export async function cli(line, ms, p) {
  const r = await raw(line, ms, p);
  if (!r.ok) throw new Error(r.error);
  return parse(r.text);
}
/** The error text, or undefined when the command worked. */
export const refuse = async (line, ms, p) => { const r = await raw(line, ms, p); return r.ok ? undefined : r.error; };
export async function until(what, ms, fn, every = 5000) {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error('timeout: ' + what); await sleep(every); }
}

// ─── Results ───
const out = path.join(RIG, 'results.txt');
let fails = 0; let passes = 0;
export function ok(cond, what, seen) {
  const line = `${cond ? 'PASS' : 'FAIL'}  ${what}${cond || seen === undefined ? '' : '   got: ' + JSON.stringify(seen)?.slice(0, 400)}`;
  console.log(line); fs.appendFileSync(out, line + '\n'); cond ? passes++ : fails++; return cond;
}
export const note = (t) => { console.log('      ' + t); fs.appendFileSync(out, '      ' + t + '\n'); };
export const part = (t) => { const l = `\n== ${t}  (source ${fs.readFileSync(path.join(RIG, 'source.txt'), 'utf8').trim()}, ${new Date().toISOString()})`; console.log(l); fs.appendFileSync(out, l + '\n'); };
export const done = () => { console.log(`${passes} pass, ${fails} fail`); process.exit(fails ? 1 : 0); };

// Generated test wallets. Devnet only; kept so that money can always be brought back.
const keys = path.join(RIG, 'wallets.json');
export const wallets = () => (fs.existsSync(keys) ? JSON.parse(fs.readFileSync(keys, 'utf8')) : {});
export const keep = (name, w) => fs.writeFileSync(keys, JSON.stringify({ ...wallets(), [name]: w }, null, 1));
export async function signIn(name, p) {
  const w = wallets()[name];
  const now = await cli('wallet.get', 30000, p);
  if (now.address === w.address) return;
  if (now.address) await cli('wallet.logout', 30000, p);
  const r = w.file ? await cli(`wallet.importKey --file "${w.file}"`, 30000, p) : await cli(`wallet.restore --mnemonic "${w.phrase}"`, 30000, p);
  if (r.address !== w.address) throw new Error('signed in as ' + r.address);
}

// ─── The window, over its debugging port ───
export async function ui(p = 'p1') {
  const port = 24500 + Number(p.replace(/\D/g, '') || 0);
  const page = await until('window', 30000, () => fetch(`http://127.0.0.1:${port}/json`).then((r) => r.json()).then((l) => l.find((x) => x.type === 'page' && !/devtools/.test(x.url))).catch(() => null), 1000);
  const ws = new WebSocket(page.webSocketDebuggerUrl); await new Promise((r) => (ws.onopen = r));
  let id = 0; const wait = new Map(); const errors = [];
  ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id) { wait.get(d.id)?.(d); wait.delete(d.id); } else if (d.method === 'Runtime.exceptionThrown') errors.push(JSON.stringify({ d: d.params.exceptionDetails.exception?.description?.slice(0, 900), s: d.params.exceptionDetails.stackTrace?.callFrames.slice(0, 5).map((f) => f.functionName + ':' + f.lineNumber + ':' + f.columnNumber) })); };
  const send = (method, params = {}) => new Promise((r) => { wait.set(++id, r); ws.send(JSON.stringify({ id, method, params })); });
  await send('Runtime.enable'); await send('Page.enable');
  const js = async (e) => { const r = await send('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true }); if (r.result.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description ?? 'js'); return r.result.result.value; };
  return { js, errors, send, close: () => ws.close(), shot: async (f) => { const r = await send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(f, Buffer.from(r.result.data, 'base64')); } };
}

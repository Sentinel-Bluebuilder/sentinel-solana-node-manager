#!/usr/bin/env node
/**
 * Smoke test on the real system (CI runs it on both kinds of Mac; it also runs on Windows).
 *
 *   npm run build && npx electron-builder --mac --dir --arm64 && npm run test:smoke
 *   SMOKE_APP=/Applications/<name>.app npm run test:smoke     the installed copy instead of the one in release/
 *
 *   1. Electron loads the database module and the system key store works.
 *   2. macOS only: the signature is whole and the app names macOS 13 as its minimum.
 *   3. The packaged app starts with an empty profile, draws its first screen without a script error, and quits.
 *
 * Nothing touches the real profile, a wallet or the chain. Screenshot and log go to SMOKE_DIR. Needs Node.js 22.
 */
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const PORT = 24750;
const MAC = process.platform === 'darwin';
const dir = process.env.SMOKE_DIR ?? mkdtempSync(path.join(os.tmpdir(), 'node-manager-smoke-'));
mkdirSync(dir, { recursive: true });
rmSync(path.join(dir, 'runtime.json'), { force: true });
const env = { ...process.env, SMOKE_DIR: dir, SMOKE_ROOT: ROOT };
delete env.ELECTRON_RUN_AS_NODE;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = false;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failed = true;
}

// ─── Runtime ───
function checkRuntime() {
  try {
    const electron = createRequire(import.meta.url)('electron');
    execFileSync(electron, [path.join(ROOT, 'tests/smoke/runtime')], { env, timeout: 90_000, stdio: 'pipe' });
    const r = JSON.parse(readFileSync(path.join(dir, 'runtime.json'), 'utf8'));
    check('database module', r.database === true, `Electron ${r.electron}, ${r.system}`);
    check('system key store', r.keyStore === true, r.error);
  } catch (err) {
    check('Electron runtime', false, err.message);
  }
}

// ─── Packaged app ───
function packagedApp() {
  if (process.env.SMOKE_APP) return inBundle(process.env.SMOKE_APP);
  const arm = process.arch === 'arm64';
  const folder = MAC ? (arm ? 'mac-arm64' : 'mac') : arm ? 'win-arm64-unpacked' : 'win-unpacked';
  const base = path.join(ROOT, 'release', folder);
  if (!existsSync(base)) throw new Error(`no packaged app in ${base}; run electron-builder --dir first`);
  if (!MAC) return { exe: path.join(base, 'Sentinel Node Manager Solana.exe') };
  return inBundle(path.join(base, readdirSync(base).find((f) => f.endsWith('.app'))));
}

function inBundle(bundle) {
  const bin = path.join(bundle, 'Contents/MacOS');
  return { bundle, exe: path.join(bin, readdirSync(bin)[0]) };
}

function checkBundle(bundle) {
  try {
    execFileSync('codesign', ['--verify', '--deep', '--strict', bundle], { stdio: 'pipe' });
    check('signature is whole', true);
  } catch (err) {
    check('signature is whole', false, String(err.stderr ?? err.message));
  }
  const plist = path.join(bundle, 'Contents/Info.plist');
  const min = execFileSync('plutil', ['-extract', 'LSMinimumSystemVersion', 'raw', plist]).toString().trim();
  check('minimum macOS is 13', Number.parseInt(min, 10) === 13, min);
}

async function connect(url) {
  const ws = new WebSocket(url);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = () => reject(new Error(`no connection to ${url}`));
  });
  let id = 0;
  const waiting = new Map();
  const events = [];
  ws.onmessage = (m) => {
    const d = JSON.parse(m.data);
    if (d.id) waiting.get(d.id)?.(d.result ?? {});
    else events.push(d);
  };
  const send = (method, params = {}) =>
    new Promise((resolve) => {
      waiting.set(++id, resolve);
      ws.send(JSON.stringify({ id, method, params }));
    });
  return { send, events };
}

async function checkApp(exe) {
  const child = spawn(exe, [`--user-data-dir=${path.join(dir, 'profile')}`, `--remote-debugging-port=${PORT}`], { env });
  let log = '';
  child.stdout.on('data', (d) => { log += d; });
  child.stderr.on('data', (d) => { log += d; });
  child.on('error', (err) => { log += `\n${err.message}`; });
  try {
    let page;
    let last = '';
    for (let i = 0; i < 60 && !page && child.exitCode === null; i++) {
      await sleep(1000);
      try {
        page = (await (await fetch(`http://127.0.0.1:${PORT}/json`)).json()).find((t) => t.type === 'page');
      } catch (err) {
        last = err.message;
      }
    }
    check('packaged app opens a window', Boolean(page), page ? '' : `exit code ${child.exitCode}; ${last}`);
    if (!page) return;

    const { send, events } = await connect(page.webSocketDebuggerUrl);
    await send('Runtime.enable');
    let text = '';
    for (let i = 0; i < 30 && !/wallet/i.test(text); i++) {
      await sleep(1000);
      text = (await send('Runtime.evaluate', { expression: 'document.body.innerText', returnByValue: true })).result?.value ?? '';
    }
    check('first screen is drawn', /wallet/i.test(text), `${text.length} characters`);
    const errors = events
      .filter((e) => e.method === 'Runtime.exceptionThrown')
      .map((e) => e.params.exceptionDetails.exception?.description ?? e.params.exceptionDetails.text);
    check('no script errors', errors.length === 0, errors.join('\n'));
    const shot = await send('Page.captureScreenshot', { format: 'png' });
    if (shot.data) writeFileSync(path.join(dir, 'first-screen.png'), Buffer.from(shot.data, 'base64'));

    const version = await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json();
    void (await connect(version.webSocketDebuggerUrl)).send('Browser.close');
    for (let i = 0; i < 30 && child.exitCode === null; i++) await sleep(1000);
    check('app quits by itself', child.exitCode === 0, `exit code ${child.exitCode}`);
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
    writeFileSync(path.join(dir, 'app.log'), log);
    if (failed) console.log(log.slice(-4000));
  }
}

checkRuntime();
try {
  const { exe, bundle } = packagedApp();
  if (bundle) checkBundle(bundle);
  await checkApp(exe);
} catch (err) {
  check('packaged app', false, err.stack);
}
console.log(`files: ${dir}`);
process.exit(failed ? 1 : 0);

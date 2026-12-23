// ─── Driver: the sweep's own copy of the app, over its debugging port ───
// Same calls the in-app inspection port will offer (open, settle, measure, screenshot), plus click, reload and
// errors. When that port is done, a driver-port.mjs with these method names replaces this file.
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const PROJECT = path.resolve(HERE, '../../..');
export const RIG = path.resolve(process.env.SWEEP_RIG ?? path.join(os.homedir(), 'nm-ui-sweep', 'rig'));
const PORT = Number(process.env.SWEEP_PORT ?? 24610);
const ELECTRON = path.join(PROJECT, 'node_modules/electron/dist', { win32: 'electron.exe', darwin: 'Electron.app/Contents/MacOS/Electron' }[process.platform] ?? 'electron');
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ─── The app's own inspection code, bundled from source ───
/** INSPECT_PAGES, MEASURE_SOURCE and checkPage from the frozen tree, so both tools open and measure alike. */
export async function appInspection() {
  const out = path.join(RIG, 'inspection.mjs');
  const { buildSync } = (await import('module')).createRequire(PROJECT + '/package.json')('esbuild');
  buildSync({
    stdin: {
      contents: `export { INSPECT_PAGES } from './src/shared/inspect';
export { HEALTH_SCENARIOS, REMOVAL_SCENARIOS, RECOVERY_SCENARIOS } from './src/shared/simulation-states';
export { MEASURE_SOURCE } from './src/main/services/inspect/measure';
export { checkPage } from './src/main/services/inspect/rules';`,
      resolveDir: path.join(RIG, 'src-frozen'), loader: 'ts',
    },
    bundle: true, format: 'esm', platform: 'node', outfile: out, logLevel: 'error',
  });
  return import('file:///' + out.replace(/\\/g, '/') + '?t=' + Date.now());
}

// ─── Start and stop ───
const pidFile = (profile) => path.join(RIG, `pid-${profile}.txt`);
const dataDir = (profile) => path.join(RIG, 'data-' + profile);
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

/** Copies the owner's profile for the live pass: no caches, no lock or pipe files, no old inspection runs. */
export function copyLiveProfile(profile = 'live') {
  const from = path.join(process.env.APPDATA, 'sentinel-node-manager-solana');
  const to = dataDir(profile);
  fs.rmSync(to, { recursive: true, force: true });
  try {
    execFileSync('robocopy', [from, to, '/E', '/R:1', '/W:1', '/NFL', '/NDL', '/NJH', '/NJS', '/XD', 'Cache', 'Code Cache', 'GPUCache',
      'DawnGraphiteCache', 'DawnWebGPUCache', 'GrShaderCache', 'GPUPersistentCache', 'Crashpad', 'logs', 'inspect', 'blob_storage', 'ShaderCache', 'sample-workspace', 'tests',
      'before-earnings-2026-12-13', 'before-usage-layout-2026-12-13',
      '/XF', 'lockfile', 'cli-endpoint.json', 'SingletonLock'], { stdio: 'ignore' });
  } catch (e) {
    if (e.status >= 8) throw new Error('profile copy failed, robocopy ' + e.status); // 0-7 = copied
  }
  return to;
}

export async function start(profile, { simulation = false, env = {} } = {}) {
  await stop(profile);
  fs.mkdirSync(dataDir(profile), { recursive: true });
  const log = fs.openSync(path.join(RIG, `app-${profile}.log`), 'a');
  const args = ['-r', path.join(HERE, 'hook.cjs'), path.join(RIG, 'app'), `--user-data-dir=${dataDir(profile)}`, `--remote-debugging-port=${PORT}`];
  // Headless inspection (docs/SCREEN-INSPECTION.md): window never shown, no tray, updater or chain work, port open.
  args.push('--inspect-headless');
  if (simulation && process.env.SWEEP_NO_HEADLESS) args.push('--open-simulation');
  const child = spawn(ELECTRON, args, { cwd: path.join(RIG, 'app'), detached: true, stdio: ['ignore', log, log], env: { ...process.env, SWEEP_RIG: RIG, ...env } });
  child.unref();
  fs.writeFileSync(pidFile(profile), String(child.pid));
}

/** Ends only the copy this file started (its command line must name the sweep's data folder). */
export async function stop(profile) {
  if (!fs.existsSync(pidFile(profile))) return;
  const pid = Number(fs.readFileSync(pidFile(profile), 'utf8'));
  if (alive(pid)) {
    const cmd = execFileSync('powershell', ['-NoProfile', '-Command', `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`], { encoding: 'utf8' });
    if (!cmd.includes('data-' + profile)) throw new Error(`pid ${pid} is not the sweep copy; not stopped`);
    execFileSync('taskkill', ['/F', '/T', '/PID', String(pid)]);
    while (alive(pid)) await sleep(200);
  }
  fs.unlinkSync(pidFile(profile));
  await sleep(800);
}

// ─── The app's inspection port ───
/** `cmd(name, args)` against the copy's own port (token from its port.json). Waits for the port to come up. */
export async function inspectPort(profile, timeoutMs = 90000) {
  const file = path.join(dataDir(profile), 'inspect', 'port.json');
  const end = Date.now() + timeoutMs;
  let info;
  while (Date.now() < end) {
    try { info = JSON.parse(fs.readFileSync(file, 'utf8')); if (alive(info.pid)) break; } catch { /* not written yet */ }
    info = undefined; await sleep(500);
  }
  if (!info) throw new Error('inspection port did not open: ' + file);
  const cmd = async (name, args = {}, ms = 60000) => {
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), ms);
    try {
      const r = await fetch(`http://127.0.0.1:${info.port}/`, {
        method: 'POST', signal: ctl.signal,
        headers: { authorization: 'Bearer ' + info.token, 'content-type': 'application/json' },
        body: JSON.stringify({ cmd: name, args }),
      });
      const body = await r.json().catch(() => ({}));
      if (!r.ok || body.ok === false || body.error) throw new Error(`${name}: ${body.error ?? r.status}`);
      return body.value;
    } finally { clearTimeout(t); }
  };
  return { cmd, info };
}

// ─── One page target ───
async function targets() {
  try { return (await (await fetch(`http://127.0.0.1:${PORT}/json`)).json()).filter((t) => t.type === 'page' && !/devtools/.test(t.url)); } catch { return []; }
}

/** Connects to the main window (`want: 'live'`) or to the simulation view (`want: 'simulation'`). */
export async function connect(want, timeoutMs = 60000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    for (const t of await targets()) {
      const page = await session(t.webSocketDebuggerUrl).catch(() => null);
      if (!page) continue;
      const sim = await page.js('window.api?.simulation?.active === true && !!window.__nmInspect').catch(() => null);
      const ready = await page.js('!!window.__nmInspect').catch(() => false);
      if (ready && (want === 'simulation') === sim) return page;
      page.close();
    }
    await sleep(1000);
  }
  throw new Error(`no ${want} page on port ${PORT} after ${timeoutMs / 1000} s`);
}

export async function session(url) {
  const ws = new WebSocket(url);
  await new Promise((ok, fail) => { ws.onopen = ok; ws.onerror = () => fail(new Error('ws')); });
  let id = 0;
  const wait = new Map();
  const errors = [];
  const listeners = new Set();
  ws.onmessage = (m) => {
    const d = JSON.parse(m.data);
    if (d.id) { wait.get(d.id)?.(d); wait.delete(d.id); return; }
    if (d.method) for (const f of listeners) f(d);
    if (d.method === 'Runtime.exceptionThrown') {
      const x = d.params.exceptionDetails;
      errors.push({ kind: 'exception', text: (x.exception?.description ?? x.text ?? '').slice(0, 600) });
    } else if (d.method === 'Runtime.consoleAPICalled' && (d.params.type === 'error' || d.params.type === 'assert')) {
      errors.push({ kind: 'console', text: d.params.args.map((a) => a.value ?? a.description ?? '').join(' ').slice(0, 600) });
    } else if (d.method === 'Log.entryAdded' && d.params.entry.level === 'error') {
      errors.push({ kind: 'log', text: (d.params.entry.text + ' ' + (d.params.entry.url ?? '')).slice(0, 600) });
    }
  };
  // A page that closes (Exit simulation destroys its view) never answers: fail what it still owes at once.
  let closed = false;
  ws.onclose = () => { closed = true; for (const f of [...wait.values()]) f({ error: { message: 'cdp closed: the page went away' } }); wait.clear(); };
  const send = (method, params = {}, ms = 30000) => new Promise((ok, fail) => {
    if (closed) { fail(new Error('cdp closed: the page went away (' + method + ')')); return; }
    const n = ++id;
    const t = setTimeout(() => { wait.delete(n); fail(new Error('cdp timeout: ' + method)); }, ms);
    wait.set(n, (d) => { clearTimeout(t); d.error ? fail(new Error(d.error.message)) : ok(d.result); });
    ws.send(JSON.stringify({ id: n, method, params }));
  });
  await send('Runtime.enable');
  await send('Page.enable');
  await send('Log.enable');
  const js = async (expression, ms = 30000) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, ms);
    if (r.exceptionDetails) throw new Error((r.exceptionDetails.exception?.description ?? r.exceptionDetails.text ?? 'js').slice(0, 400));
    return r.result.value;
  };
  const page = {
    js, send, close: () => ws.close(),
    /** Every CDP event; returns a remover. */
    on: (f) => { listeners.add(f); return () => listeners.delete(f); },
    /** Errors seen since the last call. */
    takeErrors: () => errors.splice(0),
    settle: () => js('window.__nmInspect.settle(10000)', 15000),
    open: (route, click) => js(`window.__nmInspect.open(${JSON.stringify(route)}, ${click ? JSON.stringify(click) : 'undefined'})`, 20000),
    state: () => js('window.__nmInspect.state()'),
    theme: (t) => js(`window.__nmInspect.theme(${JSON.stringify(t)})`, 15000),
    measure: (source) => js(source, 20000),
    async size(width, height) {
      await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
      return js('window.__nmInspect.settle(6000)', 10000);
    },
    async screenshot(file) {
      await js('window.__nmInspect.mask(true)');
      try {
        const r = await send('Page.captureScreenshot', { format: 'png' });
        fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
      } finally { await js('window.__nmInspect.mask(false)').catch(() => 0); }
    },
    /** A real reload of the page; resolves when the page has its hook again and has settled. */
    async reload() {
      const t0 = Date.now();
      await send('Page.reload', { ignoreCache: true });
      for (let i = 0; i < 100; i++) {
        await sleep(150);
        if (await js('document.readyState === "complete" && !!window.__nmInspect').catch(() => false)) break;
      }
      const s = await js('window.__nmInspect.settle(12000)', 16000).catch((e) => ({ settled: false, error: e.message }));
      return { ...s, ms: Date.now() - t0 };
    },
    key: async (key) => {
      const code = { Escape: 27, Enter: 13, Tab: 9 }[key];
      await send('Input.dispatchKeyEvent', { type: 'keyDown', key, code: key, windowsVirtualKeyCode: code });
      await send('Input.dispatchKeyEvent', { type: 'keyUp', key, code: key, windowsVirtualKeyCode: code });
    },
    /** A real pointer click at the centre of the box. */
    async clickAt(box) {
      const x = box.x + box.width / 2; const y = box.y + box.height / 2;
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
    },
  };
  return page;
}

// ─── IPC log written by hook.cjs ───
const IPC_LOG = path.join(RIG, 'ipc.log');
export const ipcMark = () => (fs.existsSync(IPC_LOG) ? fs.statSync(IPC_LOG).size : 0);
export function ipcSince(mark) {
  if (!fs.existsSync(IPC_LOG)) return [];
  const fd = fs.openSync(IPC_LOG, 'r');
  const size = fs.fstatSync(fd).size;
  const buf = Buffer.alloc(Math.max(0, size - mark));
  fs.readSync(fd, buf, 0, buf.length, mark);
  fs.closeSync(fd);
  return buf.toString('utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

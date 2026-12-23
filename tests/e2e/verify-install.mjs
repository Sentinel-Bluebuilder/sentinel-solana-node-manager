// ─── GitHub Verify of an installed app, against the real GitHub ───
// Starts the installed app, checks it, reads the page, then changes files of the installation and expects red.
//   node tests/e2e/verify-install.mjs --app <program> --out <folder> [--standards <n>] [--root <installed folder>] [--app-arg <arg>]...
//   --root: also edit, add and remove a file there. Without it (AppImage, portable: unpacked read-only) only the check.
//   --seed: an older version: change a setting and stop. --kept: that setting must still be there.
// GitHub allows 60 calls an hour for each address, and test machines share theirs: the check waits for the next hour.
// Exit 75: still no calls left after 70 minutes. That is neither a pass nor a failure: run it again.
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const all = (n) => process.argv.flatMap((a, i) => (a === `--${n}` ? [process.argv[i + 1]] : []));
const [exe, out, root] = ['app', 'out', 'root'].map((n) => all(n)[0]);
const flag = (n) => process.argv.includes(`--${n}`);
const standards = Number(all('standards')[0] ?? 0);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PORT = 9611;
fs.mkdirSync(out, { recursive: true });
let failed = 0;
const check = (ok, what, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${what}${detail ? `: ${detail}` : ''}`);
  if (!ok) failed++;
};

const log = fs.openSync(path.join(out, 'app.log'), 'a');
const child = spawn(exe, [...all('app-arg'), `--remote-debugging-port=${PORT}`], { stdio: ['ignore', log, log], detached: process.platform !== 'win32' });
function stop(code) {
  try {
    if (process.platform === 'win32') execFileSync('taskkill', ['/F', '/T', '/PID', String(child.pid)], { stdio: 'ignore' });
    else process.kill(-child.pid, 'SIGKILL');
  } catch (err) {
    console.log('app already gone:', err.message);
  }
  process.exit(code);
}

let page;
for (let i = 0; i < 180 && !page; i++) {
  await sleep(1000);
  try {
    page = (await (await fetch(`http://127.0.0.1:${PORT}/json`)).json()).find((t) => t.type === 'page' && !t.url.startsWith('devtools'));
  } catch (err) {
    if (i === 179) console.log('no window:', err.message);
  }
}
if (!page) {
  check(false, 'the app opened its window');
  stop(1);
}
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = no; });
let id = 0;
const waiting = new Map();
ws.onmessage = (m) => { const d = JSON.parse(m.data); waiting.get(d.id)?.(d); waiting.delete(d.id); };
const send = (method, params = {}) => new Promise((ok) => { waiting.set(++id, ok); ws.send(JSON.stringify({ id, method, params })); });
async function js(expression) {
  const { result } = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
  return result.result.value;
}
const shot = async (name) => fs.writeFileSync(path.join(out, `${name}.png`), Buffer.from((await send('Page.captureScreenshot', { format: 'png' })).result.data, 'base64'));
for (let i = 0; i < 60 && !(await js('!!window.api?.settings && document.readyState === "complete"')); i++) await sleep(500);

if (flag('seed')) {
  await js('window.api.settings.set({ minimizeToTrayOnClose: true })');
  check(await js('window.api.settings.get().then((s) => s.minimizeToTrayOnClose === true)'), 'the older app keeps a changed setting');
  await sleep(12_000); // Windows writes the app's key about 10 s after the first start.
  stop(failed ? 1 : 0);
}
if (flag('kept')) check(await js('window.api.settings.get().then((s) => s.minimizeToTrayOnClose === true)'), 'the setting of the older version is still there');

const giveUp = Date.now() + 70 * 60_000;
/** Waits until this address has enough calls left for one check. Asking for the limit is free. */
async function callsLeft() {
  for (;;) {
    const { remaining, reset } = (await (await fetch('https://api.github.com/rate_limit')).json()).resources.core;
    if (remaining >= 15) return;
    if (Date.now() > giveUp) {
      console.log('NOT CHECKED GitHub allows no more calls from this address in this hour');
      stop(75);
    }
    const ms = Math.min(Math.max(reset * 1000 - Date.now(), 0) + 5000, 5 * 60_000);
    console.log(`${remaining} calls left, next hour at ${new Date(reset * 1000).toISOString()}: waiting ${Math.round(ms / 1000)} s`);
    await sleep(ms);
  }
}

/** One full check. The app allows two a minute, so the caller waits in between. */
async function verify() {
  await callsLeft();
  let r;
  for (let i = 0; !r; i++) {
    try {
      r = await js('window.api.verify.run(true)');
    } catch (err) {
      if (i > 4 || !/too fast/.test(err.message)) throw err;
      await sleep(35_000);
    }
  }
  const states = Object.values(r.proofs).map((p) => p.code);
  if (r.stale === 'rate-limited' || states.includes('rate-limited')) {
    // Another machine behind the same address took the last calls.
    await sleep(35_000);
    return verify();
  }
  return r;
}
const states = (r) => Object.entries(r.proofs).map(([k, p]) => `${k} ${p.state}/${p.code}`).join(', ');
const r = await verify();
fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify(r, null, 1));
console.log(`version ${r.app.version} ${r.app.os} ${r.app.arch}, files ${r.files?.same} of ${r.files?.expected}`);
for (const [step, p] of Object.entries(r.proofs)) check(p.state === 'ok', step, `${p.code} ${p.detail ?? ''}`);
check(r.releases[0]?.assets.every((a) => a.proven), 'every file of the release is signed', `${r.releases[0]?.assets.filter((a) => a.proven).length} of ${r.releases[0]?.assets.length}`);

const click = (text) => js(`(() => { const b = [...document.querySelectorAll('button, a')].find((x) => new RegExp(${JSON.stringify(text)}).test(\`\${x.textContent} \${x.getAttribute('aria-label') ?? ''}\`)); b?.click(); return !!b; })()`);
for (let i = 0; i < 10 && !(await click('^Skip')); i++) await sleep(500); // the welcome box of a first start
for (let i = 0; i < 40 && !(await click('GitHub Verify')); i++) await sleep(500);
await sleep(6000);
await shot('overview');
await click('^Standards ');
await sleep(1500);
await shot('standards');
const rows = await js(`[...document.querySelectorAll('.gv-standards-table tbody tr')].map((tr) => ({ met: !!tr.querySelector('.sy-tone-green'), text: tr.innerText.replace(/\\s+/g, ' ') }))`);
for (const row of rows) console.log(`${row.met ? 'met ' : 'OPEN'} ${row.text}`);
const met = rows.filter((x) => x.met).length;
if (standards) check(met >= standards && rows.length === 10, 'standards met', `${met} of ${rows.length}, expected ${standards}`);

if (root) {
  const sudo = (cmd, ...a) => { // deb and rpm install as root
    if (process.platform === 'linux' && process.getuid() !== 0) execFileSync('sudo', [cmd, ...a]);
    else execFileSync(cmd, a);
  };
  const res = path.join(root, process.platform === 'darwin' ? 'Resources' : 'resources');
  const victim = path.join(res, 'THIRD-PARTY-NOTICES.md');
  const keep = path.join(out, 'kept.bin');
  const edited = path.join(out, 'edited.bin');
  fs.copyFileSync(victim, keep);
  fs.writeFileSync(edited, Buffer.concat([fs.readFileSync(victim), Buffer.from('x')]));
  const put = (from, to) => (process.platform === 'win32' ? fs.copyFileSync(from, to) : sudo('cp', from, to));
  const drop = (f) => (process.platform === 'win32' ? fs.rmSync(f) : sudo('rm', f));
  const cases = [
    ['one changed byte', () => put(edited, victim), () => put(keep, victim), 'bad'],
    ['an added script', () => put(edited, path.join(res, 'evil.js')), () => drop(path.join(res, 'evil.js')), 'bad'],
    ['a removed file', () => drop(victim), () => put(keep, victim), 'bad'],
    ['all put back', () => undefined, () => undefined, 'ok'],
  ];
  for (const [what, change, undo, want] of cases) {
    await sleep(32_000);
    change();
    const now = await verify();
    check(now.proofs.computer.state === want, `${what}: This computer is ${want}`, states(now));
    if (what === 'one changed byte') {
      await js('location.reload()');
      await sleep(8000);
      for (let i = 0; i < 20 && !(await click('GitHub Verify')); i++) await sleep(500);
      await sleep(5000);
      await shot('changed-file');
    }
    undo();
  }
}
console.log(failed ? `${failed} FAILED` : 'ALL PASSED');
stop(failed ? 1 : 0);

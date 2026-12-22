#!/usr/bin/env node
// ─── npm run inspect: every screen, no window ───
// Starts the built app with --inspect-headless (own data folder), walks pages × sizes × themes × data sets,
// writes report.json, problems.txt and one PNG per screen into <userData>/inspect/<date-time>/.
// Exit code: 0 = every screen opened and measured; 1 = a screen failed to open, settle, resize or capture.
// Design problems are REPORTED in problems.txt only and never fail the run (owner, 2026-12-16).
//
// Options: --pages overview,nodes   --sizes 1024x640,1280x720   --themes dark,light
//          --fail-on SCROLL-STRAY,SCROLL-BLANK  (exit 1 when one of these rules is found; the run is report-only without it)
//          --data live,normal        --user-data-dir <path>       --mask   --keep (leave the app running)
//          --langs en,de | all       (each page in each language; default: the app's own language only)
//          --max-ms 2000             (a page whose data takes longer than this to show is a failure: readyMs,
//                                     navigation to no read pending and no skeleton; settle time has a 1.5 s floor)
//          --app <packaged binary>   (inspect the packaged build instead of out/ with the dev Electron)
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { promises as fs, existsSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

// ─── Options ───
const argv = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : fallback;
};
const list = (name, fallback) => opt(name, fallback).split(',').map(s => s.trim()).filter(Boolean);
const FAIL_ON = new Set(list('fail-on', '')); // rules that make the run fail; none by default (report only)
const SIZES = list('sizes', '1024x640,1280x720').map(s => s.split('x').map(Number));
const THEMES = list('themes', 'dark,light');
const DATA = list('data', 'normal');
const ONLY = opt('pages', '') ? list('pages', '') : null;
const MASK = argv.includes('--mask');
const KEEP = argv.includes('--keep');
const LOCALE_DIR = path.join(root, 'src/renderer/src/i18n/locales');
const LANGS = opt('langs', '') === 'all'
  ? (await fs.readdir(LOCALE_DIR)).filter(f => f.endsWith('.json')).map(f => f.slice(0, -5)).sort()
  : list('langs', '');
const MAX_MS = Number(opt('max-ms', '0')) || 0;
const APP = opt('app', '') ? path.resolve(opt('app', '')) : '';
const userData = path.resolve(opt('user-data-dir', '') || await fs.mkdtemp(path.join(os.tmpdir(), 'snm-inspect-')));

// ─── Start the app ───
const main = path.join(root, 'out/main/index.cjs');
if (APP ? !existsSync(APP) : !existsSync(main)) {
  console.error(APP ? `No packaged app at ${APP}.` : 'No build in out/: run `npm run build` first.');
  process.exit(1);
}
// A port.json left by a run that was killed would point at a dead port.
await fs.rm(path.join(userData, 'inspect', 'port.json'), { force: true });
// Ubuntu 24.04 forbids the unprivileged user namespaces Chromium's sandbox needs (and a plain checkout has no
// root-owned chrome-sandbox): Linux runs without it, as the journeys do. Inspection loads only the app's own pages.
const sandbox = process.platform === 'linux' ? ['--no-sandbox'] : [];
const child = spawn(APP || require('electron'), [...(APP ? [] : [root]), '--inspect-headless', '--user-data-dir=' + userData, ...sandbox], {
  cwd: APP ? path.dirname(APP) : root,
  // Ignored unless asked for: a pipe this script no longer reads would break the app's console writes.
  stdio: ['ignore', process.env.SNM_INSPECT_VERBOSE ? 'inherit' : 'ignore', process.env.SNM_INSPECT_VERBOSE ? 'inherit' : 'ignore'],
  env: { ...process.env, SNM_HEADLESS: '1', ELECTRON_RENDERER_URL: '' },
  windowsHide: true,
});
let exited = false;
child.once('exit', code => { exited = true; if (!stopping) console.error(`App exited early (code ${code}).`); });
let stopping = false;
const stop = () => {
  stopping = true;
  if (exited) return;
  if (process.platform === 'win32') spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  else child.kill('SIGTERM');
};
process.on('SIGINT', () => { stop(); process.exit(130); });

const portFile = path.join(userData, 'inspect', 'port.json');
async function waitForPort() {
  const until = Date.now() + 90_000;
  while (Date.now() < until) {
    if (exited) throw new Error('The app stopped before it opened its port');
    try { return JSON.parse(await fs.readFile(portFile, 'utf8')); } catch { /* not written yet: keep waiting */ }
    await new Promise(r => setTimeout(r, 300));
  }
  throw new Error('No inspection port after 90 s');
}

let conn;
async function call(cmd, args = {}) {
  const res = await fetch(`http://127.0.0.1:${conn.port}/`, {
    method: 'POST',
    headers: { authorization: `Bearer ${conn.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ cmd, args }),
  });
  const body = await res.json();
  if (!body.ok) throw new Error(`${cmd}: ${body.error}`);
  return body.value;
}

// ─── Walk ───
const failures = [];
/** The last picture: the same bytes for a different screen means the capture was stale. */
let lastShot = { hash: '', where: '' };
const results = [];
const problems = [];
let code = 0;
try {
  conn = await waitForPort();
  console.log(`Inspection port ${conn.port}, data folder ${userData}`);
  const { pages } = await call('ui.pages');
  const chosen = pages.filter(p => p.openable && (!ONLY || ONLY.includes(p.id)));
  for (const data of DATA) {
    try { await call('ui.data', { set: data }); } catch (e) { failures.push({ data, step: 'ui.data', error: e.message }); continue; }
    for (const [width, height] of SIZES) {
      const sized = await call('ui.size', { width, height }).catch(e => ({ error: e.message }));
      if (sized.error || !sized.exact) failures.push({ data, size: `${width}x${height}`, step: 'ui.size', error: sized.error ?? `got ${sized.width}x${sized.height}` });
      for (const theme of THEMES) {
        await call('ui.theme', { theme });
        for (const lang of LANGS.length ? LANGS : ['']) {
          if (lang) {
            try { await call('ui.language', { code: lang }); } catch (e) { failures.push({ data, theme, lang, step: 'ui.language', error: e.message }); continue; }
          }
          for (const page of chosen) {
            const tabs = page.tabs.length ? page.tabs : [{ id: '' }];
            for (const tab of tabs) {
              const where = page.id + (tab.id ? '/' + tab.id : '');
              const name = `${page.id}${tab.id ? '-' + tab.id : ''}-${width}x${height}-${theme}${lang ? '-' + lang : ''}${DATA.length > 1 ? '-' + data : ''}`.replace(/[^\w.-]+/g, '_');
              try {
                const opened = await call('ui.open', { page: page.id, ...(tab.id ? { tab: tab.id } : {}) });
                if (!opened.matches) throw new Error(`asked for ${page.id}, the app shows ${opened.shown}`);
                if (!opened.settled) failures.push({ where, size: `${width}x${height}`, theme, lang, data, step: 'settle', error: `not settled after ${opened.ms} ms` });
                else if (MAX_MS && !(opened.readyMs <= MAX_MS)) failures.push({ where, size: `${width}x${height}`, theme, lang, data, step: 'time', error: `data shown after ${opened.readyMs ?? '?'} ms, limit ${MAX_MS} ms${opened.heldBy ? '; held by ' + opened.heldBy : ''}${opened.slowReads?.length ? '; slow reads: ' + opened.slowReads.map(r => `${r.channel} ${r.ms} ms`).join(', ') : ''}` });
                const { report, problems: found } = await call('ui.inspect', { where });
                const shot = await call('ui.screenshot', { file: name + '.png', maskAddresses: MASK });
                const hash = createHash('sha256').update(await fs.readFile(shot.file)).digest('hex');
                const same = hash === lastShot.hash && lastShot.where !== where;
                const before = lastShot.where;
                lastShot = { hash, where };
                if (same) throw new Error(`screenshot is the same picture as ${before}: capture was stale`);
                results.push({ where, shown: opened.shown, sidebar: opened.sidebar, settled: opened.settled, quiet: opened.quiet, ms: opened.ms, readyMs: opened.readyMs, slowReads: opened.slowReads, heldBy: opened.heldBy, size: `${width}x${height}`, theme, lang, data, screenshot: shot.file, report });
                problems.push(...found.map(p => ({ ...p, data, lang })));
                process.stdout.write(`ok   ${name}  ${opened.readyMs} ms ready, ${opened.ms} ms settled${opened.heldBy ? ' (held by ' + opened.heldBy + ')' : ''}${opened.slowReads?.length ? ' [slow: ' + opened.slowReads.map(r => `${r.channel} ${r.ms}`).join(', ') + ']' : ''} (${found.length} design notes)\n`);
              } catch (e) {
                // Live data without a node has no node page to show: nothing is wrong with the screen.
                if (data === 'live' && /^ui\.open: No node in the open data/.test(e.message)) { process.stdout.write(`skip ${name}  no node in this data\n`); continue; }
                failures.push({ where, size: `${width}x${height}`, theme, lang, data, step: 'open/inspect/screenshot', error: e.message });
                process.stdout.write(`FAIL ${name}  ${e.message}\n`);
              }
            }
          }
        }
      }
    }
  }
  const state = await call('ui.state');
  const runDir = state.runDir;
  await fs.mkdir(runDir, { recursive: true });
  const line = p => [p.rule, p.severity, p.where, p.size, p.theme, p.lang ?? '', p.data, p.selector, p.message, `measured=${p.measured} expected=${p.expected}`].map(s => String(s).replace(/[\t\r\n]+/g, ' ')).join('\t');
  await fs.writeFile(path.join(runDir, 'report.json'), JSON.stringify({ at: new Date().toISOString(), app: APP || 'out/', sizes: SIZES, themes: THEMES, langs: LANGS, maxMs: MAX_MS, data: DATA, failures, screens: results }, null, 1));
  await fs.writeFile(path.join(runDir, 'problems.txt'), problems.map(line).join('\n') + (problems.length ? '\n' : ''));
  await fs.writeFile(path.join(runDir, 'failures.txt'), failures.map(f => JSON.stringify(f)).join('\n') + (failures.length ? '\n' : ''));
  console.log(`\n${results.length} screens, ${failures.length} failures, ${problems.length} design notes (report only).`);
  console.log(`Run folder: ${runDir}`);
  const blocking = problems.filter(p => FAIL_ON.has(p.rule));
  for (const p of blocking) console.log(`BLOCKING ${line(p)}`);
  code = failures.length || blocking.length ? 1 : 0;
} catch (e) {
  console.error('Inspection failed:', e.message);
  code = 1;
} finally {
  if (!KEEP) stop();
}
process.exitCode = code;

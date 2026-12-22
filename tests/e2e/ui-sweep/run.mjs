#!/usr/bin/env node
// ─── Frontend God Mode over the Node Manager ───
//   node tests/e2e/ui-sweep/run.mjs sim | normal | live [--plan-only]
// Serves the frozen renderer over http, starts the frozen app headless (write-refusing hook, debugging port) pointed
// at it, chooses the data, writes the god mode profile and runs god mode's own plan → doctor → audit, attached to
// the app's page. God mode does every check; this file only connects it. Time limits are hard (see LIMITS).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { appInspection, connect, copyLiveProfile, inspectPort, PROJECT, RIG, start, stop } from './driver-rig.mjs';

for (const s of [process.stdout, process.stderr]) s.on('error', (err) => fs.appendFileSync(path.join(RIG, 'run-errors.log'), String(err) + '\n'));

const MODE = ['normal', 'live'].includes(process.argv[2]) ? process.argv[2] : 'sim';
const PLAN_ONLY = process.argv.includes('--plan-only');
// clicks: every page and tab at 1280×720 with god mode's click replay. triage: every route and node state at both
// sizes, refresh capture only (god mode auditMode refresh-triage). Split so each run fits its time cap.
const KIND = process.argv.includes('triage') ? 'triage' : 'clicks';
const RUN = process.env.SWEEP_RUN ?? new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
const OUT = path.join(path.dirname(RIG), RUN, `${MODE}-${KIND}${process.env.SWEEP_TAG ? '-' + process.env.SWEEP_TAG : ''}`);
const GODMODE = path.resolve(PROJECT, '../frontend-god-mode/cli/godmode.mjs');
const GM_HOME = path.join(process.env.LOCALAPPDATA, 'FrontendGodMode');
// One file per batch: god mode binds a finished run to the exact profile it was planned with.
const PROFILE = path.join(GM_HOME, 'profiles', `node-manager-solana-${MODE}-${KIND}${process.env.SWEEP_TAG ? '-' + process.env.SWEEP_TAG : ''}.json`);
const WEB_PORT = 5199;
const DEBUG_PORT = Number(process.env.SWEEP_PORT ?? 24610);
const BASE = `http://127.0.0.1:${WEB_PORT}`;
// God mode binds its run to the source it audits and aborts if that source changes. Other sessions edit the
// project all the time, so it audits the frozen copy the test build was made from.
const TARGET_ROOT = path.join(RIG, 'src-frozen');
// A click pass on a page with many dialogs needs more than an hour: CI sets SWEEP_PASS_MIN to the job's time.
const LIMITS = { passMs: Number(process.env.SWEEP_PASS_MIN ?? 60) * 60_000, planMs: 2 * 60_000, doctorMs: 2 * 60_000, dataMs: 3 * 60_000 };
fs.mkdirSync(OUT, { recursive: true });
const log = (...a) => { const l = a.join(' '); console.log(l); fs.appendFileSync(path.join(OUT, 'run.log'), l + '\n'); };

// ─── The renderer over http (so god mode sees a normal origin; the app's dev-URL path loads it) ───
const ROOT = path.join(RIG, 'app', 'out', 'renderer');
const TYPES = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.json': 'application/json', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.webp': 'image/webp', '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf', '.ico': 'image/x-icon', '.jpg': 'image/jpeg' };
const server = http.createServer((req, res) => {
  const parts = decodeURIComponent(new URL(req.url, BASE).pathname).split('/').filter((p) => p && p !== '..');
  // Relative asset paths from /inspect/a/b resolve under that path: take the shortest tail that names a real file.
  for (let i = 0; i < parts.length; i++) {
    const file = path.join(ROOT, ...parts.slice(i));
    if (file.startsWith(ROOT) && fs.existsSync(file) && fs.statSync(file).isFile()) {
      res.writeHead(200, { 'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-store' });
      return fs.createReadStream(file).pipe(res);
    }
  }
  res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' });
  fs.createReadStream(path.join(ROOT, 'index.html')).pipe(res);
});
await new Promise((ok) => server.listen(WEB_PORT, '127.0.0.1', ok));

// ─── Profile: every openable page × tab, plus the forced node states in Simulation ───
async function writeProfile() {
  const ins = await appInspection();
  const routes = [];
  for (const p of ins.INSPECT_PAGES.filter((x) => x.openable)) {
    // Normal mode runs on an empty test wallet: a page of one node cannot open there (it reported "never ready").
    // Those pages are covered by Simulation and the live pass, and listed as not covered here.
    if (MODE === 'normal' && JSON.stringify(p.route).includes('$first')) { log(`  not in this pass (no node in the wallet): ${p.id}`); continue; }
    if (!p.tabs.length) routes.push(`/inspect/${p.id}`);
    for (const t of p.tabs) routes.push(`/inspect/${p.id}/${t.id}`);
  }
  if (MODE === 'sim' && KIND === 'triage') {
    const states = [...Object.keys(ins.HEALTH_SCENARIOS), ...Object.keys(ins.REMOVAL_SCENARIOS), ...Object.keys(ins.RECOVERY_SCENARIOS)];
    for (const st of states) routes.push(`/inspect/node-details/overview?state=${st}`);
    for (const st of Object.keys(ins.HEALTH_SCENARIOS)) routes.push(`/inspect/nodes?state=${st}`);
  }
  if (process.env.SWEEP_ONLY) { const re = new RegExp(process.env.SWEEP_ONLY); routes.splice(0, routes.length, ...routes.filter((r) => re.test(r))); }
  const profile = {
    schemaVersion: 1,
    id: `node-manager-solana-${MODE}-${KIND}`,
    ...(KIND === 'triage' ? { auditMode: 'refresh-triage' } : {}),
    target: { framework: 'declared', baseUrlEnv: 'GODMODE_BASE_URL', rootEnv: 'GODMODE_TARGET_ROOT' },
    routes: { declared: routes, excludeSegments: [], dynamicParameters: {}, expectedRedirects: {}, minimumVisibleText: 12,
      instancesPerShape: 1, siblingLimit: 60, maximumRoutes: routes.length },
    sessions: [{
      id: MODE, required: true, authenticated: false,
      proof: { kind: 'signed-out-absence', value: '#godmode-signed-in-marker' },
      attach: {
        browserUrl: `http://127.0.0.1:${DEBUG_PORT}`, urlIncludes: `127.0.0.1:${WEB_PORT}`,
        evaluate: MODE === 'sim' ? 'window.api?.simulation?.active === true' : 'window.api?.simulation?.active === false',
        writeGuard: 'Node Manager test copy: tests/e2e/ui-sweep/hook.cjs refuses every write IPC call, external link, file dialog and clipboard write',
      },
    }],
    viewports: [
      { id: 'laptop', width: 1280, height: 720, deviceClass: 'desktop' },
      ...(KIND === 'triage' ? [{ id: 'small', width: 1024, height: 640, deviceClass: 'desktop' }] : []),
    ],
    refreshModes: ['cold-hard'],
    scenarios: [{ id: 'baseline', routePattern: '.*', state: 'real', fault: 'none', required: true }],
    repeatCount: 1,
    capture: {
      performanceBudgets: [], motionThresholdPx: 0.25, opacityThreshold: 0.01, firstSecondFloor: 40,
      maximumFrames: 1500, settleMinimumMs: 1000, settleQuietMs: 1500, settleMaximumMs: 12000,
      sampleCostP95BudgetMs: 12, screenshotTimingToleranceMs: 75, pixelCheckpointsMs: [0, 50, 100, 250, 500, 800, 1200, 1600, 3000],
      requiredChannels: ['animation-frame', 'message-channel', 'mutation-observer', 'resize-observer', 'timer', 'layout-shift',
        'console', 'runtime', 'network', 'websocket', 'raw-html', 'screenshots', 'scroll-extents'],
    },
    visualContract: {
      criticalSelectors: ['main'],
      // Only the start-up spinner (index.html, components/BootPending.tsx) is approved: the window before the app
      // mounts. Never approve `.loading-region`: it is on every in-page loader, and approving it hid the empty
      // boxes after a refresh on every page (owner, 2026-12-17). God mode also limits an approved zone in time.
      approvedLoadingZones: ['.boot-pending'],
      approvedLoadingMaxMs: 1000,
      // Designed live updates: System's per-core bars and the 1 s unbonding countdown. Whole System cards are too broad
      // for god mode (MOTION_MASK_TOO_BROAD): System and an unbonding node never go quiet by design (reviewed).
      allowMotionSelectors: ['canvas', '.pulse-dot', '.dot-pulse', '.sy-cores', '.live-countdown'],
      dataSurfaceSelectors: ['table', '.card'],
      routeReadiness: [{ id: 'route-shown', routePattern: '.*', contentSelector: 'html[data-inspect-route] main', readySelector: 'main', minimumVisibleText: 12 }],
    },
    safety: {
      defaultMode: 'audit', safeControlKinds: ['same-origin-link', 'tab', 'disclosure', 'button'],
      // God mode clicks what a click reveals (dialogs, menus) by replaying the opener, three clicks deep, and types
      // one letter into search fields. The budget covers a page's own controls plus what they reveal.
      maximumClicksPerPage: Number(process.env.SWEEP_CLICKS ?? 60), searchFieldText: 'a',
      // The side menu is the same on every page: one part of the run clicks it, the others leave it alone.
      // Refused by selector, not by label: in gm-run-20/21 a language item switched the app to Arabic, the English
      // forbidden terms stopped matching, and "Exit simulation" was clicked. That closes the Simulation view god mode is
      // attached to ("Session with given id not found"), so 25 of 44 pages went blind.
      controlDecisions: [
        { selector: '.lang-menu [role="menuitemradio"]', decision: 'blocked', reason: 'changes the language for the rest of the run; forbidden terms are English' },
        { selector: 'header > button[aria-pressed]', decision: 'blocked', reason: 'Simulation switch: closes the Simulation view the audit is attached to' },
        ...(process.env.SWEEP_MENU === 'skip' ? [{ selector: 'aside nav button', decision: 'blocked',
          reason: 'shared side menu, clicked in the part that runs with SWEEP_MENU unset' }] : []),
        // Row repeats: the same button on every row of a table (or every CLI command) took the click budget before the
        // page's other controls were reached (gm-run-22: 3,813 of 26,373 clicked). Rows 1-2 stand for the rest.
        ...KIND === 'clicks' ? [
          { selector: ':is(table > tbody:nth-of-type(n+3), table > tbody > tr:nth-of-type(n+3)) :is(button, a, summary, [role="button"], [role="link"])',
            decision: 'blocked', reason: 'same row control as on rows 1-2 of this table, which are clicked' },
          { selector: 'li.cli-command-entry:nth-of-type(n+3) button.cli-command-tool', decision: 'blocked',
            reason: 'same command buttons as on the first two commands of the group, which are clicked' },
        ] : [],
        // Part 2 of a page: what part 1 clicked (gm-run-22, controls that open nothing) is left alone, so the budget
        // reaches the controls part 1 did not (tests/e2e/ui-sweep/part2-blocks.json, made from that run).
        ...partTwoBlocks(routes),
      ],
      forbiddenTerms: ['deploy', 'withdraw', 'send', 'transfer', 'remove', 'stop', 'restart', 'start', 'claim', 'collect', 'redeem',
        'delist', 'relist', 'pay', 'fund', 'sweep', 'publish', 'repair', 'reconnect', 'prune', 'clean up', 'quit', 'log out', 'logout',
        'sign out', 'lock', 'password', 'export', 'reveal', 'recovery phrase', 'forget', 'import', 'create wallet', 'restore',
        'simulation', 'exit simulation', 'reload window', 'delete', 'close session', 'open ports', 'close ports', 'set up'],
      forbiddenPathPatterns: ['/logout'],
    },
  };
  fs.mkdirSync(path.dirname(PROFILE), { recursive: true });
  fs.writeFileSync(PROFILE, JSON.stringify(profile, null, 2));
  return routes.length;
}

// ─── Part 2 of a click page (SWEEP_PART=2): leave alone what part 1 already clicked ───
function partTwoBlocks(routes) {
  if (KIND !== 'clicks' || process.env.SWEEP_PART !== '2') return [];
  const file = path.join(path.dirname(fileURLToPath(import.meta.url)), 'part2-blocks.json');
  const blocks = JSON.parse(fs.readFileSync(file, 'utf8'));
  const keys = [...new Set(routes.flatMap((route) => blocks[route] ?? []))];
  log(`  part 2: ${keys.length} controls clicked in part 1 are left alone`);
  return keys.map((selector) => ({ selector, decision: 'blocked', reason: 'clicked in part 1 of this page' }));
}

// ─── A capture lock left by one of this runner's own audits that died (its pid is gone) ───
// God mode never takes a lock over; a person (here: this runner, for its own runs only) removes a dead one.
function clearOwnDeadLocks() {
  const dir = path.join(process.env.TEMP ?? '', 'godmode-coordination');
  if (!fs.existsSync(dir)) return;
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.lock'))) {
    try {
      const lock = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      if (!String(lock.owner).startsWith('node-manager-solana-')) continue;
      let alive = true;
      try { process.kill(lock.pid, 0); } catch (e) { alive = e.code === 'EPERM'; }
      if (!alive) { fs.unlinkSync(path.join(dir, f)); log(`  removed dead lock of ${lock.owner} (pid ${lock.pid})`); }
    } catch (err) { log('  lock check: ' + err.message); }
  }
}

// ─── god mode, with a hard deadline ───
function godmode(args, ms, file) {
  return new Promise((resolve) => {
    const out = fs.openSync(path.join(OUT, file), 'a');
    const child = spawn(process.execPath, [GODMODE, ...args], { cwd: path.dirname(path.dirname(GODMODE)), stdio: ['ignore', out, out],
      env: { ...process.env, GODMODE_BASE_URL: BASE, GODMODE_TARGET_ROOT: TARGET_ROOT } });
    const timer = setTimeout(() => { log(`  ${args[0]}: hit the ${ms / 60000} min limit, stopped`); child.kill(); }, ms);
    child.on('exit', (code) => { clearTimeout(timer); resolve(code); });
  });
}

// ─── Run ───
let exit = 0;
try {
  const source = fs.readFileSync(path.join(RIG, 'source.txt'), 'utf8').trim();
  const cells = await writeProfile();
  log(`god mode ${MODE}: source ${source}, ${cells} routes, profile ${PROFILE}, out ${OUT}`);
  if (process.argv.includes('--profile-only')) {
    log('  plan: ' + (await godmode(['plan', PROFILE, '--target-root', TARGET_ROOT, '--base-url', BASE, '--output', path.join(OUT, 'plan.json')], LIMITS.planMs, 'plan.log')));
    server.close(); process.exit(0);
  }
  if (MODE === 'live') log('profile copied to ' + copyLiveProfile('live'));
  await start(MODE, { env: { ELECTRON_RENDERER_URL: BASE + '/', ...(MODE === 'live' ? { SWEEP_ALLOW_UNLOCK: '1' } : {}) } });
  // With an app password the app shows its lock window and starts the inspection port only once unlocked
  // (src/main/index.ts), so the live copy is unlocked first, in that window, over the debugging port.
  if (MODE === 'live') {
    const pw = fs.readFileSync(path.join(RIG, 'live-password.txt'), 'utf8').trim();
    const main = await connect('live', 90_000);
    const r = await main.js(`window.api.security.status().then((st) => !st.locked ? 'not locked'
      : window.api.security.unlock(${JSON.stringify(pw)}).then((after) => after.locked ? 'still locked' : 'unlocked', (e) => 'unlock failed: ' + e.message))`);
    main.close();
    log('  ' + r);
    if (r !== 'unlocked' && r !== 'not locked') throw new Error(r);
  }
  const port = await inspectPort(MODE);
  const data = await port.cmd('ui.data', { set: MODE === 'sim' ? 'normal' : 'live' }, LIMITS.dataMs);
  log('  data ' + JSON.stringify(data));
  // SWEEP_FILM=<route,route,...|all>: per route, open it, hard-refresh, and screenshot at fixed times after the
  // refresh (SWEEP_FILM_AT, ms) into OUT/film/<route>/<ms>.png, to look at every loading frame by eye. No audit.
  if (process.env.SWEEP_FILM) {
    const page = await connect(MODE === 'sim' ? 'simulation' : 'live');
    const [w, h] = (process.env.SWEEP_FILM_SIZE ?? '1280x720').split('x').map(Number);
    await page.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false });
    await page.send('Network.enable');
    await page.send('Network.setCacheDisabled', { cacheDisabled: true });
    await page.send('Page.enable');
    await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `(() => {
      window.__filmMains = []; let last = null;
      new MutationObserver(() => {
        const m = document.querySelector('main');
        if (m && m !== last) { last = m; window.__filmMains.push({ t: Math.round(performance.now()), cls: m.className,
          route: document.documentElement.dataset.inspectRoute ?? null, path: location.hash.slice(0, 80) }); }
      }).observe(document, { childList: true, subtree: true });
    })();` });
    const ins = await appInspection();
    const all = ins.INSPECT_PAGES.filter((x) => x.openable).flatMap((p) => (p.tabs.length ? p.tabs.map((t) => `/inspect/${p.id}/${t.id}`) : [`/inspect/${p.id}`]));
    const routes = process.env.SWEEP_FILM === 'all' ? all : process.env.SWEEP_FILM.split(',');
    const at = (process.env.SWEEP_FILM_AT ?? '250,600,1000,1500,2200,3200,5000').split(',').map(Number);
    for (const route of routes) {
      const dir = path.join(OUT, 'film', route.replace(/^\/inspect\//, '').replace(/[^\w.-]+/g, '_'));
      fs.mkdirSync(dir, { recursive: true });
      try {
        await page.send('Page.navigate', { url: BASE + route });
        await new Promise((r) => setTimeout(r, 4000));
        const t0 = Date.now();
        await page.send('Page.reload', { ignoreCache: true });
        for (const ms of at) {
          const wait = t0 + ms - Date.now();
          if (wait > 0) await new Promise((r) => setTimeout(r, wait));
          const shot = await page.send('Page.captureScreenshot', { format: 'jpeg', quality: 70 });
          fs.writeFileSync(path.join(dir, `${String(Date.now() - t0).padStart(5, '0')}.jpg`), Buffer.from(shot.data, 'base64'));
        }
        // When the page's <main> was replaced (a remount replays the page fade and drops page state), with the route then.
        const mains = await page.js('JSON.stringify(window.__filmMains ?? [])');
        fs.writeFileSync(path.join(dir, 'mains.json'), mains);
        log(`  film ${route}`);
      } catch (e) {
        log(`  film ${route} failed: ${e.message}`);
      }
    }
    page.close();
    await stop(MODE).catch((e) => log('  stop: ' + e.message));
    server.close();
    process.exit(0);
  }
  // SWEEP_NAVFILM=1: transitions by click, not reload. Clicks every sidebar link, then every tab on the tabbed pages,
  // and screenshots 30–900 ms after each click into OUT/navfilm/<step>/<ms>.jpg. Navigation only, nothing is sent.
  if (process.env.SWEEP_NAVFILM) {
    const page = await connect(MODE === 'sim' ? 'simulation' : 'live');
    const [w, h] = (process.env.SWEEP_FILM_SIZE ?? '1280x720').split('x').map(Number);
    await page.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false });
    const at = (process.env.SWEEP_FILM_AT ?? '30,80,140,220,320,500,900').split(',').map(Number);
    const film = async (label, clickExpr) => {
      const dir = path.join(OUT, 'navfilm', label.replace(/[^\w.-]+/g, '_'));
      fs.mkdirSync(dir, { recursive: true });
      // When the new <main> mounted and when it stopped changing, in page time from the click (no eyeballing).
      await page.js(`(() => { const m0 = document.querySelector('main'); window.__nav = { t0: 0, mount: null, last: null };
        window.__navObs?.disconnect();
        window.__navObs = new MutationObserver(() => { const now = performance.now() - window.__nav.t0;
          if (window.__nav.mount === null && document.querySelector('main') !== m0) window.__nav.mount = Math.round(now);
          window.__nav.last = Math.round(now); });
        window.__navObs.observe(document.body, { childList: true, subtree: true, attributes: true, characterData: true });
        return true; })()`);
      if (process.env.SWEEP_PROFILE) { await page.send('Profiler.enable'); await page.send('Profiler.setSamplingInterval', { interval: 200 }); await page.send('Profiler.start'); }
      const t0 = Date.now();
      const ok = await page.js(`(() => { window.__nav.t0 = performance.now(); return ${clickExpr}; })()`);
      if (!ok) { log(`  navfilm ${label}: nothing to click`); return; }
      for (const ms of at) {
        const wait = t0 + ms - Date.now();
        if (wait > 0) await new Promise((r) => setTimeout(r, wait));
        const shot = await page.send('Page.captureScreenshot', { format: 'jpeg', quality: 70 });
        fs.writeFileSync(path.join(dir, `${String(Date.now() - t0).padStart(5, '0')}.jpg`), Buffer.from(shot.data, 'base64'));
      }
      await new Promise((r) => setTimeout(r, 1500));
      if (process.env.SWEEP_PROFILE) fs.writeFileSync(path.join(dir, 'click.cpuprofile'), JSON.stringify((await page.send('Profiler.stop')).profile));
      const nav = await page.js('JSON.stringify(window.__nav)');
      fs.writeFileSync(path.join(dir, 'timing.json'), nav);
      log(`  navfilm ${label}: ${nav}`);
    };
    const open = async (route) => { await page.send('Page.navigate', { url: BASE + route }); await new Promise((r) => setTimeout(r, 4500)); };
    await open('/inspect/overview');
    const sidebar = JSON.parse(await page.js(`JSON.stringify([...document.querySelectorAll('aside nav button')].map((b) => b.textContent.trim()))`));
    for (let i = 0; i < (process.env.SWEEP_NAVFILM_TABS && !process.env.SWEEP_NAVFILM_SIDEBAR ? 0 : sidebar.length); i++) {
      await film(`${String(i).padStart(2, '0')}-side-${sidebar[i]}`, `(() => { const b = document.querySelectorAll('aside nav button')[${i}]; if (!b) return false; b.click(); return true; })()`);
    }
    for (const route of (process.env.SWEEP_NAVFILM_TABS === 'none' ? [] : (process.env.SWEEP_NAVFILM_TABS ?? '/inspect/earnings/all,/inspect/usage/Overview,/inspect/settings/network,/inspect/github-verify/overview,/inspect/node-details/overview').split(','))) {
      await open(route);
      const sel = '.workspace-nav button, .settings-nav button, [role="tablist"] button, [role="tab"]';
      const tabs = JSON.parse(await page.js(`JSON.stringify([...document.querySelectorAll(${JSON.stringify(sel)})].map((b) => b.textContent.trim()))`));
      // SWEEP_NAVFILM_SEQ=3,0,3: click these tabs in this order on one page load (a tab opened again, no reload).
      const seq = process.env.SWEEP_NAVFILM_SEQ ? process.env.SWEEP_NAVFILM_SEQ.split(',').map(Number) : null;
      for (const [n, i] of (seq ?? []).entries()) {
        await film(`seq-${route.split('/')[2]}-${String(n).padStart(2, '0')}-${tabs[i]}`, `(() => { const b = document.querySelectorAll(${JSON.stringify(sel)})[${i}]; if (!b) return false; b.click(); return true; })()`);
      }
      for (let i = 0; i < (seq ? 0 : tabs.length); i++) {
        await film(`tab-${route.split('/')[2]}-${String(i).padStart(2, '0')}-${tabs[i]}`, `(() => { const b = document.querySelectorAll(${JSON.stringify(sel)})[${i}]; if (!b) return false; b.click(); return true; })()`);
      }
    }
    log('  navfilm done');
    page.close();
    await stop(MODE).catch((e) => log('  stop: ' + e.message));
    server.close();
    process.exit(0);
  }
  // SWEEP_BUTTONS=<route,...|all>: every control inside <main> of each page, clicked one by one. Per click: what changed
  // (DOM signature, aria state, dialogs), route change, dialog inside the window or not, console errors; screenshots
  // before/after. Escape after each click (open + cancel); never clicks inside a dialog. Writes stay blocked by the hook.
  if (process.env.SWEEP_BUTTONS) {
    const page = await connect(MODE === 'sim' ? 'simulation' : 'live');
    const [w, h] = (process.env.SWEEP_FILM_SIZE ?? '1280x720').split('x').map(Number);
    await page.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false });
    await page.send('Runtime.enable');
    let errors = [];
    page.on((d) => {
      if (d.method === 'Runtime.exceptionThrown') errors.push('exception: ' + (d.params.exceptionDetails?.exception?.description ?? d.params.exceptionDetails?.text ?? '').slice(0, 200));
      if (d.method === 'Runtime.consoleAPICalled' && d.params.type === 'error') errors.push('console: ' + d.params.args.map((a) => a.value ?? a.description ?? '').join(' ').slice(0, 200));
    });
    const ins = await appInspection();
    const all = ins.INSPECT_PAGES.filter((x) => x.openable).flatMap((p) => (p.tabs.length ? p.tabs.map((t) => `/inspect/${p.id}/${t.id}`) : [`/inspect/${p.id}`]));
    const routes = process.env.SWEEP_BUTTONS === 'all' ? all : process.env.SWEEP_BUTTONS.split(',');
    const SKIP = /(^|\s)(log ?out|lock)$/i;
    const CONTROLS = 'main button, main a[href], main [role="button"], main [role="tab"], main summary, main input[type="checkbox"], main input[type="radio"], main select';
    const state = `(() => { const m = document.querySelector('main'); const dl = [...document.querySelectorAll('[role="dialog"], dialog[open], .modal, [aria-modal="true"]')].filter((e) => e.getBoundingClientRect().height > 0);
      const dr = dl.map((e) => { const r = e.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height), out: r.left < 0 || r.top < 0 || r.right > innerWidth + 1 || r.bottom > innerHeight + 1, text: e.innerText.slice(0, 80) }; });
      const aria = [...document.querySelectorAll('[aria-expanded],[aria-pressed],[aria-current],[aria-selected],[aria-checked]')].map((e) => (e.getAttribute('aria-expanded') ?? '') + (e.getAttribute('aria-pressed') ?? '') + (e.getAttribute('aria-current') ?? '') + (e.getAttribute('aria-selected') ?? '') + (e.getAttribute('aria-checked') ?? '')).join('');
      return { route: JSON.stringify(window.__nmInspect.state().route), sig: (m?.innerText.length ?? 0) + ':' + (m?.querySelectorAll('*').length ?? 0) + ':' + aria.length + ':' + aria, dialogs: dr, focus: document.activeElement?.tagName }; })()`;
    const results = [];
    const outDir = path.join(OUT, 'buttons');
    fs.mkdirSync(outDir, { recursive: true });
    const shot = async (file) => { const s = await page.send('Page.captureScreenshot', { format: 'jpeg', quality: 60 }); fs.writeFileSync(file, Buffer.from(s.data, 'base64')); };
    const open = async (route) => { await page.send('Page.navigate', { url: BASE + route }); await new Promise((r) => setTimeout(r, 3000)); };
    for (const route of routes) {
      await open(route);
      const labels = JSON.parse(await page.js(`JSON.stringify([...document.querySelectorAll(${JSON.stringify(CONTROLS)})].map((e) => {
        const r = e.getBoundingClientRect(); return { text: (e.getAttribute('aria-label') || e.innerText || e.title || e.value || e.tagName).trim().replace(/\\s+/g, ' ').slice(0, 50), visible: r.width > 0 && r.height > 0 && e.checkVisibility({ visibilityProperty: true, opacityProperty: true }), disabled: !!e.disabled || e.getAttribute('aria-disabled') === 'true' }; }))`));
      const key = route.replace(/^\/inspect\//, '').replace(/[^\w.-]+/g, '_');
      log(`  buttons ${route}: ${labels.length} controls`);
      const seen = new Map();
      for (let i = 0; i < labels.length; i++) {
        const c = labels[i];
        c.nth = seen.get(c.text) ?? 0;
        seen.set(c.text, c.nth + 1);
        const rec = { route, i, text: c.text, disabled: c.disabled };
        if (!c.visible) { rec.result = 'hidden'; results.push(rec); continue; }
        if (SKIP.test(c.text)) { rec.result = 'skipped (signs out)'; results.push(rec); continue; }
        const findCtl = `[...document.querySelectorAll(${JSON.stringify(CONTROLS)})].filter((e) => (e.getAttribute('aria-label') || e.innerText || e.title || e.value || e.tagName).trim().replace(/\\s+/g, ' ').slice(0, 50) === ${JSON.stringify(c.text)})[${c.nth}]`;
        const now = await page.js(`(() => { const e = ${findCtl}; return e ? 'ok' : null; })()`);
        if (!now) { rec.result = 'drift: not found by label'; results.push(rec); continue; }
        const before = JSON.parse(await page.js(`JSON.stringify(${state})`));
        errors = [];
        const base = path.join(outDir, `${key}-${String(i).padStart(3, '0')}`);
        const clicked = await page.js(`(() => { const e = ${findCtl}; if (!e) return 'gone'; e.scrollIntoView({ block: 'center' }); if (e.tagName === 'A') { e.addEventListener('click', (ev) => ev.preventDefault(), { once: true }); } e.click(); return 'ok'; })()`);
        if (clicked !== 'ok') { rec.result = 'gone before click'; results.push(rec); continue; }
        await new Promise((r) => setTimeout(r, 900));
        const after = JSON.parse(await page.js(`JSON.stringify(${state})`));
        rec.changed = before.sig !== after.sig || after.dialogs.length !== before.dialogs.length;
        rec.navigated = after.route !== before.route ? after.route ?? '(left page)' : null;
        rec.dialogs = after.dialogs;
        rec.errors = errors.slice(0, 5);
        await shot(base + '-after.jpg');
        // Cancel: Escape closes dialogs and menus; a page change is undone by reopening the page.
        await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
        await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
        await new Promise((r) => setTimeout(r, 300));
        const settled = JSON.parse(await page.js(`JSON.stringify(${state})`));
        rec.dialogLeftOpen = settled.dialogs.length > 0;
        // Any change can move what the next index points at (an opened section adds controls): start each click from a
        // fresh page so control i is always the same control.
        if (settled.route !== before.route || settled.dialogs.length || settled.sig !== before.sig) await open(route);
        results.push(rec);
      }
      fs.writeFileSync(path.join(OUT, 'buttons.json'), JSON.stringify(results, null, 1));
    }
    log('  buttons done');
    page.close();
    await stop(MODE).catch((e) => log('  stop: ' + e.message));
    server.close();
    process.exit(0);
  }
  // SWEEP_PROBE=<route>: open one route in the attached page, read what is painted, and stop (no audit).
  if (process.env.SWEEP_PROBE) {
    const page = await connect(MODE === 'sim' ? 'simulation' : 'live');
    if (process.env.SWEEP_PROBE_EMULATE) { const [w, h] = process.env.SWEEP_PROBE_EMULATE === '1' ? [1280, 720] : process.env.SWEEP_PROBE_EMULATE.split('x').map(Number); await page.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false }); }
    await page.send('Page.navigate', { url: BASE + process.env.SWEEP_PROBE });
    if (process.env.SWEEP_PROBE_RELOAD) {
      await new Promise((r) => setTimeout(r, 3000));
      await page.send('Network.enable');
      await page.send('Network.setCacheDisabled', { cacheDisabled: true });
      await page.send('Page.reload', { ignoreCache: true });
    }
    for (const wait of (process.env.SWEEP_PROBE_WAITS ?? '3000,12000').split(',').map(Number)) {
      await new Promise((r) => setTimeout(r, wait));
      const probe = await page.js(`(() => {
        const main = document.querySelector('main');
        const anims = document.getAnimations().map((a) => ({ name: a.animationName ?? a.constructor.name, state: a.playState,
          t: Math.round(a.currentTime ?? -1), target: a.effect?.target?.className?.toString().slice(0, 60) }));
        const low = [...(main?.querySelectorAll('*') ?? [])].filter((e) => +getComputedStyle(e).opacity < 0.5 && e.textContent.trim()).slice(0, 8)
          .map((e) => e.tagName + '.' + e.className.toString().slice(0, 60) + ' op=' + getComputedStyle(e).opacity);
        return { openedMs: document.documentElement.dataset.inspectOpenedMs, route: document.documentElement.dataset.inspectRoute, vis: document.visibilityState, text: main?.innerText.length,
          rows: main?.querySelectorAll('tbody tr').length,
          loaders: [...document.querySelectorAll('[aria-busy],[data-loading],[data-skeleton],.skeleton,.skeleton-row,.animate-pulse')]
            .filter((e) => e.getBoundingClientRect().height > 0 && !e.closest('.boot-pending,[role="status"][aria-busy="true"]'))
            .slice(0, 6).map((e) => e.tagName + '.' + e.className.toString().slice(0, 50) + (e.getAttribute('aria-busy') ? ' busy=' + e.getAttribute('aria-busy') : '') + ' in ' + (e.parentElement?.className.toString().slice(0, 40) ?? '')), anims: anims.slice(0, 12), animCount: anims.length, low };
      })()`);
      log('  probe ' + wait + 'ms ' + JSON.stringify(probe));
      if (process.env.SWEEP_PROBE_SELECTORS) {
        const sels = JSON.parse(fs.readFileSync(process.env.SWEEP_PROBE_SELECTORS, 'utf8'))
          .filter((x) => x.startsWith(process.env.SWEEP_PROBE + '|')).map((x) => x.split('|')[1]);
        const boxes = await page.js(`${JSON.stringify(sels)}.map((sel) => { const e = document.querySelector(sel); if (!e) return { sel: sel.slice(-60), missing: true };
          const cs = getComputedStyle(e); return { text: e.textContent.trim().slice(0, 40), cls: e.className.toString().slice(0, 80), tag: e.tagName,
          h: e.clientHeight, sh: e.scrollHeight, lh: cs.lineHeight, fs: cs.fontSize, ov: cs.overflow + '/' + cs.overflowY, to: cs.textOverflow, ws: cs.whiteSpace }; })`);
        log('  boxes ' + JSON.stringify(boxes));
      }
      const shot = await page.send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(OUT, `probe-${wait}.png`), Buffer.from(shot.data, 'base64'));
      const surfaceless = await page.send('Page.captureScreenshot', { format: 'png', fromSurface: false });
      fs.writeFileSync(path.join(OUT, `probe-${wait}-nosurface.png`), Buffer.from(surfaceless.data, 'base64'));
      let last = null; let frames = 0;
      const off = page.on((d) => { if (d.method === 'Page.screencastFrame') { last = d.params.data; frames++; page.send('Page.screencastFrameAck', { sessionId: d.params.sessionId }).catch(() => 0); } });
      await page.send('Page.startScreencast', { format: 'png', everyNthFrame: 1 });
      await new Promise((r) => setTimeout(r, 2500));
      await page.send('Page.stopScreencast'); off();
      log(`  screencast ${frames} frames`);
      if (last) fs.writeFileSync(path.join(OUT, `probe-${wait}-screencast.png`), Buffer.from(last, 'base64'));
    }
    page.close();
    await stop(MODE).catch((e) => log('  stop: ' + e.message));
    server.close();
    process.exit(0);
  }
  clearOwnDeadLocks();
  const common = [PROFILE, '--target-root', TARGET_ROOT, '--base-url', BASE];
  const evidence = path.join(OUT, 'godmode');
  const planFile = path.join(OUT, 'plan.json');
  log('  plan: ' + (await godmode(['plan', ...common, '--output', planFile], LIMITS.planMs, 'plan.log')));
  log('  doctor: ' + (await godmode(['doctor', ...common, '--evidence', evidence, '--json'], LIMITS.doctorMs, 'doctor.log')));
  if (!PLAN_ONLY) {
    const t0 = Date.now();
    exit = await godmode(['audit', ...common, '--evidence', evidence, '--browser-profiles', path.join(GM_HOME, 'browser-profiles'), '--summary', '--json'],
      LIMITS.passMs, 'audit.log');
    log(`  audit: exit ${exit} in ${Math.round((Date.now() - t0) / 60000)} min; evidence ${evidence}`);
  }
} catch (err) {
  exit = 1;
  log('  STOPPED: ' + err.message);
} finally {
  await stop(MODE).catch((e) => log('  stop: ' + e.message));
  server.close();
}
process.exit(exit ?? 1);

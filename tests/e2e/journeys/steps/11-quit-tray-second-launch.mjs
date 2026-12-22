// Journey 11 (FINAL-TEST-PLAN phase 4): all 8 quit and tray combinations, and a second launch.
// The 8: Settings → App preferences "Keep running in the tray" on/off × "Stop nodes when the app quits" on/off, each
// quit two ways: the title bar's X (WM_DELETE_WINDOW sent to the window over X11, x11-close-window.py; a page's own
// window.close() would not do: Electron destroys the window without its 'close' event) and a system quit (SIGTERM, what a
// log-out or shutdown sends; it takes the same app.quit() path as the tray menu's Quit, which no script can click).
// On Windows: SC_CLOSE for the X and WM_QUERYENDSESSION + WM_ENDSESSION for the system quit (win-close-window.ps1).
//   Tray on + close: the window hides, the app runs on (5 s later still alive); a second launch of the program on the
//     same profile exits at once and shows the hidden window again; then a system quit ends it.
//   Tray off + close: the app ends by itself within 30 s (macOS: it stays in the Dock, as Mac apps do; then a system
//     quit ends it). On macOS the X is the red button pressed through System Events (osascript, Accessibility).
//   System quit with the window open: the app ends within 30 s, whatever the tray setting.
//   Stop nodes on: the app log has "stopping nodes before quitting" for that quit; off: it does not.
// After each quit the app starts again on the same profile: both settings kept, the same wallet, no onboarding.
// Not here: restart with nodes running (needs a paid deploy: the chaos lanes' appKill/restart rounds do it).
// No money: journey 0's throwaway key file is never funded.
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sleep } from '../journey.mjs';
import { run as firstStart } from './00-key-file-local-deploy.mjs';

const q = JSON.stringify;
const TRAY = 'Keep running in the tray';
const STOP = 'Stop nodes when the app quits';
const STOP_LINE = 'stopping nodes before quitting';
const settings = (t) => t.page.js('window.api.settings.get()', 15000);
const address = (t) => t.page.js('window.api.wallet.get().then((w) => w?.address ?? null)', 15000);
const HERE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const TITLE = 'Sentinel Node Manager';
/** Windows: what Windows sends the window (win-close-window.ps1): the X = SC_CLOSE, a log-off = WM_(QUERY)ENDSESSION. */
function winSend(how) {
  execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(HERE, 'win-close-window.ps1'),
    '-Title', TITLE, '-How', how], { stdio: 'pipe', timeout: 30000 });
}
/** macOS: System Events presses the window's red close button (AXCloseButton) in that very process (osascript has
 * the Accessibility grant on GitHub's macOS runners; elsewhere it fails and says so). */
function macClose(child) {
  const script = `tell application "System Events" to tell (first process whose unix id is ${child.pid}) to `
    + 'click (first button of window 1 whose subrole is "AXCloseButton")';
  execFileSync('osascript', ['-e', script], { stdio: 'pipe', timeout: 15000 });
}
/** The title bar's X: the window manager's close request, sent straight to the app's window (no window manager on xvfb). */
function closeLikeTheX(child) {
  if (process.platform === 'win32') return winSend('close');
  if (process.platform === 'darwin') return macClose(child);
  if (process.platform !== 'linux') throw new Error('journey 11 closes the window over X11, Win32 or macOS Accessibility only');
  execFileSync('python3', ['-I', path.join(HERE, 'x11-close-window.py'), TITLE], { stdio: 'pipe', timeout: 15000 });
}
/** A system quit: SIGTERM on Linux (log-out, shutdown); on Windows a log-off's WM_QUERYENDSESSION + WM_ENDSESSION
 * (child.kill there is TerminateProcess, which no app can answer). */
function systemQuit(child) {
  if (process.platform === 'win32') return winSend('endsession');
  child.kill('SIGTERM');
}
const exited = (child) => child.exitCode !== null || child.signalCode !== null;

/** Every app log file of the profile, joined (the log rolls into app1.log, ...). */
function appLog(profile) {
  const dir = path.join(profile, 'logs');
  if (!fs.existsSync(dir)) return '';
  return fs.readdirSync(dir).filter((f) => f.endsWith('.log')).sort().map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).join('\n');
}
const count = (text, s) => text.split(s).length - 1;

async function waitExit(child, ms, what) {
  const end = Date.now() + ms;
  while (!exited(child) && Date.now() < end) await sleep(250);
  if (!exited(child)) throw new Error(`${what}: the app is still running after ${ms / 1000} s`);
  return { code: child.exitCode, signal: child.signalCode };
}

async function setSwitch(t, title, on) {
  const now = await t.page.js(`document.querySelector(${q(`.settings-page button[role=switch][aria-label=${q(title)}]`)})?.getAttribute('aria-checked') ?? null`);
  if (now === null) throw new Error(`no switch "${title}" on Settings → App preferences`);
  if ((now === 'true') !== on) await t.click(title, { within: '.settings-page', sel: 'button[role=switch]' });
}

/** Settings → App preferences: both switches as wanted, saved, and the stored settings agree. */
async function choose(t, tray, stop) {
  await t.click('Settings', { sel: '.nav-item' });
  await t.click('App preferences', { within: '.settings-nav', exact: true });
  await t.until(`!!document.querySelector(${q(`.settings-page button[role=switch][aria-label=${q(TRAY)}]`)})`, 'Window and shutdown switches', 15000);
  await setSwitch(t, TRAY, tray);
  await setSwitch(t, STOP, stop);
  const s0 = await settings(t);
  if (s0.minimizeToTrayOnClose !== tray || s0.stopNodesOnQuit !== stop) {
    await t.click('Save changes', { within: '.settings-page' });
  }
  const end = Date.now() + 20000;
  let s;
  while (Date.now() < end) {
    s = await settings(t);
    if (s.minimizeToTrayOnClose === tray && s.stopNodesOnQuit === stop) break;
    await sleep(300);
  }
  if (s.minimizeToTrayOnClose !== tray || s.stopNodesOnQuit !== stop) {
    throw new Error(`after Save: tray ${s.minimizeToTrayOnClose}, stop nodes ${s.stopNodesOnQuit}; want ${tray}, ${stop}`);
  }
  await t.check(`settings tray ${tray ? 'on' : 'off'} stop ${stop ? 'on' : 'off'}`);
}

/** Starts the program a second time on the same profile, as a user would from the menu; it must hand over and exit. */
async function secondLaunch(ctx) {
  const args = [`--user-data-dir=${ctx.profile}`];
  if (process.platform === 'linux') args.push('--no-sandbox');
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(ctx.exe, args, { stdio: 'ignore', env });
  try {
    const r = await waitExit(child, 30000, 'second launch');
    if (r.code !== 0) throw new Error(`the second launch ended with code ${r.code} signal ${r.signal}, want code 0`);
  } finally { if (!exited(child)) child.kill('SIGKILL'); }
}

export async function run(t, ctx) {
  await firstStart(t, ctx);
  const wallet = await address(t);
  if (!wallet) throw new Error('journey 0 left no wallet');
  const log0 = appLog(ctx.profile);
  if (/tray icon asset not found|tray setup failed/.test(log0)) throw new Error('the tray did not start (app log): the tray combinations cannot be tested on this runner');

  const failures = [];
  for (const tray of [true, false]) {
    for (const stop of [true, false]) {
      for (const how of ['close', 'system quit']) {
        const combo = `tray ${tray ? 'on' : 'off'}, stop nodes ${stop ? 'on' : 'off'}, ${how}`;
        console.log(`---   ${combo}`);
        await choose(t, tray, stop);
        const child = ctx.app().child;
        const before = count(appLog(ctx.profile), STOP_LINE);

        if (how === 'close') {
          closeLikeTheX(child);
          if (!tray && process.platform === 'darwin') {
            // macOS: closing the last window leaves the app running in the Dock (index.ts window-all-closed), as Mac
            // apps do; the user quits with Cmd+Q, the Dock or the tray, which is the system quit below.
            await sleep(5000);
            if (exited(child)) throw new Error(`${combo}: the app quit on macOS; with the window closed it stays in the Dock`);
            systemQuit(child);
          } else if (tray) {
            await t.until(`document.visibilityState === 'hidden'`, `${combo}: window hidden`, 15000).catch((err) => {
              // Say why: the app quit (no tray), or it runs on but the page never heard it was hidden.
              const lines = appLog(ctx.profile).split('\n').filter((l) => /tray|quit|window|close/i.test(l)).slice(-12);
              throw new Error(`${err.message}; app ${exited(child) ? `exited (code ${child.exitCode} signal ${child.signalCode})` : 'still running'}; app log:\n${lines.join('\n')}`);
            });
            await sleep(5000);
            if (exited(child)) throw new Error(`${combo}: the app quit; it must keep running in the tray`);
            await t.check(`${combo} hidden`);
            await secondLaunch(ctx);
            await t.until(`document.visibilityState === 'visible'`, `${combo}: the second launch shows the window again`, 15000);
            if (exited(child)) throw new Error(`${combo}: the first copy quit on the second launch`);
            await t.check(`${combo} shown by second launch`, { keep: stop });
            systemQuit(child);
          }
        } else {
          systemQuit(child);
        }
        const r = await waitExit(child, 30000, combo);
        if (r.code !== 0) failures.push(`${combo}: the app ended with code ${r.code} signal ${r.signal}, want a clean exit (code 0)`);
        const stopped = count(appLog(ctx.profile), STOP_LINE) > before;
        if (stop && !stopped) failures.push(`${combo}: no "${STOP_LINE}" in the app log; "Stop nodes when the app quits" was on`);
        if (!stop && stopped) failures.push(`${combo}: "${STOP_LINE}" in the app log; the setting was off`);

        // Start again on the same profile: settings and wallet kept.
        await ctx.relaunch();
        await t.until(`!!document.querySelector('.nav-item')`, `${combo}: app back after restart`, 60000);
        const s = await settings(t);
        if (s.minimizeToTrayOnClose !== tray || s.stopNodesOnQuit !== stop) failures.push(`${combo}: after restart tray ${s.minimizeToTrayOnClose}, stop nodes ${s.stopNodesOnQuit}`);
        if ((await address(t)) !== wallet) failures.push(`${combo}: after restart the wallet is ${await address(t)}, want ${wallet}`);
        if (await t.page.js(`document.body.innerText.includes('Use a key file')`)) failures.push(`${combo}: after restart the app shows wallet setup`);
      }
    }
  }
  if (failures.length) throw new Error(failures.join('; '));
}

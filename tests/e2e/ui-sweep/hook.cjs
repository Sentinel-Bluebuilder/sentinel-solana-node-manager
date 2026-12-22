// Loaded with `-r` before the sweep's copy of the app. Nothing here edits the app's source.
// It keeps the copy away from the real profile, off screen, and unable to write anything that matters:
// every call that would sign, spend, touch Docker, open ports or reveal a secret is refused and logged.
const fs = require('fs');
const path = require('path');
const { app, ipcMain, shell, dialog, clipboard, BrowserWindow } = require('electron');

const RIG = path.resolve(process.env.SWEEP_RIG || '');
const data = path.resolve(app.getPath('userData'));
if (!process.env.SWEEP_RIG || !data.toLowerCase().startsWith(RIG.toLowerCase() + path.sep)) {
  console.error('REFUSED: not a sweep data folder: ' + data);
  process.exit(9);
}

// ─── Log ───
const LOG = path.join(RIG, 'ipc.log');
const write = (entry) => {
  try { fs.appendFileSync(LOG, JSON.stringify({ t: Date.now(), ...entry }) + '\n'); } catch (err) { console.error('ipc.log', err); }
};

// ─── Write calls: refused ───
// Reads and display-only calls pass. Anything below is refused with an error the screen can show.
const BLOCKED = new Set([
  'wallet:create', 'wallet:restore', 'wallet:send', 'wallet:logout', 'wallet:import-key',
  'security:unlock', 'security:lock', 'security:set-password', 'security:remove-password', 'security:forget-password',
  'docker:start', 'docker:quit', 'docker:force-quit', 'docker:stop-all-sentinel', 'docker:prune', 'docker:open-settings',
  'network:open-ports', 'network:close-ports',
  'relay:setup', 'relay:repair', 'relay:use-for', 'relay:remove',
  'deploy:start', 'deploy:cancel',
  'nodes:restart', 'nodes:stop', 'nodes:start', 'nodes:remove', 'nodes:withdraw', 'nodes:backup-mnemonic',
  'nodes:export-key', 'nodes:export-mnemonic', 'nodes:reveal-mnemonic', 'nodes:update-pricing', 'nodes:publish-specs',
  'nodes:reap-stuck', 'nodes:set-protocol', 'nodes:set-protocols', 'nodes:set-handshake-dns', 'nodes:redeem',
  'nodes:relist', 'nodes:withdraw-bond', 'nodes:retry-removal', 'nodes:forget-server', 'nodes:test',
  'nodes:sweep-test-channels', 'nodes:close-session', 'nodes:reconnect', 'nodes:adopt-host',
  'chain-host:set', 'test-escrow:reclaim', 'ssh-logins:forget', 'ssh:forget-host-key', 'ssh:test',
  'cli:run', 'cli:exec', 'cli:open-powershell', 'cli:start', 'cli:stop',
  'simulation:connect-server',
]);
// Simulation writes go to the copy's own sample ledger, but the sweep still only opens and cancels them.

function guard(target, where) {
  const handle = target.handle.bind(target);
  target.handle = (channel, fn) => handle(channel, async (event, ...args) => {
    if (BLOCKED.has(channel)) {
      write({ where, channel, blocked: true });
      throw new Error('Refused by the UI sweep: ' + channel);
    }
    const t0 = Date.now();
    try {
      const value = await fn(event, ...args);
      write({ where, channel, ms: Date.now() - t0 });
      return value;
    } catch (err) {
      write({ where, channel, ms: Date.now() - t0, error: String(err && err.message || err).slice(0, 200) });
      throw err;
    }
  });
}
// The live pass unlocks the copied profile with its app password (owner, 2026-12-16); nothing else opens up.
if (process.env.SWEEP_ALLOW_UNLOCK === '1') BLOCKED.delete('security:unlock');
guard(ipcMain, 'main');
app.on('web-contents-created', (_e, contents) => { if (contents.ipc) guard(contents.ipc, 'view'); });

// ─── Nothing leaves the copy ───
shell.openExternal = async (url) => { write({ channel: 'shell.openExternal', url: String(url).slice(0, 200), blocked: true }); };
shell.openPath = async (p) => { write({ channel: 'shell.openPath', blocked: true }); return ''; };
shell.showItemInFolder = () => { write({ channel: 'shell.showItemInFolder', blocked: true }); };
for (const name of ['showOpenDialog', 'showSaveDialog']) {
  dialog[name] = async () => { write({ channel: 'dialog.' + name, blocked: true }); return { canceled: true, filePaths: [], filePath: undefined }; };
}
for (const name of ['showOpenDialogSync', 'showSaveDialogSync']) dialog[name] = () => { write({ channel: 'dialog.' + name, blocked: true }); return undefined; };
dialog.showMessageBox = async () => { write({ channel: 'dialog.showMessageBox', blocked: true }); return { response: 0, checkboxChecked: false }; };
dialog.showMessageBoxSync = () => { write({ channel: 'dialog.showMessageBoxSync', blocked: true }); return 0; };
clipboard.writeText = () => { write({ channel: 'clipboard.writeText', blocked: true }); };

// ─── Invisible, click-through, out of the taskbar, but painting ───
// The UI audit tool proves its capture channels with real animation frames; a never-shown window paints none, and an
// off-screen one counts as covered unless occlusion and background throttling are off.
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
// Off-screen (x = -4000) Windows stops presenting the window, so CDP screencast frames freeze on the first
// skeleton. Instead it sits on screen, all but transparent, click-through, never focused, out of the taskbar.
const park = (w) => {
  if (w.isDestroyed()) return;
  w.setSkipTaskbar(true);
  w.setFocusable(false);
  w.setIgnoreMouseEvents(true);
  w.setOpacity(0.01);
  w.setAlwaysOnTop(false);
  w.setPosition(0, 0);
};
app.on('browser-window-created', (_e, w) => {
  park(w);
  w.on('show', () => park(w));
  w.webContents.setBackgroundThrottling(false);
  setTimeout(() => { if (!w.isDestroyed() && !w.isVisible()) w.showInactive(); park(w); }, 300);
});
app.on('web-contents-created', (_e, contents) => contents.setBackgroundThrottling(false));
module.exports = { BLOCKED, BrowserWindow };

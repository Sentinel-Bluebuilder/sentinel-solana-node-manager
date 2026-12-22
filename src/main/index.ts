import { autoSweepTestChannels } from './services/test-channels';
import { app, BrowserWindow, crashReporter, dialog, nativeImage, net, powerMonitor, screen, session, shell } from 'electron';
import path from 'node:path';
import { markPageLoaded, openSimulation } from './services/open-simulation';
import { registerIpcHandlers } from './ipc';
import { guardIpc, guardPermissions } from './services/window-guard';
import { clearSecretClipboard } from './services/secret-clipboard';
import { fixedWindowSize } from './window-size';
import { profileWriteProblem, startFailureMessage } from './profile-check';
import { externalLinkAllowed, inWindowNavigationAllowed } from './external-link';
import { attachGlobalHandlers, log, logDir } from './services/logger';
import { applySavedLogins } from './services/node-manager';
import { saveUsage, startBackground, stopBackground } from './services/background';
import { closeScheduler, setHidden } from './services/scheduler';
import { followSessionEnd, stopNodesForQuit } from './services/quit';
import { autoDiscover, nameEarlierNodes } from './services/adopt';
import { readStore } from './services/store';
import { replayPendingSpecs } from './services/node-specs';
import { discardWalletDraft, getWallet } from './services/wallet';
import { initAppPassword, isLocked, whenUnlocked } from './services/app-password';
import { closeMetrics } from './services/metrics';
import { primeDeploySettings } from './services/deploy';
import { startUpdater } from './services/updater';
import { getSettings, onSettingsChanged, updateSettings } from './services/settings';
import { isCliServerRunning, startCliServer, stopCliServer } from './services/cli-server';
import { linuxPasswordStore } from './services/linux-keyring';
import { startInspect, stopInspect } from './services/inspect/server';

/** Screen inspection with no window: the window is made and never shown; no tray, no background chain work. */
const headless = process.argv.includes('--inspect-headless') || process.env.SNM_HEADLESS === '1';
// The script that started a headless run may end first: a write to its closed pipe must never raise
// Electron's "A JavaScript error occurred in the main process" box on the owner's screen.
if (headless) for (const stream of [process.stdout, process.stderr]) stream.on('error', (err: Error) => log.debug('inspect: output pipe closed', { err: err.message }));
import type { AppSettings } from '../shared/types';
import {
  createAppTray,
  destroyAppTray,
  isQuittingForReal,
  isTrayActive,
  markQuittingForReal,
  maybeShowTrayHint,
} from './services/tray';

let lastInput = Date.now();
/** Seconds since anyone touched this computer. */
const idleSec = (): number => Math.min(powerMonitor.getSystemIdleTime(), (Date.now() - lastInput) / 1000);

function resolveAppIcon(): Electron.NativeImage | undefined {
  const candidates =
    process.platform === 'win32'
      ? ['icon.ico', 'icon.png']
      : process.platform === 'darwin'
        ? ['icon.icns', 'icon.png']
        : ['icon.png'];
  const roots = [
    path.join(process.resourcesPath ?? '', 'build'),
    path.join(app.getAppPath(), 'build'),
    path.join(__dirname, '..', '..', 'build'),
  ];
  for (const root of roots) {
    for (const name of candidates) {
      const p = path.join(root, name);
      const img = nativeImage.createFromPath(p);
      if (!img.isEmpty()) return img;
    }
  }
  return undefined;
}

// `__dirname` is available in CJS output.

attachGlobalHandlers();
// Windows groups taskbar buttons by this id. Without it a run from source is filed under electron.exe and
// shows Electron's icon; with it the button takes the window's own icon. Same id as `appId` in electron-builder.yml.
if (process.platform === 'win32') app.setAppUserModelId('com.sentinel.nodemanager.solana');
crashReporter.start({
  productName: 'Sentinel Node Manager',
  submitURL: '',        // no remote submit; we store dumps locally
  uploadToServer: false,
  compress: true,
});

// Linux: use the running Secret Service on desktops Electron does not recognise
// (it must be set before the app is ready). See linux-keyring.ts.
const passwordStore = linuxPasswordStore(process.platform, process.env, process.argv);
if (passwordStore) app.commandLine.appendSwitch('password-store', passwordStore);

// Single-instance lock — avoids two app windows racing to manage the same node.
// A second launch (e.g. from the Start menu while hidden in the tray) re-shows the window.
// A data folder this user cannot write fails the lock too, and the app left silently (profile-check.ts). On Linux a
// dialog before ready only reaches stderr, so it waits for ready; nothing else starts (whenReady checks primaryInstance).
const profileProblem = profileWriteProblem(app.getPath('userData'));
const primaryInstance = !profileProblem && app.requestSingleInstanceLock();
if (profileProblem) {
  console.error(profileProblem);
  void app.whenReady().then(() => {
    dialog.showErrorBox('Sentinel Node Manager cannot start', profileProblem);
    app.exit(1);
  });
} else if (!primaryInstance) {
  // At once and starting nothing: with app.quit() its start-up still ran and took the first copy's CLI socket (round 2).
  app.exit(0);
} else {
  app.on('second-instance', (_event, argv) => {
    const win = BrowserWindow.getAllWindows()[0];
    if (!win) {
      createWindow(argv.includes('--open-simulation'));
      return;
    }
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    if (argv.includes('--open-simulation')) openSimulationWhenUnlocked(win);
  });
}

/** `--open-simulation` waits for the app password: skipping it while locked lost the request at start-up. */
function openSimulationWhenUnlocked(win: BrowserWindow): void {
  void whenUnlocked()
    .then(() => (win.isDestroyed() ? undefined : openSimulation(win.webContents)))
    .catch(error => log.warn('simulation unavailable', error));
}

function createWindow(startSample = false): BrowserWindow {
  const icon = resolveAppIcon();
  const win = new BrowserWindow({
    ...fixedWindowSize(screen.getPrimaryDisplay().workAreaSize),
    useContentSize: true,
    maximizable: false,
    fullscreenable: false,
    title: 'Sentinel Node Manager',
    icon,
    backgroundColor: '#0B1020',
    show: false,
    ...(headless ? { resizable: true, paintWhenInitiallyHidden: true, enableLargerThanScreen: true } : {}),
    autoHideMenuBar: true,
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    trafficLightPosition: { x: 14, y: 14 },
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.cjs'),
      // sandbox the renderer so a renderer compromise can't reach raw Node
      // APIs through the preload's CJS context. The preload itself runs in
      // a sandboxed context and only uses electron's contextBridge + ipcRenderer.
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      ...(headless ? { backgroundThrottling: false, zoomFactor: 1 } : {}),
    },
  });

  if (!headless) win.on('ready-to-show', () => win.show());
  else {
    // Any size a run asks for (the live window is fixed).
    win.webContents.setAudioMuted(true);
    win.setMinimumSize(1, 1);
    win.setMaximumSize(0, 0);
  }
  if (startSample) win.webContents.once('did-finish-load', () => openSimulationWhenUnlocked(win));
  // A rebuild while the window was open leaves it on old screens; leaving Simulation shows the current build.
  win.webContents.on('did-finish-load', () => markPageLoaded(win.webContents));
  win.on('page-title-updated', (e) => e.preventDefault());
  // Nobody looks at a hidden window: the chain is read less often then.
  const seen = (): void => setHidden(win.isDestroyed() || !win.isVisible() || win.isMinimized());
  for (const ev of ['show', 'hide', 'minimize', 'restore', 'closed'] as const) win.on(ev as 'show', seen);

  // Some Linux desktops report a wrong idle time: what is done in this window always counts.
  win.webContents.on('input-event', () => {
    lastInput = Date.now();
  });
  win.on('focus', () => {
    lastInput = Date.now();
  });

  // Windows log-off or shutdown sends no 'before-quit': this starts the same quit (nodes stopped first).
  followSessionEnd(win, { quit: () => app.quit(), hold: () => quitStage !== 'done' && !!currentSettingsSnapshot?.stopNodesOnQuit });

  win.on('close', (e) => {
    if (isQuittingForReal()) return;
    if (!currentSettingsSnapshot?.minimizeToTrayOnClose) return;
    // If the tray failed to materialise (missing icon assets on an exotic
    // build), don't trap the user with a window they can't reopen.
    if (!isTrayActive()) return;
    e.preventDefault();
    win.hide();
    void maybeShowTrayHint();
    void getSettings().then((s) => {
      currentSettingsSnapshot = s;
    }).catch((err) => log.debug('refresh settings snapshot failed', { err: String(err) }));
  });

  // Only https links (and the local router page) reach the OS shell; see external-link.ts.
  // Blocks file:, javascript:, data:, mailto:, custom protocols, logins inside the address
  // (https://github.com@evil.example) and look-alike international host names.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (externalLinkAllowed(url)) void shell.openExternal(url);
    else log.warn('blocked window-open', { scheme: url.split(':')[0]?.slice(0, 20), length: url.length });
    return { action: 'deny' };
  });

  // Defence-in-depth: the window only ever loads the app's own page (the built
  // index.html, or the dev server's origin). Any other page would run with the preload bridge attached.
  const ownPage = { file: path.join(__dirname, '../renderer/index.html'), devUrl: process.env['ELECTRON_RENDERER_URL'] };
  win.webContents.on('did-navigate', discardWalletDraft); // a reload takes an unchecked new phrase off the screen
  win.webContents.on('will-navigate', (e, url) => {
    if (inWindowNavigationAllowed(url, ownPage)) return;
    e.preventDefault();
    log.warn('blocked in-window navigation', { url });
  });

  if (process.env['ELECTRON_RENDERER_URL']) {
    win.loadURL(process.env['ELECTRON_RENDERER_URL']);
  } else {
    win.loadFile(path.join(__dirname, '../renderer/index.html'));
  }

  return win;
}

let currentSettingsSnapshot: AppSettings | null = null;

function installContentSecurityPolicy(): void {
  // Defence-in-depth CSP injected as a response header — backstops anything
  // a future renderer change could introduce (inline <script>, dynamic eval,
  // off-origin fetch). The renderer never talks to the network directly:
  // all outbound traffic crosses the IPC bridge into main. So the policy is
  // strict in prod (self only) and slightly looser in dev to accommodate
  // Vite HMR (inline bootstrap script + ws: socket).
  const devUrl = process.env['ELECTRON_RENDERER_URL'];
  const isDev = !!devUrl;
  let devOrigin = '';
  let devWsOrigin = '';
  if (isDev) {
    try {
      const u = new URL(devUrl);
      devOrigin = `${u.protocol}//${u.host}`;
      devWsOrigin = `ws://${u.host} wss://${u.host}`;
    } catch (err) {
      log.warn('malformed ELECTRON_RENDERER_URL — using prod CSP', { err: (err as Error).message });
    }
  }
  const policy = isDev
    ? [
        `default-src 'self' ${devOrigin}`,
        `script-src 'self' ${devOrigin} 'unsafe-inline' 'unsafe-eval'`,
        `style-src 'self' ${devOrigin} 'unsafe-inline'`,
        `img-src 'self' ${devOrigin} data: blob:`,
        `font-src 'self' ${devOrigin} data:`,
        `connect-src 'self' ${devOrigin} ${devWsOrigin}`,
        `object-src 'none'`,
        `frame-src 'none'`,
        `base-uri 'self'`,
        `form-action 'none'`,
      ].join('; ')
    : [
        `default-src 'self'`,
        `script-src 'self'`,
        `style-src 'self' 'unsafe-inline'`, // many React style-prop usages emit inline styles
        `img-src 'self' data: blob:`,
        `font-src 'self' data:`,
        `connect-src 'self'`,
        `object-src 'none'`,
        `frame-src 'none'`,
        `base-uri 'self'`,
        `form-action 'none'`,
      ].join('; ');
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    const headers = details.responseHeaders ?? {};
    headers['Content-Security-Policy'] = [policy];
    callback({ responseHeaders: headers });
  });
}

app.whenReady().then(async () => {
  if (!primaryInstance) return;
  installContentSecurityPolicy();
  guardPermissions();
  guardIpc({ file: path.join(__dirname, '../renderer/index.html'), devUrl: process.env['ELECTRON_RENDERER_URL'] });
  log.info('app ready', {
    version: app.getVersion(),
    platform: process.platform,
    logs: logDir(),
  });

  try {
    await primeDeploySettings();
  } catch (err) {
    log.warn('primeDeploySettings failed', { err: String(err) });
  }
  try {
    currentSettingsSnapshot = await getSettings();
  } catch (err) {
    log.warn('initial getSettings failed', { err: String(err) });
  }
  await initAppPassword();
  await getWallet();
  registerIpcHandlers();
  // CLI auto-start is gated behind a token to avoid silent surface-area
  // increase. Setting SNM_AUTO_START_CLI=1 alone is no longer enough — the
  // user must also export SNM_AUTO_START_CLI_TOKEN with the literal value
  // "i-understand-this-opens-a-local-control-channel". Without the token
  // the env var is ignored and we log a one-line refusal.
  if (process.env.SNM_AUTO_START_CLI === '1') {
    const ACK = 'i-understand-this-opens-a-local-control-channel';
    if (process.env.SNM_AUTO_START_CLI_TOKEN === ACK) {
      try {
        await startCliServer();
        log.info('cli server auto-started via SNM_AUTO_START_CLI');
      } catch (err) {
        log.warn('cli auto-start failed', { err: String(err) });
      }
    } else {
      log.warn('SNM_AUTO_START_CLI set but SNM_AUTO_START_CLI_TOKEN missing — refusing to auto-start CLI');
    }
  }
  // With an app password the window comes first, and nothing that needs a key starts before it is unlocked.
  // Nodes run in Docker meanwhile, as they do while the app is closed.
  const lockedAtStart = isLocked();
  if (lockedAtStart) {
    openWindow();
    await whenUnlocked();
    await getWallet();
  }
  if (headless) {
    // One run of screen inspection: window, port, nothing else (no tray, chain work or discovery).
    // Its own profile: the first-run welcome would cover every screen.
    // SNM_INSPECT_WELCOME=1 keeps it, to look at the welcome steps themselves.
    if (process.env.SNM_INSPECT_WELCOME !== '1') await updateSettings({ seenOnboarding: true }).catch((err: unknown) => log.warn('inspect: onboarding not marked', { err: String(err) }));
    // The updater here only answers "disabled" (no network): register it so pages asking for its status get an answer.
    startUpdater();
    const win = createWindow();
    await new Promise<void>(resolve => win.webContents.once('did-finish-load', () => resolve()));
    // A never-shown window stops painting, so captures came back one page behind. Shown, but fully transparent,
    // click-through, out of the taskbar and never focused: it paints every frame and nobody sees it.
    win.setOpacity(0);
    win.setSkipTaskbar(true);
    win.setFocusable(false);
    win.setIgnoreMouseEvents(true);
    win.showInactive();
    const { port } = await startInspect(() => win, true);
    process.stdout.write(`inspect-port ${port}\n`);
    return;
  }
  try {
    startUpdater();
  } catch (err) {
    log.warn('startUpdater failed', { err: String(err) });
  }
  try {
    await applySavedLogins();
  } catch (err) {
    log.warn('applySavedLogins failed', { err: String(err) });
  }
  void nameEarlierNodes().catch((err: unknown) => log.warn('wallets of earlier nodes not named', { err: String(err) }));
  // NM032: a wallet with an empty node list (first run after a lost store.json) looks for its nodes.
  try {
    const st = await readStore();
    if (st.wallet?.address && st.nodes.length === 0) autoDiscover('start-up with an empty node list');
  } catch (err) {
    log.warn('start-up node discovery check failed', { err: String(err) });
  }
  try {
    await startBackground({ online: () => net.isOnline(), idleSec });
  } catch (err) {
    log.warn('background refresh not started', { err: String(err) });
  }
  // Fix B: test escrow comes home without anyone remembering to sweep (no-op when nothing is due).
  // autoSweepTestChannels logs its own failure (deduplicated) and keeps it for the Wallet card.
  setInterval(() => void autoSweepTestChannels().catch((err: unknown) => log.debug('auto escrow sweep failed', { err: (err as Error).message })), 5 * 60_000).unref();

  // Best-effort retry for any node whose `specs:v1` publish didn't make
  // it through last session (RPC pool down, app killed mid-broadcast).
  // Sequential, gentle, fire-and-forget — UI doesn't wait on it.
  void replayPendingSpecs().catch((err) =>
    log.warn('replayPendingSpecs failed', { err: String(err) }),
  );

  if (!lockedAtStart) openWindow();
}).catch((err) => {
  log.error('whenReady init failed', { err: String(err) });
  // P4: no window had opened, so without this the app stayed running with nothing on screen.
  if (BrowserWindow.getAllWindows().length === 0) {
    const said = startFailureMessage(err, app.getPath('userData'), logDir());
    console.error(said);
    dialog.showErrorBox('Sentinel Node Manager cannot start', said);
    app.exit(1);
  }
});

function openWindow(): void {
  createWindow(process.argv.includes('--open-simulation'));
  try {
    createAppTray(() => BrowserWindow.getAllWindows()[0] ?? null);
  } catch (err) {
    log.warn('tray setup failed', { err: String(err) });
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
    else BrowserWindow.getAllWindows()[0]?.show();
  });

  onSettingsChanged((next) => {
    currentSettingsSnapshot = next;
    followInspectSetting(next);
  });
  if (currentSettingsSnapshot) followInspectSetting(currentSettingsSnapshot);
}

/** Settings → Developer → Screen inspection: the port opens when it is turned on and closes at once when off. */
function followInspectSetting(settings: AppSettings): void {
  const win = () => BrowserWindow.getAllWindows().find(w => !w.isDestroyed()) ?? null;
  const job = settings.screenInspection ? startInspect(win, false) : stopInspect();
  void job.catch((err: unknown) => log.warn('screen inspection setting not applied', { err: String(err) }));
}

app.on('window-all-closed', () => {
  // With tray minimize enabled, the window can be hidden without the app
  // exiting — keep the poller alive so earnings/peers stay fresh. If the
  // user explicitly picks "Quit" from the tray we flip `isQuittingForReal`
  // and fall through to the normal cleanup.
  // Stay alive only when there is a tray icon to come back from; otherwise a
  // closed window would leave a headless process the user cannot reach.
  if (!isQuittingForReal() && currentSettingsSnapshot?.minimizeToTrayOnClose && isTrayActive()) return;
  if (process.platform !== 'darwin') app.quit();
});

/** Tray menu, closed window and system quit all come through here: nodes are stopped once, then the app goes. */
let quitStage: 'open' | 'finishing' | 'done' = 'open';

/** How long the quit waits for a background job that is running (a node round can take long). */
const QUIT_JOB_WAIT_MS = 10_000;

app.on('before-quit', (e) => {
  markQuittingForReal();
  if (quitStage === 'finishing') return e.preventDefault();
  if (quitStage === 'open') {
    e.preventDefault();
    quitStage = 'finishing';
    stopBackground();
    // Last, so a phrase copied while the nodes stop is cleared too. Electron does not wait for promises in 'will-quit'.
    // In order: no new job starts and running ones end (capped), then the nodes stop, then the RPC counts are saved, so
    // the counts include the stop and closeMetrics (final pass) finds no job still writing samples.
    void closeScheduler(QUIT_JOB_WAIT_MS)
      .then(() => stopNodesForQuit())
      .finally(saveUsage)
      .finally(clearSecretClipboard)
      .finally(() => {
        quitStage = 'done';
        app.quit();
      })
      .catch((err: unknown) => log.warn('quit: stopping the nodes failed', { err: (err as Error)?.message ?? String(err) }));
    return;
  }
  log.info('app quitting');
  void stopInspect().catch((err: unknown) => log.debug('stopInspect on quit failed', { err: String(err) }));
  closeMetrics();
  destroyAppTray();
  // The server lives in this process. Best-effort: close() runs to completion as the event loop drains.
  if (isCliServerRunning()) {
    void stopCliServer().catch((err) =>
      log.debug('stopCliServer on quit failed', { err: String(err) }),
    );
  }
});

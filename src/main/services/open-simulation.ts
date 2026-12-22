import { app, BrowserWindow, WebContentsView, type WebContents } from 'electron';
import { spawn } from 'node:child_process';
import { statSync } from 'node:fs';
import path from 'node:path';
import { IPC } from '../../shared/types';
import { isAppPage, SAMPLE_PARTITION } from './window-guard';
import { log } from './logger';
import { mainLanguage } from './main-text';
import { SampleReadQueue } from './simulation-queue';

type Reply = { id: number; value?: unknown; error?: string };
type SampleEvent = { event: string; payload: unknown };
const sampleEvents = new Set<string>([IPC.SYSTEM_LIVE_STATS, IPC.DEPLOY_PROGRESS, IPC.EVENTS_CHANGED, IPC.NODES_CHANGED,
  IPC.NODES_LIVE_STATUS, IPC.CLI_STATE_CHANGED, IPC.CLI_STREAM]);
let opening: Promise<void> | undefined;
let stopping: Promise<void> | undefined;
/** The open simulation, for screen inspection: its page, its data set and how to close it. */
const STDERR_TAIL = 4096;
let current: { contents: WebContents; dataset: string; close(): void } | undefined;

/** When each live page last finished loading. Simulation always loads the newest build; the live page may not. */
const loadedAt = new WeakMap<WebContents, number>();
export const markPageLoaded = (contents: WebContents): void => { loadedAt.set(contents, Date.now()); };
function builtAfterLoad(contents: WebContents, file: string): boolean {
  const loaded = loadedAt.get(contents);
  if (loaded === undefined) return false;
  try {
    return statSync(file).mtimeMs > loaded;
  } catch (error) {
    log.warn('renderer build time unreadable', { file, err: (error as Error).message });
    return false;
  }
}

export const simulationContents = (): WebContents | undefined => current && !current.contents.isDestroyed() ? current.contents : undefined;
export const simulationDataset = (): string | undefined => current?.dataset;

/** Closes the simulation (if open) and resolves once its worker has exited. */
export async function closeSimulation(): Promise<void> {
  const open = current;
  if (open) {
    open.close();
    if (opening) await opening.catch(() => undefined);
  }
  if (stopping) await stopping;
}

/** The existing window hosts the sample UI. Only the isolated ledger runs in the child process. */
export function openSimulation(sender: WebContents, dataset = 'normal'): Promise<void> {
  if (opening) return opening;
  if (stopping) return stopping.then(() => openSimulation(sender));
  const win = BrowserWindow.fromWebContents(sender);
  if (!win || win.webContents !== sender) return Promise.reject(new Error('Window unavailable'));
  const profile = path.join(app.getPath('userData'), 'sample-workspace');
  const args = process.defaultApp ? [app.getAppPath()] : [];
  // The worker draws nothing and only answers data reads: one process, no GPU or network child (~245 MB less).
  const lean = ['--in-process-gpu', '--disable-gpu', '--enable-features=NetworkServiceInProcess2'];
  // A Linux host without a usable sandbox runs the app with --no-sandbox; the worker dies at start-up without it.
  if (app.commandLine.hasSwitch('no-sandbox')) lean.push('--no-sandbox');
  const worker = spawn(process.execPath, [...args, ...lean, '--node-manager-simulation', '--user-data-dir=' + profile], {
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'], windowsHide: true, serialization: 'advanced',
    env: { ...process.env, SNM_SIM_DATASET: dataset },
  });
  // The worker's last stderr text, for the log when it dies before it is ready (journey 12 saw only silence).
  let stderrTail = '';
  worker.stderr?.setEncoding('utf8');
  worker.stderr?.on('data', (chunk: string) => { stderrTail = (stderrTail + chunk).slice(-STDERR_TAIL); });
  const finished = new Promise<void>(resolve => {
    worker.once('exit', () => resolve());
    worker.once('error', () => { if (!worker.pid) resolve(); });
  });
  const liveTitle = win.getTitle();
  const output = path.join(app.getAppPath(), 'out');
  const view = new WebContentsView({ webPreferences: {
    preload: path.join(output, 'preload/index.cjs'), sandbox: true, contextIsolation: true,
    nodeIntegration: false, partition: SAMPLE_PARTITION,
    // Its own partition has its own storage: without this the view opened in the system language, not the chosen one.
    additionalArguments: ['--sample-node-data', `--ui-language=${mainLanguage()}`],
  } });
  const contents = view.webContents;
  const url = sender.getURL();
  const page = { file: path.join(output, 'renderer/index.html'), devUrl: process.env.ELECTRON_RENDERER_URL };
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-navigate', (event, next) => { if (!isAppPage(next, page)) event.preventDefault(); });
  contents.session.setPermissionRequestHandler((_web, perm, answer) => answer(perm === 'clipboard-sanitized-write'));
  contents.session.setPermissionCheckHandler((_web, perm) => perm === 'clipboard-sanitized-write');
  contents.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (details, cb) =>
    cb({ cancel: !page.devUrl || new URL(details.url).origin !== new URL(page.devUrl).origin }));
  const requests = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  let serial = 0;
  let closed = false;
  let shown = false;
  // Start-up reads first, one report read in the worker at a time, and a reload drops the old page's waiting reads.
  const reads = new SampleReadQueue((channel, args) => {
    const id = ++serial;
    return new Promise((resolve, reject) => {
      requests.set(id, { resolve, reject });
      worker.send({ id, channel, args }, error => {
        if (error) { requests.delete(id); reject(error); }
      });
    });
  });
  contents.on('did-start-navigation', (details) => {
    if (!details.isMainFrame || details.isSameDocument) return;
    const dropped = reads.dropWaiting();
    if (dropped) log.debug('simulation: reads of the previous page dropped', { dropped });
  });
  const resize = () => {
    const [width, height] = win.getContentSize();
    view.setBounds({ x: 0, y: 0, width, height });
  };
  opening = new Promise<void>((ready, fail) => {
    const close = (error = new Error('Simulation closed')) => {
      if (closed) return;
      closed = true;
      opening = undefined;
      current = undefined;
      win.removeListener('resize', resize);
      win.removeListener('closed', onClosed);
      app.removeListener('before-quit', onClosed);
      if (!win.isDestroyed()) {
        if (win.contentView.children.includes(view)) win.contentView.removeChildView(view);
        win.setTitle(liveTitle);
      }
      stopping = finished.then(() => { stopping = undefined; });
      if (!contents.isDestroyed()) contents.close();
      if (worker.connected) worker.send('close-sample', () => {
        if (worker.connected) worker.disconnect();
      });
      if (worker.exitCode === null && worker.signalCode === null) {
        const deadline = setTimeout(() => worker.kill(), 5000);
        deadline.unref();
        void finished.then(() => clearTimeout(deadline));
      }
      for (const request of requests.values()) request.reject(error);
      requests.clear();
      if (!sender.isDestroyed()) {
        if (!page.devUrl && builtAfterLoad(sender, page.file)) sender.reload();
        sender.focus();
      }
      fail(error);
    };
    const onClosed = () => close();
    current = { contents, dataset, close: onClosed };
    win.once('closed', onClosed);
    app.once('before-quit', onClosed);
    contents.once('render-process-gone', onClosed);
    worker.once('error', close);
    worker.once('exit', (code: number | null, signal: NodeJS.Signals | null) => {
      if (!shown && !closed) {
        log.warn('simulation worker exited before it was ready', { code, signal, stderr: stderrTail.trim() });
        close(new Error('Simulation could not start. Details are in the app log.'));
        return;
      }
      onClosed();
    });
    worker.on('message', async (message: Reply | SampleEvent | { channels: string[] }) => {
      if (closed) return;
      if ('event' in message) {
        if (sampleEvents.has(message.event) && !contents.isDestroyed()) contents.send(message.event, message.payload);
        return;
      }
      if ('channels' in message) {
        try {
          for (const channel of message.channels) {
            contents.ipc.handle(channel, (event, ...args) => {
              if (event.senderFrame !== contents.mainFrame || !isAppPage(event.senderFrame.url, page)) throw new Error('Window unavailable');
              if (channel === IPC.SIMULATION_SWITCH) { setImmediate(onClosed); return; }
              return reads.read(channel, args);
            });
          }
          await contents.loadURL(url);
          if (closed) return;
          win.contentView.addChildView(view);
          win.setTitle(liveTitle + ' (Simulation)');
          resize();
          win.on('resize', resize);
          contents.focus();
          shown = true;
          ready();
        } catch (error) { close(error instanceof Error ? error : new Error(String(error))); }
        return;
      }
      const request = requests.get(message.id);
      if (!request) return;
      requests.delete(message.id);
      if (message.error !== undefined) request.reject(new Error(message.error));
      else request.resolve(message.value);
    });
  });
  return opening;
}

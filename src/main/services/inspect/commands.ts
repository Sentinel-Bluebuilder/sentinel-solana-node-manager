// ─── Screen inspection commands ───
// None sends a transaction, signs, reads a key, exports a wallet or changes a stored setting. In the live window
// (Settings → Developer, not a headless run on its own profile) the port must not become a remote control of the
// real wallet: clicks and keys reach only the in-app simulation, and nothing is captured while a recovery phrase
// or key is on screen (audit 2026-12-16).
import { BrowserWindow, type WebContents } from 'electron';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { redactPhrases } from '../redact-phrase';
import { DATA_SETS, INSPECT_PAGES, type DataSet, type PageReport } from '../../../shared/inspect';
import { HEALTH_SCENARIOS, RECOVERY_SCENARIOS, REMOVAL_SCENARIOS } from '../../../shared/simulation-states';
import { closeSimulation, openSimulation, simulationContents, simulationDataset } from '../open-simulation';
import { isLocked } from '../app-password';
import { MEASURE_SOURCE } from './measure';
import { checkPage, checkShift, type RuleContext } from './rules';

export interface InspectHost {
  window(): BrowserWindow | null;
  runDir: string;
  headless: boolean;
}

type Args = Record<string, unknown>;

const str = (v: unknown, name: string): string => {
  if (typeof v !== 'string' || !v) throw new Error(`${name} is required`);
  return v;
};
const int = (v: unknown, name: string, min: number, max: number): number => {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) throw new Error(`${name} must be a whole number from ${min} to ${max}`);
  return v;
};

function windowOf(host: InspectHost): BrowserWindow {
  const win = host.window();
  if (!win || win.isDestroyed()) throw new Error('The app window is not open');
  return win;
}

/** The page being inspected: the in-app simulation when one is open, else the app's own page. */
function target(host: InspectHost): WebContents {
  return simulationContents() ?? windowOf(host).webContents;
}

/** True when the commands act on the person's real wallet window, not a headless profile or the simulation. */
export const onLiveWallet = (host: InspectHost): boolean => !host.headless && !simulationContents();

/** Clicks and key presses: only on the simulation or a headless run, never on the live wallet window. */
function refuseLiveInput(host: InspectHost, cmd: string): void {
  if (onLiveWallet(host)) throw new Error(`${cmd} works on the simulation only in the open app (ui.data normal); it never clicks or types in your live wallet.`);
}

/** Text a capture would hold: the page, and what is typed in its fields. */
const PAGE_TEXT = `(() => { const b = document.body; if (!b) return ''; const typed = [...document.querySelectorAll('input:not([type=password]), textarea')].map(e => e.value || ''); return [b.innerText || '', ...typed].join('\\n'); })()`;

/** A recovery phrase or key on the live screen: no picture and no text of it leaves the app. */
export async function refuseSecrets(host: InspectHost, contents: WebContents): Promise<void> {
  if (!onLiveWallet(host)) return;
  const text = String(await contents.executeJavaScript(PAGE_TEXT, true));
  if (redactPhrases(text) !== text) throw new Error('A recovery phrase or key is on screen. Close it first: screen inspection never captures one.');
}

async function hook<T>(host: InspectHost, call: string): Promise<T> {
  const contents = target(host);
  return contents.executeJavaScript(`(async () => { const h = window.__nmInspect; if (!h) throw new Error('Page not ready'); return await h.${call}; })()`, true) as Promise<T>;
}

const json = (v: unknown) => JSON.stringify(v);

/** What a run changed on a visible window, put back when inspection stops. */
let restore: { size?: [number, number]; resizable?: boolean; min?: number[]; max?: number[]; theme?: string; language?: string } = {};

export async function restoreWindow(host: InspectHost): Promise<void> {
  const win = host.window();
  const saved = restore;
  restore = {};
  if (!win || win.isDestroyed() || host.headless) return;
  if (saved.size) {
    win.setMinimumSize(saved.min![0], saved.min![1]);
    win.setMaximumSize(saved.max![0], saved.max![1]);
    win.setContentSize(saved.size[0], saved.size[1]);
    win.setResizable(saved.resizable!);
  }
  if (saved.theme) await hook(host, `theme(${json(saved.theme)})`);
  if (saved.language) await hook(host, `language(${json(saved.language)})`);
}

async function remember(host: InspectHost) {
  if (host.headless || restore.theme) return;
  const s = await hook<{ theme: string; language: string }>(host, 'state()');
  restore.theme = s.theme;
  restore.language = s.language || 'en';
}

function pageCatalogue() {
  return {
    pages: INSPECT_PAGES,
    states: {
      health: HEALTH_SCENARIOS,
      removal: REMOVAL_SCENARIOS,
      recovery: RECOVERY_SCENARIOS,
      how: 'ui.data errors puts every state on its own node; open node-details with params {id} from ui.state.',
    },
    dataSets: DATA_SETS,
  };
}

async function settle(host: InspectHost) {
  return hook<{ settled: boolean; ms: number }>(host, 'settle()');
}

export async function runCommand(host: InspectHost, cmd: string, args: Args = {}): Promise<unknown> {
  switch (cmd) {
    case 'ui.pages':
      return pageCatalogue();

    case 'ui.state': {
      const win = windowOf(host);
      const [width, height] = win.getContentSize();
      return { ...(await hook<object>(host, 'state()')), window: { width, height }, dataSet: simulationDataset() ?? 'live', headless: host.headless, runDir: host.runDir };
    }

    case 'ui.open': {
      const page = INSPECT_PAGES.find(p => p.id === str(args.page, 'page'));
      if (!page) throw new Error(`Unknown page ${String(args.page)}; see ui.pages`);
      if (!page.openable) throw new Error(`${page.title} is not opened by inspection: ${page.note ?? ''}`);
      const tab = args.tab === undefined ? undefined : page.tabs.find(t => t.id === args.tab);
      if (args.tab !== undefined && !tab) throw new Error(`Unknown tab ${String(args.tab)} on ${page.id}`);
      const params = args.params && typeof args.params === 'object' ? args.params as Args : {};
      const route = { ...page.route, ...(tab?.route ?? {}), ...params };
      return hook(host, `open(${json(route)}, ${tab?.click ? json(tab.click) : 'undefined'})`);
    }

    case 'ui.size': {
      const width = int(args.width, 'width', 640, 3840);
      const height = int(args.height, 'height', 480, 2160);
      const win = windowOf(host);
      if (!restore.size && !host.headless) {
        const [w, h] = win.getContentSize();
        restore.size = [w, h];
        restore.resizable = win.isResizable();
        restore.min = win.getMinimumSize();
        restore.max = win.getMaximumSize();
      }
      // The live window is a fixed size: lift its limits for the run (put back when inspection stops).
      win.setResizable(true);
      win.setMinimumSize(1, 1);
      win.setMaximumSize(0, 0);
      win.setContentSize(width, height);
      // macOS can fit a shown window back onto a small screen after the call: move it to the corner and ask again.
      if (win.getContentSize()[0] !== width || win.getContentSize()[1] !== height) {
        await new Promise(res => setTimeout(res, 200));
        win.setPosition(0, 0);
        win.setContentSize(width, height);
      }
      const [w, h] = win.getContentSize();
      const settled = await settle(host);
      return { width: w, height: h, ...settled, exact: w === width && h === height };
    }

    case 'ui.theme': {
      const theme = str(args.theme ?? args.value, 'theme');
      await remember(host);
      return hook(host, `theme(${json(theme)})`);
    }

    case 'ui.language': {
      const code = str(args.code ?? args.value, 'code');
      await remember(host);
      return hook(host, `language(${json(code)})`);
    }

    case 'ui.data': {
      const set = str(args.set ?? args.value, 'set') as DataSet;
      if (!DATA_SETS.includes(set)) throw new Error(`Data set is one of ${DATA_SETS.join(', ')}`);
      if (isLocked()) throw new Error('The app is locked with its password');
      if (set === 'live') {
        await closeSimulation();
      } else if (simulationDataset() !== set) {
        await closeSimulation();
        await openSimulation(windowOf(host).webContents, set);
      }
      return { dataSet: simulationDataset() ?? 'live', ...(await settle(host)) };
    }

    case 'ui.inspect': {
      await refuseSecrets(host, target(host));
      const report = await target(host).executeJavaScript(MEASURE_SOURCE, true) as PageReport;
      const ctx: RuleContext = {
        where: typeof args.where === 'string' ? args.where : report.route,
        size: `${report.window.width}x${report.window.height}`,
        theme: report.theme,
        data: simulationDataset() ?? 'live',
        align: args.align === 'numbers-end' ? 'numbers-end' : 'start-centre',
      };
      return { report, problems: checkPage(report, ctx) };
    }

    case 'ui.screenshot': {
      await refuseSecrets(host, target(host));
      const mask = args.maskAddresses === true;
      if (mask) await hook(host, 'mask(true)');
      try {
        const contents = target(host);
        // Wait for real frames (up to 2 s): a slow machine draws the settled page later than it settles.
        const frames = () => contents.executeJavaScript(
          'new Promise(r => { requestAnimationFrame(() => requestAnimationFrame(() => r(true))); setTimeout(() => r(false), 2000); })', true,
        ).catch((err: unknown) => { console.warn('inspect: frame wait failed', err); return false; }) as Promise<boolean>;
        const grab = async (): Promise<Electron.NativeImage> => {
          // The first frame of a just-opened simulation view may not be readable yet: try a few times.
          for (let attempt = 0; ; attempt++) {
            try {
              const img = await contents.capturePage();
              if (!img.isEmpty()) return img;
            } catch (err) {
              if (attempt >= 4) throw err;
            }
            if (attempt >= 4) throw new Error('Screenshot came back empty');
            await new Promise(res => setTimeout(res, 250));
          }
        };
        // Take pictures until two in a row are the same: the page is drawn and still. A page that never stops
        // moving (the globe, a spinner) gets its last picture after six tries.
        await frames();
        let image = await grab();
        let stable = false;
        for (let i = 0; i < 6 && !stable; i++) {
          await frames();
          const next = await grab();
          stable = next.toBitmap().equals(image.toBitmap());
          image = next;
        }
        // A phrase that opened while the pictures were taken: the picture is dropped.
        await refuseSecrets(host, contents);
        const png = image.toPNG();
        if (args.inline === true) return { png: png.toString('base64'), stable, ...image.getSize() };
        const name = path.basename(typeof args.file === 'string' && args.file ? args.file : `shot-${Date.now()}.png`).replace(/[^\w.\-]+/g, '_');
        const file = path.join(host.runDir, name.endsWith('.png') ? name : name + '.png');
        await fs.mkdir(host.runDir, { recursive: true });
        await fs.writeFile(file, png);
        return { file, stable, ...image.getSize() };
      } finally {
        if (mask) await hook(host, 'mask(false)');
      }
    }

    case 'ui.hover': {
      refuseLiveInput(host, cmd);
      const r = await hook<{ x: number; y: number; width: number; height: number }>(host, `rect(${json(str(args.selector, 'selector'))})`);
      const x = Math.round(r.x + r.width / 2);
      const y = Math.round(r.y + r.height / 2);
      target(host).sendInputEvent({ type: 'mouseMove', x, y });
      await new Promise(res => setTimeout(res, 150));
      return { x, y, ...(await settle(host)) };
    }

    case 'ui.focus': {
      refuseLiveInput(host, cmd);
      const selector = str(args.selector, 'selector');
      const contents = target(host);
      // Real keyboard input first (focus ring as a user sees it), then the element itself.
      contents.sendInputEvent({ type: 'keyDown', keyCode: 'Tab' });
      contents.sendInputEvent({ type: 'keyUp', keyCode: 'Tab' });
      const focused = await hook<boolean>(host, `focus(${json(selector)})`);
      return { focused, ...(await settle(host)) };
    }

    case 'ui.switch': {
      refuseLiveInput(host, cmd);
      const selector = str(args.selector, 'selector');
      const before = await hook<Array<{ selector: string; box: { x: number; y: number; width: number; height: number } }>>(host, 'layout()');
      const r = await hook<{ x: number; y: number; width: number; height: number }>(host, `rect(${json(selector)})`);
      const x = Math.round(r.x + r.width / 2);
      const y = Math.round(r.y + r.height / 2);
      const contents = target(host);
      contents.sendInputEvent({ type: 'mouseMove', x, y });
      contents.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
      contents.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
      const settled = await settle(host);
      const after = await hook<typeof before>(host, 'layout()');
      const win = windowOf(host);
      const [w, h] = win.getContentSize();
      const theme = (await hook<{ theme: string }>(host, 'state()')).theme;
      const shifts = checkShift(before, after, { where: typeof args.where === 'string' ? args.where : '', size: `${w}x${h}`, theme, data: simulationDataset() ?? 'live' }, selector);
      return { before, after, shifts, ...settled };
    }

    default:
      throw new Error(`Unknown command ${cmd}`);
  }
}

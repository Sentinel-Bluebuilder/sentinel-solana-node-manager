import { app } from 'electron';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DEFAULT_PRIORITY_FEE_MICRO_LAMPORTS, DEFAULT_RPC_POOL } from './chain';
import { log } from './logger';
import { inTurn, writeWholeFile } from './atomic-file';
import { POLL_DEFAULTS, POLL_JOBS, POLL_JOB_NAMES, pollJobOf } from '../../shared/poll';
import { isValidRpcUrl, maskRpcUrl, unmaskRpcUrls } from '../../shared/rpc-url';
import { NODE_IMAGE_SOURCES, type AppSettings, type NodeImageSource } from '../../shared/types';

let cache: AppSettings | null = null;

const emitter = new EventEmitter();

/**
 * Subscribe to settings changes. Fires after `updateSettings` writes the
 * new settings to disk so pollers can react (e.g. re-arm at the new
 * cadence). Returns an unsubscribe function.
 */
export function onSettingsChanged(handler: (next: AppSettings) => void): () => void {
  emitter.on('changed', handler);
  return () => emitter.off('changed', handler);
}

function file() {
  return path.join(app.getPath('userData'), 'settings.json');
}

/**
 * Patched sentinel-solana `upstream/` tree — the node image build context
 * (docker/dvpnd.Dockerfile). Devnet test setup on this machine.
 */
function defaultUpstreamDir(): string {
  return path.join(app.getPath('home'), 'Desktop', 'sentinel-solana', 'upstream');
}

function defaults(): AppSettings {
  return {
    rpcUrls: [...DEFAULT_RPC_POOL],
    priorityFeeMicroLamports: DEFAULT_PRIORITY_FEE_MICRO_LAMPORTS,
    nodeImageSource: 'prebuilt',
    upstreamDir: defaultUpstreamDir(),
    dockerSocket: '',
    seenOnboarding: false,
    minimizeToTrayOnClose: true,
    stopNodesOnQuit: false,
    trayHintShown: false,
    stopCliServerOnQuit: true,
    screenInspection: false,
    rpcMaxPerSecond: 0,
    ...POLL_DEFAULTS,
  };
}

const RPC_PER_SECOND_MAX = 50;
const PRIORITY_FEE_MAX = 10_000_000;

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

const backupFile = () => `${file()}.bak`;

async function readSettingsFile(from: string): Promise<Partial<AppSettings>> {
  const parsed = JSON.parse(await fs.readFile(from, 'utf8')) as Partial<AppSettings> | null;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not a settings object');
  return parsed;
}

/**
 * The saved settings. A damaged file (power loss, full disk) is kept aside and the copy of the last save is
 * used: before, the app silently started on defaults and the next save overwrote the damaged file.
 */
async function readSettingsOrBackup(): Promise<Partial<AppSettings>> {
  try {
    return await readSettingsFile(file());
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') throw err;
    log.warn('settings.json unreadable, using the copy of the last save', { err: (err as Error).message });
    const kept = `${file()}.damaged-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    await fs.copyFile(file(), kept).catch((e: unknown) => log.warn('could not keep the damaged settings.json', { err: String(e) }));
    const restored = await readSettingsFile(backupFile());
    await fs.copyFile(backupFile(), file()).catch((e: unknown) => log.warn('could not put settings.json back', { err: String(e) }));
    return restored;
  }
}

export async function getSettings(): Promise<AppSettings> {
  if (cache) return cache;
  try {
    const parsed = await readSettingsOrBackup();
    cache = { ...defaults(), ...parsed };
    // Normalize: strip empty strings from rpc pool, drop any non-https
    // entries (and any non-loopback http) — defence against a hand-edited
    // settings.json.
    cache.rpcUrls = (Array.isArray(cache.rpcUrls) ? cache.rpcUrls : [])
      .filter((u): u is string => typeof u === 'string')
      .filter((u) => u && u.trim())
      .map((u) => u.trim())
      .filter(isValidRpcUrl);
    if (cache.rpcUrls.length === 0) cache.rpcUrls = [...DEFAULT_RPC_POOL];
    for (const job of POLL_JOB_NAMES) {
      const { key, min, max, def } = POLL_JOBS[job];
      cache[key] = clampInt(cache[key], min, max, def);
    }
    cache.rpcMaxPerSecond = clampInt(cache.rpcMaxPerSecond, 0, RPC_PER_SECOND_MAX, 0);
    const d = defaults();
    for (const k of BOOLEAN_KEYS) {
      if (typeof cache[k] !== 'boolean') (cache as unknown as Record<string, unknown>)[k] = d[k];
    }
    cache.priorityFeeMicroLamports = clampInt(cache.priorityFeeMicroLamports, 0, PRIORITY_FEE_MAX, d.priorityFeeMicroLamports);
    // Settings from before 0.3.0 have no image source: they get the prebuilt image.
    if (!NODE_IMAGE_SOURCES.includes(cache.nodeImageSource)) cache.nodeImageSource = d.nodeImageSource;
    if (typeof cache.upstreamDir !== 'string' || !cache.upstreamDir.trim()) cache.upstreamDir = d.upstreamDir;
    if (typeof cache.dockerSocket !== 'string') cache.dockerSocket = d.dockerSocket;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      log.warn('settings could not be read, using defaults', { err: (err as Error).message });
    }
    cache = defaults();
  }
  return cache;
}

// Allowed top-level setting keys. Anything not in this set is dropped
// before merging — protects against prototype pollution (`__proto__`,
// `constructor`, `prototype`) and stray fields from a JSON.parse path.
const ALLOWED_SETTINGS_KEYS: ReadonlySet<keyof AppSettings> = new Set([
  'rpcUrls',
  'priorityFeeMicroLamports',
  'nodeImageSource',
  'upstreamDir',
  'dockerSocket',
  'seenOnboarding',
  'minimizeToTrayOnClose',
  'stopNodesOnQuit',
  'trayHintShown',
  'stopCliServerOnQuit',
  'screenInspection',
  'rpcMaxPerSecond',
  ...POLL_JOB_NAMES.map((j) => POLL_JOBS[j].key),
]);

const BOOLEAN_KEYS: ReadonlyArray<keyof AppSettings> = [
  'seenOnboarding',
  'minimizeToTrayOnClose',
  'stopNodesOnQuit',
  'trayHintShown',
  'stopCliServerOnQuit',
  'screenInspection',
];

function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** A refused value as the message shows it: short ones as typed, a long one by its length (H5: 5,000 characters echoed). */
function shownValue(value: unknown): string {
  const text = JSON.stringify(value) ?? String(value);
  return text.length <= 60 ? text : `a value of ${text.length} characters`;
}

function wholeNumberIn(key: string, value: unknown, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`The setting ${key} must be a whole number from ${min} to ${max} (got ${shownValue(value)}).`);
  }
  return value;
}

/** The node image builds from these folders of the source tree (see image-source.ts). */
const UPSTREAM_MARKER = 'sentinel-dvpnd';

async function checkUpstreamDir(dir: string): Promise<void> {
  try {
    const st = await fs.stat(path.join(dir, UPSTREAM_MARKER));
    if (st.isDirectory()) return;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT' && (err as NodeJS.ErrnoException).code !== 'ENOTDIR') {
      throw new Error(`The folder "${dir}" cannot be read: ${(err as Error).message}`);
    }
  }
  throw new Error(`The folder "${dir}" is not a node source folder: it has no ${UPSTREAM_MARKER} folder inside.`);
}

async function checkDockerSocket(sock: string): Promise<void> {
  if (process.platform === 'win32') {
    if (/^(\/\/|\\\\)\.(\/|\\)pipe(\/|\\)[^\s/\\]+$/.test(sock)) return;
    throw new Error(`The Docker socket "${sock}" must be a named pipe such as //./pipe/docker_engine.`);
  }
  let isSocket = false;
  try {
    isSocket = (await fs.stat(sock)).isSocket();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error(`The Docker socket "${sock}" cannot be used: ${(err as Error).message}`);
  }
  if (!isSocket) throw new Error(`There is no Docker socket at "${sock}".`);
}

/**
 * Check a settings patch and return the fields to write. Refuses (throws) instead of
 * storing a wrong type or silently changing a value: a string "no" for a switch used to
 * be saved and read as on. A field equal to the stored value passes untouched, so the
 * Settings screen can send its whole draft even when an unrelated field is stale
 * (e.g. the default source folder on a new machine).
 */
async function checkSettingsPatch(raw: unknown, current: AppSettings): Promise<Partial<AppSettings>> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Settings must be a JSON object, e.g. {"stopNodesOnQuit":false}.');
  }
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const k = key as keyof AppSettings;
    if (Object.prototype.hasOwnProperty.call(current, k) && sameValue(value, current[k])) continue;
    if (!ALLOWED_SETTINGS_KEYS.has(k)) {
      throw new Error(`Unknown setting "${key}". Known settings: ${[...ALLOWED_SETTINGS_KEYS].join(', ')}.`);
    }
    if (BOOLEAN_KEYS.includes(k)) {
      if (typeof value !== 'boolean') throw new Error(`The setting ${key} must be true or false (got ${shownValue(value)}).`);
      out[k] = value;
    } else if (k === 'rpcUrls') {
      if (!Array.isArray(value) || value.some((u) => typeof u !== 'string')) {
        throw new Error('rpcUrls must be a list of URLs, e.g. ["https://api.devnet.solana.com"].');
      }
      const urls = unmaskRpcUrls((value as string[]).map((u) => u.trim()).filter(Boolean), current.rpcUrls);
      if (sameValue(urls, current.rpcUrls)) continue;
      const bad = urls.filter((u) => !isValidRpcUrl(u));
      if (bad.length) {
        throw new Error(`RPC URL not accepted: ${bad.map(maskRpcUrl).join(', ')}. Use https:// (http:// only for localhost or a private-network address), with no spaces or quotes.`);
      }
      // An empty list means "use the default pool".
      out[k] = urls.length ? urls : [...DEFAULT_RPC_POOL];
    } else if (k === 'priorityFeeMicroLamports') {
      out[k] = wholeNumberIn(key, value, 0, PRIORITY_FEE_MAX);
    } else if (k === 'rpcMaxPerSecond') {
      out[k] = wholeNumberIn(key, value, 0, RPC_PER_SECOND_MAX);
    } else if (pollJobOf(k)) {
      const { min, max } = POLL_JOBS[pollJobOf(k)!];
      out[k] = wholeNumberIn(key, value, min, max);
    } else if (k === 'nodeImageSource') {
      if (!NODE_IMAGE_SOURCES.includes(value as NodeImageSource)) {
        throw new Error(`nodeImageSource must be one of ${NODE_IMAGE_SOURCES.join(', ')} (got ${shownValue(value)}).`);
      }
      out[k] = value;
    } else if (k === 'upstreamDir') {
      if (typeof value !== 'string') throw new Error('upstreamDir must be a folder path.');
      const dir = value.trim();
      // Blank means "back to the default folder". The default is checked like any other
      // folder: storing one that does not exist would only fail later, at deploy (NM4).
      if (!dir) {
        const fallback = defaultUpstreamDir();
        try {
          await checkUpstreamDir(fallback);
        } catch (err) {
          log.debug('default source folder refused', { err: (err as Error).message });
          throw new Error('The default folder is not a node source folder on this computer. Choose the folder that holds the node source.');
        }
        out[k] = fallback;
      } else {
        await checkUpstreamDir(dir);
        out[k] = dir;
      }
    } else if (k === 'dockerSocket') {
      if (typeof value !== 'string') throw new Error('dockerSocket must be a socket path, or "" to find Docker automatically.');
      const sock = value.trim();
      if (sock) await checkDockerSocket(sock);
      out[k] = sock;
    }
  }
  return out as Partial<AppSettings>;
}

/**
 * One change at a time, each from the settings the one before it left: two at once (a Docker socket check takes a
 * moment) both started from the same settings and the second dropped the first's change (round 3, P3).
 */
export function updateSettings(patch: Partial<AppSettings>): Promise<AppSettings> {
  return inTurn('settings', async () => {
    const current = await getSettings();
    const safe = await checkSettingsPatch(patch, current);
    const next: AppSettings = { ...current, ...safe };
    cache = next;
    const text = JSON.stringify(next, null, 2);
    await writeWholeFile(file(), text);
    await writeWholeFile(backupFile(), text).catch((err: unknown) => log.warn('settings copy not written', { err: String(err) }));
    emitter.emit('changed', next);
    return next;
  });
}

/** Settings for the window: it never gets an RPC key (src/shared/rpc-url.ts). */
export const maskedSettings = (s: AppSettings): AppSettings => ({ ...s, rpcUrls: s.rpcUrls.map(maskRpcUrl) });

/** Settings safe to export: RPC URLs lose query strings / path tokens (API keys). */
export function redactSettings(s: AppSettings): AppSettings {
  return {
    ...s,
    rpcUrls: s.rpcUrls.map((u) => {
      try {
        const p = new URL(u);
        return `${p.protocol}//${p.host}${p.search ? '/?<redacted>' : p.pathname.length > 1 ? '/<redacted>' : ''}`;
      } catch (err) {
        return `<unparseable: ${(err as Error).message}>`;
      }
    }),
  };
}

import Docker from 'dockerode';
import type { DockerOverview, SentinelContainerSummary, SentinelImageSummary } from '../../shared/types';
import { diskSpaceSummary } from './docker-disk-space';
export type { DockerOverview, SentinelContainerSummary, SentinelImageSummary } from '../../shared/types';
import { createHash } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import { createReadStream, createWriteStream } from 'node:fs';
import path from 'node:path';
import sharedHomeSeccomp from './seccomp-shared-home.json';
import os from 'node:os';
import { log } from './logger';
import { PREBUILT_IMAGE_SOURCE, PREBUILT_IMAGE_TAG, checkImageHash, prebuiltAssetFor, sizeText } from './prebuilt-image';
import { getSettings } from './settings';
import { MINT, PROGRAM_ID } from './chain';
import { BUILD_MODULES, imageTagFrom, modulesFor, sourceFingerprint, sourceKind, sourceVersion, type SourceKind } from './image-source';
import { nodeCommandFor, type CliLayout } from './cli-layout';
import {
  BUILD_IDLE_LIMIT_MS,
  IMAGE_BUILD_NETWORK,
  buildStalledError,
  buildxMissingError,
  ctlImageChoice,
  idleWatchdog,
} from './validate';

import DVPND_DOCKERFILE_RAW from '../../../docker/dvpnd.Dockerfile?raw';
import DVPND_DOCKERIGNORE_RAW from '../../../docker/dvpnd.Dockerfile.dockerignore?raw';
import CB33_DOCKERFILE_RAW from '../../../docker/dvpnd-cb33.Dockerfile?raw';
import CB33_DOCKERIGNORE_RAW from '../../../docker/dvpnd-cb33.Dockerfile.dockerignore?raw';

/**
 * Node image for the Sentinel Solana program: dvpnd (node daemon) + dvpnctl
 * (program CLI) + every protocol binary (WireGuard, AmneziaWG, V2Ray, Xray,
 * OpenVPN, Hysteria2, userspace wireguard-go / amneziawg-go fallbacks).
 *
 * Built from the patched sentinel-solana `upstream/` tree (Settings →
 * upstreamDir) with the devnet identity linked in. The build uses BuildKit
 * features (cache mounts, TARGETARCH), so it runs through the docker CLI, not
 * dockerode (whose builds are pinned to the classic builder).
 */
export const DVPND_DOCKERFILE: string = DVPND_DOCKERFILE_RAW;
export const DVPND_DOCKERIGNORE: string = DVPND_DOCKERIGNORE_RAW;

/** What to build the node image with, for the tree in Settings.upstreamDir. */
export interface BuildRecipe {
  kind: SourceKind;
  modules: string[];
  dockerfile: string;
  dockerignore: string;
}

export function recipeFor(kind: SourceKind): BuildRecipe {
  return kind === 'cb33'
    ? { kind, modules: modulesFor(kind), dockerfile: CB33_DOCKERFILE_RAW, dockerignore: CB33_DOCKERIGNORE_RAW }
    : { kind, modules: modulesFor(kind), dockerfile: DVPND_DOCKERFILE_RAW, dockerignore: DVPND_DOCKERIGNORE_RAW };
}

export async function buildRecipe(): Promise<BuildRecipe> {
  const { upstreamDir } = await getSettings();
  return recipeFor(await sourceKind(upstreamDir));
}

export const IMAGE_REPO = 'node-manager/dvpnd';
/**
 * Tag carries a hash of the Dockerfile, the build args and the source tree
 * (resolveImageTag), so any change to them makes every host — local or SSH —
 * build the new image instead of reusing an old one under the same name.
 */
/** Link-time build identity (must match chain.ts). */
export const IMAGE_BUILD_ARGS: Record<string, string> = {
  SENTINEL_NETWORK: 'devnet',
  SENTINEL_PROGRAM_ID: PROGRAM_ID,
  SENTINEL_MINT: MINT,
};
// The identity is linked into the binaries, so it is part of the tag as well: a
// program/mint change must never reuse an image built for the old one.
/**
 * Tag of images built before the source was part of the tag. Only nodes deployed
 * then (no `imageTag` on their record) still use it; new deploys use
 * `resolveImageTag()`.
 */
export const LEGACY_IMAGE_TAG = imageTagFrom(IMAGE_REPO, DVPND_DOCKERFILE_RAW, IMAGE_BUILD_ARGS);
export { BUILD_MODULES };

/**
 * Build args for the source now in Settings.upstreamDir: the devnet identity plus
 * GIT_COMMIT / GIT_TAG (a VERSION file in the source, else its git), so
 * `dvpnd version` in the image names the source it was built from.
 */
export async function imageBuildArgs(): Promise<Record<string, string>> {
  const { upstreamDir } = await getSettings();
  return { ...IMAGE_BUILD_ARGS, ...(await sourceVersion(upstreamDir)) };
}

/**
 * Tag for the source now in Settings.upstreamDir. A host that already has an
 * image for an older source no longer matches, so the deploy builds the new one
 * instead of silently running the old dvpnd.
 */
export async function resolveImageTag(): Promise<string> {
  const { upstreamDir, nodeImageSource } = await getSettings();
  // Default: the checksum-pinned prebuilt image (no source folder needed).
  if (nodeImageSource !== 'source') return PREBUILT_IMAGE_TAG;
  let fp: string;
  try {
    fp = await sourceFingerprint(upstreamDir);
  } catch (err) {
    throw new Error(
      `The node image is built from the sentinel-solana source at "${upstreamDir}", but it could not be read ` +
        `(${(err as Error).message}). Set the folder in Settings → Node image source, then deploy again.`,
    );
  }
  return imageTagFrom(IMAGE_REPO, (await buildRecipe()).dockerfile, await imageBuildArgs(), fp);
}

/**
 * Image for dvpnctl calls that belong to no node (program reads, the wallet's test
 * channels): the one the app deploys with now, which matches the deployed program.
 * The legacy tag (Dockerfile + args only) can name an image built before the
 * program's redeploy, whose instructions the program refuses (Anchor 3002 / 3007).
 * Built here once when missing: a user who only deploys to a VPS has no local image,
 * and every program read / test channel / node read would otherwise fail (Q0328).
 */
export async function chainCtlImageTag(): Promise<string> {
  return localCtlImageTag(undefined);
}

/**
 * Local image for a node's own dvpnctl calls (they always run on LOCAL Docker). A
 * remote node's image lives on its VPS; then the current source's image is used and
 * fetched here once if missing: downloaded in prebuilt mode, built in source mode (see ctlImageChoice). Concurrent callers share one build.
 */
const ctlBuilds = new Map<string, Promise<void>>();
/**
 * Last failed attempt to get a chain-call image, per tag. The poller asks every minute; without
 * this, a stopped Docker made it log "getting the chain-call image" and retry once a minute
 * forever (v0.3.0 app.log, 2026-11-12). Within the cooldown the same error is rethrown quietly.
 */
const CTL_IMAGE_RETRY_MS = 5 * 60_000;
const ctlFailures = new Map<string, { at: number; err: Error }>();
export async function localCtlImageTag(nodeTag: string | undefined): Promise<string> {
  // Docker must answer first: hasImage() reads "unreachable" as "no image", which used to start a
  // download that could never work. getClient() throws the structured desktop-not-running error.
  await getClient();
  const choice = ctlImageChoice({
    nodeTag,
    nodeTagLocal: nodeTag ? await hasImage(nodeTag) : false,
    currentTag: await resolveImageTag(),
  });
  if (choice.build && !(await hasImage(choice.tag))) {
    const failed = ctlFailures.get(choice.tag);
    if (failed && Date.now() - failed.at < CTL_IMAGE_RETRY_MS) throw failed.err;
    let p = ctlBuilds.get(choice.tag);
    if (!p) {
      log.info('getting the chain-call image on this machine (download or build, per Settings → Node image)', { nodeTag, tag: choice.tag });
      p = ensureImage(choice.tag, (line) => log.debug('ctl image', { line }))
        .then(
          () => {
            ctlFailures.delete(choice.tag);
          },
          (err: unknown) => {
            ctlFailures.set(choice.tag, { at: Date.now(), err: err as Error });
            log.warn('chain-call image not available; next try in 5 min', { tag: choice.tag, err: (err as Error).message });
            throw err;
          },
        )
        .finally(() => ctlBuilds.delete(choice.tag));
      ctlBuilds.set(choice.tag, p);
    }
    await p;
  }
  return choice.tag;
}

/** Mount point of the node home inside every container. */
export const NODE_HOME = '/root/.dvpnd';
/** dvpnctl home (owner key + cli config) inside the node home. */
export const CTL_HOME = `${NODE_HOME}/ctl`;
export const DAEMON_SOCKET = `${NODE_HOME}/daemon.sock`;

/**
 * Docker daemon control.
 *
 * On macOS / Windows the app communicates with Docker Desktop via its
 * Unix socket (macOS) or named pipe (Windows). On Linux it's the system
 * socket at /var/run/docker.sock. The Settings `dockerSocket` lets the
 * user override (useful for Podman, colima, or rootless setups).
 *
 * The host mount for a local node is userData/nodes/<nodeId> → NODE_HOME.
 */

let client: Docker | null = null;
/** The socket setting `client` was made with: after a change in Settings the old connection is not used again. */
let clientSocketSetting = '';
/** The socket `client` is connected to. */
let clientSocket = '';

/** DOCKER_HOST for the docker command line, so a build lands in the Docker the app talks to and not in the CLI's default. */
export const dockerHostFor = (socket: string): string =>
  /^[\\/]{2}\.[\\/]pipe[\\/]/.test(socket) ? `npipe://${socket.replace(/\\/g, '/')}` : `unix://${socket}`;

function candidateSockets(override: string): string[] {
  if (override) return [override];
  if (process.platform === 'win32') {
    // Docker Desktop on Windows exposes different named pipes depending on
    // which context is active. `desktop-linux` (the default since 4.x) uses
    // `dockerDesktopLinuxEngine`; the legacy `default` context uses
    // `docker_engine`; Windows-containers mode uses `dockerDesktopWindowsEngine`.
    // Probe all three so a freshly-installed Docker Desktop works out of the box.
    return [
      '//./pipe/dockerDesktopLinuxEngine',
      '//./pipe/docker_engine',
      '//./pipe/dockerDesktopWindowsEngine',
      '//./pipe/podman-machine-default',
    ];
  }
  return [
    '/var/run/docker.sock',
    `${os.homedir()}/.docker/run/docker.sock`,      // Docker Desktop on macOS (new)
    `${os.homedir()}/.docker/desktop/docker.sock`,  // Docker Desktop on macOS (older)
    `${os.homedir()}/.colima/default/docker.sock`,  // Colima
    `${os.homedir()}/.colima/docker.sock`,
    `${os.homedir()}/.rd/docker.sock`,              // Rancher Desktop
    ...(process.platform === 'linux'
      ? [
          `/run/user/${process.getuid?.() ?? 1000}/docker.sock`, // rootless Docker
          `/run/user/${process.getuid?.() ?? 1000}/podman/podman.sock`, // rootless Podman
        ]
      : []),
  ];
}

export async function getClient(): Promise<Docker> {
  const settings = await getSettings();
  if (client && clientSocketSetting === settings.dockerSocket) return client;
  client = null;
  const candidates = candidateSockets(settings.dockerSocket);
  let probeError: Error | undefined;
  let windowsEngine = '';
  for (const sock of candidates) {
    try {
      const c = new Docker({ socketPath: sock });
      // ping forces a real handshake with the daemon
      await withDockerTimeout(() => c.ping(), 5_000, 'ping');
      // Docker Desktop in "Windows containers" mode answers too, but cannot run the Linux node image.
      const engine = (await withDockerTimeout(() => c.version(), 5_000, 'version')) as { Os?: string };
      if (engine.Os?.toLowerCase() === 'windows') {
        windowsEngine = sock;
        log.info('docker engine runs Windows containers only; skipped', { socket: sock });
        continue;
      }
      client = c;
      clientSocketSetting = settings.dockerSocket;
      clientSocket = sock;
      log.info('docker connected', { socket: sock });
      return c;
    } catch (err) {
      // A later missing fallback socket must not hide an error from an existing socket.
      if (!probeError || ['ENOENT', 'ECONNREFUSED'].includes((probeError as NodeJS.ErrnoException).code ?? '')) {
        probeError = err as Error;
      }
      log.debug('docker socket probe failed', { sock, err: (err as Error).message });
    }
  }
  if (windowsEngine) {
    const err = new Error(
      'Docker is running Windows containers. Nodes run in a Linux container: right-click the Docker Desktop ' +
        'icon in the taskbar, choose "Switch to Linux containers", then try again.',
    ) as Error & { reason?: DockerUnreachableReason; desktop?: DockerDesktopStatus; cause?: Error };
    err.reason = 'windows-containers';
    err.desktop = await detectDockerDesktop();
    err.cause = probeError;
    throw err;
  }
  // Build a user-actionable error that reflects what's actually missing:
  // Docker Desktop not installed, installed-but-not-running, or a Linux
  // daemon that isn't up. Renderer keys off `reason` to pick the right UI.
  const desktop = await detectDockerDesktop();
  const err = new Error(
    desktop.installed
      ? 'Docker Desktop is installed but not running. Start Docker Desktop and try again.'
      : process.platform === 'linux'
        ? 'Could not reach the Docker daemon. Start the Docker Engine (`sudo systemctl start docker`) and try again.'
        : 'Docker Desktop is not installed. Install it from https://www.docker.com/products/docker-desktop/ and try again.',
  ) as Error & { reason?: DockerUnreachableReason; desktop?: DockerDesktopStatus; cause?: Error };
  err.cause = probeError;
  err.reason = desktop.installed
    ? 'desktop-not-running'
    : process.platform === 'linux'
      ? 'engine-not-running'
      : 'desktop-not-installed';
  err.desktop = desktop;
  throw err;
}

/** Structured reason so the renderer can render the right recovery UI. */
export type DockerUnreachableReason =
  | 'desktop-not-installed'
  | 'desktop-not-running'
  | 'engine-not-running'
  /** Docker Desktop answers but runs Windows containers only; the node image is Linux. */
  | 'windows-containers';

export interface DockerDesktopStatus {
  /** Docker Desktop is installed on disk (Windows/macOS). Always false on Linux. */
  installed: boolean;
  /** Absolute path to the launcher, if installed. */
  launchPath?: string;
  /** True if we can start it from the app (Windows/macOS only). */
  startable: boolean;
}

export interface DockerHealth {
  reachable: boolean;
  version?: string;
  error?: string;
  socket?: string;
  /** Why the daemon isn't reachable, if !reachable. */
  reason?: DockerUnreachableReason;
  /** Install/launch state for Docker Desktop (Windows/macOS). */
  desktop?: DockerDesktopStatus;
}

export async function dockerHealth(): Promise<DockerHealth> {
  try {
    const c = await getClient();
    const info = await withDockerTimeout(() => c.version(), 5_000, 'version');
    return { reachable: true, version: info.Version };
  } catch (err) {
    const e = err as Error & { reason?: DockerUnreachableReason; desktop?: DockerDesktopStatus };
    // If getClient() already attached reason+desktop, reuse them.
    // Otherwise (unexpected error), probe once so the UI still gets useful info.
    const desktop = e.desktop ?? (await detectDockerDesktop());
    const reason =
      e.reason ??
      (desktop.installed
        ? 'desktop-not-running'
        : process.platform === 'linux'
          ? 'engine-not-running'
          : 'desktop-not-installed');
    return { reachable: false, error: e.message, reason, desktop };
  }
}

/**
 * Where Docker Desktop's launcher lives on each host OS.
 *
 * On Windows it's normally installed system-wide, but users with
 * non-admin installs may have it under %LOCALAPPDATA%. On macOS it ships
 * as a single .app under /Applications. Linux has no "Docker Desktop" as
 * a separate launchable — the daemon is a systemd unit.
 */
function dockerDesktopCandidatePaths(): string[] {
  if (process.platform === 'win32') {
    const programFiles = process.env['ProgramFiles'] ?? 'C:\\Program Files';
    const localAppData =
      process.env['LOCALAPPDATA'] ?? path.join(os.homedir(), 'AppData', 'Local');
    return [
      path.join(programFiles, 'Docker', 'Docker', 'Docker Desktop.exe'),
      path.join(localAppData, 'Docker', 'Docker Desktop.exe'),
    ];
  }
  if (process.platform === 'darwin') {
    // The bundle, not the program inside it: that moved between versions (4.102 nests it one .app deeper).
    return ['/Applications/Docker.app', path.join(os.homedir(), 'Applications', 'Docker.app')];
  }
  return [];
}

/** Detect whether Docker Desktop is installed on disk (Windows/macOS). */
export async function detectDockerDesktop(): Promise<DockerDesktopStatus> {
  if (process.platform === 'linux') {
    return { installed: false, startable: false };
  }
  for (const candidate of dockerDesktopCandidatePaths()) {
    try {
      await fs.access(candidate);
      return { installed: true, launchPath: candidate, startable: true };
    } catch (err) {
      log.debug('docker desktop not at candidate path', { candidate, err: (err as Error).message });
    }
  }
  return { installed: false, startable: false };
}

/**
 * Try to start Docker Desktop. Returns `{ started: true }` if the
 * launcher was spawned; the caller still has to poll `dockerHealth()`
 * because Docker Desktop takes 10–30 s to bring its VM up. Never throws
 * on Linux or when Docker Desktop isn't installed — returns `started:false`.
 */
export async function startDockerDesktop(): Promise<{
  started: boolean;
  launchPath?: string;
  error?: string;
}> {
  const status = await detectDockerDesktop();
  if (!status.installed || !status.launchPath) {
    return {
      started: false,
      error:
        process.platform === 'linux'
          ? 'Docker Engine is a system service on Linux. Start it with `sudo systemctl start docker`.'
          : 'Docker Desktop is not installed',
    };
  }
  try {
    // `detached: true` + immediate `unref()` lets Docker Desktop survive
    // our app quitting, and avoids Electron waiting on the child handle.
    // `shell: false` + exact path is safe (no user input interpolated).
    // A Mac opens the app bundle with `open`, which ends at once and says whether it worked.
    const mac = process.platform === 'darwin';
    const child = spawn(mac ? '/usr/bin/open' : status.launchPath, mac ? ['-a', status.launchPath] : [], {
      detached: true,
      stdio: 'ignore',
      shell: false,
    });
    await new Promise<void>((resolve, reject) => {
      child.once('error', reject);
      if (mac) child.once('exit', (code) => (code === 0 ? resolve() : reject(new Error('Your Mac could not open Docker Desktop.'))));
      else child.once('spawn', resolve);
    });
    child.unref();
    log.info('docker desktop launch requested', { launchPath: status.launchPath });
    return { started: true, launchPath: status.launchPath };
  } catch (err) {
    const msg = (err as Error).message;
    log.warn('docker desktop launch failed', { err: msg });
    return { started: false, launchPath: status.launchPath, error: msg };
  }
}

/**
 * Reset the cached Docker client so the next call re-probes sockets.
 * Call this after `startDockerDesktop()` so once the daemon comes up,
 * `dockerHealth()` picks up the new socket on the next poll.
 */
export function resetDockerClient(): void {
  client = null;
}

// ---------------------------------------------------------------------------
// Image lifecycle
// ---------------------------------------------------------------------------

/** `docker buildx version` on this computer: ok when it exits 0 within 20 s. */
export function localBuildxVersion(): Promise<{ ok: boolean; output: string }> {
  return new Promise((resolve) => {
    let output = '';
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn('docker', ['buildx', 'version'], { windowsHide: true });
    } catch (err) {
      resolve({ ok: false, output: (err as Error).message });
      return;
    }
    const timer = setTimeout(() => {
      child.kill();
      resolve({ ok: false, output: 'docker buildx version timed out after 20 s' });
    }, 20_000);
    child.stdout?.on('data', (b: Buffer) => { output += b.toString('utf8'); });
    child.stderr?.on('data', (b: Buffer) => { output += b.toString('utf8'); });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ ok: false, output: err.message });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, output: output.trim() });
    });
  });
}

export const HAS_IMAGE_TIMEOUT_MS = 30_000;

/**
 * Remove a node image no node uses any more (a node moved to a newer one). Never forced: Docker refuses while any
 * container, running or stopped, was made from it, so another node on that image keeps it. False when refused.
 */
export async function removeImage(tag: string): Promise<boolean> {
  const c = await getClient();
  try {
    await withDockerTimeout(() => c.getImage(tag).remove(), 60_000, 'remove a superseded node image');
    return true;
  } catch (err) {
    log.info('superseded node image kept', { tag, err: (err as Error).message });
    return false;
  }
}

export async function hasImage(tag: string): Promise<boolean> {
  const c = await getClient();
  try {
    // A Docker that does not answer held the deploy forever here; it is not "no image" either (that downloads one).
    await withDockerTimeout(() => c.getImage(tag).inspect(), HAS_IMAGE_TIMEOUT_MS, 'read the node image');
    return true;
  } catch (err) {
    if (/^Docker operation '.*' timed out/.test((err as Error).message)) throw err;
    if (!/no such image|404/i.test((err as Error).message)) log.debug('image inspect failed', { tag, err: (err as Error).message });
    return false;
  }
}

/**
 * Build the node image if it is not in the local store. Streams build output
 * via `onLog`. Context = the patched `upstream/` tree (Settings.upstreamDir);
 * the Dockerfile + its `.dockerignore` are written to a temp dir and passed
 * with `-f`, so nothing is written into the upstream tree.
 */
export async function ensureImage(
  tag: string,
  onLog: (line: string) => void = () => undefined,
  signal?: AbortSignal,
): Promise<void> {
  if (await hasImage(tag)) return;
  if (signal?.aborted) throw new Error('Image build aborted before start');
  if (tag === PREBUILT_IMAGE_TAG) return loadPrebuiltImage(onLog, signal);
  const { upstreamDir } = await getSettings();
  try {
    await fs.access(path.join(upstreamDir, 'sentinel-dvpnd', 'go.mod'));
  } catch (err) {
    throw new Error(
      `The node image is built from the patched sentinel-solana source at "${upstreamDir}", but it was not found there ` +
        `(${(err as Error).message}). Set the folder in Settings → Node image source, then deploy again.`,
    );
  }

  // BuildKit builds go through the buildx plugin; stock docker.io ships without it (Q0394).
  const bx = await localBuildxVersion();
  if (!bx.ok) throw buildxMissingError('this computer', bx.output);

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dvpnd-build-'));
  const dockerfilePath = path.join(tmpDir, 'dvpnd.Dockerfile');
  const recipe = await buildRecipe();
  await fs.writeFile(dockerfilePath, recipe.dockerfile, 'utf8');
  await fs.writeFile(`${dockerfilePath}.dockerignore`, recipe.dockerignore, 'utf8');
  onLog(`[docker] building ${tag} from ${upstreamDir} (${recipe.kind} tree)`);

  await getClient(); // sets clientSocket
  const args = ['build', ...IMAGE_BUILD_NETWORK, '-f', dockerfilePath, '-t', tag, '--progress=plain'];
  for (const [k, v] of Object.entries(await imageBuildArgs())) args.push('--build-arg', `${k}=${v}`);
  args.push(upstreamDir);

  const BUILD_TIMEOUT_MS = 45 * 60 * 1000;
  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn('docker', args, { windowsHide: true, env: { ...process.env, DOCKER_BUILDKIT: '1', DOCKER_HOST: dockerHostFor(clientSocket) } });
      let tail = '';
      let lastLine = '';
      // A stalled download (e.g. MTU, Q0405) fails after BUILD_IDLE_LIMIT_MS of silence, not at 45 min.
      const idle = idleWatchdog(BUILD_IDLE_LIMIT_MS, () => {
        child.kill();
        reject(buildStalledError('this computer', BUILD_IDLE_LIMIT_MS, lastLine));
      });
      const onChunk = (b: Buffer) => {
        idle.poke();
        const text = b.toString('utf8');
        tail = (tail + text).slice(-4000);
        for (const line of text.split(/\r?\n/)) {
          if (!line.trim()) continue;
          lastLine = line;
          onLog(`[docker] ${line.trim()}`);
        }
      };
      child.stdout.on('data', onChunk);
      child.stderr.on('data', onChunk);
      const timer = setTimeout(() => {
        idle.stop();
        child.kill();
        reject(new Error(`Image build of ${tag} timed out after ${BUILD_TIMEOUT_MS / 60_000} minutes.`));
      }, BUILD_TIMEOUT_MS);
      const onAbort = () => {
        child.kill();
        reject(new Error('Image build aborted'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      child.on('error', (err) => {
        clearTimeout(timer);
        idle.stop();
        reject(new Error(`Could not run the docker CLI: ${err.message}`));
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        idle.stop();
        signal?.removeEventListener('abort', onAbort);
        if (code === 0) resolve();
        else reject(new Error(`docker build exited with code ${code}. Last output:\n${tail.slice(-1500)}`));
      });
    });
    if (!(await hasImage(tag))) {
      throw new Error(`Build of ${tag} reported success but the image is not in the local store.`);
    }
    onLog(`[docker] image ${tag} built`);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch((err) => {
      log.warn('docker build temp cleanup failed', { tmpDir, err: String(err) });
    });
  }
}

// ─── Prebuilt image: download, verify, load ───

const PREBUILT_DOWNLOAD_TIMEOUT_MS = 30 * 60 * 1000;

/**
 * Download this computer's prebuilt image file, check its pinned SHA-256 while it streams to
 * a temp file, then load it into Docker. A wrong hash deletes the file and fails the deploy.
 */
export async function loadPrebuiltImage(onLog: (line: string) => void, signal?: AbortSignal): Promise<void> {
  const c = await getClient();
  const info = (await withDockerTimeout(() => c.info(), 15_000, 'read the Docker architecture')) as { Architecture?: string };
  const asset = prebuiltAssetFor(info.Architecture ?? os.arch());
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dvpnd-image-'));
  const file = path.join(tmpDir, asset.file);
  onLog(`[image] downloading the node image for ${asset.arch} (${sizeText(asset.bytes)}, one time): ${asset.url}`);
  try {
    const ac = new AbortController();
    const onAbort = () => ac.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => ac.abort(), PREBUILT_DOWNLOAD_TIMEOUT_MS);
    try {
      const res = await fetch(asset.url, { signal: ac.signal, redirect: 'follow' });
      if (!res.ok || !res.body) throw new Error(`download failed: HTTP ${res.status} ${res.statusText} for ${asset.url}`);
      const hash = createHash('sha256');
      const out = createWriteStream(file);
      let got = 0;
      let lastPct = -10;
      const total = Number(res.headers.get('content-length')) || asset.bytes;
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        hash.update(value);
        got += value.length;
        if (!out.write(value)) await new Promise<void>((r) => out.once('drain', () => r()));
        const pct = total ? Math.floor((got / total) * 100) : 0;
        if (total && pct >= lastPct + 10) {
          lastPct = pct;
          onLog(`[image] ${pct}% (${Math.round(got / 1e6)} of ${Math.round(total / 1e6)} MB)`);
        }
      }
      await new Promise<void>((resolve, reject) => out.end((err?: Error | null) => (err ? reject(err) : resolve())));
      checkImageHash(asset, hash.digest('hex'));
      onLog(`[image] checksum OK (${asset.sha256.slice(0, 12)}…)`);
    } catch (err) {
      if (signal?.aborted) throw new Error('Image download aborted');
      if (ac.signal.aborted) throw new Error(`Image download timed out after ${PREBUILT_DOWNLOAD_TIMEOUT_MS / 60_000} minutes.`);
      throw err;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
    onLog('[image] loading into Docker');
    const stream = await c.loadImage(createReadStream(file));
    await new Promise<void>((resolve, reject) => {
      c.modem.followProgress(
        stream,
        (err: Error | null, events: { error?: string; stream?: string }[]) => {
          const failed = err?.message ?? events?.find((e) => e.error)?.error;
          if (failed) reject(new Error(`docker load failed: ${failed}`));
          else resolve();
        },
        (e: { stream?: string }) => {
          if (e.stream?.trim()) onLog(`[image] ${e.stream.trim()}`);
        },
      );
    });
    if (!(await hasImage(PREBUILT_IMAGE_TAG))) {
      throw new Error(`The image file loaded but ${PREBUILT_IMAGE_TAG} is not in Docker. Deploy again; if it repeats, report it.`);
    }
    onLog(`[image] ${PREBUILT_IMAGE_TAG} ready (${PREBUILT_IMAGE_SOURCE})`);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch((err) => {
      log.warn('prebuilt image temp cleanup failed', { tmpDir, err: String(err) });
    });
  }
}

// ---------------------------------------------------------------------------
// Container lifecycle for dvpnd nodes
// ---------------------------------------------------------------------------

/**
 * Race a promise against a hard timeout. On Windows + Docker Desktop the
 * named-pipe transport occasionally wedges mid-call (a half-open response
 * after a Desktop background restart, OS update, or WSL2 hiccup). Without
 * an outer ceiling, dockerode just sits on the hung pipe forever and the
 * deploy stalls at "Starting node container" or "Preparing node image".
 * Every long-running primitive (start/stop/remove/create) goes through
 * here so the deploy fails with a specific, actionable message instead.
 */
export async function withDockerTimeout<T>(
  op: () => Promise<T>,
  ms: number,
  label: string,
): Promise<T> {
  return await new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(
        new Error(
          `Docker operation '${label}' timed out after ${Math.round(ms / 1000)}s. ` +
            `The daemon may be wedged — restart Docker Desktop and try again.`,
        ),
      );
    }, ms);
    op().then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

export interface RunNodeOptions {
  nodeId: string;
  /** Host dir mounted at NODE_HOME. */
  hostDataDir: string;
  /** Every port to publish, each as both tcp and udp (api + service listeners). */
  ports: number[];
  imageTag: string;
  /** Arguments passed to the image entrypoint (nodeCommand(layout)). */
  cmd: string[];
}

/** Container name prefix — distinct from the Cosmos app's `sentinel-dvpn-`. */
export const CONTAINER_PREFIX = 'sentinel-sol-';

export function containerName(nodeId: string): string {
  return `${CONTAINER_PREFIX}${nodeId.slice(0, 12)}`;
}

/**
 * Kernel + capability settings every node container needs: tunnel devices,
 * NAT for client traffic (ip_forward), wg-quick's src_valid_mark.
 */
export const NODE_SYSCTLS: Record<string, string> = {
  'net.ipv4.ip_forward': '1',
  'net.ipv4.conf.all.src_valid_mark': '1',
  'net.ipv6.conf.all.disable_ipv6': '0',
};

/**
 * Container log cap (json-file, at most 3 x 20 MB). Docker keeps container logs forever by
 * default; with the HNS resolver on, hnsd writes hundreds of thousands of lines while it
 * syncs (H2 run 2026-11-12: 680 000 in ~3 min) and the daemon copies them to its log, which
 * would fill a small VPS disk.
 */
export const NODE_LOG_OPTS: Record<string, string> = { 'max-size': '20m', 'max-file': '3' };

/**
 * AppArmor (Ubuntu's docker-default profile) denies every write under /proc/sys, so the daemon's own
 * `ip_forward` write fails there (found on a live Ubuntu 24.04 host). What AppArmor protected is kept
 * read-only by NODE_READONLY_PATHS instead.
 */
export const NODE_API_SECURITY_OPT = ['apparmor=unconfined'];

/**
 * What stays read-only in a node container. dvpnd writes /proc/sys/net/ipv4/ip_forward itself (and IPv6
 * forwarding), so /proc/sys/net must be writable: net settings belong to the container's own network.
 * Everything else Docker makes read-only stays so. Until 2026-12-16 the whole list was emptied
 * (`systempaths=unconfined`); with AppArmor off, a root process in a node could then write
 * /proc/sys/kernel/core_pattern or /proc/sysrq-trigger and run code as root on the host, the user's own PC
 * on Linux. Docker's masked paths (/proc/kcore, /proc/keys, …) keep their default: MaskedPaths is left unset.
 * runc skips a path the kernel does not have.
 */
export const NODE_READONLY_PATHS: readonly string[] = [
  '/proc/bus', '/proc/fs', '/proc/irq', '/proc/sysrq-trigger',
  '/proc/sys/abi', '/proc/sys/crypto', '/proc/sys/debug', '/proc/sys/dev', '/proc/sys/fs',
  '/proc/sys/kernel', '/proc/sys/sunrpc', '/proc/sys/user', '/proc/sys/vm',
];

/** HostConfig fields that let dvpnd set forwarding and nothing else under /proc/sys (Engine API, local and remote). */
export function nodeProcConfig(platform: NodeJS.Platform = process.platform): { ReadonlyPaths: string[]; SecurityOpt: string[] } {
  return { ReadonlyPaths: [...NODE_READONLY_PATHS], SecurityOpt: [...NODE_API_SECURITY_OPT, ...sharedHomeSecurityOpt(platform)] };
}

/**
 * Docker Desktop on a Mac: the node home is a folder shared from macOS, and there chmod on a unix socket
 * fails with EINVAL. The daemon does exactly that to its control socket (mode 0660) and exits, so no local
 * node could start (CLI test 2026-12-13, Docker Desktop 4.102.0). The path is not configurable.
 * This is Docker's own default seccomp profile (moby/profiles, Apache-2.0) with one change: chmod to 0660
 * reports success without being done. Only root exists in the container, so the mode protects nothing there.
 */
export function sharedHomeSecurityOpt(platform: NodeJS.Platform = process.platform): string[] {
  return platform === 'darwin' ? [`seccomp=${JSON.stringify(sharedHomeSeccomp)}`] : [];
}

/**
 * Userspace WireGuard / AmneziaWG (wireguard-go, amneziawg-go) exit on Linux unless
 * told the kernel module is unavailable on purpose. Docker Desktop has the wireguard
 * module but NOT amneziawg, so AmneziaWG always runs userspace there.
 */
export const NODE_ENV = ['WG_I_PREFER_BUGGY_USERSPACE_TO_POLISHED_KMOD=1', 'AWG_FORCE_USERSPACE=1'];

export function nodeCommand(layout: CliLayout): string[] {
  return nodeCommandFor(layout, NODE_HOME);
}

/**
 * On a Mac, Docker Desktop hands TCP packets to the node with an unfinished checksum. The kernel's own
 * WireGuard does not look, but an AmneziaWG or OpenVPN client drops every such packet: it connects and
 * gets no data (Intel Mac, Docker Desktop 4.102.0, 2026-12-13). So the node's network recomputes them as
 * they arrive.
 *
 * Everywhere: TCP that a user sends through the node is cut into pieces that fit the relay. OpenVPN runs a
 * 1500 tunnel the daemon gives no setting for, so its packets outgrow the relay's 1340 and are lost:
 * the user connects and gets nothing (Windows and Mac, 2026-12-15). 1160 + 40 bytes of TCP/IP + about 70
 * of OpenVPN and UDP stay under 1340. Off the relay this costs a few percent of speed, and a node moved onto
 * the relay later needs no new setting.
 *
 * The rules live in the container's network, so they are set at every start, before the daemon. A kernel
 * without them never stops the node.
 */
export const NODE_MSS = 1160;

/**
 * Ubuntu 25.04 and later ship AppArmor profiles for WireGuard's tools that attach by path: `wg-quick` to
 * /usr/bin/wg-quick and `wg` to /usr/bin/wg. A node container runs unconfined (NODE_API_SECURITY_OPT), and an
 * unconfined process that runs a program at such a path takes on the host's profile. That profile allows only
 * Ubuntu's coreutils, so in the Alpine image wg-quick cannot even run readlink: "wg-quick: line 11:
 * /usr/bin/readlink: Permission denied", exit 126, and no WireGuard node starts (GitHub runner, Ubuntu 26.04,
 * 2026-12-17). Copies in /usr/local/bin come first in the image's PATH and match no host profile. wg-quick puts
 * its own folder first in PATH, so it then runs the copied wg too. A failed copy never stops the node.
 */
export const NODE_TOOL_COPIES =
  'for b in wg-quick wg; do if [ -x /usr/bin/$b ] && [ ! -e /usr/local/bin/$b ]; then' +
  ' cp -p /usr/bin/$b /usr/local/bin/$b || echo "could not copy $b: WireGuard may not start on Ubuntu 25.04 or later"; fi; done';

export function nodeEntrypoint(entrypoint: string[], platform: NodeJS.Platform = process.platform): string[] | undefined {
  if (!entrypoint.length) return undefined;
  const rules = [
    NODE_TOOL_COPIES,
    'nft add table ip nmmss && nft add chain ip nmmss forward "{ type filter hook forward priority -150; }"' +
      ` && nft add rule ip nmmss forward tcp flags syn tcp option maxseg size set ${NODE_MSS}` +
      ' || echo "segment rule not set: OpenVPN users behind a relay may get no data"',
  ];
  if (platform === 'darwin') {
    rules.unshift(
      'tc qdisc add dev eth0 clsact && tc filter add dev eth0 ingress protocol ip matchall action csum ip4h tcp udp' +
        ' || echo "checksum rule not set: AmneziaWG and OpenVPN clients may get no data"',
    );
  }
  return ['/bin/sh', '-c', `${rules.join('; ')}; exec "$0" "$@"`, ...entrypoint];
}

export async function runNode(opts: RunNodeOptions): Promise<string> {
  const c = await getClient();
  const name = containerName(opts.nodeId);
  // The new container is made under this name first: the old one was removed before, so Docker failing or quitting
  // at the create left the node with no container at all (round 3, D1). Now the old one goes only once the new one
  // exists. A creation is never started, so the two never hold the same ports.
  const next = `${name}-next`;
  const removeIfThere = async (which: string, why: string): Promise<void> => {
    try {
      await withDockerTimeout(() => c.getContainer(which).remove({ force: true }), 30_000, why);
    } catch (err) {
      if (!/no such container|404/i.test((err as Error).message)) {
        log.warn(`${why} failed`, { name: which, err: (err as Error).message });
        throw err;
      }
    }
  };
  await removeIfThere(next, 'remove an unfinished container');

  await fs.mkdir(opts.hostDataDir, { recursive: true });

  const portBindings: Record<string, Array<{ HostPort: string }>> = {};
  const exposed: Record<string, Record<string, never>> = {};
  for (const p of opts.ports) {
    for (const proto of ['tcp', 'udp']) {
      portBindings[`${p}/${proto}`] = [{ HostPort: String(p) }];
      exposed[`${p}/${proto}`] = {};
    }
  }

  const image = await withDockerTimeout(() => c.getImage(opts.imageTag).inspect(), 30_000, 'read the node image');
  const entrypoint = nodeEntrypoint([image.Config?.Entrypoint ?? []].flat());

  const container = await withDockerTimeout(
    () =>
      c.createContainer({
        name: next,
        Image: opts.imageTag,
        Cmd: opts.cmd,
        ...(entrypoint ? { Entrypoint: entrypoint } : {}),
        Tty: false,
        AttachStdout: true,
        AttachStderr: true,
        Labels: { 'sentinel-sol.node-id': opts.nodeId },
        Env: NODE_ENV,
        HostConfig: {
          RestartPolicy: { Name: 'unless-stopped' },
          Binds: [`${opts.hostDataDir}:${NODE_HOME}`],
          CapAdd: ['NET_ADMIN', 'NET_RAW'],
          // dvpnd's SetupEgress writes /proc/sys/net/ipv4/ip_forward itself; /proc/sys is read-only in a
          // default container. Only /proc/sys/net is made writable (per network namespace, so it stays
          // inside the container); the rest of /proc/sys stays read-only (NODE_READONLY_PATHS).
          ...nodeProcConfig(),
          Sysctls: NODE_SYSCTLS,
          LogConfig: { Type: 'json-file', Config: NODE_LOG_OPTS },
          Devices: [{ PathOnHost: '/dev/net/tun', PathInContainer: '/dev/net/tun', CgroupPermissions: 'rwm' }],
          PortBindings: portBindings,
        },
        ExposedPorts: exposed,
      }),
    30_000,
    'createContainer',
  );
  await removeIfThere(name, 'remove previous container');
  await withDockerTimeout(() => container.rename({ name }), 30_000, 'rename the new container');
  await withDockerTimeout(() => container.start(), 60_000, 'container.start').catch((err: unknown) => {
    throw plainStartError(err);
  });
  return container.id;
}

/** Extra container settings for one-shot runs (the test-session client). */
export interface RunOnceExtra {
  capAdd?: string[];
  tun?: boolean;
  sysctls?: Record<string, string>;
  extraHosts?: string[];
  env?: string[];
  /** Make /proc/sys/net writable, nothing else (daemon writes ip_forward / src_valid_mark itself). */
  unmaskSysPaths?: boolean;
  /** Extra bind mounts `host:container[:ro]`. */
  binds?: string[];
}

/**
 * Run a short-lived container (dvpnd init, dvpnctl tx, test client) and
 * return captured stdout+stderr once it exits. The node home is mounted at
 * NODE_HOME so generated state persists for the long-running node.
 */
export async function runOnce(opts: {
  hostDataDir: string;
  imageTag: string;
  cmd: string[];
  /** Override the image ENTRYPOINT (`dvpnd`), e.g. ['dvpnctl'] or ['/bin/sh', '-c']. */
  entrypoint?: string[];
  onLog?: (line: string) => void;
  /** Hard timeout (ms); the container is killed and exit code 124 returned. Default 180 s. */
  timeoutMs?: number;
  /** Abort → container killed, exit code -1. */
  signal?: AbortSignal;
  extra?: RunOnceExtra;
}): Promise<{ exitCode: number; output: string }> {
  const c = await getClient();
  await fs.mkdir(opts.hostDataDir, { recursive: true });
  const extra = opts.extra ?? {};

  // 120 s, not 30 s: on a busy Linux host (ctl-1, 2026-11-08) a create stalled past 30 s twice
  // while dockerd was otherwise healthy, failing the channel sweep. Slow creates are logged.
  const createStarted = Date.now();
  const container = await withDockerTimeout(
    () =>
      c.createContainer({
        Image: opts.imageTag,
        Cmd: opts.cmd,
        ...(opts.entrypoint ? { Entrypoint: opts.entrypoint } : {}),
        Tty: false,
        AttachStdout: true,
        AttachStderr: true,
        Env: extra.env,
        HostConfig: {
          Binds: [`${opts.hostDataDir}:${NODE_HOME}`, ...(extra.binds ?? [])],
          AutoRemove: false, // kept so we can `wait` for the exit code
          CapAdd: extra.capAdd,
          ...(extra.unmaskSysPaths ? nodeProcConfig() : {}),
          Sysctls: extra.sysctls,
          ExtraHosts: extra.extraHosts,
          Devices: extra.tun
            ? [{ PathOnHost: '/dev/net/tun', PathInContainer: '/dev/net/tun', CgroupPermissions: 'rwm' }]
            : undefined,
        },
      }),
    120_000,
    'runOnce createContainer',
  );
  const createMs = Date.now() - createStarted;
  if (createMs > 10_000) log.warn('runOnce createContainer was slow', { ms: createMs, image: opts.imageTag });

  const chunks: Buffer[] = [];
  try {
    const stream = await container.attach({ stream: true, stdout: true, stderr: true });
    stream.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
      opts.onLog?.(stripDockerFrames(chunk));
    });
    await withDockerTimeout(() => container.start(), 60_000, 'runOnce start');
  } catch (err) {
    // Created but never ran: remove it, or every failed attempt leaves an orphan.
    await container.remove({ force: true }).catch((rmErr: unknown) => log.debug('runOnce cleanup after start failure', { err: (rmErr as Error).message }));
    // A program the image does not have: an answer like any other (a shell and the SSH path say 127 too).
    // The version check of an older node image depends on it.
    const message = (err as Error).message ?? '';
    if (/executable file not found|exec: .*no such file or directory/i.test(message)) return { exitCode: 127, output: message };
    throw err;
  }

  const timeoutMs = opts.timeoutMs ?? 180_000;
  let timedOut = false;
  let aborted = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const killContainer = async () => {
    try {
      await container.kill();
    } catch (err) {
      log.debug('runOnce kill (already exited?)', { err: (err as Error).message });
    }
  };
  const timeoutPromise = new Promise<{ StatusCode: number }>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      void killContainer();
      resolve({ StatusCode: 124 });
    }, timeoutMs);
  });
  const abortPromise = new Promise<{ StatusCode: number }>((resolve) => {
    if (!opts.signal) return;
    const onAbort = () => {
      aborted = true;
      void killContainer();
      resolve({ StatusCode: -1 });
    };
    if (opts.signal.aborted) onAbort();
    else opts.signal.addEventListener('abort', onAbort, { once: true });
  });

  let exit: { StatusCode?: number };
  try {
    exit = (await Promise.race([container.wait(), timeoutPromise, abortPromise])) as { StatusCode?: number };
  } finally {
    if (timer) clearTimeout(timer);
  }
  try {
    await container.remove({ force: true });
  } catch (err) {
    log.debug('runOnce remove (already gone?)', { err: (err as Error).message });
  }

  const code = Number(exit?.StatusCode ?? 0);
  let output = stripDockerFrames(Buffer.concat(chunks));
  if (timedOut) output += `\n[runOnce] timed out after ${Math.round(timeoutMs / 1000)}s — container killed`;
  else if (aborted) output += '\n[runOnce] aborted — container killed';
  return { exitCode: code, output };
}

/** Fetch the last N lines of a container's combined stdout/stderr. */
export async function containerLogs(containerId: string, tail = 200): Promise<string[]> {
  const c = await getClient();
  try {
    const container = c.getContainer(containerId);
    // follow:false resolves to a Buffer-ish payload; cast via unknown.
    const raw: unknown = await container.logs({
      stdout: true,
      stderr: true,
      tail,
      follow: false,
      timestamps: false,
    } as never);
    const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw), 'utf8');
    return stripDockerFrames(buf).split(/\r?\n/).filter(Boolean);
  } catch (err) {
    log.debug('containerLogs failed', { id: containerId.slice(0, 12), err: (err as Error).message });
    return [];
  }
}

export async function setRestartPolicy(
  containerId: string,
  policy: 'no' | 'unless-stopped',
): Promise<void> {
  const c = await getClient();
  try {
    const container = c.getContainer(containerId);
    await (container as unknown as {
      update: (opts: { RestartPolicy: { Name: string } }) => Promise<unknown>;
    }).update({ RestartPolicy: { Name: policy } });
  } catch (err) {
    log.debug('setRestartPolicy failed', { policy, err: (err as Error).message });
  }
}

const GONE_OR_STOPPED = /no such container|404|304|already stopped|is not running/i;

/** Stops the container. Resolves when it is stopped or does not exist; throws on a real failure. */
export async function stopContainer(containerId: string): Promise<void> {
  const c = await getClient();
  try {
    await setRestartPolicy(containerId, 'no');
    const container = c.getContainer(containerId);
    await container.stop({ t: 5 });
  } catch (err) {
    if (GONE_OR_STOPPED.test((err as Error).message)) {
      log.debug('stopContainer: already stopped or gone', { err: (err as Error).message });
      return;
    }
    throw err;
  }
}

/** Docker names a taken port after a line of container ids, where a short message is cut off: say the port first. */
export function plainStartError(err: unknown): Error {
  const raw = (err as Error)?.message ?? String(err);
  if (!/port is already allocated|address already in use|ports are not available|bind: An attempt was made/i.test(raw)) return err instanceof Error ? err : new Error(raw);
  const port = /(?:Bind for|bind host port(?: for)?|listen (?:tcp|udp)[46]?|exposing port \S+)\s+\S*?:(\d{2,5})\b/i.exec(raw)?.[1];
  return port
    ? new Error(`Port ${port} is already in use by another program. Stop that program, then start the node again.`, { cause: err })
    : new Error('A port of this node is already in use by another program. Stop that program, then start the node again.', { cause: err });
}

export async function restartContainer(containerId: string): Promise<void> {
  const c = await getClient();
  const container = c.getContainer(containerId);
  await container.restart({ t: 5 }).catch((err: unknown) => {
    throw plainStartError(err);
  });
}

/** Removes the container. Resolves when it is gone; throws on a real failure. */
export async function removeContainer(containerId: string): Promise<void> {
  const c = await getClient();
  try {
    const container = c.getContainer(containerId);
    try {
      await container.stop({ t: 5 });
    } catch (err) {
      log.debug('stop before remove (not running?)', { err: (err as Error).message });
    }
    await container.remove({ force: true });
  } catch (err) {
    if (/no such container|404/i.test((err as Error).message)) {
      log.debug('removeContainer: already gone', { err: (err as Error).message });
      return;
    }
    throw err;
  }
}

export async function isRunning(containerId: string, requireEvidence = false): Promise<boolean> {
  const c = await getClient();
  try {
    const info = await c.getContainer(containerId).inspect();
    if (requireEvidence && typeof info.State?.Running !== 'boolean') throw new Error('Docker did not report the container state.');
    return Boolean(info.State.Running);
  } catch (err) {
    if (requireEvidence && (err as { statusCode?: number }).statusCode !== 404 && !/\bno such container\b/i.test((err as Error).message)) throw err;
    if (!/no such container|404/i.test((err as Error).message)) log.debug('isRunning inspect failed', { err: (err as Error).message });
    return false;
  }
}

/** Docker refuses exec into a container that is restarting (HTTP 409 "... is restarting"). */
export function isRestartingError(err: unknown): boolean {
  return /is restarting/i.test((err as Error | undefined)?.message ?? '');
}

/**
 * exec into a container, waiting up to ~45 s while Docker restarts it: the node daemon exits
 * when its RPC refuses it (e.g. a gateway's websocket cap) and its restart policy brings it
 * back, so a command sent in that window should wait rather than fail (FINAL check 2026-11-08).
 */
async function createExecWhenRunning(container: Docker.Container, cmd: string[]): Promise<Docker.Exec> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await container.exec({ Cmd: cmd, AttachStdout: true, AttachStderr: true });
    } catch (err) {
      if (!isRestartingError(err) || attempt >= 15) throw err;
      log.info('container is restarting; waiting before exec', { attempt, cmd: cmd.slice(0, 3).join(' ') });
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
}

/** Run a command inside an already-running container and capture output. */
export async function execInside(
  containerId: string,
  cmd: string[],
): Promise<{ exitCode: number; output: string }> {
  const c = await getClient();
  const exec = await createExecWhenRunning(c.getContainer(containerId), cmd);
  const stream = await exec.start({});
  const chunks: Buffer[] = [];
  await new Promise<void>((resolve, reject) => {
    stream.on('data', (chunk: Buffer) => chunks.push(chunk));
    stream.on('end', () => resolve());
    stream.on('error', reject);
  });
  const info = await exec.inspect();
  return {
    exitCode: info.ExitCode ?? -1,
    output: stripDockerFrames(Buffer.concat(chunks)),
  };
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Docker manager helpers (Manage Docker page)
// ---------------------------------------------------------------------------

const SENTINEL_CONTAINER_PREFIX = CONTAINER_PREFIX;
const SENTINEL_IMAGE_REPO = IMAGE_REPO;

const diskScans = new WeakMap<Docker, Promise<ReturnType<typeof diskSpaceSummary>>>();

export async function readDockerDiskSpace() {
  const engine = await getClient();
  const active = diskScans.get(engine);
  if (active) return active;
  // dockerode accepts abortSignal for df even though its declaration only lists the callback overload.
  const read = engine.df.bind(engine) as (options: { abortSignal: AbortSignal }) => Promise<Parameters<typeof diskSpaceSummary>[0]>;
  const controller = new AbortController();
  const scan = withDockerTimeout(() => read({ abortSignal: controller.signal }), 20_000, 'read Docker disk usage')
    .then(diskSpaceSummary).finally(() => { controller.abort(); diskScans.delete(engine); });
  diskScans.set(engine, scan);
  return scan;
}

export async function dockerOverview(): Promise<DockerOverview> {
  const empty: DockerOverview = {
    reachable: false,
    containers: { total: 0, running: 0, paused: 0, stopped: 0 },
    images: { count: 0, sizeBytes: 0 },
    sentinelContainers: [],
    sentinelImages: [],
  };
  let c: Docker | undefined;
  try {
    const active = await getClient();
    c = active;
    const [version, info, containers, images] = await withDockerTimeout(() => Promise.all([
      active.version(),
      active.info(),
      active.listContainers({ all: true }),
      active.listImages({ all: false }),
    ]), 8_000, 'read Docker status');

    const sentinelContainers: SentinelContainerSummary[] = containers
      .filter((co) =>
        (co.Names ?? []).some((n) => n.replace(/^\//, '').startsWith(SENTINEL_CONTAINER_PREFIX)),
      )
      .map((co) => ({
        id: co.Id,
        name: (co.Names?.[0] ?? '').replace(/^\//, ''),
        state: co.State,
        status: co.Status,
        image: co.Image,
        createdUnix: co.Created,
        publishedPorts: [...new Set((co.Ports ?? []).filter(port => port.PublicPort)
          .map(port => port.PublicPort === port.PrivatePort ? `${port.PublicPort}/${port.Type}` :
            `${port.PublicPort} → ${port.PrivatePort}/${port.Type}`))],
      }));

    const references = new Map<string, number>();
    for (const container of containers) references.set(container.ImageID, (references.get(container.ImageID) ?? 0) + 1);
    const sentinelImages: SentinelImageSummary[] = images
      .filter((img) =>
        (img.RepoTags ?? []).some((t) => t.startsWith(SENTINEL_IMAGE_REPO)),
      )
      .map((img) => ({
        id: img.Id,
        tag: (img.RepoTags ?? []).find((t) => t.startsWith(SENTINEL_IMAGE_REPO)) ?? img.Id,
        sizeBytes: img.Size,
        createdUnix: img.Created,
        containerCount: references.get(img.Id) ?? 0,
      }));

    const totalImagesSize = images.reduce((sum, i) => sum + (i.Size ?? 0), 0);

    return {
      reachable: true,
      version: version.Version,
      apiVersion: version.ApiVersion,
      os: info.OperatingSystem,
      arch: info.Architecture,
      kernel: info.KernelVersion,
      serverTime: new Date().toISOString(),
      totalMemoryMb: info.MemTotal ? Math.round(info.MemTotal / (1024 * 1024)) : undefined,
      ncpu: info.NCPU,
      rootDir: info.DockerRootDir,
      storageDriver: info.Driver,
      loggingDriver: info.LoggingDriver,
      defaultRuntime: info.DefaultRuntime,
      containers: {
        total: containers.length,
        running: info.ContainersRunning ?? 0,
        paused: info.ContainersPaused ?? 0,
        stopped: info.ContainersStopped ?? 0,
      },
      images: { count: images.length, sizeBytes: totalImagesSize },
      sentinelContainers,
      sentinelImages,
      desktop: await detectDockerDesktop().catch(() => undefined),
    };
  } catch (err) {
    const e = err as Error & { reason?: DockerUnreachableReason; desktop?: DockerDesktopStatus; cause?: Error };
    if (c && client === c) resetDockerClient();
    return {
      ...empty,
      error: e.cause?.message ?? e.message,
      reason: e.reason,
      desktop: e.desktop ?? (await detectDockerDesktop().catch(() => undefined)),
    };
  }
}

/** Stop containers explicitly owned by the caller. */
export async function stopAllSentinelContainers(allowed: ReadonlySet<string>): Promise<{ stopped: number; failed: number }> {
  let stopped = 0;
  let failed = 0;
  try {
    const c = await getClient();
    const containers = await withDockerTimeout(() => c.listContainers({ all: false }), 8_000, 'list running containers');
    const targets = containers.filter((co) =>
      (co.Names ?? []).map((n) => n.replace(/^\//, '')).some((n) => n.startsWith(SENTINEL_CONTAINER_PREFIX) && allowed.has(n)),
    );
    for (const co of targets) {
      try {
        // Docker waits 5 s for the node to end, then kills it: 30 s covers a slow engine, not a hung one.
        await withDockerTimeout(() => c.getContainer(co.Id).stop({ t: 5 }), 30_000, 'stop container');
        stopped += 1;
      } catch (err) {
        log.warn('stopAllSentinelContainers: stop failed', {
          id: co.Id.slice(0, 12),
          err: (err as Error).message,
        });
        failed += 1;
      }
    }
  } catch (err) {
    log.warn('stopAllSentinelContainers: not reachable', { err: (err as Error).message });
    throw err;
  }
  return { stopped, failed };
}

/** Prune dangling (untagged) images of the whole engine. Tagged images, the node images among them, stay. */
export async function pruneDangling(): Promise<{ removed: number; reclaimedBytes: number }> {
  const c = await getClient();
  const res = (await withDockerTimeout(() => c.pruneImages({ filters: { dangling: { true: true } } }), 120_000, 'remove unused images')) as {
    ImagesDeleted?: unknown[] | null;
    SpaceReclaimed?: number;
  };
  return {
    removed: Array.isArray(res.ImagesDeleted) ? res.ImagesDeleted.length : 0,
    reclaimedBytes: res.SpaceReclaimed ?? 0,
  };
}

/** Docker Desktop's own sockets: another engine (Colima, Podman, Rancher) must not count as Docker Desktop. */
function desktopSockets(): string[] {
  return process.platform === 'win32'
    ? ['//./pipe/dockerDesktopLinuxEngine', '//./pipe/dockerDesktopWindowsEngine']
    : [`${os.homedir()}/.docker/run/docker.sock`, `${os.homedir()}/.docker/desktop/docker.sock`];
}

/** Gone = nobody listens any more. An error or a silent answer means that something still does. */
async function desktopEngineGone(): Promise<boolean> {
  for (const socketPath of desktopSockets()) {
    try {
      await withDockerTimeout(() => new Docker({ socketPath }).ping(), 5_000, 'ping');
      return false;
    } catch (err) {
      if (!['ENOENT', 'ECONNREFUSED'].includes((err as NodeJS.ErrnoException).code ?? '')) return false;
    }
  }
  return true;
}

/** Exit code of a program, or null when it could not run or took too long. */
function exitCodeOf(cmd: string, args: string[], timeoutMs: number): Promise<number | null> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: 'ignore', shell: false, windowsHide: true, timeout: timeoutMs });
    child.once('exit', (code) => resolve(code));
    child.once('error', (err) => {
      log.debug('could not run', { cmd, err: err.message });
      resolve(null);
    });
  });
}

/**
 * Quit Docker Desktop on Windows / macOS, and answer `quit: true` only when its engine is gone.
 *
 * macOS: AppleScript `quit app "Docker"`.
 * Windows: Docker's own `docker desktop stop`. Closing the window (taskkill without /F) only
 * hides it in the tray and the engine keeps running (seen on Docker Desktop 4.102.0); it is
 * kept for versions without that command. Never /F here: that skips Docker's own shutdown
 * and can leave the engine stuck on its next start.
 * Linux: Docker Engine is a system service, not ours to manage.
 */
export async function quitDockerDesktop(): Promise<{
  quit: boolean;
  error?: string;
}> {
  if (process.platform === 'linux') {
    return { quit: false, error: 'Docker Engine is a system service on Linux. Use systemctl from a terminal.' };
  }
  const desktop = await detectDockerDesktop();
  if (!desktop.installed) return { quit: false, error: 'Docker Desktop is not installed' };
  try {
    let code: number | null;
    if (process.platform === 'darwin') {
      code = await exitCodeOf('osascript', ['-e', 'quit app "Docker"'], 60_000);
    } else {
      const cli = path.join(path.dirname(desktop.launchPath ?? ''), 'resources', 'bin', 'docker.exe');
      code = await exitCodeOf(cli, ['desktop', 'stop'], 90_000);
      if (code !== 0) {
        log.warn('docker desktop stop failed, closing its window instead', { code });
        code = await exitCodeOf('taskkill', ['/IM', 'Docker Desktop.exe'], 15_000);
      }
    }
    resetDockerClient();
    log.info('docker desktop quit requested', { code });
    const deadline = Date.now() + 45_000;
    while (!(await desktopEngineGone())) {
      if (Date.now() > deadline) return { quit: false, error: 'Docker Desktop is still running. Quit it from its own menu, or use force quit.' };
      await new Promise((r) => setTimeout(r, 1_000));
    }
    return { quit: true };
  } catch (err) {
    return { quit: false, error: (err as Error).message };
  }
}

/**
 * Last-resort recovery for a wedged Docker Desktop (Windows only).
 *
 * Use when the graceful `quitDockerDesktop()` did nothing — typical
 * symptom is the UI stuck on "Starting the Docker Engine…" with no
 * progress, often triggered by a prior force-kill that left WSL2 in
 * a dirty state.
 *
 * Sequence:
 *   1. Force-kill Docker UI + backend processes (best-effort, /F).
 *   2. `wsl --shutdown` — terminates the docker-desktop and
 *      docker-desktop-data distros so the next start gets a clean VM.
 *      This is the step the graceful path was supposed to run via
 *      Docker Desktop's shutdown handler; if that handler hung, we
 *      run it ourselves.
 *   3. Reset the cached dockerode client.
 *
 * Returns a stepwise log so the UI can show the user exactly what
 * recovered and what didn't.
 */
export async function forceQuitDockerDesktop(): Promise<{
  quit: boolean;
  steps: { name: string; ok: boolean; detail?: string }[];
  error?: string;
}> {
  const steps: { name: string; ok: boolean; detail?: string }[] = [];

  if (process.platform === 'linux') {
    return {
      quit: false,
      steps,
      error: 'Force-quit is Windows/macOS only. On Linux use `sudo systemctl restart docker`.',
    };
  }
  if (!(await detectDockerDesktop()).installed) return { quit: false, steps, error: 'Docker Desktop is not installed' };

  const runProcess = (
    cmd: string,
    args: string[],
    timeoutMs = 10_000,
  ): Promise<{ code: number | null; stderr: string }> =>
    new Promise((resolve) => {
      let stderr = '';
      const child = spawn(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'], shell: false });
      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch (err) {
          log.debug('kill after timeout failed', { cmd, err: (err as Error).message });
        }
        resolve({ code: null, stderr: 'timeout' });
      }, timeoutMs);
      child.stderr?.on('data', (b: Buffer) => {
        stderr += b.toString('utf8');
      });
      child.once('exit', (code) => {
        clearTimeout(timer);
        resolve({ code, stderr });
      });
      child.once('error', (err) => {
        clearTimeout(timer);
        resolve({ code: null, stderr: err.message });
      });
    });

  if (process.platform === 'darwin') {
    // macOS: SIGKILL the whole Docker.app tree. AppleScript graceful
    // quit was already tried by the caller; if we're here, it didn't
    // work. `pkill -9 -f Docker` covers the UI helper and the linuxkit
    // hyperkit/vmnet processes.
    const killUI = await runProcess('pkill', ['-9', '-f', 'Docker.app']);
    steps.push({
      name: 'Kill Docker.app',
      ok: killUI.code === 0 || killUI.code === 1, // 1 = no matching processes, also fine
      detail: killUI.stderr || undefined,
    });
    const killVm = await runProcess('pkill', ['-9', '-f', 'com.docker']);
    steps.push({
      name: 'Kill com.docker.* helpers',
      ok: killVm.code === 0 || killVm.code === 1,
      detail: killVm.stderr || undefined,
    });
    resetDockerClient();
    return { quit: true, steps };
  }

  // Windows path.
  // 1. Force-kill UI + backend by image name. Exact names only — never
  //    touch `node.exe` (Claude Code / Electron run on it).
  //    Judged by what still runs afterwards: taskkill also fails when a child ended by itself,
  //    and its text is in the language of Windows.
  const stillRuns = (image: string): Promise<boolean> =>
    new Promise((resolve, reject) => {
      execFile('tasklist', ['/FI', `IMAGENAME eq ${image}`, '/FO', 'CSV', '/NH'], { timeout: 15_000, windowsHide: true }, (err, stdout) => {
        if (err) reject(err);
        else resolve(stdout.toLowerCase().includes(`"${image.toLowerCase()}"`));
      });
    });
  for (const image of ['Docker Desktop.exe', 'com.docker.backend.exe']) {
    const r = await runProcess('taskkill', ['/F', '/T', '/IM', image]);
    let gone = false;
    let detail = r.stderr.trim() || `exit ${r.code}`;
    try {
      for (let i = 0; i < 10 && !gone; i++) {
        gone = !(await stillRuns(image));
        if (!gone) await new Promise((done) => setTimeout(done, 500));
      }
    } catch (err) {
      detail = (err as Error).message;
    }
    steps.push({ name: `Force-kill ${image}`, ok: gone, detail: gone ? undefined : detail });
  }

  // 2. Shut down WSL distros. This is the step that actually unwedges
  //    Docker Desktop on next start — without it, docker-desktop-data
  //    stays mounted with a dirty vhdx and the engine handshake hangs.
  //    `wsl --shutdown` is global; we don't single out distros so we
  //    don't accidentally miss a renamed one.
  const wsl = await runProcess('wsl.exe', ['--shutdown'], 30_000);
  steps.push({
    name: 'wsl --shutdown',
    ok: wsl.code === 0,
    detail: wsl.code === 0 ? undefined : wsl.stderr.trim() || `exit ${wsl.code}`,
  });

  // com.docker.service stays as it is: Docker Desktop does not start it again by itself but waits
  // in a window ("Privileged helper service is not running"), and starting it needs an administrator.

  resetDockerClient();
  log.info('docker desktop force-quit completed', { steps });
  const allOk = steps.every((s) => s.ok);
  return { quit: allOk, steps, error: allOk ? undefined : 'One or more recovery steps failed.' };
}

/**
 * Docker's log stream multiplexes stdout + stderr with an 8-byte header
 * per frame. Strip headers and decode, then strip ANSI control sequences
 * the dvpnx logger emits (colours, bold) so the renderer's <pre> doesn't
 * print raw `[90m`/`[0m` literals.
 */
export function stripDockerFrames(buf: Buffer): string {
  let out = '';
  let p = 0;
  while (p < buf.length) {
    // frame = [stream(1), _, _, _, sizeBE(4), payload]
    // Output comes in pieces cut anywhere: reading a size past the end threw inside a stream event, which ends the app.
    const size = p + 8 <= buf.length ? buf.readUInt32BE(p + 4) : Infinity;
    if (p + 8 + size > buf.length || size > 10 * 1024 * 1024) {
      // Not a framed payload — return raw. After whole frames it is the start of the next one: its text so far.
      if (p === 0) return stripAnsi(buf.toString('utf8'));
      out += buf.subarray(p + 8).toString('utf8');
      break;
    }
    out += buf.slice(p + 8, p + 8 + size).toString('utf8');
    p += 8 + size;
  }
  return stripAnsi(out);
}

// Matches ECMA-48 CSI sequences (ESC [ ... final-byte) AND bare 7-bit CSI
// (`\x9b ... final-byte`). Covers SGR (colours), cursor moves, and the rest
// of the terminal-control alphabet — anything we don't want surfacing in the
// deploy log <pre>.
const ANSI_RE = /\x1B\[[0-?]*[ -/]*[@-~]|\x9B[0-?]*[ -/]*[@-~]/g;
function stripAnsi(s: string): string {
  return s.replace(ANSI_RE, '');
}

import type { ServerReach } from '../../shared/network';
import { serverReach } from './server-reach';
import { app } from 'electron';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import dgram from 'node:dgram';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { Client } from 'ssh2';
import { PREBUILT_IMAGE_RELEASE_URL, PREBUILT_IMAGE_SOURCE, PREBUILT_IMAGE_TAG, remoteLoadScript } from './prebuilt-image';

/** Download + load of the prebuilt image on a server (slow links included). */
const PREBUILT_REMOTE_TIMEOUT_MS = 30 * 60_000;
import {
  buildRecipe,
  imageBuildArgs,
  LEGACY_IMAGE_TAG,
  NODE_HOME,
  NODE_ENV,
  NODE_SYSCTLS,
  nodeProcConfig,
  nodeEntrypoint,
  NODE_LOG_OPTS,
  containerLogs,
  containerName,
  ensureImage,
  execInside,
  getClient,
  hasImage,
  removeImage,
  isRunning,
  nodeCommand,
  plainStartError,
  removeContainer,
  restartContainer,
  runNode,
  runOnce,
  stopContainer,
  withDockerTimeout,
  type RunOnceExtra,
} from './docker';
import { getSettings } from './settings';
import { cliLayoutOf } from './cli-probe';
import { connectClient, noSudoError, runRemote, shellQuote, uploadBuffer, uploadFile } from './ssh';
import { assertContainerName, dockerApiError, dockerApiRequest, parseDockerApiAnswer, type DockerApiAnswer } from './docker-remote-api';
import { log } from './logger';
import { KERNEL_PROBE, LINK_FOUND, UPLOAD_CUT, linkFoundError, notLinuxError, readScript, refuseLocalLinks, removeScript, writeScript } from './node-home-files';
import { renameOver } from './atomic-file';
export { renameOver };
import { removePath, sudoRead, sudoWrite, withRootFallback } from './local-privileged';
import { BUILD_IDLE_LIMIT_MS, IMAGE_BUILD_NETWORK, buildFailureSummary, buildStalledError, buildxMissingError, idleWatchdog } from './validate';
import type { DeployedNode, SSHCredentials } from '../../shared/types';

/**
 * One interface over "a place a node runs": this machine's Docker, or a VPS
 * reached over SSH running Docker. Deploy and management code is written
 * once against it, so local and remote nodes behave identically.
 *
 * The node home lives on the host and is mounted at NODE_HOME in every
 * container (daemon, one-shot `dvpnd init` / `dvpnctl` runs, test client).
 */

export interface ExecResult {
  exitCode: number;
  output: string;
}

export interface OnceOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  onLog?: (line: string) => void;
  extra?: RunOnceExtra;
}

export interface NodeRuntime {
  readonly kind: 'local' | 'remote';
  /** Host (SSH) or 'This device'. */
  readonly label: string;
  /** Node home path on the host. */
  readonly homeOnHost: string;
  /**
   * Image this node runs: set from the node record (or resolveImageTag() during a
   * deploy) so one-shots and restarts use the image the node was deployed with.
   */
  imageTag: string;
  prepare(): Promise<void>;
  imageReady(): Promise<boolean>;
  buildImage(onLog: (line: string) => void, signal?: AbortSignal): Promise<void>;
  /** Remove an image no container uses any more (never forced); false when Docker keeps it. */
  removeImage?(tag: string): Promise<boolean>;
  /** Write a file under the node home (relative path), mode 0600 by default. */
  writeFile(rel: string, content: string, mode?: number): Promise<void>;
  /** Several files that belong together (mode 0600): a cut connection leaves all of the old ones or all of the new ones. */
  writeFiles(files: Record<string, string>): Promise<void>;
  readFile(rel: string): Promise<string>;
  removeFile(rel: string): Promise<void>;
  removeHome(): Promise<void>;
  /**
   * Node-id directories this host holds under the node-home base, whichever node
   * they belong to. Removal used to abandon a home whose cleanup could not run,
   * and nothing afterwards could find it; this is how the app enumerates its own
   * leftovers. Returns UUID directory names only.
   */
  listHomes(): Promise<string[]>;
  /** Delete one node-id directory under the node-home base (not this node's own). */
  removeHomeById(nodeId: string): Promise<void>;
  /** One-shot container with the node home mounted. */
  runOnce(entrypoint: string[], cmd: string[], opts?: OnceOptions): Promise<ExecResult>;
  /** Run inside the node's running container. */
  exec(cmd: string[], timeoutMs?: number): Promise<ExecResult>;
  startContainer(ports: number[]): Promise<string>;
  stopContainer(): Promise<void>;
  restartContainer(): Promise<void>;
  removeContainer(): Promise<void>;
  isRunning(requireEvidence?: boolean): Promise<boolean>;
  /**
   * After isRunning(true) answered true: the container is paused (docker pause) or between two starts of a restart
   * loop. Docker reports both as running (State.Running), yet the node serves nobody (P3, sweep-P P3-1).
   */
  heldAfterCheck?(): 'paused' | 'restarting' | undefined;
  /** Epoch ms of the container's current start (Docker's State.StartedAt); undefined when it is not running or cannot be read. */
  startedAtMs(): Promise<number | undefined>;
  /** Bridge IP of the node container (for same-host test clients). */
  containerIp(): Promise<string | undefined>;
  /** Image the node container was created from (NM032: adopting a node found on its host). */
  containerImage(): Promise<string | undefined>;
  logs(tail: number): Promise<string[]>;
  /** Ports from `ports` already in use on the host. */
  busyPorts(ports: number[]): Promise<number[]>;
  /**
   * Open the node's ports (tcp+udp) in the host firewall when the host runs one
   * the app knows (ufw). Returns a one-line description; `opened` says whether a
   * rule was added (so removal can take it away again).
   */
  openPorts(ports: number[]): Promise<{ opened: boolean; detail: string }>;
  closePorts(ports: number[]): Promise<void>;
  close(): Promise<void>;
}

const NODE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function assertNodeId(id: string): void {
  if (!NODE_ID_RE.test(id)) throw new Error(`refusing to operate on non-UUID node id "${id}"`);
}

function assertRel(rel: string): void {
  if (rel.startsWith('/') || rel.includes('..') || !/^[A-Za-z0-9_./-]+$/.test(rel)) {
    throw new Error(`refusing unsafe node-home path "${rel}"`);
  }
}

/** The folder under every login's home that holds the node folders. */
const HOME_BASE_NAME = '.dvpnd-nodes';

/**
 * Why a saved node folder cannot be used, or undefined: it must be absolute, plain, inside a `.dvpnd-nodes` folder and
 * named after the node. A record is only data; a damaged or edited one must not point `rm -rf` anywhere else.
 */
export function storedHomeProblem(home: string, nodeId: string): string | undefined {
  if (!/^\/[A-Za-z0-9_./-]+$/.test(home) || home.includes('..') || home.includes('//') || home.endsWith('/')) return 'it is not a plain absolute path';
  if (path.posix.basename(home) !== nodeId) return 'it is not named after the node';
  if (path.posix.basename(path.posix.dirname(home)) !== HOME_BASE_NAME) return `it is not inside a ${HOME_BASE_NAME} folder`;
  return undefined;
}

export function localNodeDir(nodeId: string): string {
  return path.join(app.getPath('userData'), 'nodes', nodeId);
}

// ─── Local (Docker Desktop / local engine) ───


class LocalRuntime implements NodeRuntime {
  readonly kind = 'local' as const;
  readonly label = 'This device';
  readonly homeOnHost: string;
  private containerId: string | undefined;
  imageTag: string;

  constructor(private readonly nodeId: string, containerId?: string, imageTag = LEGACY_IMAGE_TAG) {
    assertNodeId(nodeId);
    this.imageTag = imageTag;
    this.homeOnHost = localNodeDir(nodeId);
    this.containerId = containerId;
  }

  private get ref(): string {
    return this.containerId ?? containerName(this.nodeId);
  }

  async prepare(): Promise<void> {
    await fs.mkdir(this.homeOnHost, { recursive: true });
  }

  imageReady(): Promise<boolean> {
    return hasImage(this.imageTag);
  }

  buildImage(onLog: (line: string) => void, signal?: AbortSignal): Promise<void> {
    return ensureImage(this.imageTag, onLog, signal);
  }

  removeImage(tag: string): Promise<boolean> {
    return removeImage(tag);
  }

  // File access falls back to sudo when the node container (root) owns the files: rootful
  // Docker on a Linux host with the app running as a normal user (local-privileged.ts).
  writeFile(rel: string, content: string, mode = 0o600): Promise<void> {
    return this.writeAll({ [rel]: content }, mode);
  }

  writeFiles(files: Record<string, string>): Promise<void> {
    return this.writeAll(files, 0o600);
  }

  /** All new files are written beside the old ones first, then renamed into place: an app killed here leaves the old set. */
  private async writeAll(files: Record<string, string>, mode: number): Promise<void> {
    const entries = Object.entries(files).map(([rel, content]) => {
      assertRel(rel);
      const p = path.join(this.homeOnHost, rel);
      return { rel, content, p, next: `${p}.snm-new` };
    });
    for (const e of entries) await refuseLocalLinks(this.homeOnHost, e.rel);
    const placed = await withRootFallback(
      `write ${entries.map((e) => e.rel).join(', ')}`,
      async () => {
        for (const e of entries) {
          await fs.mkdir(path.dirname(e.p), { recursive: true });
          await fs.rm(e.next, { force: true });
          await fs.writeFile(e.next, e.content, { mode });
        }
        for (const e of entries) await renameOver(e.next, e.p);
        return true;
      },
      async () => false,
    );
    if (!placed) for (const e of entries) await sudoWrite(e.p, e.content, mode);
  }

  async readFile(rel: string): Promise<string> {
    assertRel(rel);
    const p = path.join(this.homeOnHost, rel);
    await refuseLocalLinks(this.homeOnHost, rel);
    return withRootFallback(`read ${rel}`, () => fs.readFile(p, 'utf8'), () => sudoRead(p));
  }

  async removeFile(rel: string): Promise<void> {
    assertRel(rel);
    await refuseLocalLinks(this.homeOnHost, rel);
    await removePath(path.join(this.homeOnHost, rel), false);
  }

  async removeHome(): Promise<void> {
    await removePath(this.homeOnHost, true);
  }

  async listHomes(): Promise<string[]> {
    const base = path.dirname(this.homeOnHost);
    const entries = await fs.readdir(base, { withFileTypes: true }).catch((err: unknown) => {
      log.debug('listHomes: node home base unreadable', { base, err: (err as Error).message });
      return [] as import('node:fs').Dirent[];
    });
    return entries.filter((e) => e.isDirectory() && NODE_ID_RE.test(e.name)).map((e) => e.name);
  }

  async removeHomeById(nodeId: string): Promise<void> {
    assertNodeId(nodeId);
    await removePath(path.join(path.dirname(this.homeOnHost), nodeId), true);
  }

  runOnce(entrypoint: string[], cmd: string[], opts: OnceOptions = {}): Promise<ExecResult> {
    return runOnce({
      hostDataDir: this.homeOnHost,
      imageTag: this.imageTag,
      entrypoint,
      cmd,
      timeoutMs: opts.timeoutMs,
      signal: opts.signal,
      onLog: opts.onLog,
      extra: opts.extra,
    });
  }

  exec(cmd: string[], timeoutMs = 60_000): Promise<ExecResult> {
    return withDockerTimeout(() => execInside(this.ref, cmd), timeoutMs, `exec ${cmd.slice(0, 3).join(' ')}`);
  }

  async startContainer(ports: number[]): Promise<string> {
    const cmd = nodeCommand(await cliLayoutOf(this));
    this.containerId = await runNode({ nodeId: this.nodeId, hostDataDir: this.homeOnHost, ports, imageTag: this.imageTag, cmd });
    return this.containerId;
  }

  stopContainer(): Promise<void> {
    return withDockerTimeout(() => stopContainer(this.ref), 45_000, 'stopContainer');
  }

  restartContainer(): Promise<void> {
    return withDockerTimeout(() => restartContainer(this.ref), 60_000, 'restartContainer');
  }

  removeContainer(): Promise<void> {
    return withDockerTimeout(() => removeContainer(this.ref), 45_000, 'removeContainer');
  }

  /**
   * The container state read by isRunning(true), kept for this runtime only (one status check): startedAtMs uses it
   * instead of a second inspect of the same container (Mac eff5: 2 inspects a node a round, 100 in 25 min with 2 nodes).
   */
  private lastState: { Running?: boolean; StartedAt?: string } | undefined;
  private held: 'paused' | 'restarting' | undefined;

  heldAfterCheck(): 'paused' | 'restarting' | undefined {
    return this.held;
  }

  async isRunning(requireEvidence = false): Promise<boolean> {
    if (!requireEvidence) return withDockerTimeout(() => isRunning(this.ref, requireEvidence), 10_000, 'isRunning');
    const c = await getClient();
    let info: { State?: { Running?: boolean; StartedAt?: string; Paused?: boolean; Restarting?: boolean } };
    try {
      info = await withDockerTimeout(() => c.getContainer(this.ref).inspect(), 10_000, 'inspect');
    } catch (err) {
      if ((err as { statusCode?: number }).statusCode === 404 || /\bno such container\b/i.test((err as Error).message)) return false;
      throw err;
    }
    if (typeof info.State?.Running !== 'boolean') throw new Error('Docker did not report the container state.');
    this.lastState = info.State;
    this.held = !info.State.Running ? undefined : info.State.Paused ? 'paused' : info.State.Restarting ? 'restarting' : undefined;
    return info.State.Running;
  }

  async startedAtMs(): Promise<number | undefined> {
    let state = this.lastState;
    this.lastState = undefined;
    if (!state) {
      const c = await getClient();
      state = (await withDockerTimeout(() => c.getContainer(this.ref).inspect(), 10_000, 'inspect')).State;
    }
    const info = { State: state };
    const ms = info.State?.Running ? Date.parse(info.State.StartedAt ?? '') : NaN;
    return Number.isFinite(ms) && ms > 0 ? ms : undefined;
  }

  logs(tail: number): Promise<string[]> {
    return withDockerTimeout(() => containerLogs(this.ref, tail), 10_000, 'containerLogs');
  }

  async containerIp(): Promise<string | undefined> {
    const c = await getClient();
    const info = await withDockerTimeout(() => c.getContainer(this.ref).inspect(), 10_000, 'inspect');
    const nets = Object.values(info.NetworkSettings?.Networks ?? {});
    return nets.map((n) => n.IPAddress).find(Boolean);
  }

  async containerImage(): Promise<string | undefined> {
    const c = await getClient();
    try {
      const info = await withDockerTimeout(() => c.getContainer(this.ref).inspect(), 10_000, 'inspect');
      return info.Config?.Image || undefined;
    } catch (err) {
      log.debug('containerImage: no container', { ref: this.ref, err: (err as Error).message });
      return undefined;
    }
  }

  async busyPorts(ports: number[]): Promise<number[]> {
    const busy: number[] = [];
    for (const p of ports) {
      if (!(await tcpFree(p)) || !(await udpFree(p))) busy.push(p);
    }
    return busy;
  }

  async openPorts(): Promise<{ opened: boolean; detail: string }> {
    // Docker Desktop publishes to the host; the OS firewall / router are the user's.
    return { opened: false, detail: 'local host: forward the ports in your router / OS firewall if clients should reach this node from the internet' };
  }

  async closePorts(): Promise<void> {
    // Nothing to undo locally.
  }

  async close(): Promise<void> {
    // Nothing held open locally.
  }
}

function tcpFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.listen({ port, host: '0.0.0.0', exclusive: true }, () => srv.close(() => resolve(true)));
  });
}

function udpFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = dgram.createSocket('udp4');
    sock.once('error', () => {
      sock.close();
      resolve(false);
    });
    sock.bind(port, '0.0.0.0', () => sock.close(() => resolve(true)));
  });
}

// ─── Remote (SSH + docker CLI) ───

/** The shell of a server without Docker (reinstalled, say): no node container can run there. */
const NO_DOCKER = /docker: (command )?not found/i;
// Docker 29 words it "failed to connect to the docker API at unix://…; check if … the daemon is running" (servers run
// 50931504815, openSUSE Leap), which the older pattern missed: the deploy printed it raw.
const DOCKER_STOPPED = /Cannot connect to the Docker daemon|Is the docker daemon running\?|failed to connect to the docker API|if the daemon is running/i;
// What apt or dnf print when the server's package sources cannot give what Docker's installer asks for: a release
// get.docker.com no longer serves (Ubuntu 20.04: "Unable to locate package docker-model-plugin"), or an ended release
// whose mirrors answer 404 (Debian 11). Servers run 50931504815.
const PACKAGES_UNAVAILABLE = /Unable to locate package|Failed to fetch .* 404|Unable to fetch some archives|No match for argument|Nothing provides|has no installation candidate/i;
// Docker's installer does not handle this operating system at all: get.docker.com refuses it (Arch), or the server has
// neither curl nor apt-get to fetch the installer with (Alpine). Servers half B, run 50933727128.
const OS_UNSUPPORTED = /Unsupported distribution|is not supported|apt-get: (command )?not found/i;
// curl's own words for a host it cannot reach: (6) name not resolved, (7) no connection, (28) timed out, (35) TLS failed.
const DOWNLOAD_UNREACHABLE = /curl: \((6|7|28|35)\)/;
// P1 (memory/TEST-LIST.md section 6): more server failures known by their words, said plainly for every command.
const HUB_RATE_LIMIT = /toomanyrequests|pull rate limit/i;
const READ_ONLY_FS = /read-only file system|EROFS/i;
const NAME_UNRESOLVED = /Temporary failure in name resolution|Could not resolve host|no such host/i;
const SELINUX_DENIED = /avc:\s+denied/i;

class RemoteRuntime implements NodeRuntime {
  readonly kind = 'remote' as const;
  readonly label: string;
  homeOnHost = '';
  private sudo = '';
  private homeBase = '';
  imageTag: string;
  private readonly abort = () => {
    // A check cut off (a server that stopped answering): its connection is never handed to the next read.
    if (this.kept) dropKept(this.kept);
    this.client.destroy();
  };

  constructor(
    private readonly nodeId: string,
    private readonly client: Client,
    host: string,
    imageTag = LEGACY_IMAGE_TAG,
    private readonly signal?: AbortSignal,
    /** The node's folder saved at deploy (another login's home, maybe); undefined for older records. */
    private readonly storedHome?: string,
    /** A kept connection (status reads): close() hands it back instead of ending it. */
    private readonly kept?: KeptConnection,
  ) {
    assertNodeId(nodeId);
    this.label = host;
    this.imageTag = imageTag;
    this.signal?.addEventListener('abort', this.abort, { once: true });
  }

  /** Resolve uid/sudo and the absolute node home. Called once by openRuntime. */
  async init(): Promise<void> {
    let login = this.kept?.login;
    if (!login) {
      const id = await this.sh('id -u', 15_000);
      const isRoot = id.output.trim() === '0';
      if (!isRoot) {
        const probe = await this.sh('sudo -n true 2>&1', 15_000);
        if (probe.exitCode !== 0) {
          throw noSudoError();
        }
      }
      const found = (await this.sh('printf %s "$HOME"', 15_000)).output.trim();
      if (!/^\/[A-Za-z0-9_./-]+$/.test(found) || found.includes('..')) throw new Error(`unsafe remote $HOME "${found}"`);
      login = { sudo: isRoot ? '' : 'sudo -n ', home: found };
      if (this.kept) this.kept.login = login;
    }
    this.sudo = login.sudo;
    const home = login.home;
    this.homeBase = `${home}/${HOME_BASE_NAME}`;
    this.homeOnHost = `${this.homeBase}/${this.nodeId}`;
    if (this.storedHome && this.storedHome !== this.homeOnHost) {
      // Deployed under another login: its folder is used through root (sudo -n), never the empty one of this login.
      const problem = storedHomeProblem(this.storedHome, this.nodeId);
      if (problem) throw new Error(`The saved folder of this node on ${this.label} (${this.storedHome}) cannot be used: ${problem}.`);
      this.homeOnHost = this.storedHome;
      this.homeBase = path.posix.dirname(this.storedHome);
    }
  }

  private async sh(
    command: string,
    timeoutMs = 120_000,
    opts: { signal?: AbortSignal; stdin?: string; keepStdinOpen?: boolean; onLog?: (l: string) => void } = {},
  ): Promise<ExecResult & { stdout: string; stderr: string }> {
    const r = await runRemote(this.client, command, opts.onLog, { timeoutMs, signal: opts.signal ?? this.signal, stdin: opts.stdin, keepStdinOpen: opts.keepStdinOpen });
    if (r.code === 124) {
      // The command itself is for the log: on screen it read `printf %s "$HOME"` (round 3, R1).
      log.warn('server command timed out', { host: this.label, timeoutMs, command: command.slice(0, 200) });
      throw new Error(`${this.label} did not finish a command within ${Math.round(timeoutMs / 1000)} s: the server or its Docker is stuck, or the connection is too slow. Try again.`);
    }
    if (r.code === -1) throw new Error('remote command cancelled');
    if (r.lost) {
      if (this.kept) dropKept(this.kept);
      throw new Error(`The connection to ${this.label} was lost while a command was running.`);
    }
    // Every command on a full disk fails in its own words; the user needs only this (round 3, R3).
    // apt says it its own way (servers lane 23, P1: "E: You don't have enough free space in /var/cache/apt/archives/.").
    if (r.code !== 0 && /No space left on device|ENOSPC|have enough free space/i.test(`${r.stdout}${r.stderr}`)) {
      log.warn('server disk full', { host: this.label, command: command.slice(0, 200), output: `${r.stdout}${r.stderr}`.slice(-300) });
      throw new Error(`${this.label} is out of disk space. Free some space on the server (old Docker images, logs) and try again.`);
    }
    // Docker installed but stopped: every docker command says so in Docker's words, which name a socket and not what
    // to do (phase 4b-B, B1). Said once here, for Stop, Restart, Remove, status and deploy alike.
    if (r.code !== 0 && DOCKER_STOPPED.test(`${r.stdout}${r.stderr}`)) {
      log.warn('server docker stopped', { host: this.label, command: command.slice(0, 200) });
      throw new Error(`Docker is not running on ${this.label}. Start it on the server (sudo systemctl start docker) and try again.`);
    }
    const said = `${r.stdout}${r.stderr}`;
    const known = r.code === 0 ? null
      : HUB_RATE_LIMIT.test(said) ? `${this.label} was refused by Docker Hub: too many image downloads from its address. Wait an hour, or sign the server in to Docker Hub (docker login), then try again.`
        : READ_ONLY_FS.test(said) ? `The disk on ${this.label} is read-only, so nothing can be written there. Fix the server's disk (it may need a check and a reboot), then try again.`
          : NAME_UNRESOLVED.test(said) ? `${this.label} cannot look up internet addresses (DNS). Fix the server's DNS settings, then try again.`
            : SELINUX_DENIED.test(said) ? `SELinux on ${this.label} blocked a step of the node. Allow containers there (or set SELinux to permissive), then try again.`
              : null;
    if (known) {
      log.warn('server step failed', { host: this.label, command: command.slice(0, 200), output: said.slice(-300) });
      throw new Error(known);
    }
    return { exitCode: r.code, output: `${r.stdout}${r.stderr}`, stdout: r.stdout, stderr: r.stderr };
  }

  /** A script as root, on stdin: not in argv, which sudo writes to auth.log. A link in the node's folder stops everything. */
  private async asRoot(script: string): Promise<ExecResult & { stdout: string; stderr: string }> {
    const r = await this.sh(`${this.sudo}sh -s`, 30_000, { stdin: script });
    if (r.exitCode === LINK_FOUND) {
      log.warn('a link in the node folder was not followed', { host: this.label, node: this.nodeId, output: r.stderr.trim().slice(-200) });
      throw linkFoundError(this.label);
    }
    return r;
  }

  /**
   * A server step that failed for a reason the app does not know by its words: said plainly, the server's own output
   * kept in the log for support (P1: the raw text reached the deploy screen and the activity list).
   */
  private failed(step: string, r: ExecResult): Error {
    log.warn('server step failed', { host: this.label, step, exitCode: r.exitCode, output: r.output.trim().slice(-600) });
    return new Error(`${step} on ${this.label} failed. The server's own words are in the app's log. Check the server's disk, network and Docker, then try again.`);
  }

  /** A clean-up step that failed must say so: "removed" may not hide a node key that is still on the server. */
  private async remove(what: string, command: string, timeoutMs: number): Promise<void> {
    const r = await this.sh(command, timeoutMs);
    if (r.exitCode !== 0) throw this.failed(`Removing ${what}`, r);
  }

  private docker(args: string[]): string {
    return this.sudo + shellQuote(['docker', ...args]);
  }

  async prepare(): Promise<void> {
    const r = await this.sh(`${this.sudo}mkdir -p ${shellQuote([this.homeOnHost])}`, 15_000);
    if (r.exitCode !== 0) throw this.failed(`Creating the node's folder ${this.homeOnHost}`, r);
  }

  /** Install Docker if missing (get.docker.com), as the Cosmos app did. */
  async ensureDocker(onLog: (l: string) => void): Promise<void> {
    const probe = await this.sh(`${KERNEL_PROBE}; docker --version 2>/dev/null || true`, 15_000);
    const notLinux = notLinuxError(this.label, probe.output);
    if (notLinux) throw notLinux;
    if (/Docker version/i.test(probe.output)) return;
    onLog('[remote] Docker not found — installing from get.docker.com');
    const r = await this.sh(
      // A minimal Ubuntu or Debian comes without curl.
      `{ command -v curl >/dev/null || { ${this.sudo}apt-get update -qq && ${this.sudo}env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq curl ca-certificates; }; } && ` +
        // A folder of its own, only for this login: a fixed name in /tmp could be made first by another user of the
        // server, who could then change what root runs here (audit 2026-12-19).
        `d=$(mktemp -d) && { curl -fsSL https://get.docker.com -o "$d/get-docker.sh" && ${this.sudo}sh "$d/get-docker.sh"; rc=$?; rm -rf "$d"; exit $rc; }`,
      900_000,
      { onLog },
    );
    // A fresh server runs its automatic updates for the first minutes and holds the package lock (phase 4b-B, B5).
    if (r.exitCode !== 0 && /Could not get lock|Unable to acquire the dpkg|dpkg was interrupted/i.test(r.output)) {
      log.warn('server package manager busy', { host: this.label, output: r.output.trim().slice(-300) });
      throw new Error(`${this.label} is installing system updates, so Docker cannot be installed yet. Wait a few minutes and try again.`);
    }
    if (r.exitCode !== 0 && OS_UNSUPPORTED.test(r.output)) {
      log.warn('server OS not handled by the Docker installer', { host: this.label, output: r.output.trim().slice(-400) });
      throw new Error(
        `Docker's installer does not support the operating system on ${this.label}. Install Docker on the server by hand ` +
          `(docs.docker.com/engine/install), then deploy again.`,
      );
    }
    if (r.exitCode !== 0 && PACKAGES_UNAVAILABLE.test(r.output)) {
      log.warn('server package sources lack Docker', { host: this.label, output: r.output.trim().slice(-400) });
      throw new Error(
        `Docker could not be installed on ${this.label}: its package sources do not offer the packages Docker needs, ` +
          `which happens on an operating system past its support date. Install Docker on the server by hand ` +
          `(docs.docker.com/engine/install) or use a supported release, then deploy again.`,
      );
    }
    if (r.exitCode !== 0) throw this.failed('Installing Docker', r);
  }

  async imageReady(): Promise<boolean> {
    const r = await this.sh(`${this.docker(['image', 'inspect', this.imageTag])} >/dev/null 2>&1 && echo yes || echo no`, 30_000);
    return r.output.trim().endsWith('yes');
  }

  async removeImage(tag: string): Promise<boolean> {
    const r = await this.sh(`${this.docker(['image', 'rm', tag])} 2>&1`, 60_000);
    if (r.exitCode !== 0) log.info('superseded node image kept', { host: this.label, tag, output: r.output.trim().slice(-300) });
    return r.exitCode === 0;
  }

  async buildImage(onLog: (line: string) => void, signal?: AbortSignal): Promise<void> {
    await this.ensureDocker(onLog);
    if (this.imageTag === PREBUILT_IMAGE_TAG) {
      // Prebuilt image: the server downloads its CPU's image file, checks the pinned SHA-256
      // and loads it. No build context upload, no buildx.
      onLog(`[remote] downloading the node image on ${this.label} (one time) and checking its checksum`);
      const r = await this.sh('bash -s', PREBUILT_REMOTE_TIMEOUT_MS, {
        stdin: remoteLoadScript(`${this.sudo}docker`),
        signal,
        onLog: (l: string) => {
          if (l.trim()) onLog(`[remote] ${l.trim()}`);
        },
      });
      if (r.exitCode !== 0 || !r.output.includes('PREBUILT_OK')) {
        // NM-C9: a 404 means the release does not carry this image (not published yet), not a
        // network or server fault. Say that first; keep the raw output for support.
        if (/returned error: 404|404.*Not Found/i.test(r.output)) {
          throw new Error(
            `Node image ${PREBUILT_IMAGE_TAG.replace(/^.*prebuilt-/, '')} is not published yet: its download returned 404 (${PREBUILT_IMAGE_RELEASE_URL}). ` +
              `Load the image on ${this.label} by hand, or use an app version whose node image is published.`,
          );
        }
        if (DOWNLOAD_UNREACHABLE.test(r.output)) {
          log.warn('server cannot reach the image download', { host: this.label, output: r.output.trim().slice(-300) });
          throw new Error(
            `${this.label} could not download the node image from github.com: the server got no connection to it. ` +
              `Check the server's internet access or firewall, then deploy again.`,
          );
        }
        throw this.failed('Loading the node image', r);
      }
      onLog(`[remote] ${PREBUILT_IMAGE_TAG} ready on ${this.label} (${PREBUILT_IMAGE_SOURCE})`);
      return;
    }
    // Fail before the upload when BuildKit's buildx plugin is missing (stock docker.io, Q0394).
    const bx = await this.sh(this.docker(['buildx', 'version']), 30_000);
    if (bx.exitCode !== 0) throw buildxMissingError(this.label, bx.output);
    const tarball = await packBuildContext();
    onLog(`[remote] uploading build context (${(tarball.length / 1e6).toFixed(1)} MB)`);
    const made = await this.sh('mktemp -d /tmp/dvpnd-ctx-XXXXXXXX', 30_000);
    const ctx = made.stdout.trim();
    if (made.exitCode !== 0 || !/^\/tmp\/dvpnd-ctx-[A-Za-z0-9]{8}$/.test(ctx)) throw this.failed('Creating a build folder', made);
    await uploadBuffer(this.client, `${ctx}/context.tgz`, tarball);
    const recipe = await buildRecipe();
    await uploadFile(this.client, `${ctx}/dvpnd.Dockerfile`, recipe.dockerfile);
    await uploadFile(this.client, `${ctx}/dvpnd.Dockerfile.dockerignore`, recipe.dockerignore);
    const extract = await this.sh(`mkdir -p ${ctx}/src && tar -xzf ${ctx}/context.tgz -C ${ctx}/src`, 120_000);
    if (extract.exitCode !== 0) throw this.failed('Unpacking the image build files', extract);
    const buildArgs = Object.entries(await imageBuildArgs()).flatMap(([k, v]) => ['--build-arg', `${k}=${v}`]);
    let r: ExecResult;
    // A stalled download (e.g. MTU, Q0405) is cancelled after BUILD_IDLE_LIMIT_MS of silence, not at 45 min.
    const ac = new AbortController();
    const onUserAbort = () => ac.abort();
    signal?.addEventListener('abort', onUserAbort, { once: true });
    if (signal?.aborted) ac.abort();
    let stalled = false;
    let lastLine = '';
    const idle = idleWatchdog(BUILD_IDLE_LIMIT_MS, () => {
      stalled = true;
      ac.abort();
    });
    try {
      // The Dockerfile needs BuildKit (cache mounts, heredocs); older docker.io packages default it off.
      // Host network: the build uses the NIC's MTU, not the 1500 bridge (Q0405).
      r = await this.sh(
        `DOCKER_BUILDKIT=1 ${this.docker(['build', ...IMAGE_BUILD_NETWORK, '-f', `${ctx}/dvpnd.Dockerfile`, '-t', this.imageTag, '--progress=plain', ...buildArgs, `${ctx}/src`])}`,
        45 * 60_000,
        {
          onLog: (l: string) => {
            idle.poke();
            if (l.trim()) lastLine = l;
            onLog(l);
          },
          signal: ac.signal,
        },
      );
    } catch (err) {
      if (stalled) throw buildStalledError(this.label, BUILD_IDLE_LIMIT_MS, lastLine);
      throw err;
    } finally {
      idle.stop();
      signal?.removeEventListener('abort', onUserAbort);
      await this.sh(`rm -rf ${ctx}`, 30_000).catch((err: unknown) => log.warn('remote ctx cleanup failed', { err: String(err) }));
    }
    if (stalled) throw buildStalledError(this.label, BUILD_IDLE_LIMIT_MS, lastLine);
    if (r.exitCode !== 0) throw new Error(`docker build failed on ${this.label}: ${buildFailureSummary(r.output)}`);
  }

  writeFile(rel: string, content: string, mode = 0o600): Promise<void> {
    return this.writeAll({ [rel]: content }, mode);
  }

  writeFiles(files: Record<string, string>): Promise<void> {
    return this.writeAll(files, 0o600);
  }

  private async writeAll(files: Record<string, string>, mode: number): Promise<void> {
    const entries = Object.entries(files).map(([rel, content]) => {
      assertRel(rel);
      return {
        content,
        sha: createHash('sha256').update(content, 'utf8').digest('hex'),
        rel,
        tmp: `/tmp/.snm-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
      };
    });
    for (const e of entries) await uploadFile(this.client, e.tmp, e.content, 0o600);
    // One command puts everything in place, by rename: the connection can go before it or after it, not in between
    // (node-home-files.ts). Each upload is checked whole first: on a full disk the upload (this login, no reserved
    // space) came out empty without an error, and the move (root) put the empty config in place. The node never
    // started again (live, round 3, W4).
    const r = await this.asRoot(writeScript(this.homeOnHost, entries, mode));
    // An upload that was cut earlier left its file (a key, maybe) in /tmp; those are removed here too.
    await this.sh(`rm -f ${shellQuote(entries.map((e) => e.tmp))}; find /tmp -maxdepth 1 -name '.snm-*' -user "$(id -un)" -mmin +30 -delete 2>/dev/null; true`, 30_000);
    if (r.exitCode === UPLOAD_CUT) {
      log.warn('upload arrived incomplete', { host: this.label, files: Object.keys(files), disk: r.output.trim().slice(-200) });
      throw new Error(`${this.label} did not receive the whole file: its disk is probably full. Nothing was changed on the server. Free some space and try again.`);
    }
    if (r.exitCode !== 0) throw this.failed(`Writing the node's ${Object.keys(files).join(', ')}`, r);
  }

  async readFile(rel: string): Promise<string> {
    assertRel(rel);
    const r = await this.asRoot(readScript(this.homeOnHost, rel));
    // A file or folder that is not there is an answer, not a failure: Reconnect server tells a leftover folder with no
    // node key from one it could not read by this (journey 16 broke when every failure here became one sentence).
    if (r.exitCode !== 0 && /No such file or directory|No such folder/.test(r.output)) {
      throw Object.assign(new Error(`The node's ${rel} is not on ${this.label}.`), { code: 'ENOENT' });
    }
    if (r.exitCode !== 0) throw this.failed(`Reading the node's ${rel}`, r);
    // stdout only: sudo / shell noise on stderr must never be written back into a TOML file.
    return r.stdout;
  }

  async removeFile(rel: string): Promise<void> {
    assertRel(rel);
    const r = await this.asRoot(removeScript(this.homeOnHost, rel));
    if (r.exitCode !== 0) throw this.failed(`Removing the node's ${rel}`, r);
  }

  async removeHome(): Promise<void> {
    if (!this.homeOnHost.startsWith(`${this.homeBase}/`)) throw new Error('refusing to remove an unexpected remote path');
    await this.remove('the node directory', `${this.sudo}rm -rf ${shellQuote([this.homeOnHost])}`, 60_000);
  }

  async listHomes(): Promise<string[]> {
    // A failed directory read cannot establish that a node has disappeared.
    const parent = path.posix.dirname(this.homeBase);
    const entries = await this.sh(this.sudo + shellQuote(['ls', '-1A', parent]), 30_000);
    if (entries.exitCode !== 0) throw new Error('Could not inspect the server folders.');
    if (!entries.stdout.split('\n').includes(path.posix.basename(this.homeBase))) return [];
    const r = await this.sh(this.sudo + shellQuote(['ls', '-1A', this.homeBase + '/']), 30_000);
    if (r.exitCode !== 0) throw new Error('Could not inspect the server folders.');
    return r.stdout
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => NODE_ID_RE.test(l));
  }

  async removeHomeById(nodeId: string): Promise<void> {
    assertNodeId(nodeId);
    // Built from the validated base + a UUID, never from caller-supplied text, so
    // this can only ever address a node directory the app itself created.
    const target = `${this.homeBase}/${nodeId}`;
    if (!target.startsWith(`${this.homeBase}/`)) throw new Error('refusing to remove an unexpected remote path');
    await this.remove('the node directory', `${this.sudo}rm -rf ${shellQuote([target])}`, 60_000);
  }

  /** One Engine API call on the server's own Docker, through `docker system dial-stdio` (docker-remote-api.ts). */
  private async dockerApi(method: 'POST' | 'DELETE', apiPath: string, body: unknown, timeoutMs: number): Promise<DockerApiAnswer> {
    // Input stays open: dial-stdio cancels the request when it closes first, and ends by itself after the answer.
    const r = await this.sh(this.docker(['system', 'dial-stdio']), timeoutMs, { stdin: dockerApiRequest(method, apiPath, body), keepStdinOpen: true });
    return parseDockerApiAnswer(r.stdout);
  }

  /**
   * Creates (does not start) a container whose /proc/sys is read-only except its network settings. The docker
   * command line can only empty that list, which let a node become root on the server; the API can keep it.
   * An image the server does not have yet is pulled first, as `docker run` would.
   */
  private async createWithReadonlyProc(name: string, config: Record<string, unknown>, timeoutMs = 120_000): Promise<void> {
    assertContainerName(name);
    await this.sh(`${this.docker(['rm', '-f', name])} >/dev/null 2>&1 || true`, 60_000);
    let answer = await this.dockerApi('POST', `/containers/create?name=${name}`, config, timeoutMs);
    if (answer.status === 404 && /no such image/i.test(answer.body)) {
      const pulled = await this.sh(this.docker(['pull', this.imageTag]), PREBUILT_REMOTE_TIMEOUT_MS);
      if (pulled.exitCode !== 0) {
        const server = this.label;
        const reason = pulled.output.trim().slice(-300);
        throw new Error(`The node image is not on ${server} and could not be downloaded: ${reason}`);
      }
      answer = await this.dockerApi('POST', `/containers/create?name=${name}`, config, timeoutMs);
    }
    if (answer.status !== 201) {
      const server = this.label;
      const reason = dockerApiError(answer);
      throw new Error(`The node container could not be created on ${server}: ${reason}`);
    }
  }

  /** A one-shot run that needs /proc/sys/net writable (the test client): created through the API, then run attached. */
  private async runOnceReadonlyProc(name: string, entrypoint: string[], cmd: string[], opts: OnceOptions): Promise<ExecResult> {
    const extra = opts.extra ?? {};
    // The environment travels in the API request on stdin: not in argv (auth.log with sudo), not in a file.
    await this.createWithReadonlyProc(name, {
      Image: this.imageTag,
      Entrypoint: entrypoint,
      Cmd: cmd,
      Env: extra.env ?? [],
      HostConfig: {
        Binds: [`${this.homeOnHost}:${NODE_HOME}`, ...(extra.binds ?? [])],
        CapAdd: extra.capAdd ?? [],
        ...nodeProcConfig('linux'),
        Sysctls: extra.sysctls ?? {},
        ExtraHosts: extra.extraHosts ?? [],
        Devices: extra.tun ? [{ PathOnHost: '/dev/net/tun', PathInContainer: '/dev/net/tun', CgroupPermissions: 'rwm' }] : [],
      },
    });
    try {
      // `docker start -a` prints the container's output and ends with its exit code.
      return await this.sh(this.docker(['start', '-a', name]), opts.timeoutMs ?? 180_000, { signal: opts.signal, onLog: opts.onLog });
    } finally {
      // Ended, timed out or cancelled: the container goes (a cut SSH channel leaves it running otherwise).
      await this.sh(`${this.docker(['rm', '-f', name])} >/dev/null 2>&1 || true`, 30_000).catch((killErr: unknown) =>
        log.warn('remote one-shot container removal failed', { name, err: (killErr as Error).message }),
      );
    }
  }

  async runOnce(entrypoint: string[], cmd: string[], opts: OnceOptions = {}): Promise<ExecResult> {
    const extra = opts.extra ?? {};
    const name = `snm-once-${this.nodeId.slice(0, 8)}-${Math.random().toString(36).slice(2, 8)}`;
    if (extra.unmaskSysPaths) return this.runOnceReadonlyProc(name, entrypoint, cmd, opts);
    const args = ['run', '--rm', '--name', name, '-v', `${this.homeOnHost}:${NODE_HOME}`];
    for (const c of extra.capAdd ?? []) args.push('--cap-add', c);
    if (extra.tun) args.push('--device', '/dev/net/tun:/dev/net/tun');
    for (const [k, v] of Object.entries(extra.sysctls ?? {})) args.push('--sysctl', `${k}=${v}`);
    for (const h of extra.extraHosts ?? []) args.push('--add-host', h);
    // Environment goes through a 0600 file, not argv: with sudo every argv line
    // (RPC URL with its API key included) would be written to auth.log.
    const envRel = extra.env?.length ? `.env-${name}` : undefined;
    if (envRel) {
      await this.writeFile(envRel, extra.env!.join('\n') + '\n', 0o600);
      args.push('--env-file', `${this.homeOnHost}/${envRel}`);
    }
    for (const b of extra.binds ?? []) args.push('-v', b);
    args.push('--entrypoint', entrypoint[0], this.imageTag, ...entrypoint.slice(1), ...cmd);
    try {
      return await this.sh(this.docker(args), opts.timeoutMs ?? 180_000, { signal: opts.signal, onLog: opts.onLog });
    } catch (err) {
      // Timeout / cancel closed only the SSH channel; the container itself keeps
      // running (and could still send a transaction). Kill it over a fresh channel.
      await this.sh(`${this.docker(['rm', '-f', name])} >/dev/null 2>&1 || true`, 30_000).catch((killErr: unknown) =>
        log.warn('remote one-shot container kill failed', { name, err: (killErr as Error).message }),
      );
      throw err;
    } finally {
      if (envRel) await this.removeFile(envRel).catch((err: unknown) => log.warn('remote env file cleanup failed', { err: (err as Error).message }));
    }
  }

  exec(cmd: string[], timeoutMs = 60_000): Promise<ExecResult> {
    return this.sh(this.docker(['exec', containerName(this.nodeId), ...cmd]), timeoutMs);
  }

  async startContainer(ports: number[]): Promise<string> {
    const name = containerName(this.nodeId);
    // Made under a second name first (as on this computer, docker.ts runNode): the old container stays until the
    // new one exists, and a creation never holds the ports.
    const next = `${name}-next`;
    const exposed: Record<string, Record<string, never>> = {};
    const bindings: Record<string, Array<{ HostPort: string }>> = {};
    for (const p of ports) {
      for (const proto of ['tcp', 'udp']) {
        exposed[`${p}/${proto}`] = {};
        bindings[`${p}/${proto}`] = [{ HostPort: String(p) }];
      }
    }
    // The same start-up steps as a node on this computer (docker.ts runNode): tool copies that dodge the host's
    // AppArmor profiles, and the TCP segment rule. The image's own entrypoint then runs as before.
    const entrypoint = nodeEntrypoint(await this.imageEntrypoint(), 'linux');
    await this.createWithReadonlyProc(next, {
      Image: this.imageTag,
      Cmd: nodeCommand(await cliLayoutOf(this)),
      ...(entrypoint ? { Entrypoint: entrypoint } : {}),
      Labels: { 'sentinel-sol.node-id': this.nodeId },
      Env: NODE_ENV,
      ExposedPorts: exposed,
      HostConfig: {
        RestartPolicy: { Name: 'unless-stopped' },
        Binds: [`${this.homeOnHost}:${NODE_HOME}`],
        CapAdd: ['NET_ADMIN', 'NET_RAW'],
        ...nodeProcConfig('linux'),
        Sysctls: NODE_SYSCTLS,
        LogConfig: { Type: 'json-file', Config: NODE_LOG_OPTS },
        Devices: [{ PathOnHost: '/dev/net/tun', PathInContainer: '/dev/net/tun', CgroupPermissions: 'rwm' }],
        PortBindings: bindings,
      },
    }).catch((err: unknown) => {
      throw plainStartError(err);
    });
    // One command: a connection lost in between took the old container away and never started the new one.
    const r = await this.sh(
      `${this.docker(['rm', '-f', name])} >/dev/null 2>&1; ${this.docker(['rename', next, name])} && ${this.docker(['start', name])}`,
      180_000,
    );
    if (r.exitCode !== 0) throw plainStartError(new Error(`docker start failed on ${this.label}: ${r.output.trim().slice(-400)}`));
    return name;
  }

  /** The node image's entrypoint on the server (empty when it has none or cannot be read: then nothing is wrapped). */
  private async imageEntrypoint(): Promise<string[]> {
    const r = await this.sh(this.docker(['image', 'inspect', '--format', '{{json .Config.Entrypoint}}', this.imageTag]), 60_000);
    if (r.exitCode !== 0) {
      log.warn('could not read the node image entrypoint', { server: this.label, output: r.output.trim().slice(-200) });
      return [];
    }
    try {
      const parsed: unknown = JSON.parse(r.output.trim().split('\n').pop() ?? 'null');
      return Array.isArray(parsed) && parsed.every((x) => typeof x === 'string') ? parsed : [];
    } catch (err) {
      log.warn('node image entrypoint is not JSON', { server: this.label, err: (err as Error).message });
      return [];
    }
  }

  async stopContainer(): Promise<void> {
    const name = containerName(this.nodeId);
    const r = await this.sh(`${this.docker(['update', '--restart', 'no', name])} >/dev/null 2>&1; ${this.docker(['stop', '-t', '10', name])}`, 60_000);
    if (r.exitCode !== 0 && !/no such container/i.test(r.output)) {
      const server = this.label;
      const reason = r.output.trim().slice(-300);
      throw new Error(`The node container could not be stopped on ${server}: ${reason}`);
    }
  }

  async restartContainer(): Promise<void> {
    const r = await this.sh(this.docker(['restart', '-t', '10', containerName(this.nodeId)]), 90_000);
    if (r.exitCode !== 0) throw plainStartError(new Error(`docker restart failed: ${r.output.trim()}`));
  }

  async removeContainer(): Promise<void> {
    const r = await this.sh(this.docker(['rm', '-f', containerName(this.nodeId)]), 60_000);
    if (r.exitCode !== 0 && !/no such container/i.test(r.output) && !NO_DOCKER.test(r.output)) {
      const server = this.label;
      const reason = r.output.trim().slice(-300) || `exit ${r.exitCode}`;
      throw new Error(`The node container could not be removed on ${server}: ${reason}`);
    }
  }

  private held: 'paused' | 'restarting' | undefined;

  heldAfterCheck(): 'paused' | 'restarting' | undefined {
    return this.held;
  }

  async isRunning(requireEvidence = false): Promise<boolean> {
    if (requireEvidence) {
      const result = await this.sh(this.docker(['inspect', '-f', '{{.State.Running}}_{{.State.Paused}}_{{.State.Restarting}}', containerName(this.nodeId)]), 30_000);
      const state = /^(true|false)_(true|false)_(true|false)$/.exec(result.stdout.trim());
      if (result.exitCode === 0 && state) {
        const running = state[1] === 'true';
        this.held = !running ? undefined : state[2] === 'true' ? 'paused' : state[3] === 'true' ? 'restarting' : undefined;
        return running;
      }
      if (result.exitCode !== 0 && (/\bno such (container|object)\b/i.test(result.stderr) || NO_DOCKER.test(result.stderr))) return false;
      throw new Error(result.stderr.trim() || 'Docker did not report the container state.');
    }
    const r = await this.sh(`${this.docker(['inspect', '-f', '{{.State.Running}}', containerName(this.nodeId)])} 2>/dev/null || echo false`, 30_000);
    return r.output.trim().endsWith('true');
  }

  async startedAtMs(): Promise<number | undefined> {
    const r = await this.sh(`${this.docker(['inspect', '-f', '{{.State.Running}}_{{.State.StartedAt}}', containerName(this.nodeId)])} 2>/dev/null || true; date +%s`, 30_000);
    // No spaces in the template: the command goes through the server's shell. "true_<time>" when running, then the
    // server's own time.
    const words = r.output.trim().split(/\s+/);
    const state = words.filter((w) => /^(true|false)_/.test(w)).pop() ?? '';
    const ms = state.startsWith('true_') ? Date.parse(state.slice(5)) : NaN;
    if (!(Number.isFinite(ms) && ms > 0)) return undefined;
    // The start is on the server's clock. Taken away from this computer's, every second the two clocks differ went
    // into the uptime, or it read "just started" (round 3, S2): it is moved onto this computer's clock first.
    const last = words[words.length - 1] ?? '';
    return /^\d{9,11}$/.test(last) ? ms + (Date.now() - Number(last) * 1000) : ms;
  }

  async containerIp(): Promise<string | undefined> {
    const r = await this.sh(this.docker(['inspect', '-f', '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}', containerName(this.nodeId)]), 30_000);
    return r.output.trim().split(/\s+/).find((x) => /^\d+\.\d+\.\d+\.\d+$/.test(x));
  }

  async containerImage(): Promise<string | undefined> {
    const r = await this.sh(`${this.docker(['inspect', '-f', '{{.Config.Image}}', containerName(this.nodeId)])} 2>/dev/null || true`, 30_000);
    const img = r.stdout.trim();
    return /^[A-Za-z0-9._/:@-]{1,200}$/.test(img) ? img : undefined;
  }

  async logs(tail: number): Promise<string[]> {
    const r = await this.sh(`${this.docker(['logs', '--tail', String(tail), containerName(this.nodeId)])} 2>&1`, 30_000);
    return r.output.split(/\r?\n/).filter(Boolean);
  }

  async busyPorts(ports: number[]): Promise<number[]> {
    const r = await this.sh('ss -lntuH 2>/dev/null || netstat -lntu 2>/dev/null', 15_000);
    const used = new Set<number>();
    for (const m of r.output.matchAll(/[:\]](\d{2,5})\s/g)) used.add(Number(m[1]));
    return ports.filter((p) => used.has(p));
  }

  private async ufwActive(): Promise<boolean> {
    const r = await this.sh(`${this.sudo}ufw status 2>/dev/null | head -1 || true`, 15_000);
    return /Status:\s*active/i.test(r.stdout);
  }

  private static range(ports: number[]): string {
    const sorted = [...ports].sort((a, b) => a - b);
    return sorted.length > 1 && sorted[sorted.length - 1] - sorted[0] === sorted.length - 1 ? `${sorted[0]}:${sorted[sorted.length - 1]}` : sorted.join(',');
  }

  /**
   * A node is only useful if clients can reach it. When the host runs ufw (the
   * default Ubuntu firewall, INPUT policy drop), allow the node's block for
   * tcp+udp, tagged with the node id so removal can delete exactly these rules.
   */
  async openPorts(ports: number[]): Promise<{ opened: boolean; detail: string }> {
    if (!(await this.ufwActive())) return { opened: false, detail: 'ufw is not active on this host (no host firewall rule needed)' };
    const range = RemoteRuntime.range(ports);
    for (const proto of ['tcp', 'udp']) {
      const r = await this.sh(`${this.sudo}ufw allow ${range}/${proto} comment ${shellQuote([`sentinel-node ${this.nodeId.slice(0, 8)}`])}`, 30_000);
      if (r.exitCode !== 0) throw this.failed(`Opening ports ${range}/${proto} in the server's firewall (ufw)`, r);
    }
    return { opened: true, detail: `ufw: allowed ${range}/tcp and ${range}/udp` };
  }

  /** Whether users get to these ports on `address`, the one the node publishes. */
  reach(address: string, ports: number[]): Promise<ServerReach> {
    return serverReach(this.client, address, ports, { sshHost: this.label });
  }

  async closePorts(ports: number[]): Promise<void> {
    if (!ports.length || !(await this.ufwActive())) return;
    const range = RemoteRuntime.range(ports);
    for (const proto of ['tcp', 'udp']) {
      const r = await this.sh(`${this.sudo}ufw --force delete allow ${range}/${proto} 2>&1`, 30_000);
      if (/Rule deleted|Could not delete non-existent rule/i.test(r.output)) continue;
      if (r.exitCode !== 0) throw this.failed(`Closing ports ${range}/${proto} in the server's firewall (ufw)`, r);
      log.warn('ufw rule removal: unexpected output', { range, proto, out: r.output.trim().slice(-200) });
    }
  }

  async close(): Promise<void> {
    this.signal?.removeEventListener('abort', this.abort);
    if (this.kept) {
      releaseKept(this.kept);
      return;
    }
    try {
      this.client.end();
    } catch (err) {
      log.debug('ssh client end failed', { err: (err as Error).message });
    }
  }
}

/**
 * Tar the patched upstream tree's four build modules (no bin/, .git, tests)
 * with the system `tar` (bsdtar on Windows 10+, GNU tar elsewhere).
 */
export async function packBuildContext(): Promise<Buffer> {
  const { upstreamDir } = await getSettings();
  const outName = `dvpnd-ctx-${Date.now()}.tgz`;
  const out = path.join(os.tmpdir(), outName);
  const args = [
    '-czf', outName,
    '--exclude=bin', '--exclude=.git', '--exclude=node_modules', '--exclude=*_test.go',
    '-C', upstreamDir,
    ...(await buildRecipe()).modules,
    // Pre-fetched, hash-pinned downloads (GitHub outage / offline host): the Dockerfile uses them.
    ...(await fs.stat(path.join(upstreamDir, '.snm-vendor')).then(() => ['.snm-vendor'], () => [])),
  ];
  await new Promise<void>((resolve, reject) => {
    const child = spawn('tar', args, { windowsHide: true, cwd: os.tmpdir() });
    let err = '';
    child.stderr.on('data', (b: Buffer) => (err += b.toString()));
    child.on('error', (e) => reject(new Error(`tar not available: ${e.message}`)));
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`tar exited ${code}: ${err.slice(-400)}`))));
  });
  try {
    return await fs.readFile(out);
  } finally {
    await fs.rm(out, { force: true });
  }
}

// ─── Factory ───

async function connectSSH(creds: SSHCredentials, signal?: AbortSignal): Promise<Client> {
  return connectClient(creds, signal); // retries a stalled handshake (Q0341), explains a dead address
}

// ─── Kept connections for status reads ───

/** How long a kept connection waits, unused, for the next status read (rounds are 1 min apart, 5 min while hidden). */
const KEPT_IDLE_MS = 150_000;

interface KeptConnection {
  key: string;
  client: Client;
  /** The login it was opened with: a changed login (Reconnect) never reuses it. */
  creds: SSHCredentials;
  /** What `id -u`, `sudo -n true` and `$HOME` answered on it. */
  login?: { sudo: string; home: string };
  users: number;
  idle?: NodeJS.Timeout;
  dropped?: boolean;
}

/**
 * One SSH connection per server for the background status reads, kept between rounds (eff5 lane 5: every 1-minute
 * round opened a new connection and ran two login probes, 25 handshakes in 25 min away with one node). Deploy, removal
 * and every other operation still open their own connection and close it.
 */
const keptConnections = new Map<string, KeptConnection>();

function dropKept(kept: KeptConnection): void {
  if (kept.dropped) return;
  kept.dropped = true;
  if (kept.idle) clearTimeout(kept.idle);
  if (keptConnections.get(kept.key) === kept) keptConnections.delete(kept.key);
  if (kept.users > 0) return; // ended by the last user's release
  try {
    kept.client.end();
  } catch (err) {
    log.debug('kept ssh client end failed', { host: kept.creds.host, err: (err as Error).message });
  }
}

function releaseKept(kept: KeptConnection): void {
  kept.users = Math.max(0, kept.users - 1);
  if (kept.dropped) {
    if (kept.users === 0) {
      kept.dropped = false;
      dropKept(kept);
    }
    return;
  }
  if (kept.users > 0) return;
  kept.idle = setTimeout(() => dropKept(kept), KEPT_IDLE_MS);
  kept.idle.unref?.();
}

async function keptConnection(creds: SSHCredentials, signal?: AbortSignal): Promise<KeptConnection> {
  const key = `${creds.host.trim().toLowerCase()}:${creds.port || 22}:${creds.username}`;
  const found = keptConnections.get(key);
  // Two nodes on one server hold equal logins: they share it. A changed password or key (Reconnect) never does.
  const sameLogin = (a: SSHCredentials) => a === creds || (a.password === creds.password && a.privateKey === creds.privateKey && a.passphrase === creds.passphrase);
  if (found && sameLogin(found.creds) && !found.dropped) {
    if (found.idle) clearTimeout(found.idle);
    found.idle = undefined;
    found.users += 1;
    return found;
  }
  if (found) dropKept(found);
  const client = await connectSSH(creds, signal);
  const kept: KeptConnection = { key, client, creds, users: 1 };
  client.on('close', () => dropKept(kept));
  client.on('error', () => dropKept(kept));
  keptConnections.set(key, kept);
  return kept;
}

/**
 * Open a runtime for a node. Remote nodes need SSH credentials (held in
 * memory only; see node-manager rememberSSH). Always `close()` when done.
 */
export async function openRuntime(
  node: Pick<DeployedNode, 'id' | 'target' | 'host' | 'runtimeId' | 'imageTag' | 'homeOnHost' | 'homeHost'>,
  creds?: SSHCredentials,
  signal?: AbortSignal,
  /** reuse: a status read, which may share the server's kept connection (see keptConnections). */
  opts: { reuse?: boolean } = {},
): Promise<NodeRuntime> {
  signal?.throwIfAborted();
  const tag = node.imageTag ?? LEGACY_IMAGE_TAG;
  if (node.target === 'local') return new LocalRuntime(node.id, node.runtimeId, tag);
  if (!creds) {
    throw new Error(
      `This node runs on ${node.host ?? 'a remote host'}. Reconnect over SSH (Nodes → node → Reconnect) so the app can manage it.`,
    );
  }
  const kept = opts.reuse ? await keptConnection(creds, signal) : undefined;
  const client = kept?.client ?? await connectSSH(creds, signal);
  // The saved folder belongs to the server it was saved on: a node moved to another server has its folder there.
  const sameServer = !!node.homeHost && node.homeHost.trim().toLowerCase() === creds.host.trim().toLowerCase();
  const rt = new RemoteRuntime(node.id, client, creds.host, tag, signal, sameServer ? node.homeOnHost : undefined, kept);
  try {
    signal?.throwIfAborted();
    await rt.init();
  } catch (err) {
    await rt.close();
    throw err;
  }
  return rt;
}

/** Run `fn` with an open runtime and always close it. */
export async function withRuntime<T>(
  node: Pick<DeployedNode, 'id' | 'target' | 'host' | 'runtimeId' | 'imageTag' | 'homeOnHost' | 'homeHost'>,
  creds: SSHCredentials | undefined,
  fn: (rt: NodeRuntime) => Promise<T>,
): Promise<T> {
  const rt = await openRuntime(node, creds);
  try {
    return await fn(rt);
  } finally {
    await rt.close();
  }
}

export function isRemoteRuntime(rt: NodeRuntime): rt is NodeRuntime & Pick<RemoteRuntime, 'ensureDocker' | 'reach'> {
  return rt.kind === 'remote';
}

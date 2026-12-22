// ─── Failure catalogue (phase 4b-B, memory/CATEGORY-HUNT.md) ───
// What a server really prints when it fails, and what the user must read instead. Each row is a server state; every
// action on that server must name the real cause and what to do, never Docker's or the shell's raw text alone.
// B1 (12-22): Docker installed but stopped on the server gave "docker restart failed: Cannot connect to the Docker
// daemon at unix:///var/run/docker.sock. Is the docker daemon running?" on Restart, the same raw text on Stop and Remove.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  fail: null as null | { code: number; stderr: string },
  install: null as null | { code: number; stderr: string },
  load: null as null | { code: number; stderr: string },
  read: null as null | { code: number; stdout?: string; stderr: string },
}));

vi.mock('electron', () => ({ app: { getPath: () => '/tmp/snm-test', isPackaged: false, getAppPath: () => '/tmp' } }));
vi.mock('../../src/main/services/logger', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('../../src/main/services/cli-probe', () => ({ cliLayoutOf: async () => 'current' }));
vi.mock('../../src/main/services/ssh', () => ({
  connectClient: async () => ({ end: vi.fn(), destroy: vi.fn(), on: vi.fn() }),
  noSudoError: () => new Error('no sudo'),
  shellQuote: (parts: string[]) => parts.map((p) => `'${p.replace(/'/g, `'\\''`)}'`).join(' '),
  uploadBuffer: vi.fn(),
  uploadFile: vi.fn(),
  runRemote: async (_client: unknown, command: string) => {
    if (command === 'id -u') return { code: 0, stdout: '0\n', stderr: '' };
    if (command.includes('$HOME')) return { code: 0, stdout: '/root', stderr: '' };
    // Docker missing (install rows): the probe finds Linux and no docker; the install fails as the row says.
    if (h.install && command.includes('KERNEL')) return { code: 0, stdout: 'KERNEL Linux\n', stderr: '' };
    if (h.install && command.includes('get.docker.com')) return { code: h.install.code, stdout: '', stderr: h.install.stderr };
    // Image load rows: Docker is there; the prebuilt image's download script fails as the row says.
    if (h.load && command.includes('KERNEL')) return { code: 0, stdout: 'KERNEL Linux\nDocker version 29.1.0\n', stderr: '' };
    if (h.load && command === 'bash -s') return { code: h.load.code, stdout: '', stderr: h.load.stderr };
    if (h.read && /^(sudo -n )?sh -s$/.test(command)) return { code: h.read.code, stdout: h.read.stdout ?? '', stderr: h.read.stderr };
    // A docker command on a server in the failure state of the row.
    if (h.fail && command.includes("'docker'")) return { code: h.fail.code, stdout: '', stderr: h.fail.stderr };
    return { code: 0, stdout: '', stderr: '' };
  },
}));

import { openRuntime } from '../../src/main/services/node-runtime';
import { PREBUILT_IMAGE_TAG } from '../../src/shared/prebuilt-image-tag';

const ID = '0b7c1d2e-3f40-4a5b-8c6d-7e8f9a0b1c2d';
const HOST = '203.0.113.9';
const creds = { host: HOST, port: 22, username: 'root', password: 'x' };
const node = { id: ID, target: 'remote' as const, host: HOST, runtimeId: undefined, imageTag: 'x' };

const failure = async (action: (rt: Awaited<ReturnType<typeof openRuntime>>) => Promise<unknown>): Promise<string> => {
  const rt = await openRuntime(node, creds);
  try {
    await action(rt);
  } catch (err) {
    return (err as Error).message;
  }
  throw new Error('the action did not fail');
};

const ACTIONS: Array<[string, (rt: Awaited<ReturnType<typeof openRuntime>>) => Promise<unknown>]> = [
  ['Stop', (rt) => rt.stopContainer()],
  ['Restart', (rt) => rt.restartContainer()],
  ['Remove', (rt) => rt.removeContainer()],
  ['status check', (rt) => rt.isRunning(true)],
];

// Real server outputs (Ubuntu 24.04, Docker 27; the disk-full row from round 3 R3).
const ROWS: Array<{ state: string; code: number; stderr: string; want: RegExp; not?: RegExp }> = [
  {
    state: 'Docker installed but stopped',
    code: 1,
    stderr: 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?\n',
    want: new RegExp(`Docker is not running on ${HOST.replace(/\./g, '\\.')}.*systemctl start docker`),
    not: /unix:\/\/\/var\/run\/docker\.sock/,
  },
  {
    // Docker 29's wording (servers run 50931504815, openSUSE Leap: Docker installed, daemon never started).
    state: 'Docker installed but stopped (Docker 29 wording)',
    code: 1,
    stderr:
      'failed to connect to the docker API at unix:///var/run/docker.sock; check if the path is correct and if the daemon is running: ' +
      'dial unix /var/run/docker.sock: connect: no such file or directory\n',
    want: new RegExp(`Docker is not running on ${HOST.replace(/\./g, '\\.')}.*systemctl start docker`),
    not: /unix:\/\/\/var\/run\/docker\.sock/,
  },
  // P1 (memory/TEST-LIST.md section 6): further server states, each said plainly for every action.
  {
    state: 'Docker Hub rate limit',
    code: 1,
    stderr: 'Error response from daemon: toomanyrequests: You have reached your pull rate limit. You may increase the limit by authenticating and upgrading: https://www.docker.com/increase-rate-limit\n',
    want: new RegExp(`${HOST.replace(/\./g, '\\.')} was refused by Docker Hub.*docker login`),
    not: /toomanyrequests|increase-rate-limit/,
  },
  {
    state: 'read-only disk',
    code: 1,
    stderr: 'Error response from daemon: mkdir /var/lib/docker/overlay2/abc: read-only file system\n',
    want: new RegExp(`The disk on ${HOST.replace(/\./g, '\\.')} is read-only.*try again`),
    not: /overlay2/,
  },
  {
    state: 'no DNS',
    code: 1,
    stderr: 'Error response from daemon: Get "https://registry-1.docker.io/v2/": dial tcp: lookup registry-1.docker.io on 127.0.0.53:53: no such host\n',
    want: new RegExp(`${HOST.replace(/\./g, '\\.')} cannot look up internet addresses \\(DNS\\)`),
    not: /registry-1|127\.0\.0\.53/,
  },
  {
    state: 'SELinux denial',
    code: 1,
    stderr: 'docker: Error response from daemon: OCI runtime create failed: type=AVC msg=audit(1734850000.1:42): avc:  denied  { write } for pid=1 comm="dvpnd"\n',
    want: new RegExp(`SELinux on ${HOST.replace(/\./g, '\\.')} blocked a step`),
    not: /avc|OCI runtime/,
  },
  {
    state: 'disk full',
    code: 1,
    stderr: 'Error response from daemon: write /var/lib/docker/x: no space left on device\n',
    want: new RegExp(`${HOST.replace(/\./g, '\\.')} is out of disk space`),
  },
];

beforeEach(() => {
  h.fail = null;
  h.install = null;
  h.load = null;
});

describe('failure catalogue: what the user reads when the server fails', () => {
  for (const row of ROWS) {
    for (const [name, action] of ACTIONS) {
      it(`${row.state}: ${name} names the cause and what to do`, async () => {
        h.fail = { code: row.code, stderr: row.stderr };
        const msg = await failure(action);
        expect(msg).toMatch(row.want);
        if (row.not) expect(msg).not.toMatch(row.not);
      });
    }
  }
});

// B5 (12-22): a fresh VPS runs its automatic updates for the first minutes; the Docker install then failed with apt's
// lock text. Real output, Ubuntu 24.04 (unattended-upgrades).
describe('failure catalogue: installing Docker on the server', () => {
  it('a package manager busy with updates says to wait, not "Docker install failed: E: Could not get lock"', async () => {
    h.install = {
      code: 100,
      stderr:
        'E: Could not get lock /var/lib/dpkg/lock-frontend. It is held by process 1873 (unattended-upgr)\n' +
        'E: Unable to acquire the dpkg frontend lock (/var/lib/dpkg/lock-frontend), is another process using it?\n',
    };
    const msg = await failure((rt) => rt.ensureDocker(() => undefined));
    expect(msg).toMatch(new RegExp(`${HOST.replace(/\./g, '\\.')} is installing system updates.*few minutes`));
    expect(msg).not.toMatch(/lock-frontend/);
  });
  // Servers run 50931504815: get.docker.com no longer serves Ubuntu 20.04 (a package it asks for is missing), and an
  // ended Debian 11's security pool answers 404. Both printed apt's last 400 characters as the deploy error.
  for (const [os, stderr] of [
    ['Ubuntu 20.04', '+ sh -c DEBIAN_FRONTEND=noninteractive apt-get -y -qq install docker-ce docker-ce-cli containerd.io docker-model-plugin >/dev/null\nE: Unable to locate package docker-model-plugin\n'],
    ['Debian 11', 'E: Failed to fetch http://security.debian.org/debian-security/pool/updates/main/g/git/git_2.30.2-1%2bdeb11u5_amd64.deb  404  Not Found [IP: 151.101.22.132 80]\nE: Unable to fetch some archives, maybe run apt-get update or try with --fix-missing?\n'],
  ] as const) {
    it(`${os}: packages Docker's installer cannot get say so and what to do, without apt's output`, async () => {
      h.install = { code: 100, stderr };
      const msg = await failure((rt) => rt.ensureDocker(() => undefined));
      expect(msg).toMatch(new RegExp(`Docker could not be installed on ${HOST.replace(/\./g, '\\.')}.*docs\.docker\.com`));
      expect(msg).not.toMatch(/E: |apt-get|debian\.org|\+ sh/);
    });
  }
  // Servers half B (50933727128): Arch (get.docker.com: "ERROR: Unsupported distribution 'arch'") and Alpine (no apt-get
  // for the curl it needed: "sudo: apt-get: command not found") showed the installer's own words.
  for (const [os, stderr] of [
    ['Arch', "# Executing docker install script, commit: 0a5a7d1\nERROR: Unsupported distribution 'arch'\n"],
    ['Alpine', 'sudo: apt-get: command not found\n'],
  ] as const) {
    it(`${os}: an operating system Docker's installer does not handle says so and what to do`, async () => {
      h.install = { code: 1, stderr };
      const msg = await failure((rt) => rt.ensureDocker(() => undefined));
      expect(msg).toMatch(new RegExp(`installer does not support the operating system on ${HOST.replace(/\./g, '\\.')}.*docs\.docker\.com`));
      expect(msg).not.toMatch(/ERROR:|command not found|apt-get/);
    });
  }
});

// Servers half B (50933727128), lane 17: the server could not reach github.com; the deploy said
// "Loading the node image on … failed (exit 7): curl: (7) Failed to connect to github.com port 443 after 0 ms".
describe('failure catalogue: downloading the node image on the server', () => {
  it('no way to the download host names the host and what to check, not curl\'s words', async () => {
    h.load = { code: 7, stderr: "curl: (7) Failed to connect to github.com port 443 after 0 ms: Couldn't connect to server\n" };
    const rt = await openRuntime({ ...node, imageTag: PREBUILT_IMAGE_TAG }, creds);
    const msg = await rt.buildImage(() => undefined).then(() => 'no error', (err: Error) => err.message);
    expect(msg).toMatch(new RegExp(`${HOST.replace(/\./g, '\\.')} could not download the node image from github\.com.*internet access or firewall`));
    expect(msg).not.toMatch(/curl: \(7\)/);
  });
});

// P1: a server step that fails for a reason the app does not know by its words is said plainly; the server's own
// output goes to the log only (before: "Docker install failed: <the installer's last 400 characters>").
describe('failure catalogue: reading a node file', () => {
  beforeEach(() => { h.read = null; });
  // Journey 16 (safelife 51024231071): a missing key file read as a failure, so Reconnect server answered "Could not
  // verify the node folders" for a server holding only leftovers.
  it.each([
    ['cat: /root/.dvpnd-nodes/x/keys/operator.json: No such file or directory\n'],
    ['No such folder: keys\n'],
  ])('a missing file is ENOENT, named plainly: %s', async (stderr) => {
    h.read = { code: 1, stderr };
    const rt = await openRuntime(node, creds);
    const err = await rt.readFile('keys/operator.json').then(() => null, (e: NodeJS.ErrnoException) => e);
    expect(err?.code).toBe('ENOENT');
    expect(err?.message).toMatch(/keys\/operator\.json is not on/);
  });
  it('any other read failure stays a failure', async () => {
    h.read = { code: 1, stderr: 'Permission denied\n' };
    const rt = await openRuntime(node, creds);
    const err = await rt.readFile('keys/operator.json').then(() => null, (e: NodeJS.ErrnoException) => e);
    expect(err?.code).toBeUndefined();
    expect(err?.message).toMatch(/failed\. The server's own words are in the app's log/);
  });
});

describe('failure catalogue: unknown server failures', () => {
  // Servers lane 23 (srv-p1-a, 50984811069): apt on a full disk said "Installing Docker … failed" instead of the disk.
  it('a full disk during the Docker install names the disk', async () => {
    h.install = { code: 100, stderr: "+ sh -c DEBIAN_FRONTEND=noninteractive apt-get -y -qq install docker-ce >/dev/null\nE: You don't have enough free space in /var/cache/apt/archives/.\n" };
    const msg = await failure((rt) => rt.ensureDocker(() => undefined));
    expect(msg).toMatch(new RegExp(`${HOST.replace(/\./g, '\\.')} is out of disk space`));
    expect(msg).not.toMatch(/apt|archives/);
  });
  it('an install failing for an unknown reason names the step and the server, without the installer\'s words', async () => {
    h.install = { code: 1, stderr: '+ sh -c curl -fsSL https://download.docker.com/linux/ubuntu/gpg\ngpg: no valid OpenPGP data found.\n' };
    const msg = await failure((rt) => rt.ensureDocker(() => undefined));
    expect(msg).toMatch(new RegExp(`Installing Docker on ${HOST.replace(/\./g, '\\.')} failed.*app's log.*try again`));
    expect(msg).not.toMatch(/gpg|OpenPGP|\+ sh/);
  });
});

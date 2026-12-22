// ─── Node containers keep /proc/sys read-only except its network settings (audit 2026-12-16) ───
// Before, every node ran with `systempaths=unconfined` + AppArmor off: a root process in the node could write
// /proc/sys/kernel/core_pattern or /proc/sysrq-trigger and become root on the host.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  commands: [] as Array<{ command: string; stdin?: string; keep?: boolean }>,
  answer: (_command: string, _stdin?: string): { code: number; stdout: string; stderr: string } => ({ code: 0, stdout: '', stderr: '' }),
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
  runRemote: async (_client: unknown, command: string, _onData: unknown, opts: { stdin?: string; keepStdinOpen?: boolean } = {}) => {
    h.commands.push({ command, stdin: opts.stdin, keep: opts.keepStdinOpen });
    if (command === 'id -u') return { code: 0, stdout: '0\n', stderr: '' };
    if (command.includes('$HOME')) return { code: 0, stdout: '/root', stderr: '' };
    return h.answer(command, opts.stdin);
  },
}));

import { NODE_READONLY_PATHS, NODE_TOOL_COPIES, nodeEntrypoint, nodeProcConfig } from '../../src/main/services/docker';
import { dockerApiRequest, parseDockerApiAnswer, dockerApiError } from '../../src/main/services/docker-remote-api';
import { openRuntime } from '../../src/main/services/node-runtime';

const NODE_ID = '0b7c1d2e-3f40-4a5b-8c6d-7e8f9a0b1c2d';
const CREATED = 'HTTP/1.1 201 Created\r\nContent-Type: application/json\r\nContent-Length: 13\r\n\r\n{"Id":"abc1"}';

function sentConfig(): Record<string, any> {
  const call = h.commands.find((c) => c.command.includes('dial-stdio'));
  expect(call?.stdin).toBeTruthy();
  // Closed input makes dial-stdio cancel the request ("context canceled", seen live on Docker 29).
  expect(call?.keep).toBe(true);
  return JSON.parse(call!.stdin!.slice(call!.stdin!.indexOf('\r\n\r\n') + 4));
}

beforeEach(() => {
  h.commands = [];
  h.answer = (command) => (command.includes('dial-stdio') ? { code: 0, stdout: CREATED, stderr: '' } : { code: 0, stdout: '', stderr: '' });
});

describe('what stays read-only', () => {
  it('keeps the kernel, sysrq and every /proc/sys part but net read-only', () => {
    expect(NODE_READONLY_PATHS).toContain('/proc/sys/kernel');
    expect(NODE_READONLY_PATHS).toContain('/proc/sysrq-trigger');
    expect(NODE_READONLY_PATHS).toContain('/proc/sys/vm');
    expect(NODE_READONLY_PATHS).not.toContain('/proc/sys');
    expect(NODE_READONLY_PATHS.some((p) => p.startsWith('/proc/sys/net'))).toBe(false);
  });

  it('never empties the masked paths (Docker keeps /proc/kcore, /proc/keys … hidden)', () => {
    const config = nodeProcConfig('linux') as Record<string, unknown>;
    expect(config.MaskedPaths).toBeUndefined();
    expect(config.ReadonlyPaths).toEqual(NODE_READONLY_PATHS);
    expect(config.SecurityOpt).toEqual(['apparmor=unconfined']);
  });
});

describe('Docker API over dial-stdio', () => {
  it('writes one closed request with the byte length of the body', () => {
    const req = dockerApiRequest('POST', '/containers/create?name=x', { Image: 'ü' });
    expect(req.startsWith('POST /containers/create?name=x HTTP/1.1\r\nHost: docker\r\n')).toBe(true);
    expect(req).toContain('Connection: close');
    expect(req).toContain(`Content-Length: ${Buffer.byteLength('{"Image":"ü"}')}`);
  });

  it('refuses a path that could break the request line', () => {
    expect(() => dockerApiRequest('POST', '/containers/create?name=x HTTP/1.1\r\nX: y', {})).toThrow(/unsafe/);
  });

  it('reads plain and chunked answers', () => {
    expect(parseDockerApiAnswer(CREATED)).toEqual({ status: 201, body: '{"Id":"abc1"}' });
    const chunked = 'HTTP/1.1 404 Not Found\r\nTransfer-Encoding: chunked\r\n\r\n7\r\n{"messa\r\ne\r\nge":"no such"}\r\n0\r\n\r\n';
    const answer = parseDockerApiAnswer(chunked);
    expect(answer).toEqual({ status: 404, body: '{"message":"no such"}' });
    expect(dockerApiError(answer)).toBe('no such');
  });

  it('says so when the server printed no HTTP answer', () => {
    expect(() => parseDockerApiAnswer('docker: unknown command "system"')).toThrow(/no API answer/);
  });
});

describe('a node on a server', () => {
  const node = { id: NODE_ID, target: 'remote' as const, host: '203.0.113.9', imageTag: 'node-manager/dvpnd:test' };
  const creds = { host: '203.0.113.9', port: 22, username: 'root', password: 'x' };

  it('is created through the API with /proc/sys read-only but net, never with systempaths=unconfined', async () => {
    const rt = await openRuntime(node, creds);
    await rt.startContainer([41000, 41001]);
    const config = sentConfig();
    expect(config.HostConfig.ReadonlyPaths).toEqual([...NODE_READONLY_PATHS]);
    expect(config.HostConfig.MaskedPaths).toBeUndefined();
    expect(config.HostConfig.SecurityOpt).toEqual(['apparmor=unconfined']);
    expect(config.HostConfig.PortBindings['41001/udp']).toEqual([{ HostPort: '41001' }]);
    expect(config.HostConfig.Binds).toHaveLength(1);
    expect(config.HostConfig.Binds[0].startsWith(`/root/.dvpnd-nodes/${NODE_ID}:`)).toBe(true);
    const all = h.commands.map((c) => c.command).join('\n');
    expect(all).not.toMatch(/systempaths|security-opt/);
    // The swap is one command, so a lost connection never leaves the node without a container.
    const swap = h.commands.find((c) => c.command.includes("'rename'"))!.command;
    expect(swap).toMatch(/'rm' '-f' 'sentinel-sol-0b7c1d2e-3f4'.*'rename' 'sentinel-sol-0b7c1d2e-3f4-next' 'sentinel-sol-0b7c1d2e-3f4' && .*'start' 'sentinel-sol-0b7c1d2e-3f4'/);
    await rt.close();
  });

  it('starts through the image entrypoint, after copying wg-quick and wg out of reach of host AppArmor profiles', async () => {
    const rt = await openRuntime(node, creds);
    const base = h.answer;
    h.answer = (command, stdin) =>
      command.includes("'image' 'inspect'") ? { code: 0, stdout: '["/usr/local/sbin/node-entrypoint"]\n', stderr: '' } : base(command, stdin);
    await rt.startContainer([41000]);
    const ep: string[] = sentConfig().Entrypoint;
    expect(ep.slice(0, 2)).toEqual(['/bin/sh', '-c']);
    expect(ep[2].startsWith(NODE_TOOL_COPIES)).toBe(true);
    expect(ep[2]).toContain('tcp option maxseg size set');
    expect(ep[2]).toMatch(/exec "\$0" "\$@"$/);
    expect(ep.slice(3)).toEqual(['/usr/local/sbin/node-entrypoint']);
    await rt.close();
  });

  it('leaves the entrypoint alone when the image has none or it cannot be read', async () => {
    const rt = await openRuntime(node, creds);
    const base = h.answer;
    h.answer = (command, stdin) =>
      command.includes("'image' 'inspect'") ? { code: 1, stdout: '', stderr: 'no such image' } : base(command, stdin);
    await rt.startContainer([41000]);
    expect(sentConfig().Entrypoint).toBeUndefined();
    await rt.close();
  });

  it('runs the test client the same way and removes it after', async () => {
    const rt = await openRuntime(node, creds);
    h.answer = (command) =>
      command.includes('dial-stdio') ? { code: 0, stdout: CREATED, stderr: '' } : command.includes("'start' '-a'") ? { code: 0, stdout: 'done', stderr: '' } : { code: 0, stdout: '', stderr: '' };
    const r = await rt.runOnce(['/bin/sh', '-c'], ['echo hi'], { extra: { unmaskSysPaths: true, capAdd: ['NET_ADMIN'], env: ['RPC=https://k.example/?api-key=SECRET'] } });
    expect(r.output).toContain('done');
    const config = sentConfig();
    expect(config.HostConfig.ReadonlyPaths).toEqual([...NODE_READONLY_PATHS]);
    expect(config.Env).toEqual(['RPC=https://k.example/?api-key=SECRET']);
    // The secret travelled on stdin only, never in a command line (sudo writes those to auth.log).
    expect(h.commands.some((c) => c.command.includes('SECRET'))).toBe(false);
    const last = h.commands.at(-1)!.command;
    expect(last).toMatch(/'rm' '-f' 'snm-once-/);
    await rt.close();
  });

  it('fails the start with Docker\'s own words when the create is refused', async () => {
    const rt = await openRuntime(node, creds);
    h.answer = (command) =>
      command.includes('dial-stdio')
        ? { code: 0, stdout: 'HTTP/1.1 500 Internal Server Error\r\nContent-Length: 27\r\n\r\n{"message":"disk is full!"}', stderr: '' }
        : { code: 0, stdout: '', stderr: '' };
    await expect(rt.startContainer([41000])).rejects.toThrow(/disk is full!/);
    expect(h.commands.some((c) => c.command.includes("'rename'"))).toBe(false);
    await rt.close();
  });
});

describe('the start-up steps of every node container', () => {
  it('copy wg-quick and wg to /usr/local/bin only when they are in /usr/bin and not copied yet, and never stop the node', () => {
    expect(NODE_TOOL_COPIES).toContain('[ -x /usr/bin/$b ] && [ ! -e /usr/local/bin/$b ]');
    expect(NODE_TOOL_COPIES).toContain('cp -p /usr/bin/$b /usr/local/bin/$b || echo');
    for (const platform of ['linux', 'darwin', 'win32'] as const) {
      expect(nodeEntrypoint(['/e'], platform)![2]).toContain(NODE_TOOL_COPIES);
    }
    expect(nodeEntrypoint([], 'linux')).toBeUndefined();
  });
});

// ─── A node's folder on its server is the one saved at deploy (worker A sweep 2026-12-16) ───
// The folder sits in the home of the login that deployed. Removal under another login cleaned that login's empty
// folder, reported success and left the node key on the server.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ commands: [] as string[], home: '/root' }));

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
    h.commands.push(command);
    if (command === 'id -u') return { code: 0, stdout: '0\n', stderr: '' };
    if (command.includes('$HOME')) return { code: 0, stdout: h.home, stderr: '' };
    return { code: 0, stdout: '', stderr: '' };
  },
}));

import { openRuntime, storedHomeProblem } from '../../src/main/services/node-runtime';

const ID = '0b7c1d2e-3f40-4a5b-8c6d-7e8f9a0b1c2d';
const HOST = '203.0.113.9';
const creds = { host: HOST, port: 22, username: 'root', password: 'x' };
const UBUNTU_HOME = `/home/ubuntu/.dvpnd-nodes/${ID}`;
const node = (extra: Record<string, unknown> = {}) => ({ id: ID, target: 'remote' as const, host: HOST, runtimeId: undefined, imageTag: 'x', ...extra });
const removed = (): string | undefined => h.commands.find((c) => c.includes('rm -rf'));

beforeEach(() => {
  h.commands = [];
  h.home = '/root';
});

describe('the folder a removal cleans', () => {
  it('is the one saved at deploy, also when another login connects now', async () => {
    const rt = await openRuntime(node({ homeOnHost: UBUNTU_HOME, homeHost: HOST }), creds);
    expect(rt.homeOnHost).toBe(UBUNTU_HOME);
    await rt.removeHome();
    expect(removed()).toContain(`'${UBUNTU_HOME}'`);
    expect(removed()).not.toContain('/root/');
  });

  it('is the folder of the login for a record from before (nothing saved)', async () => {
    const rt = await openRuntime(node(), creds);
    expect(rt.homeOnHost).toBe(`/root/.dvpnd-nodes/${ID}`);
  });

  it('is not the saved one when the node has moved to another server', async () => {
    const rt = await openRuntime(node({ homeOnHost: UBUNTU_HOME, homeHost: '198.51.100.7' }), creds);
    expect(rt.homeOnHost).toBe(`/root/.dvpnd-nodes/${ID}`);
  });

  it('matches the server however its address was typed', async () => {
    const rt = await openRuntime(node({ homeOnHost: UBUNTU_HOME, homeHost: ` ${HOST} ` }), creds);
    expect(rt.homeOnHost).toBe(UBUNTU_HOME);
  });

  it.each([
    ['/etc', 'not named after the node'],
    [`/home/ubuntu/${ID}`, 'not inside'],
    [`/home/ubuntu/.dvpnd-nodes/../../etc/${ID}`, 'not a plain'],
    [`home/ubuntu/.dvpnd-nodes/${ID}`, 'not a plain'],
    [`/home/ubuntu/.dvpnd-nodes/${ID}/`, 'not a plain'],
    [`/home/ubuntu/.dvpnd-nodes/00000000-0000-4000-8000-000000000001`, 'not named after the node'],
    ["/home/u'b/.dvpnd-nodes/" + ID, 'not a plain'],
  ])('refuses a damaged saved folder %s, before any command touches it', async (home, why) => {
    expect(storedHomeProblem(home, ID)).toMatch(why);
    await expect(openRuntime(node({ homeOnHost: home, homeHost: HOST }), creds)).rejects.toThrow(/cannot be used/);
    expect(removed()).toBeUndefined();
  });
});

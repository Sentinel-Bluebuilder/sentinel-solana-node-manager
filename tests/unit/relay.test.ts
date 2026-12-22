import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// ─── The relay's actions against a made-up server: what stays, what is paid for, what is said ───

const IP = '49.43.228.6';
const s = vi.hoisted(() => ({
  dir: '', pub: '', docker: true, container: false, readable: true, log: [] as string[],
  /** The server: its relay and the ports other programs use there. */
  up: true, rules: true, used: [] as number[], sshFails: undefined as undefined | ((script: string) => boolean), probes: 0, arrived: 0,
  tcp: true, udp: true, nodes: [] as Record<string, unknown>[], mine: undefined as string[] | undefined, setHost: {} as Record<string, string>, saved: undefined as unknown,
  deploying: [] as string[], dns: [] as string[],
}));
vi.mock('node:dns/promises', () => ({ default: { resolve4: async () => s.dns } }));
vi.mock('electron', () => ({ app: { getPath: () => s.dir }, BrowserWindow: { getAllWindows: () => [] } }));
vi.mock('../../src/main/services/logger', () => ({ log: { info: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));
vi.mock('../../src/main/services/events', () => ({ addEvent: vi.fn(async () => ({})) }));
vi.mock('../../src/main/services/chain', () => ({ nodeBlockSize: () => 5 }));
vi.mock('../../src/main/services/docker', () => ({
  dockerHealth: async () => ({ reachable: s.docker }),
  ensureImage: async () => {}, resolveImageTag: async () => 'image',
  withDockerTimeout: (f: () => unknown) => f(),
  getClient: async () => {
    if (!s.docker) throw new Error('connect ECONNREFUSED /var/run/docker.sock');
    return {
      getContainer: () => ({ inspect: async () => ({ State: { Running: s.container } }), remove: async () => { s.container = false; s.log.push('container removed'); } }),
      createContainer: async () => ({ start: async () => { s.container = true; s.log.push('container started'); } }),
    };
  },
  execInside: async (_c: string, cmd: string[]) => {
    if (!s.readable) return { exitCode: 1, output: 'Unable to access interface: No such device' };
    const now = Math.round(Date.now() / 1000);
    if (cmd[0] === 'ping') return { exitCode: 0, output: '' };
    if (/arrived/.test(cmd[2])) return { exitCode: 0, output: `PROBES ${s.arrived}` };
    return { exitCode: 0, output: `${now}\npriv\tpub\t0\toff\npeer\t(none)\t1.2.3.4:51820\t0.0.0.0/0\t${now - 5}\t10\t20\t25` };
  },
}));
vi.mock('../../src/main/services/ssh', () => ({
  withSSH: async (_c: unknown, fn: (c: unknown) => unknown) => fn({}),
  runAsRoot: async (_c: unknown, script: string) => {
    if (s.sshFails?.(script)) throw new Error('Connection lost before handshake');
    if (script.includes('nft list counter')) return s.rules ? `PROBES ${s.probes}` : '';
    if (script.includes('wg genkey')) { s.pub = /PublicKey = (\S+)/.exec(script)![1]; s.up = true; s.rules = true; s.log.push('server set up'); return `PUB ${'K'.repeat(43)}=`; }
    if (script.includes('systemctl disable')) {
      const mine = /!= '([^']+)' \]/.exec(script)?.[1];
      if (mine && s.pub && s.pub !== mine) return 'OTHER yes';
      s.pub = ''; s.up = false; s.rules = false; s.log.push('server cleaned');
      return '';
    }
    return ['KERNEL Linux', 'SYSTEMD yes', 'PKG apt-get', 'WIREGUARD yes', 'OS Debian', s.pub && `PEER ${s.pub}`, s.up && 'UP yes', s.rules && 'RULES yes', ...s.used.map((p) => `USED ${p}`)].filter(Boolean).join('\n');
  },
}));
vi.mock('../../src/main/services/host-liveness', () => ({ tcpProbe: async () => ({ state: s.tcp ? 'refused' : 'silent' }), nodePageLoads: async () => true }));
vi.mock('../../src/main/services/outside-check', () => ({ sendUdp: async (_h: string, ports: number[], p: Buffer) => { if (p.toString() === 'nmrelay!') s.probes += ports.length; else if (s.udp && s.rules) s.arrived += ports.length; } }));
vi.mock('../../src/main/services/nodes', () => ({ listNodes: async () => s.nodes }));
vi.mock('../../src/main/services/wallet-scope', () => ({ ownNodes: async () => s.nodes.filter((n) => !s.mine || s.mine.includes(n.id as string)), requireWalletNode: async (id: string) => id, walletRead: (f: () => unknown) => f() }));
vi.mock('../../src/main/services/node-manager', () => ({
  nodeAnswersOnHost: async () => true,
  isDeploying: (id: string) => s.deploying.includes(id),
  setNodeHost: async (id: string, host: string) => {
    if (s.setHost[id]) return { ok: false, error: s.setHost[id] };
    s.nodes.find((n) => n.id === id)!.remoteUrl = host;
    return { ok: true };
  },
}));
vi.mock('../../src/main/services/ssh-vault', () => ({ saveLogin: async (c: unknown) => void (s.saved = c), savedLoginFor: async () => s.saved }));
const relay = await import('../../src/main/services/relay');
vi.setConfig({ testTimeout: 20_000, hookTimeout: 20_000 });

const creds = { host: IP, port: 22, username: 'root', password: 'one' } as never;
const node = (id: string, over = {}) => ({ id, moniker: id, target: 'local', port: 20000, remoteUrl: IP, ...over });
const files = async () => (await fs.readdir(path.join(s.dir, 'relay')).catch(() => [] as string[])).sort();
const block = (first: number) => ({ first, last: first + 4 });

afterEach(async () => {
  await fs.rm(s.dir, { recursive: true, force: true, maxRetries: 3 }).catch((err: unknown) => console.warn('test folder not removed', (err as Error).message));
});

beforeEach(async () => {
  Object.assign(s, {
    dir: await fs.mkdtemp(path.join(os.tmpdir(), 'relay-')), pub: '', docker: true, container: false, readable: true, up: false, rules: false, used: [], sshFails: undefined,
    probes: 0, arrived: 0, tcp: true, udp: true, nodes: [], mine: undefined, setHost: {}, saved: undefined, deploying: [], dns: [],
  });
  expect(await relay.setupRelay(creds)).toMatchObject({ ok: true });
  s.log.length = 0;
});

describe('a first setup that fails', () => {
  it('leaves no relay in the app when the line drops during the port check', async () => {
    expect(await relay.removeRelay()).toMatchObject({ ok: true });
    s.sshFails = (script) => script.includes('nft list counter');
    expect(await relay.setupRelay(creds)).toMatchObject({ ok: false });
    expect((await relay.readRelayStatus()).relay).toBeNull();
    expect(await files()).toEqual([]);
  });
  it('keeps its key when the server could not be cleaned, so the server knows it again', async () => {
    await relay.removeRelay();
    s.sshFails = (script) => script.includes('nft list counter') || script.includes('systemctl disable');
    await relay.setupRelay(creds);
    expect(await files()).toEqual(['home.key']);
    s.sshFails = undefined;
    expect(await relay.setupRelay(creds)).toMatchObject({ ok: true });
  });
});

describe('before a deploy is paid', () => {
  it('names the closed UDP ports, and passes when all are open', async () => {
    expect(await relay.relayForDeploy(IP, block(20000))).toMatch(/carries ports/);
    s.udp = false;
    await expect(relay.relayForDeploy(IP, block(20000))).rejects.toThrow(/Allow UDP ports 20000-20004 in your server provider’s firewall.*Nothing was paid\./);
  });
  it('says Repair, not firewall, when the server lost its rules', async () => {
    s.rules = false;
    await expect(relay.relayForDeploy(IP, block(20000))).rejects.toThrow(/Press Repair.*Nothing was paid/);
  });
  it('does not take a port from a program of the server', async () => {
    s.used = [22, 30002];
    await expect(relay.relayForDeploy(IP, block(30000))).rejects.toThrow('Port 30002 is already used on the relay server');
    expect(s.log).toEqual([]);
    expect((await relay.readRelayStatus()).relay?.ranges).toEqual([{ first: 20000, last: 20100 }]);
  });
  it('renews a helper of an older version first, which could not count UDP', async () => {
    await fs.writeFile(path.join(s.dir, 'relay', 'relay.sh'), 'old');
    await relay.relayForDeploy(IP, block(20000));
    expect(s.log).toContain('container started');
  });
});

describe('the check', () => {
  it.each([['rules wiped', { rules: false }], ['tunnel stopped', { up: false }], ['server reinstalled', { pub: '', up: false, rules: false }]])('%s: says Repair and does not blame the provider', async (_n, broken) => {
    Object.assign(s, broken);
    const r = await relay.recheckRelay();
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/Press Repair/);
  });
  it('tells a server that does not answer from a missing login', async () => {
    s.sshFails = () => true;
    expect(await relay.recheckRelay()).toMatchObject({ ok: false, error: expect.stringContaining('Connection lost') });
  });
  it('status is not "working" when nothing comes through', async () => {
    s.udp = false;
    expect((await relay.readRelayStatus()).state).toBe('ports-closed');
  });
});

describe('trouble on this computer', () => {
  const file = (name: string) => path.join(s.dir, 'relay', name);
  it.each(['{}', '[]', 'null', '{"publicIp":"49.43.228.6","host":"49.43.228.6","sshPort":22,"username":"root"}', '{"publicIp":'])('damaged settings %s: says so, and the same server can be set up again', async (text) => {
    await fs.writeFile(file('relay.json'), text);
    expect(await relay.readRelayStatus()).toMatchObject({ relay: null, state: 'damaged' });
    await expect(relay.repairRelay()).rejects.toThrow(/damaged.*Set up the relay again/);
    expect(await relay.setupRelay(creds)).toMatchObject({ ok: true });
    expect((await relay.readRelayStatus()).state).toBe('working');
  });
  it('a setup over damaged settings that fails does not take the running relay off the server', async () => {
    await fs.writeFile(file('relay.json'), '{}');
    s.sshFails = (script) => script.includes('nft list counter');
    expect(await relay.setupRelay(creds)).toMatchObject({ ok: false });
    expect(s.log).not.toContain('server cleaned');
  });
  it.each(['', 'rubbish'])('a lost key (%j) is made again, and the server is only taken over when confirmed', async (text) => {
    if (text) await fs.writeFile(file('home.key'), text);
    else await fs.rm(file('home.key'));
    s.saved = creds;
    expect(await relay.repairRelay()).toMatchObject({ ok: false, error: expect.stringContaining('already relays for another computer') });
    expect(await relay.repairRelay(undefined, { replace: true })).toMatchObject({ ok: true });
  });
  it('a helper that cannot be asked is not "Docker is off"', async () => {
    s.readable = false;
    expect((await relay.readRelayStatus()).state).toBe('stopped');
    s.docker = false;
    expect((await relay.readRelayStatus()).state).toBe('docker-off');
  });
  it('the check names the stopped helper, or Docker, and not the provider', async () => {
    s.container = false;
    expect(await relay.recheckRelay()).toMatchObject({ ok: false, error: expect.stringContaining('relay program on this computer') });
    s.docker = false;
    expect(await relay.recheckRelay()).toMatchObject({ ok: false, error: expect.stringContaining('Docker is not running') });
  });
});

describe('removal', () => {
  it('touches nothing while Docker is off', async () => {
    s.docker = false;
    expect(await relay.removeRelay()).toMatchObject({ ok: false, error: expect.stringContaining('Docker is not running') });
    expect(s.log).toEqual([]);
    expect((await files())).toContain('relay.json');
  });
  it('does not wait for a node whose bond is on its way back, of any wallet', async () => {
    s.nodes = [node('gone', { removalStage: 'unbonding' }), node('other', { removalStage: 'unbonding' })];
    s.mine = ['gone'];
    s.setHost = { gone: 'No such container' };
    expect((await relay.readRelayStatus()).nodeIds).toEqual([]);
    expect(await relay.removeRelay({ newHost: '198.51.100.1' })).toMatchObject({ ok: true, moved: 0 });
  });
  it('moves every node it can, and can be repeated for the rest', async () => {
    s.nodes = [node('a'), node('b')];
    s.setHost = { a: 'no answer' };
    const r = await relay.removeRelay({ newHost: '198.51.100.1' });
    expect(r).toMatchObject({ ok: false, moved: 1, error: expect.stringMatching(/Remove the relay again.*"a": no answer/) });
    expect(s.nodes[1].remoteUrl).toBe('198.51.100.1');
    s.setHost = {};
    expect(await relay.removeRelay({ newHost: '198.51.100.1' })).toMatchObject({ ok: true, moved: 1 });
    expect(await files()).toEqual([]);
  });
  it('says when the server is the obstacle, and ends without it', async () => {
    s.sshFails = () => true;
    expect(await relay.removeRelay()).toMatchObject({ ok: false, serverFailed: true });
    expect(await relay.removeRelay({ forgetServer: true })).toMatchObject({ ok: true, serverCleaned: false });
  });
});

describe('another computer took the server over', () => {
  beforeEach(() => { s.pub = 'another computer'; });
  it('a removal here leaves the relay of that computer alone', async () => {
    const r = await relay.removeRelay();
    expect(s.log).not.toContain('server cleaned');
    expect(s.pub).toBe('another computer');
    expect(r).toMatchObject({ ok: true, serverCleaned: false, error: expect.stringContaining('another computer') });
    expect(await files()).toEqual([]);
  });
});

describe('the server has a new address', () => {
  const NEW = '34.60.1.2';
  const there = { ...(creds as object), host: NEW } as never;
  it('entered by name: Repair moves the nodes along', async () => {
    await relay.removeRelay();
    s.dns = [IP];
    const named = { ...(creds as object), host: 'relay.example.com' } as never;
    expect(await relay.setupRelay(named)).toMatchObject({ ok: true });
    s.nodes = [node('a'), node('elsewhere', { remoteUrl: '198.51.100.9' })];
    s.dns = [NEW];
    expect(await relay.repairRelay(named)).toMatchObject({ ok: true, relay: { publicIp: NEW } });
    expect(s.nodes.map((n) => n.remoteUrl)).toEqual([NEW, '198.51.100.9']);
  });
  it('entered by number: Repair with the new one knows the server by its key', async () => {
    s.nodes = [node('a')];
    s.saved = creds;
    expect(await relay.repairRelay(there)).toMatchObject({ ok: true, relay: { publicIp: NEW, host: NEW } });
    expect(s.nodes[0].remoteUrl).toBe(NEW);
    expect(s.saved).toMatchObject({ host: NEW });
  });
  it('a different server is still refused', async () => {
    s.pub = '';
    const r = await relay.repairRelay(there).catch((e: Error) => ({ error: e.message }));
    expect(r.error).toContain('already uses the relay');
    expect(s.log).toEqual([]);
    expect((await relay.readRelayStatus()).relay?.publicIp).toBe(IP);
  });
  it('a node that could not be moved stays a node of the relay, and the next Repair moves it', async () => {
    s.nodes = [node('a')];
    s.setHost = { a: 'no answer' };
    expect(await relay.repairRelay(there)).toMatchObject({ ok: false, error: expect.stringContaining('no answer') });
    expect((await relay.readRelayStatus()).nodeIds).toEqual(['a']);
    s.setHost = {};
    expect(await relay.repairRelay(there)).toMatchObject({ ok: true });
    expect(s.nodes[0].remoteUrl).toBe(NEW);
  });
});

it('is not removed under a node that is being deployed', async () => {
  s.nodes = [node('paying')];
  s.deploying = ['paying'];
  expect(await relay.removeRelay({ newHost: '198.51.100.1' })).toMatchObject({ ok: false, error: expect.stringContaining('still being deployed') });
  expect(s.log).toEqual([]);
});

it('a new password given in Repair replaces the saved one', async () => {
  s.saved = creds;
  await relay.repairRelay({ ...(creds as object), password: 'two' } as never);
  expect(s.saved).toMatchObject({ password: 'two' });
});

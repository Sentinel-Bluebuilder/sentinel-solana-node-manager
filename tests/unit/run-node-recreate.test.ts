import { beforeEach, describe, expect, it, vi } from 'vitest';
import os from 'node:os';
import path from 'node:path';

// A node on this computer gets a new container on every price or protocol change. Docker Desktop failing or quitting
// at any step of that must leave the node with a container: the old one or the new one (round 3, D1).

interface Box { id: string; name: string; running: boolean; ports: string[] }
const d = vi.hoisted(() => ({
  boxes: [] as Box[],
  calls: [] as string[],
  /** The engine stops answering at this call (1 = the first), for good. */
  dieAt: 0,
  /** The call refuses with this error instead, and the engine stays up. */
  failAt: 0,
  ids: 0,
  /** What the last create and every remove were asked for. */
  created: undefined as undefined | Record<string, unknown>,
  removeOpts: [] as unknown[],
}));

vi.mock('electron', () => ({ app: { getPath: () => '/tmp/snm-run-node' } }));
vi.mock('../../src/main/services/logger', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('../../src/main/services/settings', () => ({ getSettings: async () => ({ dockerSocket: '/fake.sock' }) }));
vi.mock('dockerode', () => {
  const step = async <T>(what: string, run: () => T): Promise<T> => {
    d.calls.push(what);
    if (d.dieAt && d.calls.length >= d.dieAt) throw new Error('connect ECONNREFUSED /var/run/docker.sock');
    if (d.failAt === d.calls.length) throw new Error(`(HTTP code 500) server error - ${what} failed`);
    return run();
  };
  const find = (ref: string): Box => {
    const b = d.boxes.find((x) => x.id === ref || x.name === ref);
    if (!b) throw new Error(`(HTTP code 404) no such container - No such container: ${ref}`);
    return b;
  };
  const handle = (ref: string) => ({
    get id() {
      return find(ref).id;
    },
    remove: (o: unknown) => (d.removeOpts.push(o), step(`remove ${ref}`, () => void (d.boxes = d.boxes.filter((x) => x !== find(ref))))),
    rename: ({ name }: { name: string }) =>
      step(`rename ${ref}`, () => {
        if (d.boxes.some((x) => x.name === name)) throw new Error(`(HTTP code 409) Conflict. The name "/${name}" is already in use`);
        find(ref).name = name;
      }),
    start: () =>
      step(`start ${ref}`, () => {
        const me = find(ref);
        if (d.boxes.some((x) => x !== me && x.running && x.ports.some((p) => me.ports.includes(p)))) throw new Error('port is already allocated');
        me.running = true;
      }),
  });
  return {
    default: class {
      ping = () => step('ping', () => 'OK');
      version = () => step('version', () => ({ Version: '29', Os: 'linux' }));
      getContainer = (ref: string) => handle(ref);
      getImage = () => ({ inspect: () => step('image', () => ({ Config: { Entrypoint: ['sentinel-dvpnd'] } })) });
      createContainer = (o: { name: string; HostConfig: { PortBindings: Record<string, unknown> } }) =>
        step(`create ${o.name}`, () => {
          d.created = o as unknown as Record<string, unknown>;
          if (d.boxes.some((x) => x.name === o.name)) throw new Error(`(HTTP code 409) Conflict. The container name "/${o.name}" is already in use`);
          const b = { id: `id${(d.ids += 1)}`, name: o.name, running: false, ports: Object.keys(o.HostConfig.PortBindings) };
          d.boxes.push(b);
          return handle(b.id);
        });
    },
  };
});

const { containerName, runNode } = await import('../../src/main/services/docker');
const ID = '00000000-0000-4000-8000-0000000000d1';
const NAME = containerName(ID);
const run = () => runNode({ nodeId: ID, hostDataDir: path.join(os.tmpdir(), 'snm-run-node'), ports: [41000, 41001], imageTag: 'node-manager/dvpnd:t', cmd: ['start'] });

beforeEach(() => {
  Object.assign(d, { boxes: [{ id: 'old', name: NAME, running: true, ports: ['41000/tcp'] }], calls: [], dieAt: 0, failAt: 0, ids: 0, created: undefined, removeOpts: [] });
});

describe('what the new container is made with', () => {
  it('every port for TCP and UDP, the node folder, the tunnel device, restart, and its node label', async () => {
    await run();
    const o = d.created as { Labels: Record<string, string>; ExposedPorts: Record<string, unknown>; HostConfig: Record<string, unknown> };
    expect(Object.keys(o.ExposedPorts).sort()).toEqual(['41000/tcp', '41000/udp', '41001/tcp', '41001/udp']);
    expect(o.HostConfig.PortBindings).toEqual({
      '41000/tcp': [{ HostPort: '41000' }], '41000/udp': [{ HostPort: '41000' }],
      '41001/tcp': [{ HostPort: '41001' }], '41001/udp': [{ HostPort: '41001' }],
    });
    expect(o.Labels).toEqual({ 'sentinel-sol.node-id': ID });
    expect(o.HostConfig.RestartPolicy).toEqual({ Name: 'unless-stopped' });
    expect(o.HostConfig.CapAdd).toEqual(['NET_ADMIN', 'NET_RAW']);
    expect(o.HostConfig.Devices).toEqual([{ PathOnHost: '/dev/net/tun', PathInContainer: '/dev/net/tun', CgroupPermissions: 'rwm' }]);
    expect((o.HostConfig.Binds as string[])[0]).toMatch(/snm-run-node:/);
    expect((o.HostConfig.LogConfig as { Type: string }).Type).toBe('json-file');
    expect(o).toMatchObject({ Tty: false, AttachStdout: true, AttachStderr: true });
  });

  it('a container is removed even while it runs', async () => {
    await run();
    expect(d.removeOpts.length).toBeGreaterThan(0);
    for (const o of d.removeOpts) expect(o).toEqual({ force: true });
  });

  it('removing the old one refused (not "no such container"): stops there with Docker\'s own error, nothing renamed', async () => {
    d.failAt = 4; // remove -next (404), image, create, remove old
    await expect(run()).rejects.toThrow(/remove .* failed/);
    expect(d.calls.some((c) => c.startsWith('rename'))).toBe(false);
    expect(d.boxes.find((b) => b.name === NAME)).toMatchObject({ id: 'old', running: true });
  });
});

describe('a new container for a local node', () => {
  it('replaces the old one: one container, by the node name, running', async () => {
    const id = await run();
    expect(d.boxes).toEqual([expect.objectContaining({ id, name: NAME, running: true })]);
  });

  it('a container left half made by an earlier run is cleared first', async () => {
    d.boxes.push({ id: 'stale', name: `${NAME}-next`, running: false, ports: [] });
    await run();
    expect(d.boxes.map((b) => b.name)).toEqual([NAME]);
  });

  it('Docker quits or refuses at any call: the node still has a container by its name, and the next run finishes', async () => {
    const steps = (await run(), d.calls.length);
    const bad: string[] = [];
    for (const mode of ['dies', 'refuses'] as const) {
      for (let at = 1; at <= steps; at += 1) {
        Object.assign(d, { boxes: [{ id: 'old', name: NAME, running: true, ports: ['41000/tcp'] }], calls: [], dieAt: mode === 'dies' ? at : 0, failAt: mode === 'refuses' ? at : 0 });
        const out = await run().then(() => 'ok', (e: Error) => e.message);
        const call = d.calls[at - 1];
        const named = d.boxes.filter((b) => b.name === NAME);
        // The old one may go only once the new one exists, and then the new one takes the name.
        const kept = named.length === 1 || d.boxes.some((b) => b.name === `${NAME}-next`);
        if (!kept) bad.push(`${mode} at ${call}: ${JSON.stringify(d.boxes)} (${out})`);
        Object.assign(d, { dieAt: 0, failAt: 0, calls: [] });
        await run();
        if (d.boxes.length !== 1 || d.boxes[0]!.name !== NAME || !d.boxes[0]!.running) bad.push(`${mode} at ${call}, then again: ${JSON.stringify(d.boxes)}`);
      }
    }
    expect(bad).toEqual([]);
  });

  it('Docker refuses before the old one is removed: the old one is untouched and still running', async () => {
    for (const fail of ['create', 'image']) {
      Object.assign(d, { boxes: [{ id: 'old', name: NAME, running: true, ports: ['41000/tcp'] }], calls: [], failAt: 0 });
      const steps = (await run(), d.calls);
      const at = steps.findIndex((c) => c.startsWith(fail)) + 1;
      if (!at) continue; // the image is read on a Mac only
      Object.assign(d, { boxes: [{ id: 'old', name: NAME, running: true, ports: ['41000/tcp'] }], calls: [], failAt: at });
      await expect(run()).rejects.toThrow();
      expect(d.boxes.find((b) => b.id === 'old')).toEqual({ id: 'old', name: NAME, running: true, ports: ['41000/tcp'] });
    }
  });
});

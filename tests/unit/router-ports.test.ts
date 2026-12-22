// ─── Home-router forwards: capped, written down, closed with their node, never another computer's (audit 2026-12-16) ───
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

type Mapping = { protocol: 'tcp' | 'udp'; public: { port: number }; private: { host: string; port: number }; description: string };
const h = vi.hoisted(() => ({ dir: '', mappings: [] as Mapping[], refuseUnmap: 0, created: 0 }));

vi.mock('electron', () => ({ app: { getPath: () => h.dir } }));
vi.mock('../../src/main/services/logger', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('@xmcl/nat-api', () => ({
  createUpnpClient: async () => {
    h.created += 1;
    return {
      destroy: () => undefined,
      findGateway: async () => ({ device: {}, address: { address: '192.168.1.20' } }),
      getMappings: async (filter?: { description?: string }) => h.mappings.filter((m) => !filter?.description || m.description === filter.description),
      map: async (e: { protocol: 'tcp' | 'udp'; public: number; private: number; description: string }) => {
        h.mappings.push({ protocol: e.protocol, public: { port: e.public }, private: { host: '192.168.1.20', port: e.private }, description: e.description });
      },
      unmap: async (e: { protocol: string; public: number }) => {
        if (h.refuseUnmap > 0) {
          h.refuseUnmap -= 1;
          throw new Error('router said no');
        }
        h.mappings = h.mappings.filter((m) => !(m.protocol === e.protocol && m.public.port === e.public && m.private.host === '192.168.1.20'));
      },
    };
  },
}));

const ports = await import('../../src/main/services/router-ports');

afterEach(async () => {
  await fs.promises.rm(h.dir, { recursive: true, force: true, maxRetries: 3 }).catch((err: unknown) => console.warn('test folder not removed', (err as Error).message));
});

beforeEach(() => {
  h.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'snm-router-'));
  h.mappings = [];
  h.refuseUnmap = 0;
  h.created = 0;
});

it('refuses to forward more than a node needs', async () => {
  const r = await ports.openRouterPorts({ first: 1024, last: 65535 });
  expect(r.ok).toBe(false);
  expect(h.mappings).toEqual([]);
  expect(h.created).toBe(0);
});

it('closes a removed node\'s forwards, and asks the router nothing when it opened none', async () => {
  expect(await ports.closeRouterPortsIfOpened({ first: 41000, last: 41004 })).toBeUndefined();
  expect(h.created).toBe(0);
  expect((await ports.openRouterPorts({ first: 41000, last: 41004 })).ok).toBe(true);
  expect(h.mappings).toHaveLength(10);
  const closed = await ports.closeRouterPortsIfOpened({ first: 41000, last: 41004 });
  expect(closed).toEqual({ ok: true, closed: 10 });
  expect(h.mappings).toEqual([]);
  expect(await ports.closeRouterPortsIfOpened({ first: 41000, last: 41004 })).toBeUndefined();
});

it('never removes the same ports forwarded to another computer of the house', async () => {
  h.mappings.push({ protocol: 'tcp', public: { port: 41000 }, private: { host: '192.168.1.33', port: 41000 }, description: 'Sentinel node' });
  const r = await ports.closeRouterPorts({ first: 41000, last: 41000 });
  expect(r).toEqual({ ok: true, closed: 0 });
  expect(h.mappings).toHaveLength(1);
});

it('reports the ports it did close when the router refuses some', async () => {
  await ports.openRouterPorts({ first: 41000, last: 41001 });
  h.refuseUnmap = 1;
  const r = await ports.closeRouterPorts({ first: 41000, last: 41001 });
  expect(r.ok).toBe(false);
  expect(r.closed).toBe(3);
  // Still written down, so the next removal or click tries again.
  expect(await ports.closeRouterPortsIfOpened({ first: 41000, last: 41001 })).toEqual({ ok: true, closed: 1 });
});

// ─── The address the deploy form's port check probes (worker B finding, fixed 2026-12-16) ───
import { beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ answers: {} as Record<string, Array<{ address: string; family: number }>>, lookups: 0 }));
vi.mock('node:dns/promises', () => {
  const lookup = async (name: string) => {
    h.lookups += 1;
    const found = h.answers[name];
    if (!found) throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${name}`), { code: 'ENOTFOUND' });
    return found;
  };
  return { default: { lookup }, lookup };
});
vi.mock('electron', () => ({ app: { getPath: () => '/tmp/snm-test' } }));
vi.mock('../../src/main/services/logger', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const { probeTarget } = await import('../../src/main/services/server-reach');

beforeEach(() => {
  h.answers = {};
  h.lookups = 0;
});

it('probes an IP address as it is, without a lookup', async () => {
  expect(await probeTarget('34.1.2.3')).toEqual({ ip: '34.1.2.3' });
  expect(h.lookups).toBe(0);
});

it.each([
  ['localhost.', '127.0.0.1'],
  ['10.0.0.1.nip.io', '10.0.0.1'],
  ['router.example.com', '192.168.1.1'],
])('refuses %s, which leads to %s', async (name, ip) => {
  h.answers[name] = [{ address: ip, family: 4 }];
  expect(await probeTarget(name)).toEqual({ message: expect.stringContaining('not a public address') });
});

it('refuses a name with one private answer among public ones (the next lookup could pick it)', async () => {
  h.answers['mixed.example.com'] = [{ address: '34.1.2.3', family: 4 }, { address: '10.1.1.1', family: 4 }];
  expect(await probeTarget('mixed.example.com')).toHaveProperty('message');
});

it('probes the public address a name leads to, looked up once', async () => {
  h.answers['node.example.com'] = [{ address: '34.1.2.3', family: 4 }];
  expect(await probeTarget('node.example.com')).toEqual({ ip: '34.1.2.3' });
  expect(h.lookups).toBe(1);
});

it('refuses a name that is not found', async () => {
  expect(await probeTarget('nothing.invalid')).toEqual({ message: expect.stringContaining('was not found') });
});

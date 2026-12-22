// ─── Names recovered from a server or a memo (worker B finding, fixed 2026-12-16) ───
import { expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/snm-test', getVersion: () => '0.0.0', on: () => undefined, isPackaged: false },
  safeStorage: { isEncryptionAvailable: () => false },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('../../src/main/services/logger', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const { RECOVERED_NAME_MAX, buildAdoptedNode, recoveredName } = await import('../../src/main/services/adopt');

/** Written as codes: the characters themselves would turn this file's own text around. */
const ch = (code: number): string => String.fromCodePoint(code);
const [LRE, PDF, RLO, LRI, RLI, FSI, PDI] = [0x202a, 0x202c, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069].map(ch);

it('takes out the characters that turn text around, and control characters', () => {
  expect(recoveredName(`node${RLO}evil${PDF} one`)).toBe('node evil one');
  expect(recoveredName(`a${LRI}b${RLI}c${FSI}d${PDI}e${LRE}f`)).toBe('a b c d e f');
  expect(recoveredName(`line1\nline2${ch(0)}${ch(0x1b)}[31m`)).toBe('line1 line2 [31m');
  expect(recoveredName(`  Frankfurt ${ch(0x2605)} 1  `)).toBe(`Frankfurt ${ch(0x2605)} 1`);
});

it('caps the length, by characters', () => {
  expect([...recoveredName(ch(0xfc).repeat(500))]).toHaveLength(RECOVERED_NAME_MAX);
});

it('falls back to the server\'s name when nothing is left', () => {
  expect(recoveredName(`${RLO}${LRI} `)).toBe('');
  expect(recoveredName(undefined)).toBe('');
  const node = buildAdoptedNode({
    id: '0b7c1d2e-3f40-4a5b-8c6d-7e8f9a0b1c2d',
    creds: { host: '34.1.2.3', port: 22, username: 'root', password: 'x' },
    operator: '9enW4xCJrmytnEC6VsJYPbcT2ng3QTUwUkAHSrKR9Xrj',
    config: '',
    chain: { address: 'PDA', status: 1, uri: 'https://34.1.2.3:20000', country: 'DE', protocols: 1, prices: { perGb: 1, perHour: 1, leasePerHour: 1 }, openedAt: 1_760_000_000 },
    running: true,
    moniker: `${RLO}${PDF}`,
  } as never);
  expect(node.moniker).toBe('Recovered node 34.1.2.3');
});

it('keeps where the node\'s folder was found, for a removal under another login (worker A sweep 2026-12-16)', () => {
  const base = {
    id: '0b7c1d2e-3f40-4a5b-8c6d-7e8f9a0b1c2d',
    creds: { host: '34.1.2.3', port: 22, username: 'ubuntu', password: 'x' },
    operator: '9enW4xCJrmytnEC6VsJYPbcT2ng3QTUwUkAHSrKR9Xrj',
    config: '',
    chain: { address: 'PDA', status: 1, uri: 'https://34.1.2.3:20000', country: 'DE', protocols: 1, prices: { perGb: 1, perHour: 1, leasePerHour: 1 }, openedAt: 1_760_000_000 },
    running: true,
  };
  const home = '/home/ubuntu/.dvpnd-nodes/0b7c1d2e-3f40-4a5b-8c6d-7e8f9a0b1c2d';
  expect(buildAdoptedNode({ ...base, homeOnHost: home } as never)).toMatchObject({ homeOnHost: home, homeHost: '34.1.2.3' });
  expect(buildAdoptedNode(base as never)).not.toHaveProperty('homeOnHost');
});

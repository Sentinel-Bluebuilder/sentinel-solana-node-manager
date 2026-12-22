// ─── Commands that pay are paced on the command line like in the window (worker B finding, fixed 2026-12-16) ───
import { expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ sent: 0 }));
const WALLET = '9enW4xCJrmytnEC6VsJYPbcT2ng3QTUwUkAHSrKR9Xrj';

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/snm-test', getVersion: () => '0.0.0', on: () => undefined, isPackaged: false },
  safeStorage: { isEncryptionAvailable: () => false },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('../../src/main/services/logger', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('../../src/main/services/store', () => ({ readStore: async () => ({ wallet: { address: WALLET }, nodes: [] }), writeStore: vi.fn() }));
vi.mock('../../src/main/services/wallet', async (original) => ({
  ...(await original<typeof import('../../src/main/services/wallet')>()),
  sendTokens: async () => {
    h.sent += 1;
    return { ok: true, txHash: `tx${h.sent}` };
  },
}));

const { COMMAND_PACE, MAIN_COMMANDS, runCommand } = await import('../../src/main/services/cli-registry');

it('every paced name is a command', () => {
  const names = new Set(MAIN_COMMANDS.map((c) => c.name));
  for (const name of Object.keys(COMMAND_PACE)) expect(names.has(name), name).toBe(true);
});

it('wallet.send: five at once, then refused, never ten a second', async () => {
  const line = `wallet.send --to ${WALLET} --amount 1`;
  const results = [];
  for (let i = 0; i < 8; i++) results.push(await runCommand(line, WALLET));
  expect(h.sent).toBe(5);
  expect(results.slice(5).every((r) => !r.ok && /too often/.test(r.error ?? ''))).toBe(true);
});

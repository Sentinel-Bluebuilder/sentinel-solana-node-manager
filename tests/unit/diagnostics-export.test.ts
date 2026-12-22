import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import AdmZip from 'adm-zip';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

// ─── The diagnostics bundle is sent to other people: no RPC key or phrase may ride along in an event text ───

const WALLET = '9enW4xCJrmytnEC6VsJYPbcT2ng3QTUwUkAHSrKR9Xrj';
const NODE = '11111111-1111-4111-8111-111111111111';
const KEY = 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6';
let tmp: string;
const wallet = { address: WALLET, createdAt: '2026-12-01T00:00:00.000Z', secretKind: 'mnemonic' };
const store = {
  wallet,
  nodes: [{ id: NODE, moniker: 'alpha', target: 'remote', status: 'error', operatorAddress: WALLET, host: '203.0.113.9', port: 7777, createdAt: '2026-12-01T00:00:00.000Z' }],
  nodeWallets: { [NODE]: WALLET },
  verifiedNodeWallets: {},
  retiredNodeOwners: {},
  testChannels: [],
  events: [
    {
      id: 'e1', kind: 'deploy-failed', title: 'Deploy failed: alpha', timestamp: '2026-12-16T00:00:00.000Z', wallet: WALLET, relatedNodeId: NODE,
      subtitle: `On 203.0.113.9: Post "https://devnet.helius-rpc.com/?api-key=${KEY}": dial tcp: i/o timeout`,
    },
    {
      id: 'e2', kind: 'specs-publish-failed', title: 'Specs publish failed: alpha', timestamp: '2026-12-16T00:00:01.000Z', wallet: WALLET, relatedNodeId: NODE,
      subtitle: `Post "https://solana-devnet.quiknode.pro/${KEY}/": EOF`,
    },
  ],
};

vi.mock('electron', () => ({ app: { getPath: () => tmp, getVersion: () => '0.0.0' } }));
vi.mock('../../src/main/services/store', () => ({ readStore: async () => store }));
vi.mock('../../src/main/services/background', () => ({ rpcUsageToday: async () => ({ fromMemory: 0, servers: [] }) }));
vi.mock('../../src/main/services/settings', () => ({
  getSettings: async () => ({ rpcUrls: [] }),
  redactSettings: (s: unknown) => s,
}));

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'sentinel-diagnostics-'));
});
afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

it('scrubs RPC keys out of event texts and keeps the rest readable', async () => {
  const { writeDiagnosticsZip } = await import('../../src/main/services/diagnostics');
  const target = path.join(tmp, 'diag.zip');
  await writeDiagnosticsZip(target, store.wallet as never);
  const body = new AdmZip(target).readAsText('store.json');
  expect(body).not.toContain(KEY);
  const saved = JSON.parse(body) as { events?: unknown; eventsLast50: Array<{ subtitle: string; title: string }>; nodes: Array<{ moniker: string }> };
  expect(saved.eventsLast50.map((e) => e.title)).toEqual(['Deploy failed: alpha', 'Specs publish failed: alpha']);
  expect(saved.eventsLast50[0].subtitle).toContain('devnet.helius-rpc.com');
  expect(saved.eventsLast50[0].subtitle).toContain('i/o timeout');
  expect(saved.nodes[0].moniker).toBe('alpha');
});

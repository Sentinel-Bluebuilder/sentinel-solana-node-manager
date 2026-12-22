// ─── RPC keys in a URL path never reach a log or a watcher (audit 2026-12-16) ───
import { expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => '' }, BrowserWindow: { getAllWindows: () => [] } }));
vi.mock('../../src/main/services/cli-registry', () => ({ runCommand: vi.fn() }));
vi.mock('../../src/main/services/store', () => ({ readStore: vi.fn() }));
vi.mock('../../src/main/services/app-password', () => ({ passwordOn: () => false, checkPassword: vi.fn(), onSignOut: () => () => undefined }));
vi.mock('../../src/main/services/logger', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() } }));

import { redactUrlKeys } from '../../src/main/services/redact-phrase';
import { scrubSecrets } from '../../src/main/services/cli-server';

const KEY = 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0';

it('hides keys kept in the path of provider URLs', () => {
  expect(redactUrlKeys(`rpc https://dark-x.solana-devnet.quiknode.pro/${KEY}/ failed`)).toBe('rpc https://dark-x.solana-devnet.quiknode.pro/<redacted>/ failed');
  expect(redactUrlKeys(`wss://solana-devnet.g.alchemy.com/v2/${KEY}`)).toBe('wss://solana-devnet.g.alchemy.com/v2/<redacted>');
  expect(scrubSecrets(`settings.set --rpc https://rpc.ankr.com/solana_devnet/${KEY}`)).not.toContain(KEY);
});

it('keeps public links and short paths whole', () => {
  const tx = 'https://explorer.solana.com/tx/5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW?cluster=devnet';
  expect(redactUrlKeys(tx)).toBe(tx);
  expect(redactUrlKeys('https://api.devnet.solana.com/')).toBe('https://api.devnet.solana.com/');
  expect(redactUrlKeys('https://203.0.113.9:41000/v1/metadata')).toBe('https://203.0.113.9:41000/v1/metadata');
});

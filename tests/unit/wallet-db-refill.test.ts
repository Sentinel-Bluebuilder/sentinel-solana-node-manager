// The wallet view of the ledgers (wallet-db.ts) holds the wallet's node ids in a temp table. Each scoped read builds a
// new Set of the same ids (wallet-scope.ts scopeFor), and the table was emptied and filled again on every read: 1,000
// inserts per screen or CLI read for a wallet with 1,000 nodes (data efficiency pass 3).
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
let ids: ReadonlySet<string> | undefined;
vi.mock('../../src/main/services/wallet-scope', () => ({ scopedNodeIds: () => ids }));
vi.mock('../../src/main/services/logger', () => ({ log: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() } }));

let dir: string | undefined;
afterEach(() => {
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

describe('the wallet view of the ledgers', () => {
  it('fills its node list again only when the wallet\'s nodes change, not on every read', async () => {
    const Database = require('better-sqlite3');
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wallet-db-'));
    const main = new Database(path.join(dir, 'm.sqlite'));
    main.exec('CREATE TABLE node_samples (node_id TEXT, ts INTEGER)');
    const { walletView, closeWalletView } = await import('../../src/main/services/wallet-db');
    const nodes = Array.from({ length: 1000 }, (_, i) => `node-${i}`);
    let inserts = 0;
    const prepare = Database.prototype.prepare;
    Database.prototype.prepare = function (sql: string, ...rest: unknown[]) {
      const stmt = prepare.call(this, sql, ...rest);
      if (!/INSERT INTO temp\.wallet_nodes/.test(sql)) return stmt;
      const run = stmt.run.bind(stmt);
      stmt.run = (...a: unknown[]) => (inserts++, run(...a));
      return stmt;
    };
    try {
      for (let read = 0; read < 50; read++) {
        ids = new Set(nodes); // a new Set each read, as each scoped read builds
        walletView(main);
      }
      expect(inserts).toBe(1000);
      ids = new Set([...nodes, 'node-new']);
      const v = walletView(main);
      expect(inserts).toBe(2001);
      expect((v.prepare('SELECT COUNT(*) c FROM temp.wallet_nodes').get() as { c: number }).c).toBe(1001);
    } finally {
      Database.prototype.prepare = prepare;
      closeWalletView();
      main.close();
    }
  });
});

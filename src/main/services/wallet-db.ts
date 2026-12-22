import { flushWrites } from './write-batch';
import Database from 'better-sqlite3';
import { scopedNodeIds } from './wallet-scope';

/**
 * The ledgers as the signed-in wallet sees them. Every table with a `node_id` is covered by a view of the same
 * name without the other wallets' nodes, on a second, read-only connection, so every question to the ledgers is
 * filtered here and none can be forgotten. Recording keeps using the whole file.
 *
 * Totals over all nodes (`use_hours`, `earn_dayhours`) name no node and cannot be filtered: their readers ask
 * `isWalletView` and add up the nodes instead.
 */
let view: { of: Database.Database; db: Database.Database; schemaVersion: number; allowed?: ReadonlySet<string> } | undefined;

export function closeWalletView(): void {
  view?.db.close();
  view = undefined;
}

export function walletView(handle: Database.Database): Database.Database {
  const allowed = scopedNodeIds();
  if (!allowed) return handle;
  // A second connection sees only what is committed.
  flushWrites();
  if (view && view.of !== handle) {
    closeWalletView();
  }
  if (!view) {
    const db = new Database(handle.name, { readonly: true });
    // Same page cache as the main connection, no memory map (metrics.ts getDB, DB9).
    db.pragma('cache_size = -32768');
    db.exec('CREATE TEMP TABLE wallet_nodes (id TEXT PRIMARY KEY) WITHOUT ROWID');
    view = { of: handle, db, schemaVersion: -1 };
  }
  const { db } = view;
  // The ledgers create their tables when they are first used, so there can be new ones since the last question.
  const schemaVersion = db.pragma('main.schema_version', { simple: true }) as number;
  if (schemaVersion !== view.schemaVersion) {
    const names = (db.prepare("SELECT name FROM main.sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((r) => r.name);
    for (const name of names) {
      const columns = db.pragma(`main.table_info("${name}")`) as Array<{ name: string }>;
      if (!columns.some((c) => c.name === 'node_id')) continue;
      db.exec(`DROP VIEW IF EXISTS temp."${name}"; CREATE TEMP VIEW "${name}" AS SELECT * FROM main."${name}" WHERE node_id IN (SELECT id FROM temp.wallet_nodes)`);
    }
    view.schemaVersion = schemaVersion;
  }
  // Each scoped read brings a new Set of the same ids: refilled only when the ids differ (50 reads of a wallet with
  // 1,000 nodes inserted 50,000 rows; wallet-db-refill.test.ts, data efficiency pass 3).
  const known = view.allowed;
  if (!known || known.size !== allowed.size || [...allowed].some((id) => !known.has(id))) {
    const replace = db.transaction(() => {
      db.exec('DELETE FROM temp.wallet_nodes');
      const add = db.prepare('INSERT INTO temp.wallet_nodes (id) VALUES (?)');
      for (const id of allowed) add.run(id);
    });
    replace();
    view.allowed = allowed;
  }
  return db;
}

/** Whether this connection leaves out other wallets' nodes. */
export const isWalletView = (handle: Database.Database): boolean => view?.db === handle;

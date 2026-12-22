// ─── Kept statements ───
// Preparing a statement parses and plans it: the per-minute writers prepared the same ones every round (5 a node a
// minute; db-growth.test.ts, data efficiency pass 3). Kept per connection, by text; a closed connection's go with it.
import type Database from 'better-sqlite3';

const kept = new WeakMap<Database.Database, Map<string, Database.Statement>>();

export function statement(handle: Database.Database, text: string): Database.Statement {
  let known = kept.get(handle);
  if (!known) kept.set(handle, (known = new Map()));
  let st = known.get(text);
  if (!st) known.set(text, (st = handle.prepare(text)));
  return st;
}

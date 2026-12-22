import Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';

// A restart can end a provider's lease (W9): the node page names the open ones before a change.

const h = vi.hoisted(() => ({ db: null as null | Database.Database, debug: [] as string[] }));
vi.mock('../../src/main/services/logger', () => ({ log: { debug: (m: string) => h.debug.push(m), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('../../src/main/services/earnings', () => ({ earningsDb: () => h.db }));

const { openLeaseCount } = await import('../../src/main/services/lease-guard');

describe('open leases of a node', () => {
  it('counts the leases that have not ended and are not closing; 0 without a record', () => {
    expect(openLeaseCount('n1')).toBe(0);
    h.db = new Database(':memory:');
    expect(openLeaseCount('n1')).toBe(0); // no lease was ever read: no table yet
    h.db.exec('CREATE TABLE sub_leases (address TEXT PRIMARY KEY, node_id TEXT, closing INTEGER, ended_at INTEGER)');
    const add = h.db.prepare('INSERT INTO sub_leases VALUES (?, ?, ?, ?)');
    add.run('a', 'n1', 0, null);
    add.run('b', 'n1', 0, null);
    add.run('c', 'n1', 1, null);
    add.run('d', 'n1', 0, 1);
    add.run('e', 'n2', 0, null);
    expect(openLeaseCount('n1')).toBe(2);
    expect(openLeaseCount('n2')).toBe(1);
    expect(openLeaseCount('n3')).toBe(0);
  });
});

describe('a lease record that cannot be read', () => {
  it('a record of another layout counts 0 and is noted in the log; a missing table is not', () => {
    h.db = new Database(':memory:');
    h.debug.length = 0;
    expect(openLeaseCount('n1')).toBe(0);
    expect(h.debug).toEqual([]);
    h.db.exec('CREATE TABLE sub_leases (address TEXT PRIMARY KEY, node_id TEXT)');
    expect(openLeaseCount('n1')).toBe(0);
    expect(h.debug).toEqual(['open leases not counted']);
  });

  it('no record at all counts 0 without touching it', () => {
    h.db = null;
    expect(openLeaseCount('n1')).toBe(0);
  });
});

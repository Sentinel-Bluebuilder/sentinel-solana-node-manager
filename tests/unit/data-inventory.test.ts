import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// ─── Every kept object is in docs/DATA-INVENTORY.md (data efficiency pass 3, plan step 2b) ───
// A table or a module-level Map/Set/array of the main process holds data for the life of the app. Each needs a
// writer, a reader and a trim rule (or a reason for none) in the inventory. A new one that is not named there fails.

const INVENTORY = fs.readFileSync('docs/DATA-INVENTORY.md', 'utf8');
const named = (name: string): boolean => INVENTORY.includes(`\`${name}\``);

const sources = (fs.readdirSync('src/main', { recursive: true }) as string[])
  .filter((f) => /\.ts$/.test(f) && !/\.test\./.test(f))
  .map((f) => path.join('src/main', f).replace(/\\/g, '/'));

function tables(): string[] {
  const out = new Set<string>();
  for (const f of sources) for (const m of fs.readFileSync(f, 'utf8').matchAll(/CREATE TABLE (?:IF NOT EXISTS )?([a-z_0-9]+)/g)) out.add(m[1]);
  out.delete('use_where'); // a TEMP table, emptied each use (usage.ts)
  return [...out].sort();
}

function moduleCollections(): string[] {
  const out: string[] = [];
  const re = /^(?:export )?(?:const|let) ([A-Za-z_$][\w$]*)\s*(?::[^=\n]+)?=\s*new (?:Map|Set|WeakMap|WeakSet)\b/gm;
  for (const f of sources) for (const m of fs.readFileSync(f, 'utf8').matchAll(re)) out.push(`${path.basename(f)}: ${m[1]}`);
  return out;
}

describe('data inventory', () => {
  it('names every database table', () => {
    const all = tables();
    expect(all.length).toBeGreaterThan(20);
    expect(all.filter((t) => !named(t))).toEqual([]);
  });

  it('names every module-level Map and Set of the main process', () => {
    const all = moduleCollections();
    expect(all.length).toBeGreaterThan(50);
    expect(all.filter((line) => !named(line.split(': ')[1]))).toEqual([]);
  });

  it('node samples are trimmed (the one table that grew without anyone reading it)', () => {
    const src = fs.readFileSync('src/main/services/metrics.ts', 'utf8');
    expect(src).toMatch(/DELETE FROM node_samples WHERE node_id = \? AND ts < \?/);
  });
});

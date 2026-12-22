import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// ─── A yes/no option is declared as one ───
// The parser takes the word after a non-bool option as its value. An option read with boolFlag but declared
// `kind: 'flag'` (usage.users --up, found by the CLI pass on Actions 12-21) then swallows the next word.

const SRC = readFileSync(path.join(__dirname, '../../src/main/services/cli-registry.ts'), 'utf8');

/** Each command's block of source, from its `name: '<cmd>'` to the next command's. */
function blocks(): Array<{ cmd: string; body: string }> {
  const starts = [...SRC.matchAll(/^ {4}name: '([\w.]+)',$/gm)];
  return starts.map((m, i) => ({ cmd: m[1]!, body: SRC.slice(m.index, starts[i + 1]?.index ?? SRC.length) }));
}

describe('cli registry: yes/no options', () => {
  const all = blocks();

  it('finds the commands (control)', () => {
    expect(all.length).toBeGreaterThan(100);
    expect(all.some((b) => b.cmd === 'usage.users')).toBe(true);
  });

  it('every option read with boolFlag is declared kind bool', () => {
    const wrong: string[] = [];
    for (const { cmd, body } of all) {
      const read = new Set([...body.matchAll(/boolFlag\(p, '([\w-]+)'\)/g)].map((m) => m[1]));
      const bool = new Set([...body.matchAll(/name: '([\w-]+)',\s*kind: 'bool'/g)].map((m) => m[1]));
      for (const n of read) if (!bool.has(n)) wrong.push(`${cmd} --${n}: read as yes/no, not declared bool`);
    }
    expect(wrong).toEqual([]);
  });
});

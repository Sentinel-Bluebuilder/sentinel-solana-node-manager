// H4 (memory/TEST-LIST.md): the batch screen's pasted CSV, fuzzed. Whatever is pasted: nothing throws, every non-blank
// line is either loaded or reported by its own line number, every loaded port is in range, and CSV as spreadsheets
// write it (a BOM, CRLF, quoted cells) reads the same as plain text.
import { describe, expect, it } from 'vitest';
import { parseBatchCsv } from '../../src/renderer/src/lib/batch-pool';

const MAX = 65531;
// A small fixed-seed generator: a failure names its seed and repeats exactly.
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}
const PIECES = ['1.2.3.4', 'host', 'user', 'root', '22', '2222', '0', '65536', '-1', '22.5', '41000', '1023', '65531', '65532',
  'a', 'node-1', '"', '""', '"1.2.3.4"', ' ', '\t', '\uFEFF', 'é', '名前', '🙂', ';', ',', '\r', '\u0000', '9'.repeat(30), 'x'.repeat(300)];

function randomText(r: () => number): string {
  const lines: string[] = [];
  const n = Math.floor(r() * 12);
  for (let i = 0; i < n; i++) {
    const cells = Math.floor(r() * 8);
    lines.push(Array.from({ length: cells }, () => PIECES[Math.floor(r() * PIECES.length)]).join(r() < 0.8 ? ',' : ', '));
  }
  return lines.join(r() < 0.5 ? '\n' : '\r\n');
}

describe('batch CSV fuzz (H4)', () => {
  it('2,000 random pastes: no throw, every non-blank line loaded or reported, ports in range', () => {
    for (let seed = 1; seed <= 2000; seed++) {
      const text = randomText(rng(seed));
      let out: ReturnType<typeof parseBatchCsv>;
      expect(() => (out = parseBatchCsv(text, MAX)), `seed ${seed}`).not.toThrow();
      const { lines, problems } = out!;
      const nonBlank = text.split(/\r?\n/).filter((l) => l.trim()).length;
      // The first non-blank line may be column names, skipped on purpose.
      expect(lines.length + problems.length, `seed ${seed}: ${JSON.stringify(text)}`).toBeGreaterThanOrEqual(nonBlank - 1);
      expect(lines.length + problems.length, `seed ${seed}`).toBeLessThanOrEqual(nonBlank);
      for (const l of lines) {
        expect(l.host, `seed ${seed}`).not.toBe('');
        expect(l.sshPort >= 1 && l.sshPort <= 65535, `seed ${seed}: ssh ${l.sshPort}`).toBe(true);
        if (l.nodePort !== undefined) expect(l.nodePort >= 1024 && l.nodePort <= MAX, `seed ${seed}: node ${l.nodePort}`).toBe(true);
      }
      for (const p of problems) expect(p.line >= 1, `seed ${seed}`).toBe(true);
    }
  });

  it('1,001 rows all load (the screen keeps the first 1,000 and says so)', () => {
    const text = Array.from({ length: 1001 }, (_, i) => `10.0.${Math.floor(i / 250)}.${i % 250}, root, 22`).join('\r\n');
    expect(parseBatchCsv(text, MAX).lines).toHaveLength(1001);
  });

  it('a spreadsheet export with a BOM, CRLF and quoted cells reads like plain text', () => {
    const plain = parseBatchCsv('host,user,sshPort,moniker,nodePort\n1.2.3.4,root,22,node a,41000', MAX);
    const quoted = parseBatchCsv('\uFEFF"host","user","sshPort","moniker","nodePort"\r\n"1.2.3.4","root","22","node a","41000"\r\n', MAX);
    expect(quoted).toEqual(plain);
  });

  it('a quoted cell may hold a comma and a doubled quote', () => {
    const { lines, problems } = parseBatchCsv('1.2.3.4,root,22,"node, ""east""",41000', MAX);
    expect(problems).toEqual([]);
    expect(lines[0].moniker).toBe('node, "east"');
    expect(lines[0].nodePort).toBe(41000);
  });
});

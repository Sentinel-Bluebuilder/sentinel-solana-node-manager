import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { reportGrid } from '../../src/renderer/src/screens/earnings-tabs/parts';

// ─── One node's chart cards all have one size ───
// The size lives in report-pair.css alone. Each tab used to bring its own, and no two agreed.

const SRC = path.resolve('src/renderer/src');
const files = (readdirSync(SRC, { recursive: true }) as string[]).map(f => f.replace(/\\/g, '/'));
const read = (file: string): string => readFileSync(path.join(SRC, file), 'utf8');

describe('the frame of a node report', () => {
  it('is the shared one for one node, and the page\'s own for all nodes', () => {
    expect(reportGrid('node-1', 'er-grid er-fee-grid')).toBe('report-pair');
    expect(reportGrid(undefined, 'er-grid er-fee-grid')).toBe('er-grid er-fee-grid');
  });

  it('is asked for by every grid that holds a chart card', () => {
    const own = files.filter(f => f.endsWith('.tsx')).filter(f => /className=(["'`]|\{`)er-grid/.test(read(f)));
    expect(own).toEqual([]);
  });

  it('gets its size from one file', () => {
    const others = files.filter(f => f.endsWith('.css') && !f.endsWith('report-pair.css')).filter(f => read(f).includes('.report-pair'));
    expect(others).toEqual([]);
    expect(read('components/report-pair.css').match(/--report-card-size:/g)).toHaveLength(1);
  });
});

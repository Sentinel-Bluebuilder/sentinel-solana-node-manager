import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';

type Result = { wrong: string[]; total: number; result: Record<string, unknown> | null };
const { compareBuilds } = (await import(/* @vite-ignore */ '../../tools/compare-builds.mjs' as string)) as { compareBuilds: (a: string, b: string, commit: string) => Result };

const commit = 'c'.repeat(40);
const list = (files: [string, string][], change: object = {}) => JSON.stringify({ schema: 1, version: '1.0.0', commit, os: 'linux', arch: 'x64', files: files.map(([path, sha256]) => ({ path, size: 1, sha256 })), ...change });
const a = list([['app', 'aa'], ['resources/app.asar', 'bb']]);

it('equal builds give a result that names the first list', () => {
  const { result, wrong } = compareBuilds(a, a, commit);
  expect(wrong).toEqual([]);
  expect(result).toEqual({ schema: 1, version: '1.0.0', commit, unsigned: createHash('sha256').update(a).digest('hex'), same: 2, total: 2 });
});

it.each([
  ['a changed file', list([['app', 'aa'], ['resources/app.asar', 'XX']]), 'differs: resources/app.asar'],
  ['a missing file', list([['app', 'aa']]), 'only in the first build: resources/app.asar'],
  ['an extra file', list([['app', 'aa'], ['resources/app.asar', 'bb'], ['evil', 'cc']]), 'only in the second build: evil'],
  ['another version', list([['app', 'aa'], ['resources/app.asar', 'bb']], { version: '1.0.1' }), 'version: 1.0.0 / 1.0.1'],
  ['another commit', list([['app', 'aa'], ['resources/app.asar', 'bb']], { commit: 'd'.repeat(40) }), `commit: ${'d'.repeat(40)} is not ${commit}`],
])('%s gives no result', (_, b, why) => {
  const r = compareBuilds(a, b, commit);
  expect(r.result).toBeNull();
  expect(r.wrong).toEqual([why]);
});

it('two empty builds prove nothing', () => {
  expect(compareBuilds(list([]), list([]), commit).result).toBeNull();
});

// ─── Two builds of one commit: are the files the same? ───
// Compares the UNSIGNED-<os>-<arch>.json of two machines (tools/release-files.mjs) and writes REPRODUCED-<os>-<arch>.json
// only when every file is equal. The release workflow signs that result; the GitHub Verify page reads it.
//   node tools/compare-builds.mjs <first folder> <second folder> <win|mac|linux> <commit> <out dir>
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** The result, or the list of what differs. `rawA`: the published list, whose SHA-256 the result names. */
export function compareBuilds(rawA, rawB, commit) {
  const a = JSON.parse(rawA);
  const b = JSON.parse(rawB);
  const wrong = [];
  for (const k of ['version', 'os', 'arch']) if (a[k] !== b[k]) wrong.push(`${k}: ${a[k]} / ${b[k]}`);
  for (const x of [a, b]) if (x.commit !== commit) wrong.push(`commit: ${x.commit} is not ${commit}`);
  const other = new Map(b.files.map((f) => [f.path, f.sha256]));
  for (const f of a.files) {
    if (!other.has(f.path)) wrong.push(`only in the first build: ${f.path}`);
    else if (other.get(f.path) !== f.sha256) wrong.push(`differs: ${f.path}`);
    other.delete(f.path);
  }
  for (const p of other.keys()) wrong.push(`only in the second build: ${p}`);
  if (a.files.length === 0) wrong.push('the first build has no files');
  const total = a.files.length;
  return wrong.length
    ? { wrong, total, result: null }
    : { wrong, total, result: { schema: 1, version: a.version, commit, unsigned: createHash('sha256').update(rawA).digest('hex'), same: total, total } };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [first, second, os, commit, out] = process.argv.slice(2);
  if (!out) {
    console.error('usage: compare-builds.mjs <first folder> <second folder> <win|mac|linux> <commit> <out dir>');
    process.exit(2);
  }
  mkdirSync(out, { recursive: true });
  let failed = false;
  for (const arch of ['x64', 'arm64']) {
    const name = `UNSIGNED-${os}-${arch}.json`;
    const { wrong, total, result } = compareBuilds(readFileSync(path.join(first, name)), readFileSync(path.join(second, name)), commit);
    console.log(`${os} ${arch}: ${total} files, ${wrong.length} differences`);
    for (const w of wrong.slice(0, 50)) console.log(`  ${w}`);
    if (result) writeFileSync(path.join(out, `REPRODUCED-${os}-${arch}.json`), JSON.stringify(result));
    else failed = true;
  }
  process.exit(failed ? 1 : 0);
}

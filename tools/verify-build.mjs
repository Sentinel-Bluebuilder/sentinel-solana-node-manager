// ─── Build it yourself and compare ───
// Compares the program code of your own build with the one inside a released app.asar, file by file.
//   git checkout v<version> && npm ci
//   NM_BUILD_COMMIT=$(git rev-parse HEAD) npm run build          (PowerShell: $env:NM_BUILD_COMMIT = git rev-parse HEAD)
//   node tools/verify-build.mjs <path to the installed app.asar> [build folder, default ./out]
// Compared: everything under out/ and every npm package in the released file against node_modules here. Of a
// package.json (electron-builder shortens them) the fields that decide which code runs. Any other file is reported.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import asar from '@electron/asar';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const archive = process.argv[2];
const OUT = path.resolve(process.argv[3] ?? path.join(ROOT, 'out'));
if (!archive || !existsSync(archive)) {
  console.error('usage: verify-build.mjs <app.asar>');
  process.exit(2);
}
const sha = (b) => createHash('sha256').update(b).digest('hex');
const inside = asar.listPackage(archive).map((p) => p.replace(/^[\\/]/, '')).filter((p) => {
  const s = asar.statFile(archive, p);
  return !('files' in s) && !('link' in s);
});
const groups = { out: { same: 0, wrong: [] }, node_modules: { same: 0, wrong: [] }, rest: { same: 0, wrong: [] } };

// electron-builder lays packages out differently from npm (a nested copy can move up), so a package file is
// compared by its path inside its package, against every copy of that package here.
const pkgPath = (rel) => rel.slice(rel.lastIndexOf('node_modules/') + 'node_modules/'.length);
const local = new Map();
const localPackages = new Map();
/** What a package.json says about which file runs, as text to compare. */
const entryFields = (json) => {
  const { name, version, type, main, module, browser, exports, imports, bin } = JSON.parse(json.toString('utf8'));
  return JSON.stringify([name, version, type, main, module, browser, exports, imports, bin]);
};
for (const e of readdirSync(path.join(ROOT, 'node_modules'), { recursive: true, withFileTypes: true })) {
  if (!e.isFile()) continue;
  const rel = path.relative(ROOT, path.join(e.parentPath, e.name)).split(path.sep).join('/');
  const key = pkgPath(rel);
  if (rel.endsWith('/package.json')) {
    localPackages.set(key, [...(localPackages.get(key) ?? []), path.join(e.parentPath, e.name)]);
    continue;
  }
  if (!local.has(key)) local.set(key, []);
  local.get(key).push(path.join(e.parentPath, e.name));
}
const hashes = new Map();
const localHashes = (key) => {
  if (!hashes.has(key)) hashes.set(key, new Set((local.get(key) ?? []).map((f) => sha(readFileSync(f)))));
  return hashes.get(key);
};
for (const p of inside) {
  const rel = p.split(path.sep).join('/');
  if (rel === 'package.json' || (rel.startsWith('node_modules/') && rel.endsWith('/package.json'))) {
    const runs = entryFields(asar.extractFile(archive, p));
    const here = rel === 'package.json' ? [path.join(ROOT, rel)] : (localPackages.get(pkgPath(rel)) ?? []);
    if (here.some((f) => entryFields(readFileSync(f)) === runs)) groups.rest.same++;
    else groups.rest.wrong.push(`${here.length ? 'starts other code' : 'only in the release'}: ${rel}`);
    continue;
  }
  const group = groups[rel.split('/')[0]];
  if (!group || !rel.includes('/')) {
    groups.rest.wrong.push(`not part of a build: ${rel}`);
    continue;
  }
  const theirs = sha(asar.extractFile(archive, p));
  if (group === groups.node_modules) {
    const mine = localHashes(pkgPath(rel));
    if (mine.size === 0) group.wrong.push(`only in the release: ${rel}`);
    else if (mine.has(theirs)) group.same++;
    else group.wrong.push(`differs: ${rel}`);
    continue;
  }
  const mine = path.join(OUT, rel.slice(4));
  if (!existsSync(mine)) group.wrong.push(`only in the release: ${rel}`);
  else if (sha(readFileSync(mine)) === theirs) group.same++;
  else group.wrong.push(`differs: ${rel}`);
}
const released = new Set(inside.map((p) => p.split(path.sep).join('/')));
for (const e of readdirSync(OUT, { recursive: true, withFileTypes: true })) {
  if (!e.isFile()) continue;
  const rel = `out/${path.relative(OUT, path.join(e.parentPath, e.name)).split(path.sep).join('/')}`;
  if (!released.has(rel)) groups.out.wrong.push(`only in your build: ${rel}`);
}
for (const [name, g] of Object.entries(groups)) {
  console.log(`${name}: ${g.same} files the same, ${g.wrong.length} different`);
  for (const w of g.wrong.slice(0, 50)) console.log(`  ${w}`);
}
process.exit(groups.out.same > 0 && Object.values(groups).every((g) => g.wrong.length === 0) ? 0 : 1);

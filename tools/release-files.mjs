// ─── File list of a finished app folder ───
// Writes FILES-<os>-<arch>.json: path, size and SHA-256 of every file people get when they install the app.
// The release workflow signs it, and the GitHub Verify page compares an installation with it.
//   node tools/release-files.mjs <app folder> <win|mac|linux> <x64|arm64> <commit> <out dir> [UNSIGNED]
// UNSIGNED: the app folder before code signing, for tools/compare-builds.mjs.
// The folder is release/win-unpacked, release/linux-unpacked or release/mac*/<name>.app/Contents.
import { createHash } from 'node:crypto';
import { createReadStream, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { readdir, readlink } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export async function listFiles(root) {
  const out = [];
  const walk = async (dir) => {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      const rel = path.relative(root, full).split(path.sep).join('/');
      // A shortcut is compared by where it points (macOS bundles are full of them). Same rule as the app.
      if (e.isSymbolicLink()) out.push({ path: rel, size: 0, sha256: createHash('sha256').update(`link:${await readlink(full)}`).digest('hex') });
      else if (e.isDirectory()) await walk(full);
      else if (e.isFile()) {
        const hash = createHash('sha256');
        let size = 0;
        for await (const chunk of createReadStream(full)) {
          hash.update(chunk);
          size += chunk.length;
        }
        out.push({ path: rel, size, sha256: hash.digest('hex') });
      }
    }
  };
  await walk(root);
  return out.sort((a, b) => (a.path < b.path ? -1 : 1));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [root, os, arch, commit, outDir, kind = 'FILES'] = process.argv.slice(2);
  if (!outDir || !['win', 'mac', 'linux'].includes(os) || !['x64', 'arm64'].includes(arch) || !/^[0-9a-f]{40}$/.test(commit) || !['FILES', 'UNSIGNED'].includes(kind)) {
    console.error('usage: release-files.mjs <app folder> <win|mac|linux> <x64|arm64> <commit> <out dir> [UNSIGNED]');
    process.exit(2);
  }
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  // One list serves every kind of package; deb and rpm write the first, the Windows installer the second.
  const perPackage = ['resources/apparmor-profile', 'resources/elevate.exe'];
  const files = (await listFiles(root)).filter((f) => !perPackage.includes(f.path));
  if (!files.some((f) => f.path.endsWith('app.asar'))) {
    console.error(`no app.asar in ${root}: this is not a finished app folder`);
    process.exit(1);
  }
  if (files.some((f) => f.path.endsWith('app-update.yml'))) {
    console.error('app-update.yml is in the app: auto-update is off, so electron-builder.yml must say "publish: null"');
    process.exit(1);
  }
  mkdirSync(outDir, { recursive: true });
  const name = path.join(outDir, `${kind}-${os}-${arch}.json`);
  writeFileSync(name, `${JSON.stringify({ schema: 1, version, commit, os, arch, files }, null, 1)}\n`);
  console.log(`${name}: ${files.length} files`);
}

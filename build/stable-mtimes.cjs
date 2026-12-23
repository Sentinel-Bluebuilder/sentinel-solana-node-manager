// ─── Same installer from the same commit (TEST-LIST M4) ───
// electron-builder hook, set as both `afterPack` and `artifactBuildStarted` in electron-builder.yml.
// The zip (and deb, AppImage ...) stores each file's modification time, so two builds of one commit differed only by
// the build time. afterPack remembers the packed app folder; fuses and signing still change files after it, so the
// times are set when an installer starts: every file, folder and link to SOURCE_DATE_EPOCH, else the commit time.
// The dmg still differs between builds (hdiutil writes its own ids); the files inside it are the same.
const { execFileSync } = require('node:child_process');
const { existsSync, lstatSync, lutimesSync, readdirSync } = require('node:fs');
const path = require('node:path');

const packed = []; // { dir, arch }

function fixedTime() {
  const env = process.env.SOURCE_DATE_EPOCH;
  if (env !== undefined && env !== '') {
    if (!/^\d+$/.test(env)) throw new Error(`SOURCE_DATE_EPOCH must be whole seconds, got "${env}"`);
    return Number(env);
  }
  try {
    const out = execFileSync('git', ['log', '-1', '--format=%ct'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (/^\d+$/.test(out)) return Number(out);
    console.warn(`stable-mtimes: git gave no commit time ("${out}"); file times left as built`);
  } catch (err) {
    console.warn(`stable-mtimes: no SOURCE_DATE_EPOCH and no git commit time (${err.message}); file times left as built`);
  }
  return null;
}

function pin(p, t) {
  if (lstatSync(p).isDirectory()) for (const name of readdirSync(p)) pin(path.join(p, name), t);
  lutimesSync(p, t, t);
}

module.exports = async function stableMtimes(ctx) {
  if (ctx && typeof ctx.appOutDir === 'string') {
    packed.push({ dir: ctx.appOutDir, arch: ctx.arch });
    return;
  }
  if (!ctx || typeof ctx.file !== 'string') return;
  const t = fixedTime();
  if (t === null) return;
  // The packagers write times of their own (fpm dates the deb's changelog.gz): they read this variable, inherited.
  process.env.SOURCE_DATE_EPOCH = String(t);
  for (const p of packed) {
    // A finished arch's folder can be gone (a test, or a cleaned output dir); only pin what is there.
    if ((ctx.arch == null || p.arch === ctx.arch) && existsSync(p.dir)) pin(p.dir, t);
  }
};

const path = require('node:path');
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const { buildSync } = require('esbuild');

// Keep both the simulation bundle and its native dependency resolution in this checkout.
const root = path.resolve(__dirname, '../..');
if (!process.argv.includes('--verify')) {
  // The normal entry point owns the single-instance lock and the mode switch.
  const child = spawn(require('electron'), [root, '--open-simulation'], { cwd: root, stdio: 'inherit' });
  child.once('error', error => { console.error(error); process.exitCode = 1; });
  child.once('exit', code => { process.exitCode = code ?? 1; });
  return;
}
const cache = path.join(root, 'node_modules/.cache/report-simulation');
fs.mkdirSync(cache, { recursive: true });
const bundle = path.join(cache, 'main.cjs');
buildSync({
  entryPoints: [path.join(__dirname, 'main.ts')],
  outfile: bundle,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  packages: 'external',
  loader: { '.Dockerfile': 'text', '.dockerignore': 'text' },
});
const temp = path.join(cache, 'temp');
fs.mkdirSync(temp, { recursive: true });
const child = spawn(require('electron'), [bundle, ...process.argv.slice(2)], {
  cwd: root,
  stdio: 'inherit',
  env: { ...process.env, TEMP: temp, TMP: temp, TMPDIR: temp },
});
child.on('error', (error) => {
  console.error(error);
  process.exitCode = 1;
});
child.on('exit', (code) => {
  process.exitCode = code ?? 1;
});

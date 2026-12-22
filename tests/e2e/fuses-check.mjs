#!/usr/bin/env node
// ─── L3 (memory/TEST-LIST.md): fuses and archive integrity of the packaged app ───
// node tests/e2e/fuses-check.mjs <packaged binary>
// 1. The fuse wire of the binary matches electron-builder.yml `electronFuses` (read, not assumed).
// 2. Behaviour: ELECTRON_RUN_AS_NODE=1 does not run a script; --inspect opens no debugger port.
// 3. Windows and macOS: a copy of the app with one byte of app.asar changed refuses to start (Electron checks the
//    archive's hash on these two systems only; on Linux the fuse is set but Electron does not enforce it yet, and the
//    run says so instead of passing it).
// Exit 1 on any failure.
import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, openSync, readSync, writeSync, closeSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { getCurrentFuseWire, FuseV1Options } = require('@electron/fuses');
// FuseState is not re-exported by the package index (1.8.0): read it from its constants file.
const { FuseState } = require('@electron/fuses/dist/constants');
if (!FuseState || FuseState.ENABLE === undefined) {
  console.error('FAIL cannot load FuseState from @electron/fuses');
  process.exit(1);
}

const bin = process.argv[2];
if (!bin || !existsSync(bin)) {
  console.error('usage: node tests/e2e/fuses-check.mjs <packaged binary>');
  process.exit(2);
}
const fails = [];
const ok = (msg) => console.log(`PASS ${msg}`);
const fail = (msg) => {
  console.log(`FAIL ${msg}`);
  fails.push(msg);
};

// ─── 1. The fuse wire ───
const want = {
  RunAsNode: false,
  EnableNodeOptionsEnvironmentVariable: false,
  EnableNodeCliInspectArguments: false,
  EnableEmbeddedAsarIntegrityValidation: true,
  OnlyLoadAppFromAsar: true,
};
const wire = await getCurrentFuseWire(bin);
for (const [name, on] of Object.entries(want)) {
  const state = wire[FuseV1Options[name]];
  const is = state === FuseState.ENABLE ? true : state === FuseState.DISABLE ? false : `state ${state}`;
  if (is === on) ok(`fuse ${name} = ${on}`);
  else fail(`fuse ${name} should be ${on}, the binary has ${is}`);
}
for (const name of ['EnableCookieEncryption', 'LoadBrowserProcessSpecificV8Snapshot', 'GrantFileProtocolExtraPrivileges']) {
  const state = wire[FuseV1Options[name]];
  console.log(`info fuse ${name} = ${state === FuseState.ENABLE ? 'on' : state === FuseState.DISABLE ? 'off' : `state ${state}`} (not set by the build)`);
}

// ─── Helpers ───
function run(file, args, env, ms) {
  return new Promise((resolve) => {
    const child = spawn(file, args, { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve({ code: null, out, timedOut: true });
    }, ms);
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ code: -1, out: out + String(err.message), timedOut: false });
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve({ code, out, timedOut: false });
    });
  });
}
function freePort() {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}
function portOpen(port) {
  return new Promise((resolve) => {
    const sock = require('node:net').connect(port, '127.0.0.1');
    sock.on('connect', () => {
      sock.destroy();
      resolve(true);
    });
    sock.on('error', () => resolve(false));
  });
}
// The packaged main script, as package.json names it (e.g. out/main/index.cjs).
function mainEntry() {
  const main = require('../../package.json').main;
  if (!main) throw new Error('package.json has no "main"');
  return main.replace(/^\.\//, '');
}
// Offset in the archive of a byte in the middle of `rel`. Archive layout: uint32 4, uint32 header pickle size,
// then the pickle (uint32 payload size, uint32 JSON length, JSON); file data starts at 8 + header pickle size.
function asarFileByte(archive, rel) {
  const fd = openSync(archive, 'r');
  const head = Buffer.alloc(16);
  readSync(fd, head, 0, 16, 0);
  const pickleSize = head.readUInt32LE(4);
  const jsonLen = head.readUInt32LE(12);
  const json = Buffer.alloc(jsonLen);
  readSync(fd, json, 0, jsonLen, 16);
  closeSync(fd);
  let node = JSON.parse(json.toString('utf8'));
  for (const part of rel.split('/')) {
    node = node.files?.[part];
    if (!node) throw new Error(`${rel} is not in ${archive}`);
  }
  if (node.unpacked || node.offset === undefined || !node.size) throw new Error(`${rel} has no packed content in ${archive}`);
  return 8 + pickleSize + Number(node.offset) + Math.floor(node.size / 2);
}
const profile = mkdtempSync(path.join(os.tmpdir(), 'fuses-'));

// ─── 2. Behaviour ───
const MARK = 'RAN-AS-NODE-' + process.pid;
const asNode = await run(bin, ['-e', `console.log('${MARK}')`, `--user-data-dir=${profile}`], { ELECTRON_RUN_AS_NODE: '1' }, 20_000);
if (asNode.out.includes(MARK)) fail('ELECTRON_RUN_AS_NODE=1 ran a script with the app binary');
else ok('ELECTRON_RUN_AS_NODE=1 runs no script');

const port = await freePort();
const inspect = spawn(bin, [`--inspect=${port}`, `--user-data-dir=${profile}`], { stdio: 'ignore' });
let opened = false;
for (let i = 0; i < 15 && !opened; i++) {
  await new Promise((r) => setTimeout(r, 1_000));
  opened = await portOpen(port);
}
inspect.kill('SIGKILL');
if (opened) fail(`--inspect=${port} opened a debugger port`);
else ok('--inspect opens no debugger port');

// ─── 3. Archive integrity ───
const appDir = process.platform === 'darwin' ? path.resolve(bin, '../../..') : path.dirname(bin);
const asarRel = process.platform === 'darwin' ? 'Contents/Resources/app.asar' : 'resources/app.asar';
if (process.platform === 'linux') {
  console.log('info archive integrity: Electron enforces the hash on Windows and macOS only; the fuse is checked above');
} else {
  const copy = mkdtempSync(path.join(os.tmpdir(), 'tampered-'));
  const dest = path.join(copy, path.basename(appDir));
  cpSync(appDir, dest, { recursive: true, verbatimSymlinks: true });
  const asar = path.join(dest, asarRel);
  // Change one byte inside the main entry script, so the archive still parses. Electron checks each file's hash only
  // when the file is read: a byte at a fixed share of the archive (the old 60 %) can land in a file the app never
  // opens at start-up, and the app then starts (Mac, rc10). The main script is always read first.
  const at = asarFileByte(asar, mainEntry());
  const fd = openSync(asar, 'r+');
  const b = Buffer.alloc(1);
  readSync(fd, b, 0, 1, at);
  b[0] ^= 0x20;
  writeSync(fd, b, 0, 1, at);
  closeSync(fd);
  const tBin = process.platform === 'darwin' ? path.join(dest, 'Contents/MacOS', path.basename(bin)) : path.join(dest, path.basename(bin));
  const r = await run(tBin, [`--user-data-dir=${profile}-t`], {}, 25_000);
  if (r.timedOut) fail('the app started with a changed app.asar (still running after 25 s)');
  else if (r.code === 0) fail('the app exited cleanly with a changed app.asar instead of refusing');
  else ok(`a changed app.asar is refused (exit ${r.code})`);
  rmSync(copy, { recursive: true, force: true });
}
rmSync(profile, { recursive: true, force: true });

console.log(fails.length ? `L3: ${fails.length} failure(s)` : 'L3: fuses and archive integrity as shipped');
process.exit(fails.length ? 1 : 0);

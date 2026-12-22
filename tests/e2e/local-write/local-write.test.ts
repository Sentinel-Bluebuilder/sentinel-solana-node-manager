import { execFile, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// ─── Config files of a local node, written while Docker Desktop and other programs look at them ───
// Needs Docker (Docker Desktop on Windows and macOS). Not part of `npm test`:
//   npx vitest run --config tests/e2e/local-write/vitest.config.ts
// A container that has the node folder mounted reads the files all the time, as the node does at its start; on
// Windows a second program also opens them the way a virus scanner does. Every read sees a whole old or a whole
// new set, and no write fails.

const DATA = await fs.mkdtemp(path.join(os.tmpdir(), 'snm-local-write-'));
vi.mock('electron', () => ({ app: { getPath: () => DATA, isPackaged: true }, BrowserWindow: { getAllWindows: () => [] }, safeStorage: { isEncryptionAvailable: () => true } }));

const { openRuntime, localNodeDir } = await import('../../../src/main/services/node-runtime');

const ID = '00000000-0000-4000-8000-0000000000e4';
const NAME = 'snm-local-write-reader';
const ROUNDS = Number(process.env.SNM_WRITE_ROUNDS ?? 400);
const FILES = ['config.toml', 'wireguard/config.toml', 'v2ray/config.toml'];
/** A file of one version: the version on its first line and its last line, so a short read shows. */
const body = (v: number, f: string) => `v${v}\n# ${f}\n${'k = 1\n'.repeat(400)}end v${v}\n`;

const docker = (args: string[]): Promise<string> =>
  new Promise((resolve, reject) =>
    execFile('docker', args, { timeout: 180_000 }, (err, out, stderr) => (err ? reject(new Error(stderr || err.message)) : resolve(out.trim()))),
  );

let home = '';
let holder: ChildProcess | undefined;

beforeAll(async () => {
  home = localNodeDir(ID);
  const rt = await openRuntime({ id: ID, target: 'local', runtimeId: undefined, imageTag: 'alpine:3.20' });
  await rt.prepare();
  await rt.writeFiles(Object.fromEntries(FILES.map((f) => [f, body(0, f)])));
  await docker(['pull', '-q', 'alpine:3.20']);
  await docker(['rm', '-f', NAME]).catch(() => '');
  // Reads the three files over and over and notes every set that is not one whole version.
  const script = [
    'while true; do',
    '  a=$(cat /h/config.toml 2>/dev/null); b=$(cat /h/wireguard/config.toml 2>/dev/null); c=$(cat /h/v2ray/config.toml 2>/dev/null)',
    '  for x in "$a" "$b" "$c"; do f=$(printf "%s\\n" "$x" | head -1); l=$(printf "%s\\n" "$x" | tail -1); [ "end $f" = "$l" ] || echo "torn: [$f] [$l]" >> /h/bad.txt; done',
    'done',
  ].join('\n');
  await docker(['run', '-d', '--name', NAME, '-v', `${home}:/h`, 'alpine:3.20', 'sh', '-c', script]);
  if (process.platform === 'win32') {
    // Opens each file the way a scanner does: read sharing only, held for a moment, over and over.
    const ps = `while ($true) { foreach ($f in @(${FILES.map((f) => `'${path.join(home, f)}'`).join(',')})) { try { $s = [IO.File]::Open($f, 'Open', 'Read', 'Read'); Start-Sleep -Milliseconds 15; $s.Close() } catch { } } }`;
    holder = spawn('powershell', ['-NoProfile', '-Command', ps], { stdio: 'ignore' });
  }
}, 600_000);

afterAll(async () => {
  holder?.kill();
  await docker(['rm', '-f', NAME]).catch(() => '');
  await fs.rm(DATA, { recursive: true, force: true }).catch(() => undefined);
}, 120_000);

describe('a node folder on this computer', () => {
  it(`${ROUNDS} sets of three files: no write fails and no reader sees half of one`, async () => {
    const rt = await openRuntime({ id: ID, target: 'local', runtimeId: undefined, imageTag: 'alpine:3.20' });
    const failed: string[] = [];
    const t0 = Date.now();
    for (let v = 1; v <= ROUNDS; v += 1) {
      await rt.writeFiles(Object.fromEntries(FILES.map((f) => [f, body(v, f)]))).catch((err: Error) => failed.push(`${v}: ${err.message}`));
    }
    const ms = Date.now() - t0;
    await new Promise((r) => setTimeout(r, 2_000));
    const torn = await fs.readFile(path.join(home, 'bad.txt'), 'utf8').catch(() => '');
    const left = (await fs.readdir(home, { recursive: true })).filter((f) => String(f).endsWith('.snm-new'));
    console.info(`${process.platform}: ${ROUNDS} sets in ${ms} ms, ${failed.length} failed, ${torn.split('\n').filter(Boolean).length} torn reads, ${left.length} left over`);
    expect(failed.slice(0, 5)).toEqual([]);
    expect(torn.split('\n').filter(Boolean).slice(0, 5)).toEqual([]);
    expect(left).toEqual([]);
    for (const f of FILES) expect((await rt.readFile(f)).split('\n')[0]).toBe(`v${ROUNDS}`);
  }, 1_800_000);

  it('a reader that keeps one file open for 3 s does not make the write fail', async () => {
    if (process.platform !== 'win32') return;
    const rt = await openRuntime({ id: ID, target: 'local', runtimeId: undefined, imageTag: 'alpine:3.20' });
    const f = path.join(home, 'config.toml');
    const opened = path.join(home, 'held.txt');
    const ps = `$s = [IO.File]::Open('${f}', 'Open', 'Read', 'Read'); Set-Content '${opened}' 1; Start-Sleep -Seconds 3; $s.Close()`;
    const hold = spawn('powershell', ['-NoProfile', '-Command', ps], { stdio: 'ignore' });
    const exited = new Promise((r) => hold.on('exit', r)); // listened to now: the write below may outlast it
    for (let i = 0; i < 300 && !(await fs.stat(opened).catch(() => null)); i += 1) await new Promise((r) => setTimeout(r, 100));
    const t0 = Date.now();
    await rt.writeFiles({ 'config.toml': body(9999, 'config.toml') });
    console.info(`win32: write waited ${Date.now() - t0} ms for a reader that held the file`);
    await exited;
    expect((await rt.readFile('config.toml')).split('\n')[0]).toBe('v9999');
  }, 60_000);
});

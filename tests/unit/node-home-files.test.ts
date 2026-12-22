// ─── A link in a node's folder is never followed as root (OpenHack scan 2026-12-19) ───
// The scripts run in a real shell. Needs Linux (/proc), so on Windows and Mac this runs on GitHub only.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => '' } }));
vi.mock('../../src/main/services/logger', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
const { LINK_FOUND, UPLOAD_CUT, KERNEL_PROBE, notLinuxError, readScript, refuseLocalLinks, removeScript, writeScript } = await import('../../src/main/services/node-home-files');

let top: string;
let home: string;
let secret: string;
const run = (script: string) => {
  const r = spawnSync('sh', ['-s'], { input: script, encoding: 'utf8', timeout: 10_000 });
  return { code: r.status, out: r.stdout, err: r.stderr };
};
const staged = (rel: string, content: string) => {
  const tmp = path.join(top, `up-${Math.random().toString(36).slice(2)}`);
  fs.writeFileSync(tmp, content, { mode: 0o600 });
  return { tmp, rel, sha: createHash('sha256').update(content).digest('hex') };
};
const everything = (): string => fs.readdirSync(home, { recursive: true }).map((f) => path.join(home, String(f)))
  .filter((f) => fs.lstatSync(f).isFile()).map((f) => fs.readFileSync(f, 'utf8')).join('\n');

describe.skipIf(process.platform !== 'linux')('files in a node folder', () => {
  beforeEach(() => {
    top = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'snm-home-')));
    home = path.join(top, 'node');
    secret = path.join(top, 'etc', 'shadow');
    fs.mkdirSync(home);
    fs.mkdirSync(path.dirname(secret));
    fs.writeFileSync(secret, 'root-password-hash');
  });
  afterEach(() => fs.rmSync(top, { recursive: true, force: true }));

  it('writes, replaces, keeps the old one, reads and removes', () => {
    expect(run(writeScript(home, [staged('config.toml', 'one'), staged('ctl/keys/owner.json', 'key')], 0o600))).toMatchObject({ code: 0, err: '' });
    expect(run(writeScript(home, [staged('config.toml', 'two "Zürich"')], 0o600)).code).toBe(0);
    expect(run(writeScript(home, [staged('config.toml', 'three')], 0o600)).code).toBe(0);
    expect(run(readScript(home, 'config.toml'))).toEqual({ code: 0, out: 'three', err: '' });
    expect(fs.readFileSync(path.join(home, 'config.toml.snm-old'), 'utf8')).toBe('two "Zürich"');
    expect(fs.statSync(path.join(home, 'ctl/keys/owner.json')).mode & 0o777).toBe(0o600);
    // Not the file's mode: a folder nobody may enter is of no use.
    expect(fs.statSync(path.join(home, 'ctl/keys')).mode & 0o777).toBe(0o755);
    expect(everything()).not.toContain('snm-new');
    expect(run(removeScript(home, 'ctl/keys/owner.json')).code).toBe(0);
    expect(fs.existsSync(path.join(home, 'ctl/keys/owner.json'))).toBe(false);
    expect(run(removeScript(home, 'never/was/here.json')).code).toBe(0);
    expect(run(readScript(home, 'missing.toml'))).toMatchObject({ code: 1, err: expect.stringContaining('No such file') });
  });

  it('works when the way to the folder itself goes through a link', () => {
    fs.symlinkSync(top, path.join(top, 'alias'));
    const viaLink = path.join(top, 'alias', 'node');
    expect(run(writeScript(viaLink, [staged('a/b.toml', 'x')], 0o600)).code).toBe(0);
    expect(run(readScript(viaLink, 'a/b.toml')).out).toBe('x');
  });

  it('does not copy or print the file a planted link points to', () => {
    fs.symlinkSync(secret, path.join(home, 'config.toml'));
    expect(run(readScript(home, 'config.toml'))).toMatchObject({ code: LINK_FOUND, out: '' });
    expect(run(writeScript(home, [staged('config.toml', 'new')], 0o600)).code).toBe(LINK_FOUND);
    expect(everything()).not.toContain('root-password-hash');
    expect(fs.readFileSync(secret, 'utf8')).toBe('root-password-hash');
  });

  it('does not go through a folder that is a link', () => {
    fs.mkdirSync(path.join(home, 'ctl'));
    fs.symlinkSync(path.dirname(secret), path.join(home, 'ctl/keys'));
    expect(run(writeScript(home, [staged('ctl/keys/owner.json', 'key')], 0o600)).code).toBe(LINK_FOUND);
    expect(run(readScript(home, 'ctl/keys/shadow'))).toMatchObject({ code: LINK_FOUND, out: '' });
    expect(run(removeScript(home, 'ctl/keys/shadow')).code).toBe(LINK_FOUND);
    expect(fs.readdirSync(path.dirname(secret))).toEqual(['shadow']);
  });

  it('does not write through links at its own side names', () => {
    fs.writeFileSync(path.join(home, 'config.toml'), 'old');
    for (const name of ['config.toml.snm-new', 'config.toml.snm-old']) fs.symlinkSync(secret, path.join(home, name));
    expect(run(writeScript(home, [staged('config.toml', 'new')], 0o600)).code).toBe(0);
    expect(fs.readFileSync(secret, 'utf8')).toBe('root-password-hash');
    expect(fs.readFileSync(path.join(home, 'config.toml'), 'utf8')).toBe('new');
    expect(fs.readFileSync(path.join(home, 'config.toml.snm-old'), 'utf8')).toBe('old');
  });

  it('does not wait forever on a pipe in place of a file', () => {
    spawnSync('mkfifo', [path.join(home, 'config.toml')]);
    expect(run(readScript(home, 'config.toml')).code).toBe(LINK_FOUND);
  });

  it('does nothing when the script itself arrives cut, wherever that is', () => {
    for (const f of ['a.toml', 'b.toml']) fs.writeFileSync(path.join(home, f), 'old');
    const script = writeScript(home, [staged('a.toml', 'new'), staged('b.toml', 'new')], 0o600);
    const end = script.lastIndexOf('}');
    for (let cut = 0; cut <= end; cut += cut > end - 60 ? 1 : 37) {
      run(script.slice(0, cut));
      expect({ cut, files: fs.readdirSync(home).map((f) => [f, fs.readFileSync(path.join(home, f), 'utf8')]) }).toEqual({ cut, files: [['a.toml', 'old'], ['b.toml', 'old']] });
    }
    expect(run(script).code).toBe(0);
    expect(fs.readFileSync(path.join(home, 'b.toml'), 'utf8')).toBe('new');
  });

  it('changes nothing when one upload of several did not arrive whole', () => {
    fs.writeFileSync(path.join(home, 'a.toml'), 'old');
    const cut = staged('b.toml', 'whole');
    fs.writeFileSync(cut.tmp, '');
    expect(run(writeScript(home, [staged('a.toml', 'new'), cut], 0o600)).code).toBe(UPLOAD_CUT);
    expect(fs.readdirSync(home)).toEqual(['a.toml']);
    expect(fs.readFileSync(path.join(home, 'a.toml'), 'utf8')).toBe('old');
  });
});

it('refuses a link in a node folder on this computer', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'snm-local-'));
  try {
    const node = path.join(dir, 'node');
    fs.mkdirSync(path.join(node, 'ctl'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'mine'));
    fs.writeFileSync(path.join(node, 'config.toml'), 'x');
    await expect(refuseLocalLinks(node, 'config.toml')).resolves.toBeUndefined();
    await expect(refuseLocalLinks(node, 'not/there/yet.json')).resolves.toBeUndefined();
    // A junction on Windows: needs no extra rights there, and is a link all the same.
    fs.symlinkSync(path.join(dir, 'mine'), path.join(node, 'ctl', 'keys'), 'junction');
    await expect(refuseLocalLinks(node, 'ctl/keys/owner.json')).rejects.toThrow(/holds a link/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Mac lane 11 (run 50786722926) deployed over SSH to a macOS host: no sha256sum and no /proc there, so the upload check
// failed and the app said "its disk is probably full". The scripts need Linux: a server that is not says so first.
it('a server that is not Linux is refused by name, before anything is written', () => {
  expect(notLinuxError('mac.local', 'KERNEL Darwin\nDocker version 27.4.0')?.message).toMatch(/mac\.local runs Darwin, not Linux/);
  expect(notLinuxError('mac.local', 'KERNEL Darwin')?.message).not.toMatch(/disk/);
  expect(notLinuxError('vps', 'KERNEL Linux\nDocker version 27.4.0')).toBeNull();
  // No answer to the probe (an odd shell): not refused on a guess.
  expect(notLinuxError('vps', 'Docker version 27.4.0')).toBeNull();
  const here = spawnSync('sh', ['-c', KERNEL_PROBE], { encoding: 'utf8' }).stdout;
  expect(notLinuxError('this computer', here) === null).toBe(process.platform === 'linux');
});

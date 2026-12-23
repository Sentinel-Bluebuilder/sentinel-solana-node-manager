// M4 (TEST-LIST): release files rebuilt from the tag are the same. Two Mac builds of one commit gave byte-identical app
// folders (453 files) but different zips: the zip stores each file's modification time, i.e. the build time. The
// packaging hook build/stable-mtimes.cjs sets every file of the packed app to one fixed time (SOURCE_DATE_EPOCH, else
// the commit time) right before each installer is written, after fuses and signing have changed the files.
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, lstatSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';

const root = join(__dirname, '..', '..');
const require = createRequire(import.meta.url);
const hookPath = join(root, 'build', 'stable-mtimes.cjs');

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  delete process.env.SOURCE_DATE_EPOCH;
});

function appDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'mtimes-'));
  dirs.push(d);
  const app = join(d, 'mac', 'Demo.app', 'Contents');
  mkdirSync(join(app, 'Resources'), { recursive: true });
  writeFileSync(join(app, 'Info.plist'), 'x');
  writeFileSync(join(app, 'Resources', 'app.asar'), 'y');
  symlinkSync('Resources/app.asar', join(app, 'link'));
  return join(d, 'mac');
}

describe('stable file times in installers (M4)', () => {
  it('the build config runs the hook after packing and before every installer', () => {
    const yml = readFileSync(join(root, 'electron-builder.yml'), 'utf8');
    expect(yml).toMatch(/^afterPack:\s*build\/stable-mtimes\.cjs\s*$/m);
    expect(yml).toMatch(/^artifactBuildStarted:\s*build\/stable-mtimes\.cjs\s*$/m);
  });

  it('pins every file, folder and link of the packed app when an installer starts, not before', async () => {
    process.env.SOURCE_DATE_EPOCH = '1700000000';
    const hook = require(hookPath) as (ctx: unknown) => Promise<void>;
    const out = appDir();
    await hook({ appOutDir: out, arch: 1 });
    // Fuses and signing change files after afterPack: nothing is pinned yet.
    expect(lstatSync(join(out, 'Demo.app', 'Contents', 'Info.plist')).mtimeMs).not.toBe(1700000000 * 1000);
    writeFileSync(join(out, 'Demo.app', 'Contents', 'Info.plist'), 'signed');
    await hook({ targetPresentableName: 'macOS zip', file: '/x/a.zip', arch: 1 });
    for (const p of ['', 'Demo.app', 'Demo.app/Contents', 'Demo.app/Contents/Info.plist', 'Demo.app/Contents/Resources/app.asar', 'Demo.app/Contents/link']) {
      expect(lstatSync(join(out, p)).mtimeMs, p || '.').toBe(1700000000 * 1000);
    }
  });

  it('pins only the folders of the installer\'s own arch', async () => {
    process.env.SOURCE_DATE_EPOCH = '1700000000';
    const hook = require(hookPath) as (ctx: unknown) => Promise<void>;
    const x64 = appDir();
    const arm = appDir();
    await hook({ appOutDir: x64, arch: 1 });
    await hook({ appOutDir: arm, arch: 3 });
    await hook({ targetPresentableName: 'DMG', file: '/x/a.dmg', arch: 1 });
    expect(lstatSync(join(x64, 'Demo.app')).mtimeMs).toBe(1700000000 * 1000);
    expect(lstatSync(join(arm, 'Demo.app')).mtimeMs).not.toBe(1700000000 * 1000);
  });

  // same-build.yml run 51372612164: two debs of one commit differed in changelog.gz, which fpm dates itself.
  it('hands the commit time to the packagers it starts, and keeps a time that was given', async () => {
    const hook = require(hookPath) as (ctx: unknown) => Promise<void>;
    await hook({ targetPresentableName: 'deb', file: '/x/a.deb', arch: 1 });
    expect(process.env.SOURCE_DATE_EPOCH).toBe(execFileSync('git', ['log', '-1', '--format=%ct'], { encoding: 'utf8' }).trim());
    process.env.SOURCE_DATE_EPOCH = '1700000000';
    await hook({ targetPresentableName: 'deb', file: '/x/a.deb', arch: 1 });
    expect(process.env.SOURCE_DATE_EPOCH).toBe('1700000000');
  });

  it('refuses a SOURCE_DATE_EPOCH that is not a whole number of seconds', async () => {
    process.env.SOURCE_DATE_EPOCH = 'yesterday';
    const hook = require(hookPath) as (ctx: unknown) => Promise<void>;
    const out = appDir();
    await hook({ appOutDir: out, arch: 1 });
    await expect(hook({ targetPresentableName: 'macOS zip', file: '/x/a.zip', arch: 1 })).rejects.toThrow(/SOURCE_DATE_EPOCH/);
  });
});

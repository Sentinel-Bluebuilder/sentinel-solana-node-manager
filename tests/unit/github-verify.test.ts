import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ dir: '', packaged: true, version: '9.9.9' }));
vi.mock('electron', () => ({
  app: { getPath: () => state.dir, getAppPath: () => state.dir, getVersion: () => state.version, get isPackaged() { return state.packaged; }, on: () => undefined },
}));

import {
  changedBeyondSigning, compareFiles, filesMatch, parseFileList, parsePackages, PROOF_STEPS, verdictOf, VERIFY_LICENCE_BLOB,
  type BuildProvenance, type FileEntry, type ProofState, type ReleaseInfo, type VerifyReport,
} from '../../src/shared/github-verify';
import { isBuildStatement, unpackBundle, verifyProvenance, type ExpectedBuild } from '../../src/main/services/attestation';
import { commitProof, gitHubLink, hashFolder, installRoot, judgeReproduced, macSignature, releaseProof, sourceProof, windowsSignature } from '../../src/main/services/github-verify';

const A = 'a'.repeat(64);
const B = 'b'.repeat(64);
const C1 = '1'.repeat(40);
const C2 = '2'.repeat(40);
const file = (p: string, sha256 = A): FileEntry => ({ path: p, size: 1, sha256 });

// A real public attestation, made by a release workflow on a tag (zulip/zulip-desktop).
const real = JSON.parse(fs.readFileSync(path.resolve(__dirname, 'fixtures-attestation.json'), 'utf8')) as {
  tag: string; repoId: string; sha256: string; packed: string; bundle: Record<string, any>;
};
const want: ExpectedBuild = {
  repoUrl: 'https://github.com/zulip/zulip-desktop', repoId: real.repoId, workflow: '.github/workflows/release.yml', tag: real.tag,
};

describe('the signed build statement', () => {
  it('passes for the real one and takes the facts from the certificate', () => {
    const p = verifyProvenance(real.bundle, real.sha256, want);
    expect(p.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(p.ref).toBe(`refs/tags/${real.tag}`);
    expect(p.runUrl).toMatch(/^https:\/\/github\.com\/zulip\/zulip-desktop\/actions\/runs\/\d+/);
    expect(p.subjects.some((s) => s.sha256 === real.sha256)).toBe(true);
    expect(p.signedAt).toMatch(/^20\d\d-/);
  });

  it('unpacks what GitHub sends', () => {
    const json = unpackBundle(Buffer.from(real.packed, 'base64'));
    expect(json).toEqual(real.bundle);
    expect(isBuildStatement(json)).toBe(true);
  });

  it('refuses a bundle that claims to be huge before unpacking it', () => {
    expect(() => unpackBundle(Uint8Array.from([0xff, 0xff, 0xff, 0xff, 0x0f, 0]))).toThrow('too large');
    expect(() => unpackBundle(new Uint8Array())).toThrow('damaged');
  });

  it.each<[string, Partial<ExpectedBuild>]>([
    ['another repository', { repoUrl: 'https://github.com/zulip/zulip' }],
    ['a new repository with the same name', { repoId: '1' }],
    ['another workflow', { workflow: '.github/workflows/ci.yml' }],
    ['another release', { tag: 'v0.0.1' }],
  ])('refuses %s', (_what, change) => {
    expect(() => verifyProvenance(real.bundle, real.sha256, { ...want, ...change })).toThrow(expect.objectContaining({ code: 'wrong-builder' }));
  });

  it('refuses another file', () => {
    expect(() => verifyProvenance(real.bundle, A, want)).toThrow(expect.objectContaining({ code: 'bad-signature' }));
  });

  it('refuses a changed statement', () => {
    const changed = structuredClone(real.bundle);
    const statement = JSON.parse(Buffer.from(changed.dsseEnvelope.payload, 'base64').toString());
    statement.subject.push({ name: 'evil.exe', digest: { sha256: A } });
    changed.dsseEnvelope.payload = Buffer.from(JSON.stringify(statement)).toString('base64');
    expect(() => verifyProvenance(changed, A, want)).toThrow(expect.objectContaining({ code: 'bad-signature' }));
  });

  it('refuses a bundle without its public log entry', () => {
    const changed = structuredClone(real.bundle);
    changed.verificationMaterial.tlogEntries = [];
    expect(() => verifyProvenance(changed, real.sha256, want)).toThrow(expect.objectContaining({ code: 'bad-signature' }));
  });
});

describe('the files of this installation', () => {
  const list = [file('app.exe'), file('resources/app.asar')];

  it('match only when every file is the same', () => {
    expect(filesMatch(compareFiles(list, list))).toBe(true);
    expect(filesMatch(compareFiles([], []))).toBe(false);
  });

  it('name what changed, is missing or was added', () => {
    const c = compareFiles(list, [file('app.exe', B), file('evil.dll'), file('notes.txt'), file('Uninstall Node Manager.exe')]);
    expect(c).toEqual({ expected: 2, same: 0, changed: ['app.exe'], missing: ['resources/app.asar'], added: ['evil.dll'] });
    expect(filesMatch(c)).toBe(false);
    expect(filesMatch(compareFiles(list, [...list, file('version.dll')]))).toBe(false);
    expect(filesMatch(compareFiles(list, [...list, file('Uninstall Node Manager.exe')]))).toBe(true);
    expect(filesMatch(compareFiles(list, [...list, file('resources/apparmor-profile'), file('resources/elevate.exe')]))).toBe(true);
  });

  it('sees one changed byte', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nm-verify-'));
    try {
      fs.mkdirSync(path.join(dir, 'resources'));
      fs.writeFileSync(path.join(dir, 'resources', 'app.asar'), 'abc');
      const before = await hashFolder(dir);
      expect(before).toEqual([{ path: 'resources/app.asar', size: 3, sha256: createHash('sha256').update('abc').digest('hex') }]);
      fs.writeFileSync(path.join(dir, 'resources', 'app.asar'), 'abd');
      expect(compareFiles(before, await hashFolder(dir)).changed).toEqual(['resources/app.asar']);
    } finally {
      fs.rmSync(dir, { recursive: true });
    }
  });

  it('lists a folder exactly as the release tool does, shortcuts by their target', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nm-files-'));
    try {
      fs.mkdirSync(path.join(dir, 'Versions', 'A'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'Versions', 'B'));
      fs.writeFileSync(path.join(dir, 'Versions', 'A', 'lib'), 'code');
      // A junction needs no rights on Windows and is a shortcut like a macOS symlink.
      fs.symlinkSync(path.join(dir, 'Versions', 'A'), path.join(dir, 'Current'), 'junction');
      const { listFiles } = (await import(/* @vite-ignore */ '../../tools/release-files.mjs' as string)) as { listFiles: (d: string) => Promise<FileEntry[]> };
      const mine = await hashFolder(dir);
      expect(mine.map((f) => f.path).sort()).toEqual(['Current', 'Versions/A/lib']);
      expect([...mine].sort((a, b) => (a.path < b.path ? -1 : 1))).toEqual(await listFiles(dir));
      // Pointing the shortcut somewhere else is a changed file.
      fs.rmSync(path.join(dir, 'Current'));
      fs.symlinkSync(path.join(dir, 'Versions', 'B'), path.join(dir, 'Current'), 'junction');
      expect(compareFiles(mine, await hashFolder(dir)).changed).toEqual(['Current']);
    } finally {
      fs.rmSync(dir, { recursive: true });
    }
  });

  it('finds the folder on every system', () => {
    expect(path.basename(installRoot(path.join('x', 'App.app', 'Contents', 'MacOS', 'App'), 'darwin'))).toBe('Contents');
    expect(path.basename(installRoot(path.join('x', 'nm', 'nm.exe'), 'win32'))).toBe('nm');
  });

  it('refuses a damaged list', () => {
    const good = { schema: 1, version: '1.0.0', commit: C1, os: 'win', arch: 'x64', files: list };
    expect(parseFileList(JSON.stringify(good)).files).toHaveLength(2);
    for (const bad of [
      null, { ...good, schema: 2 }, { ...good, commit: 'main' }, { ...good, files: [] }, { ...good, files: [file('app.exe')] },
      { ...good, files: [...list, file('../x')] }, { ...good, files: [...list, list[0]] }, { ...good, files: [...list, { path: 'x', size: 1, sha256: 'no' }] },
    ]) expect(() => parseFileList(JSON.stringify(bad))).toThrow('file list');
  });
});

describe('extra files', () => {
  const f = (p: string) => ({ path: p, size: 1, sha256: 'a'.repeat(64) });
  const list = [f('resources/app.asar'), f('Contents/MacOS/app')];

  it('counts programs with and without an extension, and scripts', () => {
    const extra = ['version.dll', 'resources/x.sh', 'Contents/MacOS/helper', 'run.py', 'notes.txt', 'debug.log', 'Contents/Resources/en.lproj/x.strings'];
    expect(compareFiles(list, [...list, ...extra.map(f)]).added).toEqual(['version.dll', 'resources/x.sh', 'Contents/MacOS/helper', 'run.py']);
  });

  it('allows what the Windows installer writes after the list was made', () => {
    const extra = ['Uninstall Sentinel Node Manager Solana.exe', 'resources/elevate.exe', 'resources/other.exe'];
    expect(compareFiles(list, [...list, ...extra.map(f)]).added).toEqual(['resources/other.exe']);
  });

  it('in an AppImage only the resources folder must hold nothing extra', () => {
    const extra = ['AppRun', 'usr/lib/libx.so', 'resources/evil.node'];
    expect(compareFiles(list, [...list, ...extra.map(f)], { appImage: true }).added).toEqual(['resources/evil.node']);
    expect(compareFiles([f('AppRun')], [{ ...f('AppRun'), sha256: 'b'.repeat(64) }], { appImage: true }).changed).toEqual(['AppRun']);
  });
});

describe('the links', () => {
  it('source: public, ours and under exactly our licence', () => {
    const repo = { id: 1450139471, private: false, license: { spdx_id: 'NOASSERTION' } };
    expect(sourceProof(repo, VERIFY_LICENCE_BLOB).state).toBe('ok');
    expect(sourceProof(null, VERIFY_LICENCE_BLOB).code).toBe('not-public');
    expect(sourceProof({ ...repo, private: true }, VERIFY_LICENCE_BLOB).code).toBe('not-public');
    expect(sourceProof({ ...repo, id: 5 }, VERIFY_LICENCE_BLOB).state).toBe('bad');
    expect(sourceProof({ ...repo, license: null }, null).code).toBe('licence-changed');
    // GitHub names every custom licence "Other": another text must not pass as ours.
    expect(sourceProof(repo, 'f'.repeat(40)).code).toBe('licence-changed');
    expect(sourceProof(repo, undefined).state).toBe('unread');
  });

  it('source: the licence id is the one of the LICENSE file here', () => {
    const text = fs.readFileSync(path.resolve(__dirname, '../../LICENSE'), 'utf8').replace(/\r\n/g, '\n');
    const blob = createHash('sha1').update(`blob ${Buffer.byteLength(text)}\0${text}`).digest('hex');
    expect(blob).toBe(VERIFY_LICENCE_BLOB);
  });

  it('commit: the one of the tag', () => {
    expect(commitProof(C1, true, C1, true).state).toBe('ok');
    // Anyone can write a commit into a build: without the signed files it is a claim, never green.
    expect(commitProof(C1, true, C1, false)).toEqual({ state: 'none', code: 'commit-claimed' });
    expect(commitProof(C1, true, C2, true).state).toBe('bad');
    expect(commitProof(null, true, C1, true).state).toBe('none');
    expect(commitProof(C1, true, null, true).state).toBe('none');
    expect(commitProof(C1, false, C1, true).code).toBe('dev-build');
  });

  const asset = (name: string, sha256: string, proven: boolean) => ({ name, sha256, proven, size: 1, url: '' });
  const release = (...assets: ReleaseInfo['assets']): ReleaseInfo => ({ tag: 'v1', publishedAt: '', url: '', prerelease: false, immutable: true, assets });
  const provenance = { subjects: [{ name: 'setup.exe', sha256: A }] } as BuildProvenance;
  const ok = { proof: { state: 'ok' as const, code: 'built-by-github' as const }, provenance };

  it('release: every file is in the statement with the same hash', () => {
    expect(releaseProof(release(asset('setup.exe', A, true)), ok).state).toBe('ok');
    expect(releaseProof(release(asset('setup.exe', B, false)), ok)).toMatchObject({ state: 'bad', code: 'file-replaced' });
    expect(releaseProof(release(asset('setup.exe', A, true), asset('extra.exe', B, false)), ok)).toMatchObject({ state: 'none', detail: 'extra.exe' });
    expect(releaseProof(undefined, ok).code).toBe('no-release');
    expect(releaseProof(release(asset('setup.exe', A, true)), { proof: { state: 'unread', code: 'offline' }, provenance: null }).state).toBe('unread');
    expect(releaseProof(release(asset('setup.exe', A, true)), { proof: { state: 'bad', code: 'bad-signature' }, provenance: null }).state).toBe('bad');
  });

  it('says proven only when all five pass', () => {
    const with_ = (step: string | null, s: ProofState, stale?: VerifyReport['stale']) => verdictOf({
      stale, proofs: Object.fromEntries(PROOF_STEPS.map((k) => [k, { state: k === step ? s : 'ok', code: 'public' }])) as VerifyReport['proofs'],
    });
    expect(with_(null, 'ok')).toBe('proven');
    expect(with_(null, 'ok', 'offline')).toBe('unread');
    for (const step of PROOF_STEPS) {
      expect(with_(step, 'none')).toBe('partly');
      expect(with_(step, 'unread')).toBe('unread');
      expect(with_(step, 'bad')).toBe('mismatch');
      expect(with_(step, 'bad', 'offline')).toBe('mismatch');
    }
  });
});

describe('built again on a second machine', () => {
  const about = { version: '1.0.0', os: 'win', arch: 'x64' } as const;
  const files = [file('app.exe'), file('resources/app.asar')];
  const listOf = (f: FileEntry[]) => ({ schema: 1 as const, version: '1.0.0', commit: C1, os: 'win' as const, arch: 'x64' as const, files: f });
  const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
  const plain = Buffer.from(JSON.stringify(listOf(files)));
  const result = (change: object = {}) => Buffer.from(JSON.stringify({ schema: 1, version: '1.0.0', commit: C1, unsigned: sha(plain), same: 2, total: 2, ...change }));
  const signed = (r: Buffer) => [{ name: 'REPRODUCED-win-x64.json', sha256: sha(r) }, { name: 'UNSIGNED-win-x64.json', sha256: sha(plain) }];
  const judge = (r: Buffer, released = files, subjects = signed(r)) => judgeReproduced(about, C1, subjects, listOf(released), r, plain);

  it('counts when both files are signed and every file was equal', () => {
    expect(judge(result())).toEqual({ same: 2, total: 2 });
  });

  it.each([
    ['not every file was equal', { same: 1 }], ['another number of files', { same: 3, total: 3 }], ['another commit', { commit: 'f'.repeat(40) }],
    ['another version', { version: '1.0.1' }], ['about another list', { unsigned: A }],
  ])('does not count: %s', (_, change) => {
    expect(judge(result(change))).toBeNull();
  });

  it('does not count when nobody signed the result or the list', () => {
    const r = result();
    expect(judge(r, files, [])).toBeNull();
    expect(judge(r, files, signed(r).slice(0, 1))).toBeNull();
    expect(judge(r, files, signed(r).slice(1))).toBeNull();
  });

  it('allows what code signing changes, and nothing else', () => {
    expect(judge(result(), [file('app.exe', B), files[1]])).toEqual({ same: 2, total: 2 });
    expect(judge(result(), [files[0], file('resources/app.asar', B)])).toBeNull();
    expect(judge(result(), [...files, file('resources/extra.js')])).toBeNull();
    expect(judge(result(), [files[0]])).toBeNull();
    const mac = ['MacOS/Node Manager', '_CodeSignature/CodeResources', 'Frameworks/X.framework/Versions/A/X', 'Frameworks/X Helper.app/Contents/MacOS/X Helper'];
    expect(changedBeyondSigning(mac.map((p) => file(p)), mac.map((p) => file(p, B)))).toEqual([]);
    expect(changedBeyondSigning([file('Info.plist')], [file('Info.plist', B)])).toEqual(['Info.plist']);
  });
});

describe('the certificate on the program', () => {
  const subject = 'CN="Company, Inc.", O=Other, C=US';
  it('Windows: only a valid one counts', () => {
    expect(windowsSignature(`Valid|${subject}\r\n`)).toEqual({ valid: true, signer: 'Company, Inc.' });
    expect(windowsSignature(`HashMismatch|${subject}`)?.valid).toBe(false);
    expect(windowsSignature(`UnknownError|${subject}`)?.valid).toBe(false);
    expect(windowsSignature('NotSigned|')).toBeNull();
    expect(windowsSignature('')).toBeNull();
  });

  it('macOS: an ad-hoc signature names nobody and never counts', () => {
    const dev = 'Authority=Developer ID Application: Company Inc (AB12)\nAuthority=Apple Root CA\n';
    expect(macSignature(dev, true, true)).toEqual({ valid: true, signer: 'Company Inc (AB12)' });
    expect(macSignature(dev, false, true)?.valid).toBe(false);
    expect(macSignature(dev, true, false)?.valid).toBe(false);
    expect(macSignature('Signature=adhoc\n', true, true)).toBeNull();
  });
});

describe('a whole check', () => {
  const answers = new Map<string, () => Response>();
  const json = (v: unknown, init?: ResponseInit) => () => new Response(JSON.stringify(v), init);
  const base = 'https://api.github.com/repos/Sentinel-Bluebuilder/sentinel-solana-node-manager';

  beforeEach(() => {
    vi.resetModules();
    state.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nm-verify-'));
    state.packaged = true;
    Object.defineProperty(process, 'resourcesPath', { value: state.dir, configurable: true });
    answers.clear();
    answers.set(base, json({ id: 1450139471, private: false, license: { spdx_id: 'NOASSERTION' }, created_at: '', pushed_at: '' }));
    answers.set(`${base}/git/trees/main?recursive=1`, json({ truncated: false, tree: [{ path: 'LICENSE', type: 'blob', size: 1, sha: VERIFY_LICENCE_BLOB }] }));
    answers.set(`${base}/releases?per_page=50`, json([{ tag_name: 'v9.9.9', published_at: '', html_url: '', prerelease: false, draft: false, assets: [{ name: 'setup.exe', size: 1, digest: `sha256:${A}`, browser_download_url: 'https://x/setup.exe' }] }]));
    vi.stubGlobal('fetch', async (url: string) => (answers.get(url) ?? json({ message: 'Not Found' }, { status: 404 }))());
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    fs.rmSync(state.dir, { recursive: true });
  });
  const load = () => import('../../src/main/services/github-verify');

  it('an old release without proof is partly proven, never proven', async () => {
    const r = await (await load()).verifyRun(true);
    expect(r.proofs.build).toMatchObject({ state: 'none', code: 'no-attestation' });
    expect(r.proofs.computer.code).toBe('no-file-list');
    expect(r.releases[0].assets[0].proven).toBe(false);
    expect(verdictOf(r)).toBe('partly');
  });

  it('a false proof does not match', async () => {
    answers.set(`${base}/attestations/sha256:${A}?per_page=10`, json({ attestations: [{ bundle: real.bundle }] }));
    const r = await (await load()).verifyRun(true);
    expect(r.proofs.build.state).toBe('bad');
    expect(r.releases[0].assets[0].proven).toBe(false);
    expect(verdictOf(r)).toBe('mismatch');
  });

  it('a file list that nobody signed proves nothing', async () => {
    const os_ = { win32: 'win', darwin: 'mac', linux: 'linux' }[process.platform as 'win32'];
    const list = JSON.stringify({ schema: 1, version: '9.9.9', commit: C1, os: os_, arch: process.arch, files: [file('resources/app.asar')] });
    answers.set(`${base}/releases?per_page=50`, json([{ tag_name: 'v9.9.9', published_at: '', html_url: '', prerelease: false, draft: false, assets: [{ name: `FILES-${os_}-${process.arch}.json`, size: 1, digest: null, browser_download_url: 'https://x/list' }] }]));
    answers.set('https://x/list', () => new Response(list));
    const r = await (await load()).verifyRun(true);
    expect(r.proofs.computer.state).toBe('none');
    expect(r.files).toBeNull();
  });

  it('counts the signed commits that led to this version, not later ones', async () => {
    const commit = (sha: string, verified: boolean) => ({ sha, html_url: '', commit: { message: 'x', author: { date: '' }, verification: { verified } } });
    answers.set(`${base}/commits?per_page=20`, json([commit('f'.repeat(40), false), commit(C1, true)]));
    answers.set(`${base}/commits/v9.9.9`, json(commit(C1, true)));
    answers.set(`${base}/commits?per_page=20&sha=${C1}`, json([commit(C1, true), commit('e'.repeat(40), true)]));
    const r = await (await load()).verifyRun(true);
    expect(r.history).toEqual({ signed: 2, total: 2 });
    expect(r.commits[0].signed).toBe(false);
  });

  it('a development build has nothing to compare', async () => {
    state.packaged = false;
    const r = await (await load()).verifyRun(true);
    expect([r.proofs.commit.code, r.proofs.computer.code]).toEqual(['dev-build', 'dev-build']);
  });

  it('keeps the older answer, marked, when GitHub cannot be read', async () => {
    const m = await load();
    const first = await m.verifyRun(true);
    answers.set(base, () => new Response('{}', { status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1800000000' } }));
    const limited = await m.verifyRun(true);
    expect(limited).toMatchObject({ stale: 'rate-limited', checkedAt: first.checkedAt });
    answers.set(base, () => { throw new Error('no network'); });
    expect(verdictOf(await m.verifyRun(true))).toBe('unread');
    expect((await m.verifyStatus()).stale).toBeUndefined();
  });

  it('without GitHub and without an older answer it still gives the local facts, all unread', async () => {
    answers.set(base, () => { throw new Error('no network'); });
    const m = await load();
    const r = await m.verifyRun(true);
    expect(r).toMatchObject({ checkedAt: '', stale: 'offline', repo: null, releases: [], app: { version: '9.9.9' } });
    expect(PROOF_STEPS.map((s) => r.proofs[s])).toEqual(PROOF_STEPS.map(() => ({ state: 'unread', code: 'offline' })));
    expect(r.nodeImage.files.map((f) => [f.pinned.length, f.published])).toEqual([[64, null], [64, null]]);
    expect(verdictOf(r)).toBe('unread');
    expect(await m.verifyStatus()).toMatchObject({ checkedAt: '', proofs: { source: { state: 'unread', code: 'not-checked' } } });
  });

  it('asks again with the ETag: an unchanged answer is a 304, not one of the 60 calls an hour, and gives the same report', async () => {
    const m = await load();
    const tag = (body: unknown, etag: string) => () => new Response(JSON.stringify(body), { headers: { etag } });
    const repo = { id: 1450139471, private: false, license: { spdx_id: 'NOASSERTION' }, created_at: '', pushed_at: '' };
    answers.set(base, tag(repo, '"r1"'));
    const first = await m.verifyRun(true);
    let full = 0;
    let unchanged = 0;
    vi.stubGlobal('fetch', async (url: string, init?: { headers?: Record<string, string> }) => {
      if (url === base && init?.headers?.['if-none-match'] === '"r1"') {
        unchanged++;
        return new Response(null, { status: 304 });
      }
      full++;
      return (answers.get(url) ?? json({ message: 'Not Found' }, { status: 404 }))();
    });
    const again = await m.verifyRun(true);
    expect(unchanged).toBe(1);
    expect(again.repo).toEqual(first.repo);
    expect(again.proofs.source).toEqual(first.proofs.source);
    expect(full).toBeGreaterThan(0); // the other routes carried no ETag here
  });

  it('does not ask again within ten minutes, and drops the answer of another version', async () => {
    const m = await load();
    const first = await m.verifyRun();
    vi.stubGlobal('fetch', () => { throw new Error('asked again'); });
    expect(await m.verifyRun()).toBe(first);
    state.version = '9.9.10';
    expect((await m.verifyStatus()).checkedAt).toBe('');
    state.version = '9.9.9';
  });
});

describe('the package list', () => {
  it('reads the notices the app ships', () => {
    const list = parsePackages(fs.readFileSync(path.resolve(__dirname, '../../THIRD-PARTY-NOTICES.md'), 'utf8'));
    expect(list.length).toBeGreaterThan(100);
    expect(list.every((p) => p.name && p.version && p.licence)).toBe(true);
  });
});

describe('links from GitHub\'s answer (worker B finding, fixed 2026-12-16)', () => {
  it('keeps github.com over https only', () => {
    expect(gitHubLink('https://github.com/o/r/releases/tag/v1')).toBe('https://github.com/o/r/releases/tag/v1');
    expect(gitHubLink('https://github.com/o/r/releases/download/v1/a.exe')).toBe('https://github.com/o/r/releases/download/v1/a.exe');
    for (const bad of ['https://evil.example/o/r', 'http://github.com/o/r', 'https://github.com.evil.example/x', 'https://user@github.com/x',
      'https://github.com:8443/x', 'javascript:alert(1)', 'file:///C:/x', '', null, 42]) expect(gitHubLink(bad), String(bad)).toBe('');
  });
});

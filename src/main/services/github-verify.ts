import { app } from 'electron';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import nodeFs from 'node:fs';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  changedBeyondSigning, compareFiles, fileListName, filesMatch, parseFileList, parsePackages, reproducedName, unsignedListName, VERIFY_REPO, VERIFY_LICENCE, VERIFY_LICENCE_BLOB, VERIFY_REPO_ID, VERIFY_REPO_URL, VERIFY_WORKFLOW,
  type BuildProvenance, type CodeSignature, type FileEntry, type FileList, type Proof, type ProofCode, type ReleaseInfo, type Reproduced, type VerifyReport,
} from '../../shared/github-verify';
import { AttestationError, isBuildStatement, unpackBundle, verifyProvenance } from './attestation';
import { log } from './logger';
import { PREBUILT_IMAGE_RELEASE_URL, prebuiltAssetFor } from './prebuilt-image';

// ─── GitHub Verify ───
// Reads the public GitHub API without an account (60 calls an hour for each address) and checks the files of
// this installation against the list our release workflow signed. Read when the page asks, never in the background.

const API = `https://api.github.com/repos/${VERIFY_REPO}`;
const FRESH_MS = 10 * 60_000;
const MAX_LIST = 8_000_000;

export class GithubError extends Error {
  constructor(readonly code: Extract<ProofCode, 'offline' | 'rate-limited' | 'github-error'>, message: string) {
    super(message);
  }
}

// ─── GitHub ───

async function get(url: string, accept = 'application/vnd.github+json', etag?: string): Promise<Response> {
  let res: Response;
  try {
    const headers: Record<string, string> = { accept, 'user-agent': 'sentinel-node-manager' };
    if (etag) headers['if-none-match'] = etag;
    res = await fetch(url, { headers, signal: AbortSignal.timeout(20_000) });
  } catch (err) {
    throw new GithubError('offline', (err as Error).message);
  }
  if (res.status === 429 || (res.status === 403 && res.headers.get('x-ratelimit-remaining') === '0')) {
    const reset = Number(res.headers.get('x-ratelimit-reset'));
    throw new GithubError('rate-limited', reset ? `GitHub answers again at ${new Date(reset * 1000).toISOString()}` : 'too many requests');
  }
  // 304: unchanged since the answer kept with `etag`. 404: no such thing. 422: no such commit or tag.
  if (!res.ok && res.status !== 304 && res.status !== 404 && res.status !== 422) throw new GithubError('github-error', `GitHub answered ${res.status}`);
  return res;
}

/**
 * GitHub's last answers with their ETag, by address. Asked again with If-None-Match: an unchanged answer comes back
 * as 304, which GitHub does not count against the 60 calls an hour (docs.github.com, "Use conditional requests").
 */
const tagged = new Map<string, { etag: string; body: unknown }>();
const TAGGED_MAX = 200;

/** The answer, or null when GitHub says there is no such thing. */
async function api<T>(route: string): Promise<T | null> {
  const url = `${API}${route}`;
  const had = tagged.get(url);
  const res = await get(url, undefined, had?.etag);
  if (res.status === 304 && had) return had.body as T;
  if (!res.ok) {
    tagged.delete(url);
    return null;
  }
  const body = (await res.json()) as T;
  const etag = res.headers.get('etag');
  if (etag) {
    tagged.delete(url);
    tagged.set(url, { etag, body });
    if (tagged.size > TAGGED_MAX) tagged.delete(tagged.keys().next().value!);
  }
  return body;
}

async function download(url: string, max: number): Promise<Buffer | null> {
  const res = await get(url, '*/*');
  if (!res.ok) return null;
  if (Number(res.headers.get('content-length') ?? 0) > max) throw new GithubError('github-error', 'the file is too large');
  const body = Buffer.from(await res.arrayBuffer());
  if (body.length > max) throw new GithubError('github-error', 'the file is too large');
  return body;
}

interface ApiRepo { private: boolean; license: { spdx_id: string } | null; created_at: string; pushed_at: string; id: number }
interface ApiCommit { sha: string; html_url: string; commit: { message: string; author: { date: string }; verification?: { verified: boolean } } }
interface ApiRelease {
  tag_name: string; published_at: string | null; html_url: string; prerelease: boolean; draft: boolean; immutable?: boolean;
  assets: { name: string; size: number; digest: string | null; browser_download_url: string }[];
}
interface ApiRuns { workflow_runs: { name: string; conclusion: string | null; status: string; head_branch: string; head_sha: string; created_at: string; html_url: string }[] }
interface ApiTree { truncated: boolean; tree: { path: string; type: string; size?: number; sha?: string }[] }

const digestOf = (d: string | null): string | null => (d?.startsWith('sha256:') ? d.slice(7).toLowerCase() : null);

// ─── The build proof ───

interface Build {
  proof: Proof;
  provenance: BuildProvenance | null;
}

export async function readProvenance(sha256: string, tag: string): Promise<Build> {
  const answer = await api<{ attestations: { bundle: unknown; bundle_url?: string }[] }>(`/attestations/sha256:${sha256}?per_page=10`);
  let failure: AttestationError | undefined;
  for (const a of answer?.attestations ?? []) {
    try {
      let json = a.bundle;
      if (!json) {
        // GitHub answers with a short-lived link instead of the bundle itself.
        if (!a.bundle_url?.startsWith('https://')) continue;
        const raw = await download(a.bundle_url, 4_000_000);
        if (!raw) continue;
        json = unpackBundle(raw);
      }
      // The parts list and the locked release have statements of their own about the same file.
      if (!isBuildStatement(json)) continue;
      const provenance = verifyProvenance(json, sha256, { repoUrl: VERIFY_REPO_URL, repoId: VERIFY_REPO_ID, workflow: VERIFY_WORKFLOW, tag });
      return { proof: { state: 'ok', code: 'built-by-github' }, provenance };
    } catch (err) {
      if (err instanceof GithubError) throw err;
      failure ??= err instanceof AttestationError ? err : new AttestationError('bad-signature', (err as Error).message);
    }
  }
  if (failure) return { proof: { state: 'bad', code: failure.code, detail: failure.message }, provenance: null };
  return { proof: { state: 'none', code: 'no-attestation' }, provenance: null };
}

// ─── The files of this installation ───

const OS: Record<string, FileList['os']> = { win32: 'win', darwin: 'mac', linux: 'linux' };

/** Windows and Linux: the folder of the program. macOS: the Contents folder of the .app. */
export function installRoot(exe = process.execPath, platform: string = process.platform): string {
  return platform === 'darwin' ? path.dirname(path.dirname(exe)) : path.dirname(exe);
}

/** Electron's own fs shows app.asar as a folder; original-fs shows the file. Outside Electron there is only one. */
function plainFs(): typeof nodeFs {
  return process.versions.electron ? (createRequire(__filename)('original-fs') as typeof nodeFs) : nodeFs;
}

export async function hashFolder(root: string, io: typeof nodeFs = plainFs()): Promise<FileEntry[]> {
  const out: FileEntry[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const e of await io.promises.readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      const rel = path.relative(root, full).split(path.sep).join('/');
      // A shortcut is compared by where it points, as tools/release-files.mjs lists it.
      if (e.isSymbolicLink()) out.push({ path: rel, size: 0, sha256: createHash('sha256').update(`link:${await io.promises.readlink(full)}`).digest('hex') });
      else if (e.isDirectory()) await walk(full);
      else if (e.isFile()) {
        const hash = createHash('sha256');
        let size = 0;
        for await (const chunk of io.createReadStream(full)) {
          hash.update(chunk as Buffer);
          size += (chunk as Buffer).length;
        }
        out.push({ path: rel, size, sha256: hash.digest('hex') });
      }
    }
  };
  await walk(root);
  return out;
}

// ─── The five links ───

function buildCommit(): string | null {
  const c = typeof __BUILD_COMMIT__ === 'string' ? __BUILD_COMMIT__ : '';
  return /^[0-9a-f]{40}$/.test(c) ? c : null;
}

function aboutApp(): VerifyReport['app'] {
  return {
    version: app.getVersion(), commit: buildCommit(), packaged: app.isPackaged,
    os: OS[process.platform] ?? 'linux', arch: process.arch, electron: process.versions.electron ?? '',
  };
}

/** `licenceBlob`: git blob id of LICENSE on main; null = no such file, undefined = the file list was not read. */
export function sourceProof(repo: Pick<ApiRepo, 'private' | 'license' | 'id'> | null, licenceBlob: string | null | undefined): Proof {
  if (!repo || repo.private || String(repo.id) !== VERIFY_REPO_ID) return { state: 'bad', code: 'not-public' };
  if (licenceBlob === undefined) return { state: 'unread', code: 'github-error' };
  return licenceBlob === VERIFY_LICENCE_BLOB ? { state: 'ok', code: 'public' } : { state: 'bad', code: 'licence-changed', detail: licenceBlob ? repo.license?.spdx_id ?? 'other' : 'none' };
}

/** The commit inside the app is only its own claim until the installed files are the signed ones (`confirmed`). */
export function commitProof(own: string | null, packaged: boolean, tagCommit: string | null, confirmed: boolean): Proof {
  if (!packaged) return { state: 'none', code: 'dev-build' };
  if (!tagCommit) return { state: 'none', code: 'no-tag' };
  if (!own) return { state: 'none', code: 'commit-unknown' };
  if (own !== tagCommit) return { state: 'bad', code: 'commit-differs', detail: `${own} / ${tagCommit}` };
  return confirmed ? { state: 'ok', code: 'commit-matches' } : { state: 'none', code: 'commit-claimed' };
}

/** Every file of the release must be named in the build statement with the hash GitHub holds now. */
export function releaseProof(release: ReleaseInfo | undefined, build: Build): Proof {
  if (build.proof.state === 'unread') return build.proof;
  if (!release) return { state: 'none', code: 'no-release' };
  if (build.proof.state !== 'ok' || !build.provenance) return { state: build.proof.state === 'bad' ? 'bad' : 'none', code: 'files-not-proven' };
  const signed = new Map(build.provenance.subjects.map((s) => [s.name, s.sha256]));
  const replaced = release.assets.filter((a) => signed.has(a.name) && signed.get(a.name) !== a.sha256);
  if (replaced.length) return { state: 'bad', code: 'file-replaced', detail: replaced.map((a) => a.name).join(', ') };
  const open = release.assets.filter((a) => !a.proven);
  if (open.length) return { state: 'none', code: 'files-not-proven', detail: open.map((a) => a.name).join(', ') };
  return { state: 'ok', code: 'files-proven' };
}

async function computerProof(about: VerifyReport['app'], list: FileList | null, build: Proof): Promise<{ proof: Proof; files: VerifyReport['files'] }> {
  if (!about.packaged) return { proof: { state: 'none', code: 'dev-build' }, files: null };
  if (build.state === 'unread') return { proof: build, files: null };
  if (!list) return { proof: { state: 'none', code: 'no-file-list' }, files: null };
  if (build.state !== 'ok') return { proof: { state: build.state, code: 'list-not-proven', detail: build.detail }, files: null };
  try {
    const files = compareFiles(list.files, await hashFolder(installRoot()), { appImage: Boolean(process.env.APPIMAGE) });
    if (filesMatch(files)) return { proof: { state: 'ok', code: 'same-files' }, files };
    const wrong = [...files.changed, ...files.missing, ...files.added];
    return { proof: { state: 'bad', code: 'files-differ', detail: wrong.slice(0, 20).join(', ') }, files };
  } catch (err) {
    return { proof: { state: 'unread', code: 'files-unreadable', detail: (err as Error).message }, files: null };
  }
}

/** The signed file list names the commit and, in the same statement, the other files of the release. */
async function buildProof(about: VerifyReport['app'], own: ApiRelease | undefined, tagCommit: string | null): Promise<Build & { list: FileList | null }> {
  const tag = `v${about.version}`;
  if (!own) return { proof: { state: 'none', code: 'no-release' }, provenance: null, list: null };
  try {
    const asset = own.assets.find((a) => a.name === fileListName(about.os, about.arch));
    const raw = asset && (await download(asset.browser_download_url, MAX_LIST));
    const sha256 = raw ? createHash('sha256').update(raw).digest('hex') : own.assets.map((a) => digestOf(a.digest)).find(Boolean);
    if (!sha256) return { proof: { state: 'none', code: 'no-attestation' }, provenance: null, list: null };
    const build = await readProvenance(sha256, tag);
    if (!build.provenance) return { ...build, list: null };
    const { commit } = build.provenance;
    if (tagCommit && commit !== tagCommit) return { proof: { state: 'bad', code: 'wrong-commit', detail: `${commit} / ${tagCommit}` }, provenance: null, list: null };
    if (!raw) return { ...build, list: null };
    const list = parseFileList(raw.toString('utf8'));
    if (list.commit !== commit || list.version !== about.version || list.os !== about.os || list.arch !== about.arch) {
      return { proof: { state: 'bad', code: 'wrong-commit', detail: `${list.version} ${list.os}-${list.arch} ${list.commit}` }, provenance: null, list: null };
    }
    return { ...build, list };
  } catch (err) {
    const code = err instanceof GithubError ? err.code : 'github-error';
    return { proof: { state: 'unread', code, detail: (err as Error).message }, provenance: null, list: null };
  }
}

// ─── Built again ───

type Subjects = NonNullable<BuildProvenance>['subjects'];
const sha256Of = (b: Buffer | string): string => createHash('sha256').update(b).digest('hex');

/**
 * Counts only when the result and the list it is about are both in the signed statement, name this release, every file
 * was equal, and the released files differ from that list by code signing alone.
 */
export function judgeReproduced(
  about: Pick<VerifyReport['app'], 'version' | 'os' | 'arch'>, commit: string, subjects: Subjects, released: FileList, result: Buffer, unsigned: Buffer,
): VerifyReport['reproduced'] {
  const signed = (name: string, raw: Buffer): boolean => subjects.some((s) => s.name === name && s.sha256 === sha256Of(raw));
  if (!signed(reproducedName(about.os, about.arch), result) || !signed(unsignedListName(about.os, about.arch), unsigned)) return null;
  const r = JSON.parse(result.toString('utf8')) as Reproduced;
  const list = parseFileList(unsigned.toString('utf8'));
  const fits = r.schema === 1 && r.version === about.version && r.commit === commit && r.unsigned === sha256Of(unsigned)
    && list.version === about.version && list.commit === commit && list.os === about.os && list.arch === about.arch
    && r.total === list.files.length && r.total > 0 && r.same === r.total && changedBeyondSigning(list.files, released.files).length === 0;
  return fits ? { same: r.same, total: r.total } : null;
}

async function reproduced(about: VerifyReport['app'], own: ApiRelease | undefined, build: Build & { list: FileList | null }): Promise<VerifyReport['reproduced']> {
  const asset = (name: string): string | undefined => own?.assets.find((a) => a.name === name)?.browser_download_url;
  const [resultUrl, listUrl] = [asset(reproducedName(about.os, about.arch)), asset(unsignedListName(about.os, about.arch))];
  if (!resultUrl || !listUrl || !build.provenance || !build.list) return null;
  try {
    const [result, unsigned] = await Promise.all([download(resultUrl, 100_000), download(listUrl, MAX_LIST)]);
    return result && unsigned ? judgeReproduced(about, build.provenance.commit, build.provenance.subjects, build.list, result, unsigned) : null;
  } catch (err) {
    log.warn('second build not read', { err: (err as Error).message });
    return null;
  }
}

// ─── Code signing ───

/** `status|subject` of Get-AuthenticodeSignature. Only Valid counts: HashMismatch is a changed file, UnknownError an unknown signer. */
export function windowsSignature(out: string): CodeSignature | null {
  const [status, ...rest] = out.trim().split('|');
  const signer = /(?:^|,\s*)(?:CN|O)=("[^"]+"|[^,]+)/.exec(rest.join('|'))?.[1].replaceAll('"', '').trim() ?? '';
  return signer ? { valid: status === 'Valid', signer } : null;
}

/** `details`: what `codesign -dv --verbose=2` says. An ad-hoc signature names nobody and never counts. */
export function macSignature(details: string, sealed: boolean, accepted: boolean): CodeSignature | null {
  const signer = /^Authority=Developer ID Application: (.+)$/m.exec(details)?.[1].trim();
  return signer ? { valid: sealed && accepted, signer } : null;
}

/** Asks the operating system about the running program. Linux has no such check. */
async function codeSignature(): Promise<CodeSignature | null> {
  if (!app.isPackaged || process.platform === 'linux') return null;
  const run = promisify(execFile);
  try {
    if (process.platform === 'win32') {
      // Without PSModulePath: one left by PowerShell 7 makes Windows PowerShell load the wrong security module.
      const { stdout } = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        '$s = Get-AuthenticodeSignature -LiteralPath $env:SNM_SIGNED_FILE; "$($s.Status)|$($s.SignerCertificate.Subject)"'],
      { env: { ...process.env, PSModulePath: '', SNM_SIGNED_FILE: process.execPath }, timeout: 30_000, windowsHide: true });
      return windowsSignature(stdout);
    }
    const bundle = path.dirname(installRoot());
    const passes = (cmd: string, args: string[]): Promise<boolean> => run(cmd, args, { timeout: 60_000 }).then(() => true, () => false);
    const { stderr } = await run('/usr/bin/codesign', ['-dv', '--verbose=2', bundle], { timeout: 30_000 });
    if (!macSignature(stderr, true, true)) return null;
    const [sealed, accepted] = await Promise.all([
      passes('/usr/bin/codesign', ['--verify', '--deep', '--strict', bundle]), passes('/usr/sbin/spctl', ['--assess', '--type', 'execute', bundle]),
    ]);
    return macSignature(stderr, sealed, accepted);
  } catch (err) {
    log.warn('code signature not read', { err: (err as Error).message });
    return null;
  }
}

// ─── The report ───

async function packages(): Promise<VerifyReport['packages']> {
  const file = path.join(app.isPackaged ? process.resourcesPath : app.getAppPath(), 'THIRD-PARTY-NOTICES.md');
  try {
    return parsePackages(await fs.readFile(file, 'utf8'));
  } catch (err) {
    log.warn('package list not read', { err: (err as Error).message });
    return [];
  }
}

/**
 * A link from GitHub's answer, kept only when it leads to github.com over https: the answer is data from the network,
 * and these links are shown and opened as GitHub's. Anything else becomes ''.
 */
export function gitHubLink(raw: unknown): string {
  if (typeof raw !== 'string' || !URL.canParse(raw)) return '';
  const u = new URL(raw);
  return u.protocol === 'https:' && u.hostname === 'github.com' && !u.username && !u.password && !u.port ? u.href : '';
}

async function read(): Promise<VerifyReport> {
  const about = aboutApp();
  const tag = `v${about.version}`;
  const [repo, commits, tagged, runs, tree, languages, releases] = await Promise.all([
    api<ApiRepo>(''),
    api<ApiCommit[]>('/commits?per_page=20'),
    api<ApiCommit>(`/commits/${encodeURIComponent(tag)}`),
    api<ApiRuns>('/actions/runs?per_page=20'),
    api<ApiTree>('/git/trees/main?recursive=1'),
    api<Record<string, number>>('/languages'),
    api<ApiRelease[]>('/releases?per_page=50'),
  ]);

  const published = (releases ?? []).filter((r) => !r.draft);
  const build = await buildProof(about, published.find((r) => r.tag_name === tag), tagged?.sha ?? null);
  const proven = new Set(build.provenance?.subjects.map((s) => `${s.name} ${s.sha256}`));
  const all = published.map((r): ReleaseInfo => ({
    tag: r.tag_name, publishedAt: r.published_at ?? '', url: gitHubLink(r.html_url), prerelease: r.prerelease, immutable: r.immutable === true,
    assets: r.assets.map((a) => {
      const sha256 = digestOf(a.digest);
      return { name: a.name, size: a.size, sha256, url: gitHubLink(a.browser_download_url), proven: r.tag_name === tag && proven.has(`${a.name} ${sha256}`) };
    }),
  }));
  // One more call only when the code moved on after this release.
  const history = tagged && commits?.[0]?.sha !== tagged.sha ? await api<ApiCommit[]>(`/commits?per_page=20&sha=${tagged.sha}`) : commits;
  const [computer, again, signature] = await Promise.all([
    computerProof(about, build.list, build.proof), reproduced(about, published.find((r) => r.tag_name === tag), build), codeSignature(),
  ]);

  const imageTag = PREBUILT_IMAGE_RELEASE_URL.split('/').pop() ?? '';
  const image = all.find((r) => r.tag === imageTag);
  const blobs = tree && !tree.truncated ? tree.tree.filter((f) => f.type === 'blob') : null;
  const licenceBlob = blobs ? blobs.find((f) => f.path === 'LICENSE')?.sha ?? null : undefined;
  return {
    checkedAt: new Date().toISOString(),
    app: about,
    proofs: {
      source: sourceProof(repo, licenceBlob),
      commit: commitProof(about.commit, about.packaged, tagged?.sha ?? null, build.proof.state === 'ok' && computer.proof.state === 'ok'),
      build: build.proof,
      release: releaseProof(all.find((r) => r.tag === tag), build),
      computer: computer.proof,
    },
    repo: repo && {
      licence: licenceBlob === VERIFY_LICENCE_BLOB ? VERIFY_LICENCE : repo.license?.spdx_id ?? null, createdAt: repo.created_at, pushedAt: repo.pushed_at,
      files: blobs?.length ?? null,
      testFiles: blobs?.filter((f) => /\.test\.tsx?$/.test(f.path)).length ?? null,
      bytes: blobs?.reduce((n, f) => n + (f.size ?? 0), 0) ?? null,
      languages: Object.entries(languages ?? {}).map(([name, n]) => ({ name, bytes: n })),
    },
    history: { signed: (history ?? []).filter((c) => c.commit.verification?.verified === true).length, total: history?.length ?? 0 },
    commits: (commits ?? []).map((c) => ({
      sha: c.sha, title: c.commit.message.split('\n')[0], at: c.commit.author.date, signed: c.commit.verification?.verified === true, url: gitHubLink(c.html_url),
    })),
    runs: (runs?.workflow_runs ?? []).map((r) => ({
      name: r.name, result: r.conclusion ?? r.status, branch: r.head_branch, commit: r.head_sha, at: r.created_at, url: gitHubLink(r.html_url),
    })),
    releases: all.filter((r) => !r.tag.startsWith('node-image-')),
    provenance: build.provenance,
    files: computer.files,
    reproduced: again,
    signature,
    nodeImage: {
      tag: imageTag,
      url: image?.url || `${VERIFY_REPO_URL}/releases/tag/${imageTag}`,
      files: ['amd64', 'arm64'].map((arch) => {
        const a = prebuiltAssetFor(arch);
        return { name: a.file, pinned: a.sha256, published: image?.assets.find((x) => x.name === a.file)?.sha256 ?? null };
      }),
    },
    packages: await packages(),
  };
}

// ─── Without GitHub ───

/** What this computer knows by itself. Every link is unread, so nothing here can look proven. */
async function localReport(code: ProofCode): Promise<VerifyReport> {
  const unread: Proof = { state: 'unread', code };
  return {
    checkedAt: '', app: aboutApp(),
    proofs: { source: unread, commit: unread, build: unread, release: unread, computer: unread },
    repo: null, commits: [], history: { signed: 0, total: 0 }, runs: [], releases: [], provenance: null, files: null, reproduced: null, signature: null,
    nodeImage: {
      tag: PREBUILT_IMAGE_RELEASE_URL.split('/').pop() ?? '', url: PREBUILT_IMAGE_RELEASE_URL,
      files: ['amd64', 'arm64'].map((arch) => {
        const a = prebuiltAssetFor(arch);
        return { name: a.file, pinned: a.sha256, published: null };
      }),
    },
    packages: await packages(),
  };
}

// ─── The last answer ───

const cacheFile = (): string => path.join(app.getPath('userData'), 'github-verify.json');
let last: VerifyReport | null = null;
let running: Promise<VerifyReport> | null = null;

/** An answer about another version or build says nothing about this one. */
const sameApp = (a: VerifyReport['app'], b: VerifyReport['app']): boolean =>
  (['version', 'commit', 'packaged', 'os', 'arch', 'electron'] as const).every((k) => a[k] === b[k]);

/** The last check of this very app, or only what this computer knows. */
export async function verifyStatus(): Promise<VerifyReport> {
  return (await lastCheck()) ?? localReport('not-checked');
}

async function lastCheck(): Promise<VerifyReport | null> {
  if (!last) {
    try {
      last = JSON.parse(await fs.readFile(cacheFile(), 'utf8')) as VerifyReport;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') log.warn('last GitHub check not read', { err: (err as Error).message });
      return null;
    }
  }
  return last.app && sameApp(last.app, aboutApp()) ? last : null;
}

async function check(before: VerifyReport | null): Promise<VerifyReport> {
  try {
    last = await read();
  } catch (err) {
    if (!(err instanceof GithubError)) throw err;
    log.warn('GitHub not read', { code: err.code, err: err.message });
    return { ...(before ?? (await localReport(err.code))), stale: err.code };
  }
  try {
    await fs.writeFile(cacheFile(), JSON.stringify(last));
  } catch (err) {
    log.warn('GitHub check not saved', { err: (err as Error).message });
  }
  return last;
}

export async function verifyRun(force = false): Promise<VerifyReport> {
  const before = await lastCheck();
  if (!force && before && Date.now() - Date.parse(before.checkedAt) < FRESH_MS) return before;
  running ??= check(before).finally(() => { running = null; });
  return running;
}

// ─── GitHub Verify: what the page shows and how the answers are judged ───
// Pure: no network, no Electron. The rules and their sources are in docs/GITHUB-VERIFY.md.

export const VERIFY_REPO = 'Sentinel-Bluebuilder/sentinel-solana-node-manager';
export const VERIFY_REPO_URL = `https://github.com/${VERIFY_REPO}`;
/** GitHub's number for the repository. A new repository with the same name gets another one. */
export const VERIFY_REPO_ID = '1450139471';
/** The licence of the repository: GitHub calls it "Other", so its LICENSE file is compared by git blob id. */
export const VERIFY_LICENCE = 'Sentinel dVPN License';
export const VERIFY_LICENCE_BLOB = '8f7202d2744608a3e070013d4e63aa597b15f838';
export const VERIFY_WORKFLOW = '.github/workflows/release.yml';

/** `none`: there is no proof to check. `unread`: the proof could not be read now. Neither is ever shown as passed. */
export type ProofState = 'ok' | 'bad' | 'none' | 'unread';
export type ProofStep = 'source' | 'commit' | 'build' | 'release' | 'computer';
export const PROOF_STEPS: readonly ProofStep[] = ['source', 'commit', 'build', 'release', 'computer'];

export type ProofCode =
  | 'not-checked'
  | 'public' | 'not-public' | 'licence-changed'
  | 'commit-matches' | 'commit-claimed' | 'commit-differs' | 'commit-unknown' | 'no-tag'
  | 'built-by-github' | 'no-attestation' | 'bad-signature' | 'wrong-builder' | 'wrong-commit'
  | 'files-proven' | 'files-not-proven' | 'file-replaced' | 'no-release'
  | 'same-files' | 'files-differ' | 'no-file-list' | 'list-not-proven' | 'dev-build' | 'files-unreadable'
  | 'offline' | 'rate-limited' | 'github-error';

export interface Proof {
  state: ProofState;
  code: ProofCode;
  /** The raw reason, for the evidence panel and the command line. */
  detail?: string;
}

export interface FileEntry {
  /** Relative to the installation folder, with forward slashes. */
  path: string;
  size: number;
  sha256: string;
}

/** `FILES-<os>-<arch>.json` of a release, written by tools/release-files.mjs. */
export interface FileList {
  schema: 1;
  version: string;
  commit: string;
  os: 'win' | 'mac' | 'linux';
  arch: 'x64' | 'arm64';
  files: FileEntry[];
}

export interface FileComparison {
  expected: number;
  same: number;
  changed: string[];
  missing: string[];
  /** Files that can run and are not part of the release. */
  added: string[];
}

export interface ReleaseAsset {
  name: string;
  size: number;
  sha256: string | null;
  url: string;
  /** Named in the verified build attestation with this hash. */
  proven: boolean;
}

export interface ReleaseInfo {
  tag: string;
  publishedAt: string;
  url: string;
  prerelease: boolean;
  /** Locked by GitHub: files and tag cannot change any more. */
  immutable: boolean;
  assets: ReleaseAsset[];
}

export interface BuildProvenance {
  commit: string;
  ref: string;
  workflow: string;
  runUrl: string;
  runner: string;
  issuer: string;
  /** Position in the public transparency log. */
  logIndex: string;
  signedAt: string | null;
  /** Name and SHA-256 of every file the attestation covers. */
  subjects: { name: string; sha256: string }[];
}

/**
 * `UNSIGNED-<os>-<arch>.json` (same form as the file list): the app folder before code signing. A code signature carries
 * its time, so two signed builds always differ; the second build is compared with this one.
 */
export const unsignedListName = (os: string, arch: string): string => `UNSIGNED-${os}-${arch}.json`;
export const reproducedName = (os: string, arch: string): string => `REPRODUCED-${os}-${arch}.json`;

/** `REPRODUCED-<os>-<arch>.json`, written by tools/compare-builds.mjs only when a second machine built the same files. */
export interface Reproduced {
  schema: 1;
  version: string;
  commit: string;
  /** SHA-256 of the unsigned list that was compared. */
  unsigned: string;
  same: number;
  total: number;
}

/** The files a code signature changes or adds: programs, libraries and the seals of a macOS bundle. */
const SIGNED_FILES = /\.(exe|dll|node|dylib)$|(^|\/)_CodeSignature\/|(^|\/)CodeResources$|^MacOS\/[^/]+$|\.app\/Contents\/MacOS\/[^/]+$|\.framework\/(Versions\/[^/]+\/)?[^/.]+$|\/Helpers\/[^/.]+$/;

/** What else than code signing changed between the two lists. Empty = the released files are the compared ones. */
export function changedBeyondSigning(unsigned: FileEntry[], released: FileEntry[]): string[] {
  const before = new Map(unsigned.map((f) => [f.path, f.sha256]));
  const after = new Set(released.map((f) => f.path));
  return [
    ...released.filter((f) => before.get(f.path) !== f.sha256).map((f) => f.path),
    ...unsigned.filter((f) => !after.has(f.path)).map((f) => f.path),
  ].filter((p) => !SIGNED_FILES.test(p));
}

/** The certificate on the running program, as the operating system judges it. */
export interface CodeSignature {
  valid: boolean;
  signer: string;
}

export interface VerifyReport {
  /** Null: no result in the release, or one that does not fit it. */
  reproduced: Pick<Reproduced, 'same' | 'total'> | null;
  /** Null: not signed, not read, or a system without such a check (Linux). */
  signature: CodeSignature | null;
  /** Empty when GitHub was never read: only the facts of this computer are filled in. */
  checkedAt: string;
  /** Set when GitHub could not be read. The facts are from `checkedAt`, or only local when that is empty. */
  stale?: ProofCode;
  app: {
    version: string;
    commit: string | null;
    packaged: boolean;
    os: FileList['os'];
    arch: string;
    electron: string;
  };
  proofs: Record<ProofStep, Proof>;
  repo: {
    licence: string | null;
    createdAt: string;
    pushedAt: string;
    files: number | null;
    testFiles: number | null;
    bytes: number | null;
    languages: { name: string; bytes: number }[];
  } | null;
  commits: { sha: string; title: string; at: string; signed: boolean; url: string }[];
  /** The last 20 commits that led to this version (without a release: the newest ones). Later commits do not change this app. */
  history: { signed: number; total: number };
  runs: { name: string; result: string; branch: string; commit: string; at: string; url: string }[];
  /** App releases, newest first. Node image releases are in `nodeImage`. */
  releases: ReleaseInfo[];
  provenance: BuildProvenance | null;
  files: FileComparison | null;
  nodeImage: {
    tag: string;
    url: string;
    files: { name: string; pinned: string; published: string | null }[];
  };
  packages: { name: string; version: string; licence: string; source: string }[];
}

export type Verdict = 'proven' | 'mismatch' | 'partly' | 'unread';

/** One wrong link outweighs everything; "proven" needs all five. */
export function verdictOf(r: Pick<VerifyReport, 'proofs' | 'stale'>): Verdict {
  const states = PROOF_STEPS.map((s) => r.proofs[s].state);
  if (states.includes('bad')) return 'mismatch';
  if (r.stale || states.includes('unread')) return 'unread';
  return states.every((s) => s === 'ok') ? 'proven' : 'partly';
}

/** Files that can run: programs and scripts, and on macOS and Linux programs have no extension at all. */
const RUNS_CODE = /(\.(exe|dll|node|asar|so|dylib|cjs|mjs|js|com|bat|cmd|ps1|vbs|sh|py|pl|jar)(\.\d+)*|(^|\/)[^./]+)$/i;
/**
 * Written by one kind of package and not by the others, so not in the list (tools/release-files.mjs leaves them out): the
 * Windows uninstaller and its helper, and the text file deb and rpm carry for AppArmor.
 */
const INSTALLER_FILES = /^(Uninstall [^/]+\.exe|resources\/elevate\.exe|resources\/apparmor-profile)$/i;

/**
 * `appImage`: an AppImage wraps the app in start files of its own (AppRun, icon, desktop entry), so there an extra
 * file counts only inside resources/, where the app loads its code. Changed and missing files count everywhere.
 */
export function compareFiles(expected: readonly FileEntry[], found: readonly FileEntry[], where: { appImage?: boolean } = {}): FileComparison {
  const have = new Map(found.map((f) => [f.path, f.sha256]));
  const known = new Set(expected.map((f) => f.path));
  const missing = expected.filter((f) => !have.has(f.path)).map((f) => f.path);
  const changed = expected.filter((f) => have.has(f.path) && have.get(f.path) !== f.sha256).map((f) => f.path);
  const added = found
    .filter((f) => !known.has(f.path) && RUNS_CODE.test(f.path) && !INSTALLER_FILES.test(f.path))
    .filter((f) => !where.appImage || f.path.startsWith('resources/'))
    .map((f) => f.path);
  return { expected: expected.length, same: expected.length - missing.length - changed.length, changed, missing, added };
}

export const filesMatch = (c: FileComparison): boolean =>
  c.expected > 0 && c.same === c.expected && c.added.length === 0;

const HEX64 = /^[0-9a-f]{64}$/;
const HEX40 = /^[0-9a-f]{40}$/;

/** The list is downloaded: nothing in it is used before its shape is checked. */
export function parseFileList(text: string): FileList {
  const v = JSON.parse(text) as Partial<FileList> | null;
  const bad = (what: string): never => { throw new Error(`file list: ${what}`); };
  if (!v || v.schema !== 1) return bad('unknown format');
  if (typeof v.version !== 'string' || !HEX40.test(v.commit ?? '')) return bad('no version or commit');
  if (!['win', 'mac', 'linux'].includes(v.os ?? '') || !['x64', 'arm64'].includes(v.arch ?? '')) return bad('unknown system');
  if (!Array.isArray(v.files) || v.files.length === 0) return bad('empty');
  const seen = new Set<string>();
  for (const f of v.files) {
    if (typeof f?.path !== 'string' || typeof f.size !== 'number' || !HEX64.test(f.sha256 ?? '')) bad('damaged entry');
    if (f.path.startsWith('/') || f.path.includes('\\') || f.path.split('/').includes('..')) bad(`path ${f.path}`);
    if (seen.has(f.path)) bad(`${f.path} is listed twice`);
    seen.add(f.path);
  }
  if (!v.files.some((f) => f.path.endsWith('app.asar'))) bad('app.asar is not listed');
  return v as FileList;
}

export const fileListName = (os: string, arch: string): string => `FILES-${os}-${arch}.json`;

/** Rows of THIRD-PARTY-NOTICES.md (tools/gen-notices.mjs). */
export function parsePackages(markdown: string): VerifyReport['packages'] {
  const out: VerifyReport['packages'] = [];
  for (const line of markdown.split('\n')) {
    const cells = line.split('|').map((c) => c.trim());
    if (cells.length !== 6 || cells[1] === 'Package' || /^-+$/.test(cells[1])) continue;
    out.push({ name: cells[1], version: cells[2], licence: cells[3], source: cells[4] });
  }
  return out;
}

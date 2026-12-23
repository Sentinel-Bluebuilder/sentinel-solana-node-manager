import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { GitHubVerify } from '../../src/renderer/src/screens/GitHubVerify';
import type { ReleaseInfo, VerifyReport } from '../../src/shared/github-verify';

const date = '2026-12-16T00:00:00Z';
const release: ReleaseInfo = {
  tag: 'v0.3.3', publishedAt: date, url: 'https://example.test/releases/v0.3.3', prerelease: false, immutable: false,
  assets: [{ name: 'setup.exe', size: 1024, sha256: null, url: 'https://example.test/setup.exe', proven: false }],
};
const report: VerifyReport = {
  checkedAt: date,
  app: { version: '0.3.3', commit: null, packaged: false, os: 'win', arch: 'x64', electron: '45.7.0' },
  proofs: {
    source: { state: 'ok', code: 'public' }, commit: { state: 'none', code: 'dev-build' },
    build: { state: 'none', code: 'no-attestation' }, release: { state: 'none', code: 'files-not-proven' },
    computer: { state: 'none', code: 'dev-build' },
  },
  repo: { licence: 'Sentinel dVPN License', createdAt: date, pushedAt: date, files: 321, testFiles: 42, bytes: null, languages: [] },
  commits: [], history: { signed: 0, total: 0 }, runs: [], releases: [release], provenance: null, files: null,
  nodeImage: { tag: '', url: '', files: [] }, packages: [], reproduced: null, signature: null,
};

function mount(r: VerifyReport) {
  window.localStorage.removeItem('verify.tab');
  vi.stubGlobal('api', { verify: { status: vi.fn().mockResolvedValue(r), run: vi.fn().mockResolvedValue(r) } });
  render(<GitHubVerify />);
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const evidence = () => within(document.getElementById('gv-evidence')!);
const fact = (label: string) => evidence().getByText(label, { selector: 'dt' }).nextElementSibling;
const featuredFacts = () => Array.from(document.querySelectorAll('#gv-evidence [data-featured] dt'), (label) => label.textContent);
const details = () => evidence().getByRole('button', { name: 'Details' });

it('shows facts from Source code, Releases and This computer in the verification overview', async () => {
  mount(report);
  await screen.findByRole('heading', { name: 'Source commit verification' });
  expect(featuredFacts()).toEqual(['Build type', 'Release tag']);
  expect(fact('Build type')?.textContent).toBe('Development build');
  expect(within(fact('Release tag') as HTMLElement).getByRole('link', { name: 'v0.3.3' }).getAttribute('href')).toBe(release.url);
  expect(details().getAttribute('aria-expanded')).toBe('false');
  fireEvent.click(details());
  expect(details().getAttribute('aria-expanded')).toBe('true');
  expect(evidence().getByText('Example of matching commits')).toBeTruthy();
  expect(fact('Written into this app')?.textContent).toMatch(/^[0-9a-f]{40}$/);
  expect(fact('In the signed statement')?.textContent).toBe(fact('Written into this app')?.textContent);
  const installation = screen.getByRole('region', { name: 'App details' });
  expect(installation.querySelectorAll('dt')).toHaveLength(6);
  expect(within(installation).getByText('Windows x64')).toBeTruthy();
  expect(within(installation).getByRole('note').textContent).toContain('Only an installed release can be compared.');
  const counts = screen.getByRole('region', { name: 'Source code' });
  expect(counts.compareDocumentPosition(installation) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

  fireEvent.click(screen.getByRole('button', { name: /^Public source/ }));
  expect(details().getAttribute('aria-expanded')).toBe('false');
  fireEvent.click(details());
  expect(fact('Public files')?.textContent).toBe('321');
  expect(fact('Files with automatic tests')?.textContent).toBe('42');

  fireEvent.click(screen.getByRole('button', { name: /^This computer/ }));
  expect(featuredFacts()).toEqual(['Version', 'Files the same']);
  fireEvent.click(details());
  expect(fact('Electron')?.textContent).toBe('45.7.0');
  expect(fact('Files the same')?.textContent).toBe('Nothing to compare with');

  fireEvent.click(screen.getByRole('button', { name: /^GitHub build/ }));
  expect(fact('Files with build proof')?.textContent).toBe('0 of 1');
  fireEvent.click(details());
  expect(fact('Tag')?.textContent).toBe('None');
  fireEvent.click(evidence().getByRole('button', { name: 'Releases' }));
  expect(screen.getByRole('table', { name: 'Release files' })).toBeTruthy();
});

it('puts the two commit values first when checking an installed build', async () => {
  const commit = 'a'.repeat(40);
  mount({ ...report, app: { ...report.app, packaged: true, commit }, proofs: {
    ...report.proofs, commit: { state: 'none', code: 'commit-claimed' },
  } });
  await screen.findByRole('heading', { name: 'Source commit verification' });
  expect(featuredFacts()).toEqual(['Written into this app', 'In the signed statement']);
  fireEvent.click(details());
  expect(evidence().queryByText('Example of matching commits')).toBeNull();
  expect(fact('Written into this app')?.textContent).toBe(commit);
  expect(fact('In the signed statement')?.textContent).toBe('None');
});

it('shows absent release evidence when GitHub only has builds for other app versions', async () => {
  mount({ ...report, releases: [{ ...release, tag: 'v0.3.2' }] });
  await screen.findByRole('heading', { name: 'Source commit verification' });
  expect(fact('Release tag')?.textContent).toBe('None');
  fireEvent.click(screen.getByRole('button', { name: /^GitHub build/ }));
  expect(fact('Files with build proof')?.textContent).toBe('None');
  expect(evidence().queryByRole('link', { name: 'Open the build' })).toBeNull();
});

it('keeps the rate-limit notice on the retry control and out of the report layout', async () => {
  mount({ ...report, stale: 'rate-limited' });
  await screen.findByText('GitHub asks us to wait');
  const check = screen.getByRole('button', { name: /Check again/ });
  const tip = document.getElementById(check.getAttribute('aria-describedby')!);
  expect(tip?.textContent).toContain('You see the result of the last check.');
  expect(document.querySelector('.gv-warning')).toBeNull();
  fireEvent.click(check);
  expect(window.api.verify.run).toHaveBeenCalledWith(true);
});

// ─── The ten standards ───

const ok = (code: string) => ({ state: 'ok', code }) as VerifyReport['proofs']['source'];
const perfect: VerifyReport = {
  ...report,
  app: { ...report.app, packaged: true, commit: 'a'.repeat(40) },
  proofs: { source: ok('public'), commit: ok('commit-matches'), build: ok('built-by-github'), release: ok('files-proven'), computer: ok('same-files') },
  commits: [{ sha: 'b'.repeat(40), title: 'later and unsigned', at: date, signed: false, url: '' }], history: { signed: 20, total: 20 },
  releases: [{ ...release, immutable: true, assets: [
    { name: 'setup.exe', size: 1, sha256: 'b'.repeat(64), url: '', proven: true }, { name: 'SBOM-v0.3.3.spdx.json', size: 1, sha256: 'b'.repeat(64), url: '', proven: true },
  ] }],
  provenance: { commit: 'a'.repeat(40), ref: 'refs/tags/v0.3.3', workflow: '', runUrl: '', runner: 'github-hosted', issuer: '', logIndex: '1', signedAt: date, subjects: [] },
  reproduced: { same: 296, total: 296 }, signature: { valid: true, signer: 'Company' },
};
const rowState = (name: string) => within(screen.getByRole('table', { name: /Standards/ })).getByText(name).closest('tr')!.querySelector('.sy-tag')?.textContent;
async function standardsOf(r: VerifyReport) {
  mount(r);
  fireEvent.click(await screen.findByRole('button', { name: 'Standards' }));
  await screen.findByRole('table', { name: /Standards/ });
}

it('a perfect release meets all ten', async () => {
  await standardsOf(perfect);
  expect(screen.getAllByText('10 of 10 met').length).toBeGreaterThan(0);
});

it.each<[string, Partial<VerifyReport>]>([
  ['Reproducible Builds', { reproduced: null }],
  ['Code signing', { signature: null }],
  ['Code signing', { signature: { valid: false, signer: 'Company' } }],
  ['Public source', { proofs: { ...perfect.proofs, source: { state: 'bad', code: 'licence-changed' } as unknown as VerifyReport['proofs']['source'] } }],
  ['Signed commits', { history: { signed: 19, total: 20 } }],
])('only %s is open when only that is missing', async (name, change) => {
  await standardsOf({ ...perfect, ...change });
  expect(rowState(name)).not.toBe(rowState('Electron fuses'));
  expect(screen.getAllByText('9 of 10 met').length).toBeGreaterThan(0);
});

it('on Linux the signature of the release workflow is the code signature', async () => {
  await standardsOf({ ...perfect, app: { ...perfect.app, os: 'linux' }, signature: null });
  expect(screen.getAllByText('10 of 10 met').length).toBeGreaterThan(0);
});

it('checking again too soon is a calm note, not a failure', async () => {
  mount(perfect);
  await screen.findByRole('button', { name: /Check again/ });
  vi.mocked(window.api.verify.run).mockRejectedValue(new Error("Error invoking remote method 'verify:run': Error: You're going a bit too fast. Please wait a few seconds and try again."));
  fireEvent.click(await screen.findByRole('button', { name: /Check again/ }));
  await screen.findByText('Checked a moment ago. You can check again in a minute.');
  expect(screen.queryByText('The check stopped')).toBeNull();
});

import { DataViewport } from '../components/DataViewport';
import { InfoTip } from '../components/InfoTip';
import { GitHubMark } from '../components/GitHubMark';
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useKeptState } from '../lib/kept-answers';
import { MIcon } from '../components/MIcon';
import { PageHeader } from '../components/PageHeader';
import { TablePager, usePager } from '../components/TablePager';
import { useApp } from '../store/app';
import {
  PROOF_STEPS, VERIFY_REPO, VERIFY_REPO_URL, VERIFY_WORKFLOW, verdictOf,
  type Proof, type ProofCode, type ProofState, type ProofStep, type ReleaseInfo, type Verdict, type VerifyReport,
} from '../../../shared/github-verify';
import { intlLocale, type Msg, msg, rich, t } from '../i18n';
import { fmtBytes, fmtShare, relativeTime, fmtCount } from '../lib/format';
import './node-workspace.css';
import './earnings.css';
import './system.css';
import './github-verify.css';

// ─── Tabs ───

const TABS = ['overview', 'source', 'releases', 'licences', 'standards', 'yourself'] as const;
type Tab = (typeof TABS)[number];
const TAB_LABEL: Record<Tab, Msg> = {
  overview: msg('Overview'), source: msg('Source code'), releases: msg('Releases'),
  licences: msg('Licences'), standards: msg('Standards'), yourself: msg('Check it yourself'),
};
/** Where the details of a link are. */
const STEP_TAB: Record<ProofStep, Tab> = { source: 'source', commit: 'source', build: 'releases', release: 'releases', computer: 'yourself' };
const TAB_KEY = 'verify.tab';

function savedTab(): Tab {
  try {
    const v = window.localStorage.getItem(TAB_KEY) as Tab | null;
    return v && TABS.includes(v) ? v : 'overview';
  } catch (err) {
    console.warn('GitHub Verify: saved tab unavailable', err);
    return 'overview';
  }
}

// ─── Words ───

const TONE: Record<ProofState, 'green' | 'red' | 'off' | 'yellow'> = { ok: 'green', bad: 'red', none: 'off', unread: 'yellow' };
const STATE: Record<ProofState, Msg> = { ok: msg('Verified'), bad: msg('Does not match'), none: msg('Not available'), unread: msg('Not checked') };
const STATE_ICON: Record<ProofState, string> = { ok: 'check', bad: 'close', none: 'remove', unread: 'question_mark' };

const STEP: Record<ProofStep, { title: Msg; about: Msg }> = {
  source: { title: msg('Public source'), about: msg('Can anyone read, build and change the code of this app?') },
  commit: { title: msg('Commit'), about: msg('Source commit verification') },
  build: { title: msg('GitHub build'), about: msg('Did GitHub build it on its own machines and sign a statement about it?') },
  release: { title: msg('Release files'), about: msg('Are the files offered for download the ones from that build?') },
  computer: { title: msg('This computer'), about: msg('Are the installed files the same, byte for byte?') },
};

const CODE: Record<ProofCode, Msg> = {
  'not-checked': msg('Not checked yet.'),
  public: msg('The repository is public and under the Sentinel dVPN License.'),
  'not-public': msg('The public repository was not found, or it is not the one this app belongs to.'),
  'licence-changed': msg('The repository no longer carries the Sentinel dVPN License.'),
  'commit-matches': msg('The commit written into this app is the one behind the release tag, and the signed files confirm it.'),
  'commit-claimed': msg('This app names the commit behind the release tag. Only a signed build and matching files can prove that.'),
  'commit-differs': msg('The commit written into this app is not the one behind the release tag.'),
  'commit-unknown': msg('This app does not say which commit it was built from.'),
  'no-tag': msg('There is no public release tag for this version.'),
  'built-by-github': msg('The signature is valid. It names our release workflow, this version and a machine of GitHub.'),
  'no-attestation': msg('This release has no signed build statement. It was not made by the release workflow on GitHub.'),
  'bad-signature': msg('There is a build statement, but its signature does not hold.'),
  'wrong-builder': msg('The build statement was not signed by our release workflow for this version.'),
  'wrong-commit': msg('The build statement names another commit or version than the release.'),
  'files-proven': msg('Every file of the release is named in the signed statement with the same SHA-256.'),
  'files-not-proven': msg('Files of this release are not covered by a signed build statement.'),
  'file-replaced': msg('A release file was replaced after it was signed.'),
  'no-release': msg('There is no public release of this version.'),
  'same-files': msg('Every installed file is the same as in the signed list.'),
  'files-differ': msg('Installed files differ from the signed list.'),
  'no-file-list': msg('This release has no signed list of its installed files, so there is nothing to compare with.'),
  'list-not-proven': msg('The list of installed files is not covered by a valid signature.'),
  'dev-build': msg('This is a development build, started from source. Only an installed release can be compared.'),
  'files-unreadable': msg('The installed files could not be read.'),
  offline: msg('GitHub could not be reached.'),
  'rate-limited': msg('GitHub allows 60 requests an hour for each internet address. Try again later.'),
  'github-error': msg('GitHub gave no usable answer.'),
};

const VERDICT: Record<Verdict, { tone: string; icon: ReactNode; title: Msg; body: Msg }> = {
  proven: {
    tone: 'green', icon: <MIcon name="verified_user" size={12} />, title: msg('This app is proven to come from its public source'),
    body: msg('All five links hold, from the code on GitHub to the files on this computer.'),
  },
  partly: {
    tone: 'accent', icon: null, title: msg('The source is public. This copy is not fully proven'),
    body: msg('No link failed, but some links have no proof to check yet.'),
  },
  mismatch: {
    tone: 'red', icon: <MIcon name="gpp_bad" size={12} />, title: msg('Something does not match'),
    body: msg('At least one link failed. It is marked red here.'),
  },
  unread: {
    tone: 'yellow', icon: <MIcon name="question_mark" size={12} />, title: msg('This app is not checked yet'),
    body: msg('The proof is on GitHub. Until it can be read, nothing here counts as verified.'),
  },
};

/** Why GitHub gave no answer, and what to do about it. */
const WARN: Partial<Record<ProofCode, { icon: string; title: Msg; body: Msg }>> = {
  offline: { icon: 'cloud_off', title: msg('GitHub cannot be reached'), body: msg('Check the internet connection, then try again. A firewall or VPN can also block GitHub.') },
  'rate-limited': { icon: 'hourglass_top', title: msg('GitHub asks us to wait'), body: msg('It allows 60 requests an hour for each internet address, and they are used up. Try again later.') },
  'github-error': { icon: 'cloud_off', title: msg('GitHub gave no usable answer'), body: msg('GitHub may have a problem right now. Try again in a few minutes.') },
};

// ─── Small parts ───

/** While the first check runs, open fields shimmer. After it failed they say so in words. */
const Loading = createContext(false);

/** A field that only GitHub can fill. */
function Open({ width = 72 }: { width?: number }) {
  const loading = useContext(Loading);
  return loading
    ? <span className="gv-ghost gv-moving" style={{ width }} role="img" aria-label={t('Loading')} />
    : <span className="gv-open">{t('Not checked')}</span>;
}

/** The shape of a line of text that is not there. */
const Ghost = ({ width }: { width: string }) => {
  const loading = useContext(Loading);
  return <span className={`gv-ghost${loading ? ' gv-moving' : ''}`} style={{ width }} aria-hidden />;
};

function Warning({ tone, icon, title, body, children }: { tone: 'yellow' | 'red'; icon: string; title: string; body: string; children?: ReactNode }) {
  return (
    <section className={`gv-warning sy-tone-${tone}`} role="alert">
      <MIcon name={icon} size={32} />
      <div><h2>{title}</h2><p>{body}</p></div>
      {children && <div className="gv-actions">{children}</div>}
    </section>
  );
}

const unread = (r: VerifyReport): boolean => !r.checkedAt;

const day = (iso: string): string => (iso ? new Date(iso).toLocaleDateString(intlLocale(), { dateStyle: 'medium' }) : '—');
const Out = ({ href, children }: { href: string; children: ReactNode }) => (
  <a className="sy-link" href={href} target="_blank" rel="noreferrer">{children}<MIcon name="open_in_new" size={12} /></a>
);

function Tag({ state, children }: { state: ProofState; children?: ReactNode }) {
  return <span className={`sy-tag sy-tone-${TONE[state]}`}>{children ?? t(STATE[state])}</span>;
}

function Copy({ text, label }: { text: string; label: string }) {
  const { pushToast } = useApp();
  const [done, setDone] = useState(false);
  useEffect(() => {
    if (!done) return;
    const timer = setTimeout(() => setDone(false), 1500);
    return () => clearTimeout(timer);
  }, [done]);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setDone(true);
    } catch (err) {
      // The browser's own wording ("Failed to execute 'writeText'…") means nothing to a reader (screen audit 2026-12-16).
      console.warn('[github verify] copy failed', err);
      pushToast({ tone: 'error', title: t('Could not copy'), body: t('Select the text to copy it manually.') });
    }
  };
  return (
    <button type="button" className="gv-copy" aria-label={label} title={label} onClick={() => void copy()}>
      <MIcon name={done ? 'check' : 'content_copy'} size={14} />
    </button>
  );
}

/** Never cut off in the copied text; the middle is hidden on screen only. */
function Hash({ value, head = 12 }: { value: string | null; head?: number }) {
  if (!value) return <span className="sy-caption">—</span>;
  return (
    <span className="gv-hash">
      <bdi dir="ltr" className="sy-mono" title={value}>{value.slice(0, head)}<span className="gv-dim">…</span>{value.slice(-6)}</bdi>
      <Copy text={value} label={t('Copy the full SHA-256')} />
    </span>
  );
}

function Card({ id, title, count, note, right, children, dataPanel = false }: { id: string; title: string; count?: string; note?: string; right?: ReactNode; children: ReactNode; dataPanel?: boolean }) {
  return (
    <section className={`card sy-card${dataPanel ? ' data-panel' : ''}`} aria-labelledby={id}>
      <header className="card-header sy-head">
        <div className="sy-head-main">
          <h2 className="card-title" id={id}>{title}{count !== undefined && <> <span className="title-count">{count}</span></>}</h2>
          {note && <span className="sy-caption">{note}</span>}
        </div>
        {right}
      </header>
      {children}
    </section>
  );
}

function Facts({ rows, featured = 0 }: { rows: [string, ReactNode][]; featured?: number }) {
  return <dl className="gv-facts">{rows.map(([label, value], index) => (
    <div key={label} data-featured={index < featured || undefined}>
      <dt className={index < featured ? 'row-text' : undefined} title={index < featured ? label : undefined}>{label}</dt>
      <dd>{index < featured && typeof value === 'string' ? <span className="row-text" title={value}>{value}</span> : value}</dd>
    </div>
  ))}</dl>;
}

// ─── The chain ───

// Illustrative only. This identifier never enters the verifier or the report.
const EXAMPLE_COMMIT = '73d8b25e41c690fa3507b621c96c08a14a742ded';

function Chain({ r, openTab }: { r: VerifyReport; openTab: (tab: Tab) => void }) {
  const loading = useContext(Loading);
  const firstOpen = PROOF_STEPS.find((s) => r.proofs[s].state === 'bad') ?? PROOF_STEPS.find((s) => r.proofs[s].state !== 'ok') ?? 'computer';
  const [chosen, setChosen] = useState<ProofStep | null>(null);
  const [detailStep, setDetailStep] = useState<ProofStep | null>(null);
  const content = useRef<HTMLDivElement>(null);
  const step = chosen ?? firstOpen;
  const expanded = detailStep === step;
  useLayoutEffect(() => {
    if (content.current) content.current.scrollTop = 0;
  }, [step, expanded]);
  const proof = r.proofs[step];
  const p = r.provenance;
  const rows = evidence(step, r);
  const showExample = !loading && step === 'commit' && proof.code === 'dev-build'
    && !r.app.packaged && !r.app.commit && !p?.commit;
  return (
    <>
      <ol className="gv-chain">
        {PROOF_STEPS.map((s) => {
          const { state } = r.proofs[s];
          return (
            <li key={s} className={`gv-link sy-tone-${loading ? 'off' : TONE[state]}`}>
              <button type="button" aria-pressed={s === step} aria-controls="gv-evidence" onClick={() => {
                if (s !== step) setDetailStep(null);
                setChosen(s);
              }}>
                <span className="gv-dot"><MIcon name={loading ? 'more_horiz' : STATE_ICON[state]} size={24} weight={300} /></span>
                <span className="gv-link-title row-text">{t(STEP[s].title)}</span>
                <span className="gv-link-state">{loading ? t('Checking') : t(STATE[state])}</span>
              </button>
            </li>
          );
        })}
      </ol>
      <div className={`gv-evidence sy-tone-${loading ? 'off' : TONE[proof.state]}`} id="gv-evidence" aria-live="polite">
        <Facts rows={rows.slice(0, 2)} featured={2} />
        <div className="gv-evidence-summary">
          <div className="gv-evidence-content" ref={content} tabIndex={0} role="region" aria-labelledby="gv-evidence-title">
            <h3 id="gv-evidence-title">{t(STEP[step].about)}</h3>
            {!expanded && <div className="gv-evidence-copy">
              <p>{loading ? t('Checking') : t(CODE[proof.code])}</p>
              {proof.detail && <p className="sy-mono gv-detail" dir="ltr">{proof.detail}</p>}
            </div>}
            <div id="gv-evidence-details" className="gv-extra-facts" hidden={!expanded}>
              {expanded && (showExample ? (
                <figure className="gv-commit-example">
                  <figcaption>{t('Example of matching commits')}</figcaption>
                  <Facts rows={rows.slice(2).map(([label]) => [label, <bdi dir="ltr" className="sy-mono">{EXAMPLE_COMMIT}</bdi>])} />
                </figure>
              ) : <Facts rows={rows.slice(2)} />)}
            </div>
            {step === 'build' && p && <>
              <div className="gv-actions gv-evidence-links">
                <a className="btn btn-secondary btn-sm" href={p.runUrl} target="_blank" rel="noreferrer">{t('Open the build')}</a>
                <a className="btn btn-secondary btn-sm" href={`https://search.sigstore.dev/?logIndex=${encodeURIComponent(p.logIndex)}`} target="_blank" rel="noreferrer">{t('Open the public log')}</a>
              </div>
            </>}
          </div>
          <div className="gv-evidence-controls">
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => openTab(STEP_TAB[step])}
              title={t(TAB_LABEL[STEP_TAB[step]])}>
              <span className="row-text">{t(TAB_LABEL[STEP_TAB[step]])}</span><MIcon name="arrow_forward" size={14} />
            </button>
            <button type="button" className="btn btn-ghost btn-sm" aria-expanded={expanded} aria-controls="gv-evidence-details"
              onClick={() => setDetailStep(expanded ? null : step)} title={t('Details')}>
              <MIcon name={expanded ? 'expand_more' : 'chevron_right'} size={14} /><span className="row-text">{t('Details')}</span>
            </button>
          </div>
        </div>
      </div>
    </>
  );
}

function evidence(step: ProofStep, r: VerifyReport): [string, ReactNode][] {
  const p = r.provenance;
  const own = r.releases.find((x) => x.tag === `v${r.app.version}`);
  const open = unread(r);
  const unavailable = <span className="sy-caption">{t('None')}</span>;
  const none = open ? <Open /> : unavailable;
  const mono = (v: string | null | undefined) => (v ? <bdi dir="ltr" className="sy-mono row-text" title={v}>{v}</bdi> : none);
  const kind = r.app.packaged ? t('Installed app') : t('Development build');
  const releaseTag = own ? <Out href={own.url}><bdi dir="ltr">{own.tag}</bdi></Out> : none;
  const coveredFiles = own ? t('{proven} of {total}', { proven: own.assets.filter((a) => a.proven).length, total: own.assets.length }) : none;
  switch (step) {
    case 'source': {
      const [owner, repository] = VERIFY_REPO.split('/');
      return [
        [t('Repository'), <Out key="r" href={VERIFY_REPO_URL}>
          <bdi className="gv-repository" dir="ltr" title={VERIFY_REPO}>
            <span className="row-text">{owner}/</span>
            <span className="row-text">{repository}</span>
          </bdi>
        </Out>],
        [t('Licence'), r.repo?.licence ?? none],
        [t('Public since'), r.repo ? day(r.repo.createdAt) : none],
        [t('Last push'), r.repo ? day(r.repo.pushedAt) : none],
        [t('Public files'), r.repo?.files != null ? fmtCount(r.repo.files) : none],
        [t('Files with automatic tests'), r.repo?.testFiles != null ? fmtCount(r.repo.testFiles) : none],
      ];
    }
    case 'commit': {
      const context: [string, ReactNode][] = [[t('Build type'), kind], [t('Release tag'), releaseTag]];
      const commits: [string, ReactNode][] = [
        [t('Written into this app'), r.app.commit ? mono(r.app.commit) : unavailable],
        [t('In the signed statement'), mono(p?.commit)],
      ];
      return r.app.packaged ? [...commits, ...context] : [...context, ...commits];
    }
    case 'build': return [
      [t('Workflow'), mono(VERIFY_WORKFLOW)],
      [t('Files with build proof'), coveredFiles],
      [t('Tag'), mono(p?.ref)],
      [t('Built on'), p ? t('A machine of GitHub') : none],
      [t('Signed'), p?.signedAt ? new Date(p.signedAt).toLocaleString(intlLocale()) : none],
      [t('Public log entry'), mono(p?.logIndex)],
    ];
    case 'release': return [
      [t('Release'), releaseTag],
      [t('Files with build proof'), coveredFiles],
      [t('Published'), own ? day(own.publishedAt) : none],
      [t('Locked by GitHub'), own ? (own.immutable ? t('Yes') : t('No')) : none],
    ];
    case 'computer': return [
      [t('Version'), <bdi key="v" dir="ltr">{r.app.version} ({r.app.os} {r.app.arch})</bdi>],
      [t('Files the same'), r.files ? t('{same} of {total}', { same: r.files.same, total: r.files.expected }) : open ? none : t('Nothing to compare with')],
      [t('Build type'), kind],
      ['Electron', r.app.electron || unavailable],
      [t('Changed or missing'), r.files ? fmtCount(r.files.changed.length + r.files.missing.length) : none],
      [t('Programs that do not belong'), r.files ? fmtCount(r.files.added.length) : none],
    ];
  }
}

// ─── Releases ───

const EXPECTED = ['win-x64-setup.exe', 'win-arm64-setup.exe', 'win-x64-portable.exe', 'mac-arm64.dmg', 'mac-x64.dmg', 'linux-amd64.deb', 'linux-x86_64.rpm', 'linux-x86_64.AppImage'];

function ReleaseFilesTable({ children, fullPage }: { children: ReactNode; fullPage?: boolean }) {
  return (
    <DataViewport className="gv-scroll" empty={false} fullPage={fullPage}>
      <table className="tbl gv-centered-table gv-release-files" aria-labelledby="gv-releases">
        <colgroup><col /><col className="gv-release-size" /><col className="gv-release-digest" /><col className="gv-release-proof" /></colgroup>
        <thead><tr>
          <th scope="col">{t('File')}</th>
          <th scope="col">{t('Size')}</th>
          <th scope="col">SHA-256</th>
          <th scope="col">{t('Build proof')}</th>
        </tr></thead>
        <tbody>{children}</tbody>
      </table>
    </DataViewport>
  );
}

/** The release could not be read: the usual files, every value open. */
function ReleasesOpen({ r }: { r: VerifyReport }) {
  const state = unread(r);
  const loading = useContext(Loading);
  const pager = usePager(0, { storageKey: 'verify.assets.pageSize', pageSizes: [10, 25, 50] });
  return (
    <Card id="gv-releases" title={t('Release files')} dataPanel note={`v${r.app.version}`} right={
      <a className="btn btn-secondary btn-sm" href={`${VERIFY_REPO_URL}/releases`} target="_blank" rel="noreferrer">{t('Open releases')}</a>
    }>
      <ReleaseFilesTable>
        {EXPECTED.map((end) => {
          const name = `Sentinel-Node-Manager-${r.app.version}-${end}`;
          return (
            <tr key={end}>
              <td><bdi dir="ltr" className="gv-strong row-text" title={name}>{name}</bdi></td>
              <td><Ghost width="52px" /></td>
              <td><Ghost width="150px" /></td>
              <td>{state ? <Open /> : t('None')}</td>
            </tr>
          );
        })}
      </ReleaseFilesTable>
      <p className="sy-foot sy-caption">{state ? t('These are the usual files of a release. Size and SHA-256 appear when GitHub can be read.') : t('There is no public release yet.')}</p>
      <TablePager compact pager={pager} status={loading ? 'loading' : state ? 'unavailable' : undefined} />
    </Card>
  );
}

function Releases({ releases }: { releases: ReleaseInfo[] }) {
  const [tag, setTag] = useState('');
  const release = releases.find((r) => r.tag === tag) ?? releases[0];
  const pager = usePager(release?.assets.length ?? 0, { storageKey: 'verify.assets.pageSize', pageSizes: [10, 25, 50] });
  if (!release) return null;
  return (
    <Card id="gv-releases" title={t('Release files')} dataPanel note={t('Published {date}', { date: day(release.publishedAt) })} right={
      <div className="gv-head-right">
        <select className="field-input gv-select" aria-label={t('Release')} value={release.tag} onChange={(e) => { setTag(e.target.value); pager.setPage(0); }}>
          {releases.map((r) => <option key={r.tag} value={r.tag}>{r.tag}</option>)}
        </select>
        <a className="btn btn-secondary btn-sm" href={release.url} target="_blank" rel="noreferrer">{t('Open release')}</a>
      </div>
    }>
      <ReleaseFilesTable fullPage={pager.fullPage}>
        {release.assets.slice(pager.rowStart, pager.rowEnd).map((a) => (
          <tr key={a.name}>
            <td><bdi dir="ltr" className="gv-strong row-text" title={a.name}>{a.name}</bdi></td>
            <td>{fmtBytes(a.size)}</td>
            <td><Hash value={a.sha256} /></td>
            <td>{a.proven ? <Tag state="ok" /> : <span className="sy-caption">{t('None')}</span>}</td>
          </tr>
        ))}
      </ReleaseFilesTable>
      <TablePager pager={pager} compact />
    </Card>
  );
}

// ─── What is open ───

const PARTS: { name: string; role: Msg; licence: string; open: 'yes' | 'view'; url: string }[] = [
  { name: 'Node Manager', role: msg('This app'), licence: 'Sentinel dVPN License', open: 'view', url: VERIFY_REPO_URL },
  { name: 'Sentinel dVPN', role: msg('The node software, inside the node image'), licence: 'Sentinel dVPN License', open: 'view', url: 'https://github.com/sentinel-official/sentinel-solana' },
  { name: 'wireguard-go', role: msg('WireGuard connections'), licence: 'MIT', open: 'yes', url: 'https://github.com/WireGuard/wireguard-go' },
  { name: 'amneziawg-go', role: msg('AmneziaWG connections'), licence: 'MIT', open: 'yes', url: 'https://github.com/amnezia-vpn/amneziawg-go' },
  { name: 'amneziawg-tools', role: msg('AmneziaWG setup'), licence: 'GPL-2.0', open: 'yes', url: 'https://github.com/amnezia-vpn/amneziawg-tools' },
  { name: 'Xray-core', role: msg('Xray connections'), licence: 'MPL-2.0', open: 'yes', url: 'https://github.com/XTLS/Xray-core' },
  { name: 'V2Ray', role: msg('V2Ray connections'), licence: 'MIT', open: 'yes', url: 'https://github.com/v2fly/v2ray-core' },
  { name: 'OpenVPN', role: msg('OpenVPN connections'), licence: 'GPL-2.0', open: 'yes', url: 'https://github.com/OpenVPN/openvpn' },
  { name: 'Hysteria', role: msg('Hysteria2 connections'), licence: 'MIT', open: 'yes', url: 'https://github.com/apernet/hysteria' },
  { name: 'hnsd', role: msg('Handshake names'), licence: 'MIT', open: 'yes', url: 'https://github.com/handshake-org/hnsd' },
];

function Parts() {
  return (
    <Card id="gv-parts" title={t('What is open and what is not')}>
      <div className="gv-scroll">
        <table className="tbl gv-centered-table gv-parts-table" aria-labelledby="gv-parts">
          <colgroup><col className="gv-part-name" /><col /><col className="gv-part-licence" /><col className="gv-part-source" /></colgroup>
          <thead><tr>
            <th scope="col">{t('Part')}</th>
            <th scope="col">{t('What it does')}</th>
            <th scope="col">{t('Licence')}</th>
            <th scope="col">{t('Source')}</th>
          </tr></thead>
          <tbody>
            {PARTS.map((p) => (
              <tr key={p.name}>
                <td><Out href={p.url}>{p.name}</Out></td>
                <td>{t(p.role)}</td>
                <td>{p.licence}</td>
                <td><span className={`sy-tag sy-tone-${p.open === 'yes' ? 'green' : 'yellow'}`}>{p.open === 'yes' ? t('Open source') : t('Public, limited reuse')}</span></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="sy-foot sy-caption">
        {t('The app and the node software are public to read, but their licence limits how they may be reused, so they are not open source in the usual sense.')}
      </p>
    </Card>
  );
}

function NodeImage({ image }: { image: VerifyReport['nodeImage'] }) {
  return (
    <Card id="gv-image" title={t('Node image')} note={t('Runs your nodes in Docker')} right={<a className="btn btn-secondary btn-sm" href={image.url} target="_blank" rel="noreferrer">{t('Open release')}</a>}>
      <div className="gv-scroll">
        <table className="tbl gv-centered-table gv-image-files" aria-labelledby="gv-image">
          <colgroup><col /><col className="gv-image-digest" /><col className="gv-image-status" /></colgroup>
          <thead><tr>
            <th scope="col">{t('File')}</th>
            <th scope="col">{t('SHA-256 this app accepts')}</th>
            <th scope="col">{t('On GitHub')}</th>
          </tr></thead>
          <tbody>
            {image.files.map((f) => {
              const state: ProofState = !f.published ? 'unread' : f.published === f.pinned ? 'ok' : 'bad';
              return (
                <tr key={f.name}>
                  <td><bdi dir="ltr" className="gv-strong row-text" title={f.name}>{f.name}</bdi></td>
                  <td><Hash value={f.pinned} /></td>
                  <td>{state === 'unread' ? <Open /> : <Tag state={state}>{state === 'ok' ? t('The same') : undefined}</Tag>}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="sy-foot sy-caption">{t('A downloaded image with another SHA-256 is refused. The exact source of this image is not published yet.')}</p>
    </Card>
  );
}

// ─── Standards ───

type Level = 'met' | 'partly' | 'no' | 'open';

/** These can be judged without GitHub. */
const LOCAL_STANDARDS = new Set(['Electron fuses']);

function standards(r: VerifyReport): { name: string; url: string; what: string; level: Level; why: string }[] {
  const own = r.releases.find((x) => x.tag === `v${r.app.version}`);
  const built = r.proofs.build.state === 'ok';
  const { signed, total } = r.history;
  return [
    { name: 'Public source', url: `${VERIFY_REPO_URL}/blob/main/LICENSE`, what: t('Anyone can read the code. The licence says how it may be used'),
      level: r.proofs.source.state === 'ok' ? 'met' : 'no', why: r.repo?.licence ?? t('None') },
    { name: 'SHA-256', url: 'https://csrc.nist.gov/pubs/fips/180-4/upd1/final', what: t('A fingerprint for every file'),
      level: own?.assets.length && own.assets.every((a) => a.sha256) ? 'met' : 'no', why: own ? t('{count} files', { count: own.assets.length }) : t('There is no public release of this version.') },
    { name: 'SLSA Build', url: 'https://slsa.dev/spec/v1.2/build-track-basics', what: t('Signed record of how a file was built'),
      level: built ? 'met' : 'no', why: built ? t('Level 2') : t(CODE[r.proofs.build.code]) },
    { name: 'Sigstore', url: 'https://docs.sigstore.dev/', what: t('Signatures in a public log that nobody can change unseen'),
      level: built ? 'met' : 'no', why: built ? t('Log entry {index}', { index: r.provenance?.logIndex ?? '' }) : t('No signature for this release') },
    { name: 'GitHub immutable releases', url: 'https://docs.github.com/en/code-security/concepts/supply-chain-security/immutable-releases', what: t('Files and tag cannot change after publishing'),
      level: own?.immutable ? 'met' : 'no', why: own?.immutable ? t('Locked by GitHub') : t('This release is not locked') },
    { name: 'SPDX', url: 'https://spdx.dev/', what: t('List of all parts for other tools'),
      level: own?.assets.some((a) => a.name.startsWith('SBOM-')) ? 'met' : r.packages.length ? 'partly' : 'no',
      why: own?.assets.some((a) => a.name.startsWith('SBOM-')) ? t('Part of the release') : t('Packages are listed under Licences, but not as an SPDX file') },
    { name: 'Electron fuses', url: 'https://www.electronjs.org/docs/latest/tutorial/fuses', what: t('The app loads only the code it was built with'),
      level: r.app.packaged ? 'met' : 'no', why: r.app.packaged ? t('Switched on in this build') : t('Off in a development build') },
    { name: 'Signed commits', url: 'https://docs.github.com/en/authentication/managing-commit-signature-verification/about-commit-signature-verification', what: t('Proof of who wrote each change'),
      level: signed === 0 ? 'no' : signed === total ? 'met' : 'partly', why: t('{signed} of the last {total} commits', { signed, total }) },
    { name: 'Reproducible Builds', url: 'https://reproducible-builds.org/docs/definition/', what: t('Anyone can build the same file again'),
      level: r.reproduced ? 'met' : 'no', why: r.reproduced ? t('{same} of {total} files came out the same', { same: r.reproduced.same, total: r.reproduced.total }) : t('A tool to compare is in the source. No result is published yet') },
    // Linux checks no certificate: there the signature of the release workflow is the one on every file.
    r.app.os === 'linux'
      ? { name: 'Code signing', url: 'https://docs.sigstore.dev/', what: t('A signature on every program file'),
        level: built ? 'met' : 'no', why: built ? t('Signed by the release workflow') : t('No signature for this release') }
      : { name: 'Code signing', url: 'https://learn.microsoft.com/windows/win32/seccrypto/cryptography-tools', what: t('A certificate that Windows and macOS recognise'),
        level: r.signature?.valid ? 'met' : 'no', why: r.signature?.valid ? r.signature.signer : t('The installers are not signed, so the system warns at the first start') },
  ];
}

const LEVEL: Record<Level, { tone: string; label: Msg }> = {
  met: { tone: 'green', label: msg('Met') }, partly: { tone: 'yellow', label: msg('Partly') }, open: { tone: 'off', label: msg('Not checked') }, no: { tone: 'off', label: msg('Not yet') },
};

const judged = (r: VerifyReport) => standards(r).map((s) => (unread(r) && !LOCAL_STANDARDS.has(s.name) ? { ...s, level: 'open' as const, why: '' } : s));
const LEVEL_ICON: Record<Level, string> = { met: 'check_circle', partly: 'contrast', no: 'radio_button_unchecked', open: 'help' };

function metNote(r: VerifyReport): string {
  const rows = judged(r);
  const count = (level: Level) => rows.filter((s) => s.level === level).length;
  return unread(r) ? t('{met} met, {open} not checked', { met: count('met'), open: count('open') }) : t('{met} of {total} met', { met: count('met'), total: rows.length });
}

/** The short form on the overview. */
function StandardsSummary({ r, openTab }: { r: VerifyReport; openTab: (tab: Tab) => void }) {
  const rows = judged(r);
  const columnHeight = Math.ceil(rows.length / 2);
  return (
    <Card id="gv-standards-short" title={t('Standards')} note={metNote(r)} right={<button type="button" className="sy-link" onClick={() => openTab('standards')}>{t('View all')}<MIcon name="arrow_forward" size={12} /></button>}>
      <div className="gv-marks">
        {[0, 1].map(column => (
          <ul key={column} className="gv-mark-column" role="list" style={{ gridRow: `span ${columnHeight}` }}>
            {rows.filter((_, index) => index % 2 === column).map(s => (
              <li key={s.name} className={`sy-tone-${LEVEL[s.level].tone}`}>
                <span className="gv-mark" role="img" aria-label={t(LEVEL[s.level].label)} title={t(LEVEL[s.level].label)}><MIcon name={LEVEL_ICON[s.level]} size={16} /></span>
                <span>{s.name}</span>
              </li>
            ))}
          </ul>
        ))}
      </div>
    </Card>
  );
}

function Standards({ r }: { r: VerifyReport }) {
  return (
    <Card id="gv-standards" title={t('Standards')} note={metNote(r)}>
      <div className="gv-scroll">
        <table className="tbl gv-centered-table gv-standards-table" aria-labelledby="gv-standards">
          <colgroup><col className="gv-standard-name" /><col className="gv-standard-benefit" /><col className="gv-standard-status" /><col /></colgroup>
          <thead><tr>
            <th scope="col">{t('Standard')}</th>
            <th scope="col">{t('What it gives you')}</th>
            <th scope="col">{t('Here')}</th>
            <th scope="col">{t('Evidence')}</th>
          </tr></thead>
          <tbody>
            {judged(r).map((s) => (
              <tr key={s.name}>
                <td><Out href={s.url}>{s.name}</Out></td>
                <td>{s.what}</td>
                <td>{s.level === 'open' ? <Open /> : <span className={`sy-tag sy-tone-${LEVEL[s.level].tone}`}>{t(LEVEL[s.level].label)}</span>}</td>
                <td>{s.why || <Ghost width="140px" />}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

// ─── Check it yourself ───

function Yourself({ r }: { r: VerifyReport }) {
  const tag = `v${r.app.version}`;
  const own = r.releases.find((x) => x.tag === tag);
  const win = r.app.os === 'win';
  const pick = r.app.os === 'win' ? `win-${r.app.arch}-setup.exe` : r.app.os === 'mac' ? `mac-${r.app.arch}.dmg` : '.AppImage';
  const file = own?.assets.find((a) => a.name.endsWith(pick)) ?? own?.assets.find((a) => a.name.startsWith('Sentinel-Node-Manager'));
  const name = file?.name ?? `Sentinel-Node-Manager-${r.app.version}-${pick}`;
  const steps: { title: string; body: string; code: string }[] = [
    {
      title: t('Compare the fingerprint'), body: t('Run this in the folder of the downloaded file. The result must be the SHA-256 shown on the release page.'),
      code: win ? `(Get-FileHash .\\${name} -Algorithm SHA256).Hash.ToLower()` : `${r.app.os === 'mac' ? 'shasum -a 256' : 'sha256sum'} ${name}`,
    },
    {
      title: t('Check the build statement'), body: t('GitHub’s own program checks the signature, the workflow and the version. Releases without a signed statement fail here.'),
      code: `gh attestation verify ${name} --repo ${VERIFY_REPO} --signer-workflow ${VERIFY_REPO}/${VERIFY_WORKFLOW} --source-ref refs/tags/${tag} --deny-self-hosted-runners`,
    },
    {
      title: t('Check the locked release'), body: t('Shows that the file belongs to this release and was not exchanged. Works for locked releases only.'),
      code: `gh release verify-asset ${tag} ${name} --repo ${VERIFY_REPO}`,
    },
    {
      title: t('Build it from source'), body: t('Needs Git and Node.js. Starts the app from the code you just read.'),
      code: [`git clone --branch ${tag} ${VERIFY_REPO_URL}`, 'cd sentinel-solana-node-manager', 'npm ci', 'npm run dev'].join('\n'),
    },
  ];
  return (
    <Card id="gv-yourself" title={t('Check it yourself')}>
      <p className="gv-lead">{t('A changed app could also change this page. These commands do not depend on the app, so they are the stronger proof.')}</p>
      <ol className="gv-steps">
        {steps.map((s) => (
          <li key={s.title}>
            <h3>{s.title}</h3>
            <p>{s.body}</p>
            <div className="gv-code"><pre dir="ltr">{s.code}</pre><Copy text={s.code} label={t('Copy command')} /></div>
          </li>
        ))}
      </ol>
      <div className="sy-foot sy-caption">{rich('The second and third command need <0>GitHub CLI</0>.', undefined, [<a key="gh" className="sy-link" href="https://cli.github.com/" target="_blank" rel="noreferrer" />])}</div>
    </Card>
  );
}

// ─── Packages ───

function Packages({ list }: { list: VerifyReport['packages'] }) {
  const [search, setSearch] = useState('');
  const searchInput = useRef<HTMLInputElement>(null);
  const q = search.trim().toLowerCase();
  const found = list.filter((p) => `${p.name} ${p.licence}`.toLowerCase().includes(q));
  const pager = usePager(found.length, { storageKey: 'verify.packages.pageSize', pageSizes: [10, 25, 50, 100] });
  function changeSearch(value: string) {
    setSearch(value);
    pager.setPage(0);
  }
  return (
    <Card id="gv-packages" title={t('Packages inside the app')} dataPanel count={fmtCount(list.length)} right={
      <div className="act-search gv-package-search">
        <span className="act-search-ic" aria-hidden><MIcon name="search" size={15} /></span>
        <input ref={searchInput} className="field-input" type="search" aria-label={t('Search packages')} placeholder={t('Search packages')}
          value={search} onChange={(event) => changeSearch(event.currentTarget.value)} />
        {search && (
          <button type="button" className="act-clear" aria-label={t('Clear search')} title={t('Clear search')}
            onClick={() => { changeSearch(''); searchInput.current?.focus(); }}>
            <MIcon name="close" size={14} />
          </button>
        )}
      </div>
    }>
        <DataViewport className="gv-scroll" empty={found.length === 0} fullPage={pager.fullPage}>
          <table className="tbl gv-centered-table gv-packages-table" aria-labelledby="gv-packages">
            <thead><tr>
              <th scope="col">{t('Package')}</th>
              <th scope="col">{t('Version')}</th>
              <th scope="col">{t('Licence')}</th>
            </tr></thead>
            <tbody>
              {found.length === 0 && <tr><td colSpan={3}><p className="gv-empty sy-caption" role="status">
                {list.length ? t('No packages match.') : t('The package list could not be read.')}
              </p></td></tr>}
              {found.slice(pager.rowStart, pager.rowEnd).map((p) => (
                <tr key={`${p.name}@${p.version}`}>
                  <td><Out href={`https://www.npmjs.com/package/${p.name}/v/${p.version}`}>{p.name}</Out></td><td>{p.version}</td><td>{p.licence}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </DataViewport>
      <TablePager pager={pager} compact status={list.length === 0 ? 'unavailable' : undefined} />
    </Card>
  );
}

// ─── Source ───

function Source({ r }: { r: VerifyReport }) {
  const langs = [...(r.repo?.languages ?? [])].sort((a, b) => b.bytes - a.bytes);
  const total = langs.reduce((n, l) => n + l.bytes, 0);
  const main = langs.slice(0, 3);
  const rest = total - main.reduce((n, l) => n + l.bytes, 0);
  const bars = [...main.map((l, i) => ({ name: l.name, bytes: l.bytes, color: `var(--series-${i + 1})` })), ...(rest > 0 ? [{ name: t('Other'), bytes: rest, color: 'var(--series-other)' }] : [])];
  const none = unread(r) ? <Open /> : t('None');
  return (
    <Card id="gv-source" title={t('Source code')} right={<Out href={`${VERIFY_REPO_URL}/tree/main/src`}>{t('Read the code')}</Out>}>
      <div className="card-body gv-source gv-wide">
        <Facts rows={[
          [t('Repository'), <Out key="r" href={VERIFY_REPO_URL}>{VERIFY_REPO}</Out>],
          [t('Licence'), r.repo?.licence ?? none],
          [t('Public since'), r.repo ? day(r.repo.createdAt) : none],
          [t('Last change'), r.commits[0] ? relativeTime(r.commits[0].at) : none],
          [t('Public files'), r.repo?.files != null ? `${fmtCount(r.repo.files)}${r.repo.bytes ? ` (${fmtBytes(r.repo.bytes)})` : ''}` : none],
          [t('Files with automatic tests'), r.repo?.testFiles != null ? fmtCount(r.repo.testFiles) : none],
        ]} />
        <div className="gv-languages">
          <div className="gv-bar" aria-hidden>{total > 0 ? bars.map((b) => <i key={b.name} style={{ flexGrow: b.bytes, background: b.color }} />) : <Ghost width="100%" />}</div>
          {total > 0
            ? <ul className="gv-legend">{bars.map((b) => <li key={b.name}><i style={{ background: b.color }} />{b.name} <span>{fmtShare(b.bytes, total)}</span></li>)}</ul>
            : <div className="gv-legend"><span>{t('Languages')}</span> {none}</div>}
        </div>
      </div>
    </Card>
  );
}

function ThisCopy({ r }: { r: VerifyReport }) {
  const f = r.files;
  const wrong = f ? [...f.changed.map((p) => [p, t('Changed')]), ...f.missing.map((p) => [p, t('Missing')]), ...f.added.map((p) => [p, t('Does not belong')])] : [];
  const unavailable = <span className="gv-installation-muted">{t('None')}</span>;
  const none = unread(r) ? <Open /> : unavailable;
  const computer = r.proofs.computer;
  const showWarning = !unread(r) && (computer.state === 'bad' || (!f && computer.state === 'none'));
  const osName = { win: 'Windows', mac: 'macOS', linux: 'Linux' }[r.app.os];
  return (
    <Card id="gv-copy" title={t('App details')} right={unread(r) ? <Open /> : <Tag state={r.proofs.computer.state} />}>
      <div className="card-body gv-installation-body">
        <Facts rows={[
          [t('Version'), <bdi key="v" dir="ltr">{r.app.version}</bdi>],
          [t('Build type'), r.app.packaged ? t('Installed app') : t('Development build')],
          [t('Operating system'), <bdi key="os" dir="ltr">{osName} {r.app.arch}</bdi>],
          ['Electron', r.app.electron || unavailable],
          [t('Commit'), r.app.commit ? <bdi key="c" dir="ltr" className="sy-mono" title={r.app.commit}>{r.app.commit.slice(0, 10)}</bdi> : unavailable],
          [t('Files compared'), f ? fmtCount(f.expected) : none],
        ]} />
      </div>
      {showWarning && (
        <div className={`gv-installation-warning sy-tone-${computer.state === 'bad' ? 'red' : 'yellow'}`} role="note">
          <MIcon name="warning_amber" size={16} />
          <p>{t(CODE[computer.code])}</p>
        </div>
      )}
      {wrong.length > 0 && (
        <ul className="gv-wrong">{wrong.slice(0, 50).map(([p, why]) => <li key={p}><bdi dir="ltr">{p}</bdi><span>{why}</span></li>)}</ul>
      )}
    </Card>
  );
}

/** The shape of a list that is not there yet. */
function OpenRows({ open }: { open: boolean }) {
  if (!open) return <p className="gv-empty sy-caption">{t('None found.')}</p>;
  return (
    <ul className="gv-list">{['78%', '62%', '84%', '56%'].map((width) => (
      <li key={width}><div className="gv-lines"><Ghost width={width} /><Ghost width="38%" /></div><Open /></li>
    ))}</ul>
  );
}

// ─── Page ───

/** Is this app the one whose source is public? What is proven, what is not, and how to check it without the app. */
export function GitHubVerify() {
  // The last report shows at once after a reload or a return here, and is checked again underneath (screen audit
  // 2026-12-16: the page under the tabs was empty for ~1.3 s).
  const [r, setReport] = useKeptState<VerifyReport | null>('verify:report', null);
  const [busy, setBusy] = useState(true);
  const [failed, setFailed] = useState('');
  const [tooSoon, setTooSoon] = useState(false);
  const live = useRef(true);
  const page = useRef<HTMLDivElement>(null);
  const [tab, setTabState] = useState<Tab>(savedTab);
  const setTab = (next: Tab) => {
    setTabState(next);
    page.current?.closest('main')?.scrollTo({ top: 0 });
    try {
      window.localStorage.setItem(TAB_KEY, next);
    } catch (err) {
      console.warn('GitHub Verify: tab not saved', err);
    }
  };

  const run = useCallback(async (force: boolean) => {
    setBusy(true);
    setFailed('');
    setTooSoon(false);
    try {
      const next = await window.api.verify.run(force);
      if (live.current) setReport(next);
    } catch (err) {
      const message = (err as Error).message;
      // Pressed again and again: the result on the page is seconds old, so nothing went wrong.
      if (live.current && message.includes('going a bit too fast')) setTooSoon(true);
      else if (live.current) setFailed(message);
    } finally {
      if (live.current) setBusy(false);
    }
  }, []);

  useEffect(() => {
    live.current = true;
    window.api.verify.status()
      .then((last) => { if (live.current && last) setReport((now) => now ?? last); })
      .catch((err: unknown) => console.warn('last GitHub check not read', err))
      .finally(() => { if (live.current) void run(false); });
    return () => { live.current = false; };
  }, [run]);

  const never = r !== null && unread(r);
  const loading = busy && (r === null || never);
  // With an older result the box says why it is old, and the result itself stays visible with its age.
  const verdict = r && verdictOf(never ? r : { ...r, stale: undefined });
  const v = verdict && VERDICT[verdict];
  const code = loading ? undefined : r?.stale ?? (r && PROOF_STEPS.map((s) => r.proofs[s]).find((p) => p.state === 'unread' && p.code in WARN)?.code);
  const warn = code && WARN[code];
  const warningBody = warn && `${t(warn.body)} ${r && !never ? t('You see the result of the last check.') : t('Nothing was found wrong. What needs GitHub says “Not checked”.')}`;
  const rateLimited = code === 'rate-limited';
  const checkButton = (descriptionId?: string) => (
    <button type="button" className="btn btn-primary" disabled={busy} aria-describedby={descriptionId}
      onClick={() => void run(true)}>
      <MIcon name={rateLimited ? 'hourglass_top' : 'refresh'} size={14} style={rateLimited ? { color: 'var(--yellow)' } : undefined} />
      {busy ? t('Checking') : t('Check again')}
    </button>
  );
  const ci = r?.runs.filter((x) => x.name === 'CI') ?? [];
  return (
    <div className="sy-page gv-page data-page" ref={page}>
      <div className="er-page-heading">
      <PageHeader title={t('GitHub Verify')} right={<>
        <a className="btn btn-secondary" href={VERIFY_REPO_URL} target="_blank" rel="noreferrer"><MIcon name="open_in_new" size={14} />{t('Open on GitHub')}</a>
        {rateLimited && warn ? <InfoTip trigger={checkButton} text={<>
          <strong>{t(warn.title)}</strong><br />{warningBody}
        </>} /> : checkButton()}
      </>} />
      <nav className="workspace-nav report-nav" aria-label={t('GitHub Verify')}>
        {TABS.map((name) => <button key={name} type="button" aria-current={tab === name ? 'page' : undefined} onClick={() => setTab(name)}>{t(TAB_LABEL[name])}</button>)}
      </nav>
      </div>

      {warn && !rateLimited && (
        <Warning tone="yellow" icon={warn.icon} title={t(warn.title)}
          body={warningBody || ''}>
          <a className="btn btn-secondary" href="https://www.githubstatus.com/" target="_blank" rel="noreferrer">{t('GitHub status')}</a>
          <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void run(true)}>{busy ? t('Checking') : t('Try again')}</button>
        </Warning>
      )}
      {tooSoon && !busy && <p className="sy-foot sy-caption" role="status">{t('Checked a moment ago. You can check again in a minute.')}</p>}
      {failed && !busy && (
        <Warning tone="yellow" icon="error" title={t('The check stopped')} body={failed}>
          <button type="button" className="btn btn-primary" onClick={() => void run(true)}>{t('Try again')}</button>
        </Warning>
      )}
      {verdict === 'mismatch' && (
        <Warning tone="red" icon="gpp_bad" title={t('Do not trust this copy yet')} body={t('Download the app again from the release page and check the file with the commands under “Check it yourself” before you use it.')}>
          <button type="button" className="btn btn-secondary" onClick={() => setTab('yourself')}>{t('Show the commands')}</button>
          <a className="btn btn-primary" href={`${VERIFY_REPO_URL}/releases`} target="_blank" rel="noreferrer">{t('Open releases')}</a>
        </Warning>
      )}

      {!r && !failed && (
        <div className="card loading-region data-panel data-state" role="status" aria-busy="true">{t('Checking this app against GitHub')}</div>
      )}
      {r && v && (
        <Loading.Provider value={loading}>
          {tab === 'overview' && <>
          <section className="card sy-card gv-proof-overview" aria-labelledby="gv-verdict">
            <div className={`gv-verdict sy-tone-${loading ? 'accent' : v.tone}`}>
              <span className="gv-verdict-mark" aria-hidden="true"><GitHubMark size={320} /></span>
              <div className="gv-verdict-copy">
                <span className="gv-brand-badge" aria-hidden="true">
                  <GitHubMark size={26} />
                  {(loading || v.icon) && <span className="gv-brand-status">{loading ? <span className="sy-spin" /> : v.icon}</span>}
                </span>
                <div>
                  <h2 id="gv-verdict">{loading ? t('Checking this app against GitHub') : t(v.title)}</h2>
                  <p>{loading ? t('Reading the public repository and comparing the installed files. This takes a few seconds.') : t(v.body)}</p>
                  {!loading && <span className="sy-caption gv-verdict-checked">
                    <MIcon name="schedule" size={13} />
                    {never ? t('Never checked') : r.stale ? t('Last checked {when}', { when: relativeTime(r.checkedAt) }) : t('Checked {when}', { when: relativeTime(r.checkedAt) })}
                  </span>}
                </div>
              </div>
            </div>
            <Chain r={r} openTab={setTab} />
          </section>

          <section className="card sy-strip gv-overview-metrics" aria-label={t('Source code')}>
            {([
              [r.repo?.licence, t('Licence')],
              [r.repo?.files != null ? fmtCount(r.repo.files) : null, r.repo?.bytes ? t('Public files, {size}', { size: fmtBytes(r.repo.bytes) }) : t('Public files')],
              [r.repo?.testFiles != null ? fmtCount(r.repo.testFiles) : null, t('Files with automatic tests')],
              [never ? null : fmtCount(r.releases.length), t('Public releases')],
            ] as const).map(([figure, label]) => <div className="sy-cell" key={label}><span className="sy-figure">{figure ?? (loading ? <Ghost width="56px" /> : '—')}</span><span className="sy-caption">{label}</span></div>)}
          </section>

          <div className="gv-overview-bottom">
            <ThisCopy r={r} />
            <StandardsSummary r={r} openTab={setTab} />
          </div>

          </>}

          {tab === 'source' && <>
          <Source r={r} />
          <div className="sy-grid sy-stretch">
            <Card id="gv-commits" title={t('Latest commits')} right={<Out href={`${VERIFY_REPO_URL}/commits/main`}>{t('All commits')}</Out>}>
              {r.commits.length === 0 && <OpenRows open={never} />}
              <ul className="gv-list">{r.commits.slice(0, 8).map((c) => (
                <li key={c.sha}>
                  <div><a className="gv-strong" href={c.url} target="_blank" rel="noreferrer">{c.title}</a><span className="sy-caption"><bdi dir="ltr" className="sy-mono">{c.sha.slice(0, 10)}</bdi> {day(c.at)}</span></div>
                  <Tag state={c.signed ? 'ok' : 'none'}>{c.signed ? t('Signed') : t('Not signed')}</Tag>
                </li>
              ))}</ul>
            </Card>
            <Card id="gv-runs" title={t('Automatic tests on GitHub')} right={<Out href={`${VERIFY_REPO_URL}/actions`}>{t('All runs')}</Out>}>
              {ci.length === 0 && <OpenRows open={never} />}
              <ul className="gv-list">{ci.slice(0, 8).map((x) => (
                <li key={x.url}>
                  <div><a className="gv-strong" href={x.url} target="_blank" rel="noreferrer">{t('Type check, tests and build')}</a><span className="sy-caption"><bdi dir="ltr" className="sy-mono">{x.commit.slice(0, 10)}</bdi> {day(x.at)}</span></div>
                  <span className={`sy-tag sy-tone-${x.result === 'success' ? 'green' : x.result === 'failure' ? 'red' : 'off'}`}>{x.result === 'success' ? t('Passed') : x.result === 'failure' ? t('Failed') : t('Not finished')}</span>
                </li>
              ))}</ul>
            </Card>
          </div>

          </>}

          {tab === 'releases' && <>
            {r.releases.length > 0 ? <Releases releases={r.releases} /> : <ReleasesOpen r={r} />}
            <NodeImage image={r.nodeImage} />
          </>}
          {tab === 'licences' && <><Parts /><Packages list={r.packages} /></>}
          {tab === 'standards' && <Standards r={r} />}
          {tab === 'yourself' && <Yourself r={r} />}
        </Loading.Provider>
      )}
    </div>
  );
}

import { useEffect, useRef, useState } from 'react';
import { PageHeader } from '../components/PageHeader';
import { MIcon } from '../components/MIcon';
import { useApp } from '../store/app';
import type { UpdaterState } from '../../../shared/updater-types';
import { HELP_SECTIONS, type HelpGuide } from './help-guides';
import './help.css';
import { msg, t } from '../i18n';

const RESOURCES = [
  { label: msg('Sentinel documentation'), icon: 'menu_book', href: 'https://docs.sentinel.co/' },
  { label: msg('Sentinel Discord'), icon: 'forum', href: 'https://discord.gg/sentinel' },
  { label: msg('Devnet program explorer'), icon: 'explore', href: 'https://explorer.solana.com/address/J52dyXW3a6mkatvrQct3fo6dA9vqUtcsdBt5gGqrTBXs?cluster=devnet' },
];
const RELEASES = 'https://github.com/Sentinel-Bluebuilder/sentinel-solana-node-manager/releases/latest';

function GuideCard({ guide, searching, exporting, onExport }: {
  guide: HelpGuide; searching: boolean; exporting: boolean; onExport: () => void;
}) {
  const navigate = useApp((s) => s.navigate);
  const action = guide.action;
  const Heading = searching ? 'h4' : 'h3';
  return (
    <article className="hp-guide">
      <Heading>{t(guide.title)}</Heading>
      <div className="hp-guide-body">
        <ul className="hp-points">
          {guide.points.map((point) => Array.isArray(point)
            ? <li key={String(point[0])}><strong>{t(point[0])}</strong> {t(point[1])}</li>
            : <li key={String(point)}>{t(point)}</li>)}
        </ul>
      </div>
      {guide.command && <pre className="hp-command" dir="ltr"><code>{guide.command}</code></pre>}
      {'route' in action ? (
        <button type="button" className="hp-action" onClick={() => navigate(action.route)}>
          {t(action.label)}<MIcon name="arrow_forward" size={14} />
        </button>
      ) : (
        <button type="button" className="hp-action" onClick={onExport} disabled={exporting}>
          {exporting ? t('Exporting') : t(action.label)}<MIcon name="download" size={14} />
        </button>
      )}
    </article>
  );
}

function SupportTools({ exporting, onExport }: { exporting: boolean; onExport: () => void }) {
  const pushToast = useApp((s) => s.pushToast);
  const [updater, setUpdater] = useState<UpdaterState>({ stage: 'idle' });
  const [busy, setBusy] = useState<'check' | 'install' | null>(null);

  useEffect(() => {
    let useInitial = true;
    const off = window.api.updater.onChanged((state) => { useInitial = false; setUpdater(state); });
    void window.api.updater.status().then((state) => {
      if (useInitial) setUpdater(state);
    }, (error: Error) => {
      if (useInitial) setUpdater({ stage: 'error', error: error.message });
    });
    return () => { useInitial = false; off(); };
  }, []);

  const update = async () => {
    const install = updater.stage === 'ready';
    setBusy(install ? 'install' : 'check');
    try {
      if (install) {
        const res = await window.api.updater.install();
        if (!res.ok) pushToast({ title: t('Update install failed'), body: res.error, tone: 'error' });
      } else {
        setUpdater(await window.api.updater.check());
      }
    } catch (error) {
      pushToast({ title: install ? t('Update install failed') : t('Update check failed'), body: (error as Error).message, tone: 'error' });
    } finally {
      setBusy(null);
    }
  };

  const manualUpdates = updater.stage === 'idle' && !!updater.error;
  const updateStatus = {
    idle: '', checking: t('Checking for updates'), available: t('Update available'),
    downloading: updater.percent === undefined ? t('Downloading update') : t('Downloading {percent}%', { percent: updater.percent }),
    ready: '', 'up-to-date': '', error: updater.error || t('Could not check for updates.'),
  }[updater.stage];

  return (
    <div className="hp-tools">
      {updateStatus && <span className="hp-status" role="status">{updateStatus}</span>}
      {manualUpdates ? <a className="btn btn-secondary btn-sm" href={RELEASES} target="_blank" rel="noreferrer">
        {t('Latest release')}<MIcon name="open_in_new" size={14} />
      </a> : <button className="btn btn-secondary btn-sm" onClick={update} disabled={!!busy || updater.stage === 'checking' || updater.stage === 'downloading'}>
        <MIcon name="system_update_alt" size={14} />{updater.stage === 'ready' ? (updater.version ? t('Install update v{version}', { version: updater.version }) : t('Install update')) : t('Check for updates')}
      </button>}
      <button className="btn btn-secondary btn-sm" onClick={onExport} disabled={exporting}>
        <MIcon name="download" size={14} />{exporting ? t('Exporting') : t('Export diagnostics')}
      </button>
    </div>
  );
}

function References() {
  const modifier = window.api.platform === 'darwin' ? '⌘' : 'Ctrl';
  return (
    <div className="hp-references">
      <section>
        <h2>{t('Resources')}</h2>
        {RESOURCES.map((item) => <a key={item.href} className="hp-side-row" href={item.href} target="_blank" rel="noreferrer">
          <MIcon name={item.icon} size={15} /><span>{t(item.label)}</span><MIcon name="open_in_new" size={12} />
        </a>)}
      </section>
      <details className="hp-shortcuts">
        <summary><MIcon name="keyboard" size={16} />{t('Keyboard shortcuts')}<MIcon name="expand_more" size={16} className="hp-chevron" /></summary>
        <dl>
          <div><dt>{t('Refresh balances and nodes')}</dt><dd><kbd>{modifier} + R</kbd></dd></div>
          <div><dt>{t('Open settings')}</dt><dd><kbd>{modifier} + ,</kbd></dd></div>
          <div><dt>{t('Dismiss confirmation')}</dt><dd><kbd>{t('Esc')}</kbd></dd></div>
        </dl>
      </details>
    </div>
  );
}

export function Help() {
  const pushToast = useApp((s) => s.pushToast);
  const [selected, setSelected] = useState(HELP_SECTIONS[0]);
  const [query, setQuery] = useState('');
  const [exporting, setExporting] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const searching = terms.length > 0;
  const groups = searching ? HELP_SECTIONS.map((section) => ({
    ...section,
    guides: section.guides.filter((guide) => {
      const points = guide.points.flatMap((point) => Array.isArray(point) ? point.map((text) => t(text)) : [t(point)]);
      const text = [t(section.label), t(section.heading), t(guide.title), ...points, guide.command, t(guide.action.label)].join(' ').toLowerCase();
      return terms.every((word) => text.includes(word));
    }),
  })).filter((section) => section.guides.length) : [selected];
  const matches = groups.reduce((sum, section) => sum + section.guides.length, 0);

  async function exportDiagnostics() {
    setExporting(true);
    try {
      const res = await window.api.system.exportDiagnostics();
      if (!res.cancelled) pushToast(res.ok
        ? { title: t('Diagnostics exported'), body: res.path, tone: 'success' }
        : { title: t('Export failed'), body: res.error, tone: 'error' });
    } catch (error) {
      pushToast({ title: t('Export failed'), body: (error as Error).message, tone: 'error' });
    } finally {
      setExporting(false);
    }
  }

  function clearSearch() {
    setQuery('');
    input.current?.focus();
  }

  return (
    <div className="hp-page">
      <PageHeader title={t('Help')} right={<SupportTools exporting={exporting} onExport={exportDiagnostics} />} />
      <div className="hp-layout">
        <aside className="hp-rail" aria-label={t('Help navigation and resources')}>
          <div className="hp-browser">
            <div className="hp-search" role="search">
              <MIcon name="search" size={17} />
              <input ref={input} aria-label={t('Search all help topics')} placeholder={t('Search all help topics')} value={query}
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={(event) => { if (event.key === 'Escape' && query) clearSearch(); }} />
              {query && <button aria-label={t('Clear search')} title={t('Clear search')} onClick={clearSearch}><MIcon name="close" size={15} /></button>}
            </div>

            <nav className="hp-categories" aria-label={t('Help categories')}>
              {HELP_SECTIONS.map((section) => <button type="button" key={String(section.label)} aria-pressed={!searching && section === selected}
                onClick={() => { setSelected(section); setQuery(''); }}>
                {t(section.label)}
              </button>)}
            </nav>
          </div>
          <References />
        </aside>

        <section className="hp-guides" aria-labelledby="hp-heading">
          <header className="hp-guide-head">
            <div>
              <h2 id="hp-heading">{searching ? t('Search results') : t(selected.heading)}</h2>
              {searching ? <p role="status">{matches === 1 ? t('{matches} topic found', { matches }) : t('{matches} topics found', { matches })}</p> : <p>{t(selected.intro)}</p>}
            </div>
          </header>
          <div className="hp-articles">
            {groups.map((section) => <div key={String(section.label)}>
              {searching && <h3 className="hp-result-group">{t(section.label)}</h3>}
              <div className="hp-guide-grid">
                {section.guides.map((guide) => <GuideCard key={String(guide.title)} guide={guide} searching={searching}
                  exporting={exporting} onExport={exportDiagnostics} />)}
              </div>
            </div>)}
            {!matches && <div className="hp-empty">
              <MIcon name="search_off" size={24} />
              <p>{t('No topics match “{query}”.', { query: query.trim() })}</p>
              <button className="btn btn-secondary btn-sm" onClick={clearSearch}>{t('Clear search')}</button>
            </div>}
          </div>
        </section>
      </div>
    </div>
  );
}

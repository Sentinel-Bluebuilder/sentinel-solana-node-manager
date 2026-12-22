import { useCallback, useEffect, useRef, useState } from 'react';
import { CountryFlag } from '../components/CountryFlag';
import { countryName } from '../lib/country-name';
import { PROTOCOLS } from '../lib/usage-view';
import { rangeText } from '../../../shared/network';
import { ChainHostCard } from '../components/ChainHostCard';
import { SavedLoginsCard } from '../components/SavedLoginsCard';
import { PageHeader } from '../components/PageHeader';
import { LanguagePicker } from '../components/LanguagePicker';
import { MIcon } from '../components/MIcon';
import { AppPasswordCard } from '../components/AppPasswordCard';
import { PollSettings } from '../components/PollSettings';
import { RpcActivity } from '../components/RpcActivity';
import { useApp, type Route } from '../store/app';
import { useTheme } from '../lib/theme';
import { Switch } from '../components/Switch';
import { PREBUILT_IMAGE_TAG } from '../../../shared/prebuilt-image-tag';
import { POLL_JOBS } from '../../../shared/poll';
import { isValidRpcUrl, KEY_MASK } from '../../../shared/rpc-url';
import type { RpcServerUsage, RpcUsage } from '../../../shared/rpc-usage';
import type { AppSettings, ChainHealth, DeployedNode } from '../../../shared/types';
import './system.css';
import './settings.css';
import { intlLocale, type Msg, msg, t } from '../i18n';
import { every } from '../lib/every';

type SettingsSection = NonNullable<Extract<Route, { name: 'settings' }>['section']>;
const SECTIONS: { id: SettingsSection; label: Msg }[] = [
  { id: 'network', label: msg('Network') },
  { id: 'runtime', label: msg('Node runtime') },
  { id: 'app', label: msg('App preferences') },
  { id: 'servers', label: msg('Servers') },
];

const PRIORITY_FEE_MAX = 10_000_000;
const RPC_PER_SECOND_MAX = 50;
/** A masked line is one that is saved already; the main process puts its key back. */
const rpcValid = (url: string, saved: readonly string[]): boolean => (url.includes(KEY_MASK) ? saved.includes(url) : isValidRpcUrl(url));

/** The fields that differ: what a save sends, so it never puts back a value changed elsewhere meanwhile. */
function edits(base: AppSettings | null, draft: AppSettings): Partial<AppSettings> {
  return Object.fromEntries(
    Object.entries(draft).filter(([k, v]) => JSON.stringify(v) !== JSON.stringify(base?.[k as keyof AppSettings])),
  );
}

/** Unsaved Settings edits, kept while the person is on another screen (see the effect below). */
let kept: { base: AppSettings | null; draft: AppSettings | null } | null = null;

/** Drops the kept draft (logout, tests). */
export function forgetSettingsDraft(): void {
  kept = null;
}

export function Settings() {
  const {
    settings,
    settingsFailed,
    refreshSettings,
    saveSettings,
    chainHealth,
    refreshChainHealth,
    route,
    walletEpoch,
    navigate,
    nodes,
    nodesRead,
    nodesReadFailed,
    refreshNodes,
    wallet,
  } = useApp();
  const [theme, setTheme] = useTheme();
  const requestedSection = route.name === 'settings' ? route.section : undefined;
  const [section, setSection] = useState<SettingsSection>(requestedSection ?? 'network');
  useEffect(() => {
    setSection(requestedSection ?? 'network');
  }, [requestedSection]);
  // Kept edits go on top of the settings as they are now: these can change meanwhile (command line).
  // Where the same field changed there too, the newer saved value is shown.
  const keptDraft = kept?.draft && settings
    ? { ...settings, ...edits(kept.base, kept.draft), ...edits(kept.base, settings) }
    : null;
  const [draft, setDraft] = useState<AppSettings | null>(keptDraft ?? settings);
  const [saving, setSaving] = useState(false);
  /** Why the last save was refused. On the page, not in a pop-up: that one covered the Save button. */
  const [refused, setRefused] = useState<string | null>(null);
  const [savedNow, setSavedNow] = useState(false);
  const [checking, setChecking] = useState(false);

  const [usage, setUsage] = useState<RpcUsage | null>();
  const [oldRpc, setOldRpc] = useState<{ walletEpoch: number; nodes: number }>();
  const checkEndpoints = useCallback(async (now = false) => {
    await refreshChainHealth(now);
    const [calls, old] = await Promise.allSettled([
      Promise.resolve().then(() => window.api.settings.rpcUsage()),
      Promise.resolve().then(() => window.api.settings.nodesOnOldRpc()),
    ]);
    if (useApp.getState().walletEpoch !== walletEpoch) return;
    setUsage(calls.status === 'fulfilled' ? calls.value : null);
    if (old.status === 'fulfilled') setOldRpc({ walletEpoch, nodes: old.value.nodes });
  }, [refreshChainHealth, walletEpoch]);

  useEffect(() => {
    if (!settings) void refreshSettings();
    void checkEndpoints();
  }, [settings, refreshSettings, checkEndpoints]);

  const checkEverySec = settings?.rpcCheckIntervalSec ?? POLL_JOBS.rpc.def;
  useEffect(() => every(() => void checkEndpoints(), checkEverySec * 1000).stop, [checkEndpoints, checkEverySec]);

  // Saved settings can change while this page is open (command line, another screen): the new values
  // show at once and only the fields edited here stay as edited.
  const baseRef = useRef(settings);
  useEffect(() => {
    const base = baseRef.current;
    baseRef.current = settings;
    setDraft((d) => (d && settings && dirtyRef.current ? { ...settings, ...edits(base, d) } : settings));
  }, [settings]);
  const dirtyRef = useRef(keptDraft !== null && JSON.stringify(keptDraft) !== JSON.stringify(settings));
  // An unsaved change survives a visit to another screen: it is kept on leaving and shown again
  // ("Not saved yet") on return, never dropped without a word.
  const draftRef = useRef({ base: settings, draft });
  draftRef.current = { base: settings, draft };
  useEffect(
    () => () => {
      kept = dirtyRef.current ? draftRef.current : null;
    },
    [],
  );

  if (!draft) {
    return (
      <div className="sy-page data-page">
        <PageHeader title={t('Settings')} />
        {settingsFailed ? (
          <div className="card data-panel"><div className="empty-state data-state" role="alert">
            <div className="empty-state-title">{t('Settings could not be read.')}</div>
            <div className="empty-state-body">{t(settingsFailed)}</div>
            <button type="button" className="btn btn-secondary" onClick={() => void refreshSettings()}>{t('Try again')}</button>
          </div></div>
        ) : (
          <div className="card loading-region data-panel data-state" role="status" aria-busy="true">{t('Loading')}</div>
        )}
      </div>
    );
  }

  const update = (patch: Partial<AppSettings>) => {
    dirtyRef.current = true;
    setRefused(null);
    setSavedNow(false);
    setDraft({ ...draft, ...patch });
  };

  const save = async () => {
    setSaving(true);
    setRefused(null);
    try {
      await saveSettings(edits(settings, draft));
      dirtyRef.current = false;
      setSavedNow(true);
      await checkEndpoints();
    } catch (err) {
      // The main process refuses a bad value (wrong folder, bad RPC URL) instead of storing it.
      setRefused((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const dirty = JSON.stringify(draft) !== JSON.stringify(settings);

  const gasPriceValid = Number.isInteger(Number(draft.priorityFeeMicroLamports)) && Number(draft.priorityFeeMicroLamports) >= 0 && Number(draft.priorityFeeMicroLamports) <= PRIORITY_FEE_MAX;
  const perSecond = draft.rpcMaxPerSecond ?? 0;
  const perSecondValid = Number.isInteger(perSecond) && perSecond >= 0 && perSecond <= RPC_PER_SECOND_MAX;
  const savedRpc = settings?.rpcUrls ?? [];
  const trimmedRpc = draft.rpcUrls.map((u) => u.trim()).filter((u) => u.length > 0);
  const rpcInvalid = trimmedRpc.filter((u) => !rpcValid(u, savedRpc));
  const rpcAllValid = trimmedRpc.length > 0 && rpcInvalid.length === 0;
  const canSave = dirty && !saving && gasPriceValid && perSecondValid && rpcAllValid;

  const checkRpc = async () => {
    setChecking(true);
    try {
      await checkEndpoints(true);
    } finally {
      setChecking(false);
    }
  };

  const saveBlocked = !gasPriceValid
    ? t('The priority fee must be a whole number from 0 to {max}.', { max: PRIORITY_FEE_MAX.toLocaleString(intlLocale()) })
    : !perSecondValid
      ? t('The most calls per second must be a whole number from 0 to {max}.', { max: RPC_PER_SECOND_MAX })
      : !rpcAllValid
        ? t('Every RPC endpoint must be an https address. Plain http works only for this computer and private networks.')
        : undefined;

  const images = new Map<string, number>();
  const servers = new Map<string, Map<number, DeployedNode[]>>();
  let unknownHosts = 0;
  if (section === 'runtime') {
    for (const node of nodes) {
      const image = node.imageTag || t('Image tag unavailable');
      images.set(image, (images.get(image) ?? 0) + 1);
    }
  }
  if (section === 'servers') {
    for (const node of nodes) {
      if (node.target !== 'remote') continue;
      if (!node.host) { unknownHosts++; continue; }
      const ports = servers.get(node.host) ?? new Map<number, DeployedNode[]>();
      const port = node.sshPort ?? 22;
      const members = ports.get(port) ?? [];
      members.push(node);
      ports.set(port, members);
      servers.set(node.host, ports);
    }
  }
  const format = (value: number) => value.toLocaleString(intlLocale());
  const inventoryMessage = nodesReadFailed ? t('The node list could not be read')
    : nodes.length ? undefined : !wallet?.address ? t('No wallet yet') : !nodesRead ? t('Loading') : undefined;
  const inventoryNotice = inventoryMessage && (
    <div className="settings-footnote settings-inventory-status" role={nodesReadFailed ? 'alert' : 'status'}>
      <span>{inventoryMessage}</span>
      {nodesReadFailed && <button type="button" className="btn btn-secondary btn-sm" onClick={() => void refreshNodes()}>{t('Retry')}</button>}
    </div>
  );

  return (
    <div className="sy-page settings-page data-page">
      <PageHeader
        title={t('Settings')}
        subtitle={t('How this app reaches Solana, gets the node software and behaves on this computer.')}
        right={
          <>
            {savedNow && !dirty && <span className="sy-tag sy-tone-green" role="status">{t('Settings saved')}</span>}
            {dirty && <span className="sy-tag sy-tone-yellow">{t('Not saved yet')}</span>}
            {dirty && (
              <button
                className="btn btn-ghost"
                onClick={() => {
                  dirtyRef.current = false;
                  setRefused(null);
                  setDraft(settings);
                }}
              >
                {t('Discard')}
              </button>
            )}
            <button className="btn btn-primary" onClick={save} disabled={!canSave} title={saveBlocked}>
              <MIcon name="check" size={14} />
              {saving ? t('Saving') : t('Save changes')}
            </button>
          </>
        }
      />

      <nav className="settings-nav" aria-label={t('Settings sections')}>
        {SECTIONS.map((item) => (
          <button key={item.id} type="button" aria-pressed={section === item.id}
            aria-controls={`settings-${item.id}`} onClick={() => setSection(item.id)}>
            {t(item.label)}
          </button>
        ))}
      </nav>
      {refused && <div className="settings-refused" role="alert">{t('Settings not saved')}: {t(refused)}</div>}
      {dirty && saveBlocked && section !== 'network' && (
        <div className="settings-validation" role="status">
          {saveBlocked}
          <button className="btn btn-secondary btn-sm" onClick={() => setSection('network')}>{t('Review network settings')}</button>
        </div>
      )}
      <div id="settings-network" className="settings-panel" hidden={section !== 'network'}>
        <section className="card sy-card sy-in settings-network-card">
          <div className="card-header sy-head">
            <div className="sy-head-main">
              <MIcon name="hub" size={16} />
              <h2 className="card-title">{t('Solana network')}</h2>
            </div>
            <span className="sy-tag sy-tone-accent">Solana devnet</span>
          </div>
          <RpcEndpoints
            urls={draft.rpcUrls}
            onChange={(rpcUrls) => update({ rpcUrls })}
            chainHealth={chainHealth}
            rpcAllValid={rpcAllValid}
            trimmedCount={trimmedRpc.length}
            savedUrls={savedRpc}
            usage={usage?.servers ?? []}
            oldRpcNodes={oldRpc?.walletEpoch === walletEpoch ? oldRpc.nodes : 0}
            checking={checking}
            onCheck={() => void checkRpc()}
          />
          <div className="sy-set">
            <div className="sy-set-main">
              <div className="sy-row-title">{t('Most calls per second')}</div>
              <div className={`sy-caption${perSecondValid ? '' : ' sy-err'}`}>
                {perSecondValid
                  ? t('For each endpoint. 0 sets it automatically to fit free plans. On a paid plan, enter up to {max}.', { max: RPC_PER_SECOND_MAX })
                  : t('Enter a whole number from 0 to {max}.', { max: RPC_PER_SECOND_MAX })}
              </div>
            </div>
            <div className="sy-set-ctl">
              <input
                className={`field-input${perSecondValid ? '' : ' sy-bad'}`}
                inputMode="numeric"
                value={String(perSecond)}
                onChange={(e) => update({ rpcMaxPerSecond: Number(e.target.value.replace(/[^0-9]/g, '') || 0) })}
                aria-label={t('Most calls per second to each endpoint')}
                aria-invalid={!perSecondValid}
              />
            </div>
          </div>
          <div className="sy-set">
            <div className="sy-set-main">
              <div className="sy-row-title">{t('Priority fee')}</div>
              <div className={`sy-caption${gasPriceValid ? '' : ' sy-err'}`}>
                {gasPriceValid
                  ? t('Extra paid to go first, in micro-lamports per compute unit. 0 is fine on devnet: wallet payments then pay nothing extra, and node transactions at most 0.0001 SOL.')
                  : t('Enter a whole number from 0 to {max}.', { max: PRIORITY_FEE_MAX.toLocaleString(intlLocale()) })}
              </div>
            </div>
            <div className="sy-set-ctl">
              <input
                className={`field-input${gasPriceValid ? '' : ' sy-bad'}`}
                value={String(draft.priorityFeeMicroLamports)}
                onChange={(e) =>
                  update({ priorityFeeMicroLamports: Number(e.target.value.replace(/[^0-9]/g, '') || 0) })
                }
                aria-label={t('Priority fee in micro-lamports per compute unit')}
                aria-invalid={!gasPriceValid}
              />
            </div>
          </div>
          <div className="sy-set">
            <div className="sy-set-main">
              <div className="sy-row-title">{t('Program')}</div>
              <div className="sy-caption">{t('The Sentinel program every node is listed on.')}</div>
            </div>
            <span className="sy-mono">{t('J52dyXW3…TBXs')}</span>
          </div>
        </section>
        <RpcActivity usage={usage} />
      </div>
      <div id="settings-runtime" className="settings-panel" hidden={section !== 'runtime'}>
        <section className="card sy-card">
          <div className="card-header sy-head">
            <div className="sy-head-main">
              <MIcon name="package_2" size={16} />
              <h2 className="card-title">{t('Node software')}</h2>
            </div>
          </div>
          <div className="sy-set">
            <div className="sy-set-main">
              <div className="sy-row-title">{t('Image source')}</div>
              <div className="sy-caption">
                {draft.nodeImageSource === 'source'
                  ? t('Each server builds it from the folder below. Takes 10 to 20 minutes and needs Docker buildx.')
                  : t('Each server downloads the published version once and checks it is genuine.')}
              </div>
            </div>
            <div className="sy-seg" role="group" aria-label={t('Where the node software comes from')}>
              <button
                type="button"
                className={draft.nodeImageSource === 'prebuilt' ? 'is-on' : ''}
                aria-pressed={draft.nodeImageSource === 'prebuilt'}
                onClick={() => update({ nodeImageSource: 'prebuilt' })}
              >
                {t('Download')}
              </button>
              <button
                type="button"
                className={draft.nodeImageSource === 'source' ? 'is-on' : ''}
                aria-pressed={draft.nodeImageSource === 'source'}
                onClick={() => update({ nodeImageSource: 'source' })}
              >
                {t('Build from source')}
              </button>
            </div>
          </div>
          {draft.nodeImageSource === 'prebuilt' && <div className="sy-set">
            <div className="sy-set-main"><div className="sy-row-title">{t('Published image')}</div>
              <div className="sy-caption">{t('Linux AMD64 and ARM64 archives are verified with SHA-256 before loading.')}</div></div>
            <bdi className="sy-mono">{PREBUILT_IMAGE_TAG}</bdi>
          </div>}
          {draft.nodeImageSource === 'source' && (
            <div className="sy-set settings-path">
              <div className="sy-set-main">
                <div className="sy-row-title">{t('Source folder')}</div>
                <div className="sy-caption">{t('Local source tree used to build the node image.')}</div>
              </div>
              <input
                className="field-input mono-inline"
                value={draft.upstreamDir}
                onChange={(e) => update({ upstreamDir: e.target.value })}
                aria-label={t('Source folder')}
              />
            </div>
          )}
        </section>
        <section className="card sy-card">
          <div className="card-header sy-head">
            <div className="sy-head-main">
              <MIcon name="deployed_code" size={16} />
              <h2 className="card-title">{t('Docker socket')}</h2>
            </div>
            <span className="sy-tag sy-tone-off">{draft.dockerSocket.trim() ? t('Custom') : t('Automatic')}</span>
          </div>
          <div className="sy-set settings-path">
            <div className="sy-set-main">
              <div className="sy-row-title">{t('Socket path')}</div>
              <div className="sy-caption">{t('Leave empty for automatic detection. Set a path for Colima, Podman or rootless Docker.')}</div>
            </div>
            <input
              value={draft.dockerSocket}
              onChange={(e) => update({ dockerSocket: e.target.value })}
              placeholder="/var/run/docker.sock"
              className="field-input mono-inline"
              aria-label={t('Docker socket path')}
            />
          </div>
        </section>
        <section className="card sy-card data-panel">
          <div className="card-header sy-head">
            <div className="sy-head-main"><MIcon name="layers" size={16} /><h2 className="card-title">{t('Deployed images')}</h2></div>
            <button className="btn btn-ghost btn-sm" onClick={() => navigate({ name: 'manage-docker' })}>{t('Manage Docker')} <MIcon name="arrow_forward" size={14} /></button>
          </div>
          {inventoryNotice}
          {images.size > 0 ? <div className="settings-inventory data-viewport"><table>
            <thead><tr><th>{t('Recorded image tag')}</th><th>{t('Nodes')}</th></tr></thead>
            <tbody>{Array.from(images).sort(([a], [b]) => a.localeCompare(b)).map(([image, count]) => <tr key={image}><td><bdi className="row-text" title={image}>{image}</bdi></td><td>{format(count)}</td></tr>)}</tbody>
          </table></div> : !inventoryMessage && <p className="settings-footnote" role="status">{t('Image tags appear here when you deploy a node.')}</p>}
        </section>
      </div>
      <div id="settings-app" className="settings-panel" hidden={section !== 'app'}>
        <section className="card sy-card">
          <div className="card-header sy-head">
            <div className="sy-head-main">
              <MIcon name="tune" size={16} />
              <h2 className="card-title">{t('App preferences')}</h2>
            </div>
          </div>
          <div className="sy-set">
            <div className="sy-set-main">
              <div className="sy-row-title">{t('Language')}</div>
              <div className="sy-caption">{t('Applies at once. The command line and logs stay in English.')}</div>
            </div>
            <LanguagePicker wide />
          </div>
          <div className="sy-set">
            <div className="sy-set-main"><div className="sy-row-title">{t('Appearance')}</div>
              <div className="sy-caption">{t('Applies immediately on this computer.')}</div></div>
            <div className="sy-seg" role="group" aria-label={t('Appearance')}>
              {(['dark', 'light'] as const).map(mode => <button type="button" key={mode} aria-pressed={theme === mode}
                className={theme === mode ? 'is-on' : ''} onClick={() => setTheme(mode)}>
                {mode === 'dark' ? t('Dark') : t('Light')}
              </button>)}
            </div>
          </div>
        </section>
        <section className="card sy-card">
          <div className="card-header sy-head"><div className="sy-head-main">
            <MIcon name="power_settings_new" size={16} /><h2 className="card-title">{t('Window and shutdown')}</h2>
          </div></div>
          <ToggleRow
            title={t('Keep running in the tray')}
            line={t('Closing the window hides it, so the app keeps watching your nodes. Quit from the tray menu.')}
            checked={draft.minimizeToTrayOnClose}
            onChange={(v) => update({ minimizeToTrayOnClose: v })}
          />
          <ToggleRow
            title={t('Stop nodes when the app quits')}
            line={t('Off, nodes keep running in Docker and keep earning.')}
            checked={draft.stopNodesOnQuit}
            onChange={(v) => update({ stopNodesOnQuit: v })}
          />
        </section>
        <section className="card sy-card">
          <div className="card-header sy-head"><div className="sy-head-main">
            <MIcon name="code" size={16} /><h2 className="card-title">{t('Developer')}</h2>
          </div></div>
          <ToggleRow
            title={t('Screen inspection')}
            line={t('Lets a test script open and measure every screen through a local port. Read-only, this computer only.')}
            checked={!!draft.screenInspection}
            onChange={(v) => update({ screenInspection: v })}
          />
          <InspectStatus saved={!!settings?.screenInspection} />
        </section>
        <AppPasswordCard />
        <PollSettings draft={draft} nodes={nodes.length} onChange={update} />
      </div>
      <div id="settings-servers" className="settings-panel" hidden={section !== 'servers'}>
        <section className="card sy-card">
          <div className="card-header sy-head"><div className="sy-head-main">
            <MIcon name="dns" size={16} /><h2 className="card-title">{t('Node servers')}</h2>
          </div></div>
          {inventoryNotice}
          {servers.size > 0 && <ServerInventory servers={servers} onOpen={id => navigate({ name: 'node-details', id })} />}
          {unknownHosts > 0 && <p className="settings-footnote">{t('Remote nodes without a recorded host')}: {format(unknownHosts)}</p>}
          {!servers.size && !unknownHosts && !inventoryMessage && <p className="settings-footnote" role="status">{t('Remote deployments appear here with their host and SSH port.')}</p>}
        </section>
        <ChainHostCard key={`host-${walletEpoch}`} />
        <SavedLoginsCard key={`logins-${walletEpoch}`} />
      </div>
    </div>
  );
}

function ServerInventory({ servers, onOpen }: {
  servers: Map<string, Map<number, DeployedNode[]>>;
  onOpen: (id: string) => void;
}) {
  return <div className="settings-inventory settings-server-inventory">
    <table aria-label={t('Node servers')}>
      <colgroup><col span={5} /><col className="server-protocol-col" /><col /></colgroup>
      <thead><tr>
        <th scope="col">{t('Server address')}</th><th scope="col">{t('SSH port')}</th>
        <th scope="col">{t('Node name')}</th><th scope="col" className="server-location-cell node-flag-head">{t('Location')}</th>
        <th scope="col">{t('SSH user')}</th><th scope="col">{t('Protocols')}</th><th scope="col">{t('Node ports')}</th>
      </tr></thead>
      {Array.from(servers).sort(([a], [b]) => a.localeCompare(b, intlLocale(), { numeric: true })).flatMap(([host, ports]) =>
        Array.from(ports).sort(([a], [b]) => a - b).map(([port, members]) => (
          <tbody key={JSON.stringify([host, port])}>
            {members.map((node, index) => {
              const protocols = [...new Set(node.serviceTypes?.length ? node.serviceTypes : [node.serviceType])].filter(Boolean);
              const name = node.moniker || node.name || node.id;
              const location = node.country ? countryName(node.country.toUpperCase()) : node.countryName || '—';
              return <tr key={node.id}>
                {index === 0 && <>
                  <th scope="rowgroup" rowSpan={members.length} className="server-host">
                    <bdi className="row-text" dir="ltr" title={host}>{host}</bdi><small>{t(members.length === 1 ? '{count} node' : '{count} nodes', { count: members.length })}</small>
                  </th>
                  <td rowSpan={members.length} className="server-ssh-port">{port}</td>
                </>}
                <td>{name ? <button type="button" className="server-node-link" onClick={() => onOpen(node.id)}>
                  <bdi className="node-name-label" title={name}>{name}</bdi><MIcon name="chevron_right" size={14} />
                </button> : '—'}</td>
                <td className="server-location-cell"><span className="server-location"><CountryFlag code={node.country} />
                  <span className="row-text" dir="auto" title={location}>{location}</span>
                </span></td>
                <td><bdi>{node.sshUser || '—'}</bdi></td>
                <td><span className="server-protocols">{protocols.length ? protocols.map(id => {
                  const protocol = PROTOCOLS[id];
                  return protocol ? <span key={id} title={protocol.name}>
                    <img src={protocol.logo} alt={protocols.length === 1 ? '' : protocol.name} />
                    {protocols.length === 1 && protocol.name}
                  </span> : <span key={id}>{id}</span>;
                }) : '—'}</span></td>
                <td className="server-range"><bdi>{node.port > 0 ? rangeText([{ first: node.port, last: node.port + (node.portCount ?? 5) - 1 }]) : '—'}</bdi></td>
              </tr>;
            })}
          </tbody>
        )))}
    </table>
  </div>;
}

/** One line under the switch: whether the port is open and which one. */
function InspectStatus({ saved }: { saved: boolean }) {
  const [state, setState] = useState<{ on: boolean; port?: number } | null>(null);
  useEffect(() => {
    // The simulation shows sample data: the port belongs to the app itself, so there is nothing to ask there.
    if (window.api.simulation?.active) return;
    let live = true;
    const read = () => window.api.inspect.state()
      .then(s => { if (live) setState(s); })
      .catch((err: unknown) => { if (live) setState(null); console.warn('screen inspection state unavailable', err); });
    void read();
    const again = setTimeout(() => void read(), 800);
    return () => { live = false; clearTimeout(again); };
  }, [saved]);
  if (!state?.on) return null;
  return <p className="settings-footnote">{t('Screen inspection is on, listening on 127.0.0.1 port {port}.', { port: state.port })}</p>;
}

function ToggleRow({
  title,
  line,
  checked,
  onChange,
}: {
  title: string;
  line: string;
  checked: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <div className="sy-set">
      <div className="sy-set-main">
        <div className="sy-row-title">{t(title)}</div>
        <div className="sy-caption">{t(line)}</div>
      </div>
      <Switch checked={checked} onChange={onChange} label="" title={title} />
    </div>
  );
}

/** "1,234 calls today, 2 refused", and until when the app leaves the endpoint alone. */
function usageLine(u: RpcServerUsage): string {
  const n = (v: number) => v.toLocaleString(intlLocale());
  const line = u.refused > 0
    ? t('{calls} calls today, {refused} refused', { calls: n(u.calls), refused: n(u.refused) })
    : t('{calls} calls today', { calls: n(u.calls) });
  if (!u.resting) return line;
  const time = new Date(u.resting.until).toLocaleTimeString(intlLocale(), { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  return u.resting.kind === 'credits'
    ? t('{line}. Its plan has no calls left; tried again at {time}', { line, time })
    : t('{line}. Paused until {time}', { line, time });
}

interface RpcEndpointsProps {
  urls: string[];
  onChange: (next: string[]) => void;
  chainHealth: ChainHealth[];
  rpcAllValid: boolean;
  trimmedCount: number;
  savedUrls: string[];
  usage: RpcServerUsage[];
  oldRpcNodes: number;
  checking: boolean;
  onCheck: () => void;
}

function RpcEndpoints({
  urls,
  onChange,
  chainHealth,
  rpcAllValid,
  trimmedCount,
  savedUrls,
  usage,
  oldRpcNodes,
  checking,
  onCheck,
}: RpcEndpointsProps) {
  const healthByUrl = new Map(chainHealth.map((h) => [h.rpcUrl.trim(), h]));
  const updateUrl = (idx: number, value: string) => {
    const next = [...urls];
    next[idx] = value;
    onChange(next);
  };
  const removeUrl = (idx: number) => {
    if (urls.length <= 1) return;
    onChange(urls.filter((_, i) => i !== idx));
  };
  const reachable = urls.reduce((n, u) => n + (healthByUrl.get(u.trim())?.reachable ? 1 : 0), 0);

  return (
    <section className="sy-set-block settings-rpc" aria-labelledby="rpc-heading">
      <header className="settings-rpc-head">
        <div className="sy-set-main">
          <h3 className="sy-row-title" id="rpc-heading">{t('RPC endpoints')}</h3>
          <div className="sy-caption">
            {t('The servers this app talks to Solana through. It uses the first one that answers.')}
          </div>
        </div>
        <div className="settings-rpc-actions">
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => onChange([...urls, ''])}>
            <MIcon name="add" size={14} />{t('Add endpoint')}
          </button>
          <button type="button"
            className="btn btn-secondary btn-sm"
            onClick={onCheck}
            disabled={checking}
            title={t('Ask each endpoint whether it answers')}
          >
            <MIcon name="network_check" size={14} />
            {checking ? t('Checking') : t('Check now')}
          </button>
        </div>
      </header>
      <div className="settings-rpc-list">
        <table aria-labelledby="rpc-heading">
          <thead><tr>
            <th scope="col">{t('Server address')}</th>
            <th scope="col">{t('Status')}</th>
            <th scope="col">{t('Latency')}</th>
            <th scope="col">{t('Latest slot')}</th>
            <th scope="col">{t('Usage')}</th>
            <th scope="col"><span className="sr-only">{t('Actions')}</span></th>
          </tr></thead>
          <tbody>
            {urls.map((url, idx) => {
              const trimmed = url.trim();
              const valid = trimmed.length === 0 || rpcValid(trimmed, savedUrls);
              const calls = usage[savedUrls.indexOf(trimmed)];
              const h = healthByUrl.get(trimmed);
              const state = !trimmed
                ? { tone: 'off', text: t('Empty') }
                : !valid
                  ? { tone: 'red', text: t('Not valid') }
                  : !h
                    ? { tone: 'off', text: t('Not checked') }
                    : h.reachable
                      ? { tone: 'green', text: t('Reachable') }
                      : { tone: 'red', text: t('Down') };
              let note = '';
              if (trimmed && valid) {
                if (h && !h.reachable) note = h.error ?? t('No answer');
                else if (!h && chainHealth.length > 0) note = t('Checked after saving');
              }
              return (
                <tr key={idx}>
                  <td className="settings-rpc-address">
                    <input
                      className={`field-input mono-inline${valid ? '' : ' sy-bad'}`}
                      dir="ltr"
                      value={url}
                      onChange={(e) => updateUrl(idx, e.target.value)}
                      placeholder="https://rpc.example.com"
                      aria-label={t('RPC endpoint {idx}', { idx: idx + 1 })}
                      aria-invalid={!valid}
                    />
                    {note && <small className={`sy-caption${h && !h.reachable ? ' sy-err' : ''}`}>{note}</small>}
                  </td>
                  <td className="settings-rpc-state"><span className={`sy-tag sy-tone-${state.tone}`}>{state.text}</span></td>
                  <td data-label={t('Latency')}>{h?.reachable && h.latencyMs !== undefined
                    ? h.latencyMs.toLocaleString(intlLocale(), { style: 'unit', unit: 'millisecond' }) : '—'}</td>
                  <td data-label={t('Latest slot')}>{h?.reachable ? h.blockHeight?.toLocaleString(intlLocale()) ?? '—' : '—'}</td>
                  <td data-label={t('Usage')}>{calls ? usageLine(calls) : '—'}</td>
                  <td className="settings-rpc-remove">
                    <button
                      type="button"
                      className="sy-icon-btn"
                      onClick={() => removeUrl(idx)}
                      disabled={urls.length === 1}
                      title={urls.length === 1 ? t('At least one endpoint is needed') : t('Remove this endpoint')}
                      aria-label={t('Remove endpoint {idx}', { idx: idx + 1 })}
                    >
                      <MIcon name="close" size={16} />
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <footer className="settings-rpc-foot">
        <div className={`sy-caption${rpcAllValid ? '' : ' sy-err'}`} role="status">
          {!rpcAllValid
            ? trimmedCount === 0
              ? t('At least one endpoint is needed.')
              : t('An endpoint must be an https address. Plain http works only for this computer and private networks.')
            : chainHealth.length > 0
              ? t('{reachable} of {urls} reachable', { reachable, urls: urls.length })
              : ''}
        </div>
        {oldRpcNodes > 0 && (
          <div className="sy-caption settings-old-rpc" role="status">
            <MIcon name="info" size={15} />
            <span>
              {oldRpcNodes === 1
                ? t('1 node still uses the endpoints it was started with. Restart it to give it the new ones.')
                : t('{count} nodes still use the endpoints they were started with. Restart them to give them the new ones.', { count: oldRpcNodes })}
            </span>
          </div>
        )}
      </footer>
    </section>
  );
}

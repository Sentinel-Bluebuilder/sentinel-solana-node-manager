import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { CountryFlag } from './CountryFlag';
import { countryName } from '../lib/country-name';
import { MIcon } from './MIcon';
import { TablePager, usePager } from './TablePager';
import { TrustServerKey } from './TrustServerKey';
import type { AdoptHostResultView, DiscoveredNodeView, RecoveryServerView } from '../../../shared/types';
import { type Msg, msg, t } from '../i18n';
import { displayEndpoint, endpointKey, type ReconnectNode, type WalletRecoveryTarget } from '../lib/wallet-recovery';
import './reconnect-servers.css';

/**
 * NM032 "Reconnect servers" (design: claude.ai/artifact/7UDp99AbBmwxeJ4VZyVPq6, screen 2).
 * One login, tried on every selected server in turn. Each server shows its own result; servers
 * with a different login can be retried independently. A single-node action opens directly on its endpoint.
 */

const validHost = (host: string) => /^[A-Za-z0-9.\-:]{1,253}$/.test(host) && !host.includes('..');

type RowState = { kind: 'waiting' } | { kind: 'checking' } | { kind: 'done'; result: AdoptHostResultView; port: number };

const OUTCOME_LABEL: Record<AdoptHostResultView['outcome'], { label: Msg; chip: string }> = {
  reconnected: { label: msg('Reconnected'), chip: 'chip-success' },
  'wrong-login': { label: msg('Wrong login'), chip: 'chip-danger' },
  'not-answering': { label: msg('Not answering'), chip: 'chip-warn' },
  'host-key-changed': { label: msg('Server key changed'), chip: 'chip-danger' },
  'no-node-found': { label: msg('No node found'), chip: 'chip-muted' },
  error: { label: msg('Failed'), chip: 'chip-danger' },
};

function recoveryResultText(result: AdoptHostResultView) {
  if (result.message) return t(result.message);
  const nodes = [...result.adopted, ...result.alreadyListed];
  if (result.outcome === 'reconnected' && nodes.length) {
    return t('Access restored to {nodes}.', { nodes: nodes.length === 1 ? nodes[0] : t('{count} nodes', { count: nodes.length }) });
  }
  if (result.outcome === 'wrong-login') return t('This server requires a different SSH login.');
  if (result.outcome === 'not-answering') return t('Check that the server is online, then try again.');
  if (result.outcome === 'no-node-found') return t('No nodes from your wallet were found on this server.');
  return t(OUTCOME_LABEL[result.outcome].label);
}

function NodeNameGroups({ nodes, detailed = false }: { nodes: readonly ReconnectNode[]; detailed?: boolean }) {
  const groups = new Map<string, ReconnectNode[]>();
  for (const node of nodes) {
    const code = node.country?.trim().toUpperCase() ?? '';
    const country = /^[A-Z]{2}$/.test(code) ? code : '';
    const members = groups.get(country);
    if (members) members.push(node);
    else groups.set(country, [node]);
  }
  return <div className="reconnect-node-list">
    {Array.from(groups, ([country, members]) => {
      const label = country ? countryName(country) : detailed ? t('Country not reported') : '';
      return <div key={country}>
        {label && <div className="reconnect-country">
          <CountryFlag code={country} /><span className="row-text" title={label}>{label}</span>
          {detailed && <small>{members.length === 1 ? t('{count} node', { count: 1 }) : t('{count} nodes', { count: members.length })}</small>}
        </div>}
        <ul className="reconnect-node-names">
          {members.map(node => <li key={node.operatorAddress}>
            <bdi className="node-name-label" dir="auto" tabIndex={detailed ? undefined : 0} title={node.moniker}>{node.moniker}</bdi>
          </li>)}
        </ul>
      </div>;
    })}
  </div>;
}

function RecoveryNodeNames({ nodes, server }: { nodes: readonly ReconnectNode[]; server: string }) {
  const [expanded, setExpanded] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const headingId = useId();
  const preview = nodes.slice(0, nodes[0]?.country === nodes[1]?.country ? 2 : 1);
  const hiddenCount = nodes.length - preview.length;
  useLayoutEffect(() => {
    if (expanded && dialog.current && !dialog.current.open) dialog.current.showModal();
  }, [expanded]);

  const close = () => {
    dialog.current?.close();
    setExpanded(false);
    trigger.current?.focus({ preventScroll: true });
  };

  if (!nodes.length) return null;
  return <div className="reconnect-node-groups">
    <NodeNameGroups nodes={preview} />
    {hiddenCount > 0 && (
      <button ref={trigger} type="button" className="reconnect-node-toggle row-text" aria-haspopup="dialog"
        onClick={() => setExpanded(true)}>
        {t('Show {count} more', { count: hiddenCount })}
      </button>
    )}
    {expanded && <dialog ref={dialog} className="reconnect-node-dialog" aria-labelledby={headingId}
      onCancel={event => { event.preventDefault(); close(); }}
      onKeyDown={event => {
        if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); }
      }}>
      <div className="reconnect-node-dialog-header">
        <div>
          <h3 id={headingId}>{t('Nodes')}</h3>
          <div className="reconnect-node-host">
            <MIcon name="dns" size={14} />
            <bdi className="mono-inline" dir="ltr">{server}</bdi>
          </div>
        </div>
        <button className="btn btn-ghost" type="button" aria-label={t('Close')} onClick={close}><MIcon name="close" size={18} /></button>
      </div>
      <div className="reconnect-node-dialog-body" tabIndex={0}><NodeNameGroups nodes={nodes} detailed /></div>
    </dialog>}
  </div>;
}

function nodeMatches(node: ReconnectNode, query: string) {
  if (node.moniker.toLocaleLowerCase().includes(query)) return true;
  const code = node.country?.trim().toUpperCase() ?? '';
  return /^[A-Z]{2}$/.test(code) && (code.toLowerCase() === query || countryName(code).toLocaleLowerCase().includes(query));
}

export function ReconnectServersModal({
  open,
  servers,
  downEndpoints = [],
  initialHost,
  initialPort = 22,
  recoveryTargets,
  nodesByEndpoint,
  discovered,
  onClose,
  onFinished,
}: {
  open: boolean;
  servers: RecoveryServerView[];
  /** SSH endpoints (lowercase host and port) that do not answer: shown as such and not ticked, a login cannot help. */
  downEndpoints?: string[];
  initialHost?: string;
  initialPort?: number;
  recoveryTargets?: readonly WalletRecoveryTarget[];
  nodesByEndpoint?: ReadonlyMap<string, readonly ReconnectNode[]>;
  discovered?: readonly DiscoveredNodeView[];
  onClose: () => void;
  onFinished: (results: AdoptHostResultView[]) => void;
}) {
  const single = initialHost !== undefined;
  const recovering = recoveryTargets !== undefined;
  const sample = window.api.simulation?.active === true;
  const batch = !recovering && !single;
  const fullPanel = recovering || batch;
  const dialogRef = useRef<HTMLDivElement>(null);
  const [address, setAddress] = useState(initialHost ?? '');
  const [username, setUsername] = useState('root');
  // Empty = each server's own SSH port (from its known host or node record), else 22.
  const [port, setPort] = useState('');
  const [method, setMethod] = useState<'password' | 'key'>('password');
  const [password, setPassword] = useState('');
  const [privateKey, setPrivateKey] = useState('');
  const [keyName, setKeyName] = useState('');
  const [passphrase, setPassphrase] = useState('');
  const [applyAll, setApplyAll] = useState(true);
  const [remember, setRemember] = useState(true);
  const [extraHosts, setExtraHosts] = useState<Array<{ host: string; port: number }>>([]);
  const [newHost, setNewHost] = useState('');
  const [newPort, setNewPort] = useState('');
  const [search, setSearch] = useState('');
  const searchInput = useRef<HTMLInputElement>(null);
  const listElement = useRef<HTMLUListElement>(null);
  const connectionTable = useRef<HTMLDivElement>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [rows, setRows] = useState<Record<string, RowState>>({});
  const [running, setRunning] = useState(false);
  // A long list of servers that do not answer must not hold the window: stop after the one being checked.
  const [stopping, setStopping] = useState(false);
  const stopRef = useRef(false);
  const [touched, setTouched] = useState(false);
  const [notice, setNotice] = useState('');

  // Servers still to do, plus every server already tried in this window: a server that just
  // reconnected stays visible with its result instead of vanishing from the list.
  const list = useMemo(() => {
    const scoped = recoveryTargets ? recoveryTargets.filter(target => target.host).map(target =>
      servers.find(server => endpointKey(server) === endpointKey(target)) ?? {
        host: target.host, port: target.port, discovered: target.nodes.length, listedWaiting: 0, connected: false,
      }) : servers;
    const seen = new Set(scoped.map(endpointKey));
    const extra: RecoveryServerView[] = extraHosts.filter(s => !seen.has(endpointKey(s))).map(s => ({
      ...s, listedWaiting: 0, discovered: 0, connected: false,
    }));
    return [...scoped.filter(s => recovering || !s.connected || rows[endpointKey(s)]), ...extra];
  }, [servers, recoveryTargets, recovering, extraHosts, rows]);

  const recoveryNodesByEndpoint = useMemo(() => new Map(recoveryTargets?.map(target => [endpointKey(target), target.nodes])), [recoveryTargets]);
  const query = search.trim().toLocaleLowerCase();
  const matchingServers = list.flatMap(server => {
    const key = endpointKey(server);
    const names = recoveryNodesByEndpoint.get(key) ?? nodesByEndpoint?.get(key);
    if (!query || `${server.host}:${server.port}`.toLocaleLowerCase().includes(query) ||
        displayEndpoint(server).toLocaleLowerCase().includes(query)) return [{ server, names }];
    const matchingNames = names?.filter(node => nodeMatches(node, query));
    return matchingNames?.length ? [{ server, names: matchingNames }] : [];
  });
  const pager = usePager(matchingServers.length, { pageSize: 12 });
  const goToPage = (page: number) => {
    pager.setPage(page);
    const list = listElement.current;
    if (!list) return;
    list.scrollTop = 0;
    const body = list.closest('.reconnect-panel-body');
    if (body && list.getBoundingClientRect().top < body.getBoundingClientRect().top) body.scrollTop = 0;
  };
  const setSearchQuery = (value: string) => {
    setSearch(value);
    goToPage(0);
  };

  // What to tick by default: the servers that actually have nodes waiting, not every server this
  // app ever logged in to (those stay in the list, unticked).
  const defaultSelection = (): Set<string> => {
    if (single) return new Set();
    const up = list.filter((s) => !s.connected && !downEndpoints.includes(endpointKey(s)));
    const wanted = up.filter((s) => s.listedWaiting + s.discovered > 0);
    return new Set(wanted.map(endpointKey));
  };

  useEffect(() => {
    if (open) {
      setRows({});
      setTouched(false);
      setNotice('');
      setApplyAll(!single);
      setAddress(initialHost ?? '');
      setPort(single ? String(initialPort) : '');
      setExtraHosts([]);
      setNewHost('');
      setNewPort('');
      setSearchQuery('');
      connectionPager.setPage(0);
      return;
    }
    // Closed: drop the secrets, so they are neither kept in memory nor shown again on reopen.
    setPassword('');
    setPrivateKey('');
    setKeyName('');
    setPassphrase('');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, initialHost, initialPort]);

  // The server list can arrive after the window opened (it loads with the page): select once it is
  // there, until the user picks servers themselves.
  const listKey = [...list.map(s => endpointKey(s) + '/' + (s.listedWaiting + s.discovered)), '', ...downEndpoints].join('|');
  useEffect(() => {
    if (!open || touched || running) return;
    setSelected(defaultSelection());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, listKey, touched]);

  useEffect(() => {
    if (!open || !fullPanel) return;
    const trigger = document.activeElement;
    dialogRef.current?.focus();
    return () => { if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus(); };
  }, [open, fullPanel]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented && !running) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, running, onClose]);

  const toggle = (host: string) => {
    setTouched(true);
    setSelected((prev) => {
      if (!applyAll) return new Set([host]);
      const next = new Set(prev);
      if (next.has(host)) next.delete(host);
      else next.add(host);
      return next;
    });
  };
  const isRestored = (s: RecoveryServerView) => {
    const row = rows[endpointKey(s)];
    return s.connected || (row?.kind === 'done' && row.result.outcome === 'reconnected');
  };
  const selectableServers = recovering ? list.filter(s => !isRestored(s)) : list;
  const matchingKeys = matchingServers.filter(({ server }) => !recovering || !isRestored(server)).map(({ server }) => endpointKey(server));
  const selectedMatches = matchingKeys.filter(key => selected.has(key)).length;
  const allSelected = matchingKeys.length > 0 && selectedMatches === matchingKeys.length;
  const counts = Object.values(rows).reduce(
    (acc, r) => {
      if (r.kind === 'done') acc[r.result.outcome === 'reconnected' ? 'ok' : 'bad'] += 1;
      else acc.waiting += 1; // the one being checked is not finished either
      return acc;
    },
    { ok: 0, bad: 0, waiting: 0 },
  );
  const portNum = Number(port);
  const portValid = port === '' || (Number.isInteger(portNum) && portNum >= 1 && portNum <= 65535);
  const loginReady = portValid && (sample || (!!username.trim() && (method === 'password' ? password.length > 0 : privateKey.trim().length > 0)));
  const targets = single
    ? (validHost(address.trim()) ? [{ host: address.trim(), port: portNum || 22 }] : [])
    : selectableServers.filter(s => selected.has(endpointKey(s)));
  const connectionPager = usePager(sample ? targets.length : 0, { pageSize: 12 });
  if (!open) return null;

  const selectedCount = targets.length === 1
    ? t('{targets} server selected', { targets: targets.length })
    : t('{targets} servers selected', { targets: targets.length });
  const effectivePort = (s: { port: number }) => port ? portNum : s.port;
  const pendingRemoval = targets.some(target => servers.some(server => server.pendingRemoval &&
    server.host.toLowerCase() === target.host.toLowerCase() && server.port === effectivePort(target)));
  const duplicateEndpoint = new Set(targets.map(s => endpointKey({ host: s.host, port: effectivePort(s) }))).size < targets.length;
  const knownTarget = single && targets[0] ? servers.find(s => endpointKey(s) === endpointKey(targets[0])) : undefined;
  const expectedNodes = knownTarget ? knownTarget.discovered + knownTarget.listedWaiting : 0;
  const singleRow = single && targets[0] ? rows[endpointKey(targets[0])] : undefined;
  const singleResult = singleRow?.kind === 'done' ? singleRow.result : undefined;
  const panelTitle = recovering ? t('Restore access to your nodes') : single ? t('Connect server') : t('Reconnect servers');
  const recoveryNodes = recovering && single ? recoveryTargets[0]?.nodes ?? [] : [];
  const pendingOperators = new Set(discovered?.map(node => node.operatorAddress));
  const withoutAddress = recoveryTargets?.find(target => !target.host)?.nodes.filter(node => pendingOperators.has(node.operatorAddress)) ?? [];
  const matchingWithoutAddress = query ? withoutAddress.filter(node => nodeMatches(node, query)) : withoutAddress;
  const tried = Object.values(rows).filter((r) => r.kind === 'done').length;
  // After a run, everything still ticked reconnected (or the user unticked what is left): the main
  // button becomes Done, including after the last failed bulk target is unticked.
  const allDone = !running && tried > 0 && (!single || targets.length > 0) && targets.every((s) => {
    const r = rows[endpointKey(s)];
    return r?.kind === 'done' && r.port === effectivePort(s) && r.result.outcome === 'reconnected';
  });
  const hint = duplicateEndpoint ? t('Choose a separate port for each server.') : single && !targets.length ? t('Enter a server address.') : !sample && !username.trim()
    ? t('Enter the server username.')
    : !portValid
      ? t('Port must be a number from 1 to 65535.')
      : !sample && method === 'password' && !password
        ? t('Enter the server password.')
        : !sample && method === 'key' && !privateKey.trim()
          ? t('Choose your SSH key file.')
          : targets.length === 0
            ? t('Select at least one server.')
            : '';

  const run = async () => {
    if (!loginReady || targets.length === 0 || running || duplicateEndpoint || allDone) return;
    setTouched(true);
    setNotice('');
    setRunning(true);
    setStopping(false);
    stopRef.current = false;
    setRows((prev) => {
      const next = { ...prev };
      for (const s of targets) next[endpointKey(s)] = { kind: 'waiting' };
      return next;
    });
    const failed: string[] = [];
    const results: AdoptHostResultView[] = [];
    for (const s of targets) {
      if (stopRef.current) {
        // Not tried: back to how it was, still ticked for the next try.
        failed.push(endpointKey(s));
        setRows((prev) => {
          const { [endpointKey(s)]: _untried, ...rest } = prev;
          return rest;
        });
        continue;
      }
      setRows((prev) => ({ ...prev, [endpointKey(s)]: { kind: 'checking' } }));
      const creds = {
        host: s.host,
        port: effectivePort(s),
        username: username.trim(),
        ...(method === 'password' ? { password } : { privateKey, ...(passphrase ? { passphrase } : {}) }),
      };
      let result: AdoptHostResultView;
      try {
        result = sample ? await window.api.simulation.connectServer(s.host, creds.port) : await window.api.nodes.adoptHost(creds, { remember });
      } catch (err) {
        result = { host: s.host, outcome: 'error', message: (err as Error).message, adopted: [], alreadyListed: [], skipped: [] };
      }
      if (result.outcome !== 'reconnected') failed.push(endpointKey(s));
      results.push(result);
      setRows((prev) => ({ ...prev, [endpointKey(s)]: { kind: 'done', result, port: creds.port } }));
    }
    // What is left to do is what failed: "Try again" then retries only those (a server that already
    // reconnected is not logged in to again); with none failed the button becomes Done.
    if (failed.length) setSelected(new Set(failed));
    setRunning(false);
    setStopping(false);
    onFinished(results);
  };

  const selectFailed = () => {
    setTouched(true);
    setApplyAll(true);
    setSelected(new Set(Object.entries(rows).filter(([, r]) => r.kind === 'done' && r.result.outcome !== 'reconnected').map(([h]) => h)));
  };

  const addHost = () => {
    const h = newHost.trim();
    if (!validHost(h)) {
      setNotice(t('Enter an IP address or a host name.'));
      return;
    }
    setNotice('');
    setTouched(true);
    const enteredPort = Number(newPort || 22);
    if (!Number.isInteger(enteredPort) || enteredPort < 1 || enteredPort > 65535) {
      setNotice(t('Port must be a number from 1 to 65535.'));
      return;
    }
    const entry = { host: h, port: enteredPort };
    const existing = list.find(s => recovering ? endpointKey(s) === endpointKey(entry) : s.host.toLowerCase() === h.toLowerCase());
    if (!existing) setExtraHosts(prev => [...prev, entry]);
    setSelected(prev => new Set([...(applyAll ? prev : []), endpointKey(existing ?? entry)]));
    setNewHost('');
    setNewPort('');
    if (query || matchingServers.length >= pager.pageSize) setSearchQuery(displayEndpoint(existing ?? entry));
  };

  const readKeyFile = async (file: File | undefined) => {
    if (!file) return;
    if (file.size > 32 * 1024) {
      setNotice(t('{name} is too large for an SSH key ({Math} KB). Choose the private key file.', { name: file.name, Math: Math.round(file.size / 1024) }));
      return;
    }
    try {
      const text = await file.text();
      // OpenSSH / PEM keys say PRIVATE KEY; PuTTY keys (.ppk) start with PuTTY-User-Key-File.
      if (!/PRIVATE KEY|PuTTY-User-Key-File/.test(text)) {
        setNotice(t('{name} is not a private key. Choose the file without .pub.', { name: file.name }));
        return;
      }
      setNotice('');
      setPrivateKey(text);
      setKeyName(file.name);
    } catch (err) {
      setNotice(t('Could not read {name}: {message}', { name: file.name, message: t((err as Error).message) }));
    }
  };

  const portField = <label className="flex flex-col gap-1" style={{ width: 80 }}>
    <span className="field-label">{t('Port')}</span>
    <input className="input" value={port} placeholder="22" disabled={running}
      title={t('Leave empty to use each server\'s own port, or 22.')}
      onChange={(e) => setPort(e.target.value.replace(/\D/g, '').slice(0, 5))} inputMode="numeric" />
  </label>;

  const singleFeedback = singleResult && <div role="status" className="text-[13px]" style={{ color: singleResult.outcome === 'reconnected' ? 'var(--text)' : 'var(--warn)' }}>
    {recoveryResultText(singleResult)}
    {singleResult.saveError && t(', login not saved: {saveError}', { saveError: singleResult.saveError })}
    {singleResult.outcome === 'host-key-changed' && <TrustServerKey host={address.trim()} port={portNum || 22} disabled={running} onTrusted={() => setRows({})} />}
  </div>;

  const loginForm = (
    <form
      id="reconnect-servers-form"
      className={fullPanel ? 'reconnect-login flex flex-col gap-3' : 'flex flex-col gap-3 px-6 py-5'}
      style={single && !recovering ? { flex: '1 1 300px' } : undefined}
      onSubmit={(e) => {
        e.preventDefault();
        void run();
      }}
    >
      {fullPanel && <h3 className="reconnect-section-title"><MIcon name="key" size={17} />{t('SSH connection')}</h3>}
      {single && <label className="flex flex-col gap-1">
        <span className="field-label">{t('Server address')}</span>
        <input className="input" dir="ltr" value={address} onChange={e => setAddress(e.target.value)} disabled={running} autoComplete="off" />
      </label>}
      {!recovering && expectedNodes > 1 && <small style={{ color: 'var(--text-muted)' }}>{t('{discovered} nodes expected', { discovered: expectedNodes })}</small>}
      {sample && single && portField}
      {sample && fullPanel && <>
        {targets.length > 0 && (
          <div className="reconnect-connection-scroll" role="region" aria-label={t('SSH connection')} tabIndex={0} ref={connectionTable}>
            <table className="reconnect-connection-table" aria-label={t('SSH connection')}>
              <thead><tr>
                <th scope="col">{t('Server address')}</th>
                <th scope="col">{t('SSH port')}</th>
                <th scope="col">{t('Nodes')}</th>
              </tr></thead>
              <tbody>{targets.slice(connectionPager.rowStart, connectionPager.rowEnd).map(target => {
                const key = endpointKey(target);
                const server = list.find(item => endpointKey(item) === key);
                const nodeCount = recoveryNodesByEndpoint.get(key)?.length ?? (server ? server.discovered + server.listedWaiting : 0);
                return <tr key={endpointKey(target)}>
                  <th scope="row"><bdi dir="ltr">{target.host}</bdi></th>
                  <td>{portValid ? effectivePort(target) : '—'}</td>
                  <td>{nodeCount}</td>
                </tr>;
              })}</tbody>
            </table>
          </div>
        )}
        {connectionPager.pageCount > 1 && <nav aria-label={t('SSH connection')}>
          <TablePager compact pager={{
            ...connectionPager,
            setPage: page => {
              connectionPager.setPage(page);
              if (connectionTable.current) connectionTable.current.scrollTop = 0;
            },
          }} />
        </nav>}
        {batch && <div className="reconnect-port-option">
          {portField}
          <p className="reconnect-result">{t('Leave empty to use each server\'s own port, or 22.')}</p>
        </div>}
        <p className="reconnect-sample-note">
          <MIcon name="info" size={16} />
          {t('Simulation uses sample servers and does not need SSH credentials.')}
        </p>
      </>}
      {!sample && <fieldset disabled={running} className="flex flex-col gap-3 m-0 p-0 border-0 min-w-0">
      <div className="flex gap-2">
        <label className="flex flex-col gap-1 flex-1 min-w-0">
          <span className="field-label">{t('Username')}</span>
          <input className="input" value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="username" />
        </label>
        {(!recovering || single) && portField}
      </div>
      <div className="flex flex-col gap-1">
        <span className="field-label">{t('Sign in with')}</span>
        <div className="flex gap-1 p-1" style={{ background: 'var(--bg-input)', border: '1px solid var(--border)', borderRadius: 'var(--radius-sm)' }}>
          {(['password', 'key'] as const).map((m) => (
            <button
              key={m}
              type="button"
              className={method === m ? 'btn btn-primary flex-1' : 'btn btn-ghost flex-1'}
              aria-pressed={method === m}
              onClick={() => setMethod(m)}
            >
              {m === 'password' ? t('Password') : t('SSH key file')}
            </button>
          ))}
        </div>
      </div>
      {method === 'password' ? (
        <label className="flex flex-col gap-1">
          <span className="field-label">{t('Password')}</span>
          <input className="input" type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" />
        </label>
      ) : (
        <>
          <label className="flex flex-col gap-1">
            <span className="field-label">{t('Key file')}</span>
            <input className="input" type="file" onChange={(e) => void readKeyFile(e.target.files?.[0])} />
            {keyName ? <span className="text-[11px]" style={{ color: 'var(--text-dim)' }}>{t('{keyName} loaded', { keyName })}</span> : null}
          </label>
          <label className="flex flex-col gap-1">
            <span className="field-label">{t('Key passphrase (if any)')}</span>
            <input className="input" type="password" value={passphrase} onChange={(e) => setPassphrase(e.target.value)} />
          </label>
        </>
      )}
      {!single && <label className="flex items-start gap-2 text-[13px]" style={{ color: 'var(--text)', lineHeight: 1.4 }}>
        <input type="checkbox" checked={applyAll} disabled={running} onChange={(e) => {
          setTouched(true);
          setApplyAll(e.target.checked);
          if (!e.target.checked) setSelected(prev => new Set([...prev].slice(0, 1)));
        }} className="mt-0.5" />
        <span>
          {t('Use this login for every selected server')}
        </span>
      </label>}
      <label className="flex items-start gap-2 text-[13px]" style={{ color: 'var(--text)', lineHeight: 1.4 }}>
        <input type="checkbox" checked={remember} aria-label={t('Remember login on this computer')} onChange={(e) => setRemember(e.target.checked)} className="mt-0.5" />
        <span>
          {t('Remember login on this computer')}
        </span>
      </label>
      </fieldset>}
      {pendingRemoval && !allDone && <div role="note" className="text-[13px]" style={{ color: 'var(--warn)' }}>{t('Connecting will resume pending removal on this server.')}</div>}
      {!recovering && singleFeedback}
    </form>
  );

  const serverList = !single && (
    <section className="reconnect-servers">
      <h3 className="reconnect-section-title"><MIcon name="dns" size={17} />{t('Servers and nodes')}</h3>
      {(list.length > 0 || withoutAddress.length > 0 || search) && (
        <div className="reconnect-search">
          <MIcon name="search" size={16} />
          <input ref={searchInput} type="search" value={search} onChange={(event) => setSearchQuery(event.target.value)}
            aria-label={t('Search servers, nodes or countries')} placeholder={t('Search servers, nodes or countries')}
            onKeyDown={(event) => {
              if (event.key === 'Escape' && search) { event.preventDefault(); setSearchQuery(''); }
            }} />
          {search && <button type="button" className="btn btn-ghost btn-sm" aria-label={t('Clear search')} onClick={() => {
            setSearchQuery('');
            searchInput.current?.focus();
          }}><MIcon name="close" size={15} /></button>}
        </div>
      )}
      {selectableServers.length > 0 && <div className="reconnect-selection">
        <label className="flex items-center gap-2 font-medium text-[13px]" style={{ color: 'var(--text)' }}>
          <input
            type="checkbox"
            checked={allSelected}
            ref={(input) => { if (input) input.indeterminate = selectedMatches > 0 && !allSelected; }}
            disabled={!applyAll || running || matchingKeys.length === 0}
            onChange={(e) => {
              setTouched(true);
              const checked = e.target.checked;
              setSelected(prev => {
                const next = new Set(prev);
                for (const key of matchingKeys) {
                  if (checked) next.add(key);
                  else next.delete(key);
                }
                return next;
              });
            }}
          />
          {query ? t('Select matching servers') : selectedCount}
        </label>
        {query && <span className="reconnect-result">{selectedCount}</span>}
        {!recovering && <span className="text-[12px]" style={{ color: 'var(--text-dim)' }}>
          {(tried > 0 || running) && t('{ok} reconnected, {bad} need attention, {waiting} waiting', { ok: counts.ok, bad: counts.bad, waiting: counts.waiting })}
        </span>}
      </div>}
      <ul className="reconnect-targets" ref={listElement}>
        {matchingServers.length === 0 && matchingWithoutAddress.length === 0 ? (
          <li className="reconnect-list-empty">
            {query ? t('No matching servers or nodes.') : t('No servers yet. Add an address below.')}
          </li>
        ) : null}
        {matchingServers.slice(pager.rowStart, pager.rowEnd).map(({ server: s, names }) => {
          const r = rows[endpointKey(s)];
          const done = r?.kind === 'done' ? r.result : null;
          const example = sample ? s.simulationExample : undefined;
          const expected = s.discovered + s.listedWaiting;
          const key = endpointKey(s);
          const shownPort = r?.kind === 'done' ? r.port : portValid && selected.has(key) ? effectivePort(s) : s.port;
          const endpoint = displayEndpoint({ host: s.host, port: shownPort });
          const chip = done ? OUTCOME_LABEL[done.outcome] : r?.kind === 'checking' ? { label: t('Checking'), chip: 'chip-accent' } : r?.kind === 'waiting' ? { label: t('Waiting'), chip: 'chip-muted' } : recovering && s.connected ? OUTCOME_LABEL.reconnected : downEndpoints.includes(endpointKey(s)) ? { label: t('Server off'), chip: 'chip-muted' } : null;
          const badge = chip && <span className={`chip ${chip.chip}`}>{t(chip.label)}</span>;
          const trust = r?.kind === 'done' && r.result.outcome === 'host-key-changed' && (
            <TrustServerKey host={s.host} port={r.port} disabled={running}
              onTrusted={() => setRows(({ [endpointKey(s)]: _tried, ...rest }) => rest)} />
          );
          const restored = recovering && isRestored(s);
          const checked = !restored && selected.has(key);
          return (
            <li key={key} className="reconnect-target" data-selected={checked}>
              <label className="reconnect-target-choice">
                <input type="checkbox" checked={checked} onChange={() => toggle(key)}
                  aria-label={t('Select {host}', { host: displayEndpoint(s) })} disabled={running || restored} />
                <bdi className="reconnect-endpoint row-text mono-inline" dir="ltr" tabIndex={0} title={endpoint}>{endpoint}</bdi>
              </label>
              {names?.length ? <RecoveryNodeNames key={query} nodes={names} server={endpoint} /> : null}
              {badge}
              <div className="reconnect-target-detail">
                {done && <div className="reconnect-result">
                  {recoveryResultText(done)}
                  {done.saveError && t(', login not saved: {saveError}', { saveError: done.saveError })}
                </div>}
                {!done && !names?.length && <div className="reconnect-result">
                  {expected > 0
                    ? expected === 1 ? t('{discovered} node expected', { discovered: expected }) : t('{discovered} nodes expected', { discovered: expected })
                    : example ? t(example) : t('Server used before')}
                </div>}
                {!done && example && (expected > 0 || Boolean(names?.length)) && <div className="reconnect-result">{t(example)}</div>}
                {trust}
              </div>
            </li>
          );
        })}
        {matchingWithoutAddress.length > 0 && <li className="reconnect-target reconnect-target-static">
          <div className="reconnect-target-choice"><MIcon name="help" size={16} />{t('Server address needed')}</div>
          <div className="reconnect-target-detail"><RecoveryNodeNames key={query} nodes={matchingWithoutAddress} server={t('Server address needed')} /></div>
        </li>}
      </ul>
      {pager.pageCount > 1 && <nav aria-label={t('Servers and nodes')}>
        <TablePager pager={{ ...pager, setPage: goToPage }} compact />
      </nav>}
      <div className="reconnect-add">
        <label className="field-label reconnect-add-label" htmlFor="reconnect-add-address">{t('Add a server')}</label>
        {recovering && <label className="field-label reconnect-add-port-label" htmlFor="reconnect-add-port">{t('Port')}</label>}
        <input
          id="reconnect-add-address"
          className="input"
          dir="ltr"
          placeholder="203.0.113.7"
          value={newHost}
          onChange={(e) => setNewHost(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && (e.preventDefault(), addHost())}
          disabled={running}
        />
        {recovering && <input id="reconnect-add-port" className="input reconnect-add-port" value={newPort} placeholder="22" inputMode="numeric"
          onChange={e => setNewPort(e.target.value.replace(/\D/g, '').slice(0, 5))}
          onKeyDown={e => e.key === 'Enter' && (e.preventDefault(), addHost())} disabled={running} />}
        <button type="button" className="btn btn-secondary" onClick={addHost} disabled={running || !newHost.trim()}>
          <MIcon name="add" size={14} />
          {t('Add')}
        </button>
        {!recovering && counts.bad > 0 && !running ? (
          <button type="button" className="btn btn-secondary reconnect-select-failed" onClick={selectFailed}>
            <MIcon name="replay" size={14} />
            {t('Select the ones that failed')}
          </button>
        ) : null}
      </div>
    </section>
  );

  // A portal keeps the overlay fixed to the window when the page wrapper animates.
  return createPortal(
    <div
      className="fixed inset-0 z-40 grid place-items-center no-drag"
      style={{ background: 'rgba(0,0,0,0.6)', backdropFilter: 'blur(4px)' }}
      onClick={(e) => e.target === e.currentTarget && !running && onClose()}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal={fullPanel || undefined}
        aria-label={panelTitle}
        tabIndex={fullPanel ? -1 : undefined}
        className={fullPanel ? `reconnect-panel${recovering && !single ? ' reconnect-panel-recovery-list' : ''}` : 'flex flex-col w-[420px] max-w-[94vw] max-h-[90vh]'}
        style={{ background: 'var(--bg-card-solid)', border: '1px solid var(--border-hover)', borderRadius: 'var(--radius-lg)', boxShadow: 'var(--shadow-elev)' }}
      >
        <header className={fullPanel ? 'reconnect-panel-header' : 'flex items-start justify-between gap-4 px-6 pt-5 pb-4'} style={{ borderBottom: '1px solid var(--border)' }}>
          {fullPanel && !recovering && <span className="reconnect-panel-icon"><MIcon name="link" size={21} /></span>}
          <div>
            <h2 className="m-0 text-lg font-medium" style={{ color: 'var(--text)' }}>{panelTitle}</h2>
            {recovering && <p>{t('Connect to your servers to manage the nodes found in your wallet history.')}</p>}
          </div>
          <button className="btn btn-ghost" aria-label={t('Close')} onClick={onClose} disabled={running}>
            <MIcon name="close" size={18} />
          </button>
        </header>
        <div className={fullPanel ? 'reconnect-panel-body' : 'flex flex-1 min-h-0 flex-wrap overflow-y-auto'}>
          {!recovering && single && loginForm}
          {serverList}
          {recovering && single && <section className="reconnect-servers">
            <h3 className="reconnect-section-title"><MIcon name="dns" size={17} />{t('Servers and nodes')}</h3>
            <div className="reconnect-target reconnect-target-static">
              <div className="reconnect-target-choice">
                {address.trim()
                  ? <bdi className="reconnect-endpoint mono-inline" dir="ltr">{displayEndpoint({ host: address.trim(), port: portNum || 22 })}</bdi>
                  : t('Server address needed')}
              </div>
              {singleResult && <span className={`chip ${OUTCOME_LABEL[singleResult.outcome].chip}`}>{t(OUTCOME_LABEL[singleResult.outcome].label)}</span>}
              <div className="reconnect-target-detail">
                <RecoveryNodeNames nodes={recoveryNodes} server={address.trim() || t('Server address needed')} />
                {singleFeedback}
              </div>
            </div>
          </section>}
          {fullPanel && loginForm}
        </div>

        <footer className={fullPanel ? 'reconnect-panel-footer' : 'flex items-center justify-between gap-3 px-6 py-3 flex-wrap'} style={{ borderTop: '1px solid var(--border)' }}>
          <span
            className="text-[12px]"
            role={notice ? 'alert' : fullPanel ? 'status' : undefined}
            style={{ color: notice ? 'var(--warn)' : 'var(--text-dim)', flex: recovering ? '1 1 185px' : single ? '1 1 0' : '1 1 220px', minWidth: 0 }}
          >
            {notice ||
              (single && !recovering ? (address && !validHost(address.trim()) || !portValid ? hint : '') : running
                ? (recovering ? t('{ok} reconnected, {bad} need attention, {waiting} waiting', counts)
                  : targets.length === 1 ? t('Checking {targets} server, one at a time', { targets: targets.length }) : t('Checking {targets} servers, one at a time', { targets: targets.length }))
                : tried > 0 && (!single || singleResult)
                  ? (counts.bad ? t('{ok} reconnected, {bad} need attention.', { ok: counts.ok, bad: counts.bad }) : t('{ok} reconnected.', { ok: counts.ok }))
                  : hint)}
          </span>
          <div className={fullPanel ? 'reconnect-footer-actions' : 'flex items-center gap-2'}>
            {running ? (
              !single && <button type="button" className="btn btn-ghost" disabled={stopping}
                onClick={() => {
                  stopRef.current = true;
                  setStopping(true);
                }}>
                {stopping ? t('Stopping') : t('Stop')}
              </button>
            ) : (
              !allDone && <button type="button" className="btn btn-ghost" onClick={onClose}>
                {tried > 0 ? t('Close') : t('Cancel')}
              </button>
            )}
            {allDone ? (
              <button type="button" className="btn btn-primary" onClick={onClose} style={fullPanel ? undefined : { height: 40, fontSize: 14, padding: '0 18px' }}>
                <MIcon name="check" size={16} />
                {t('Done')}
              </button>
            ) : (
              <button
                type="submit"
                form="reconnect-servers-form"
                className="btn btn-primary"
                disabled={!loginReady || targets.length === 0 || running || duplicateEndpoint}
                title={!loginReady || targets.length === 0 ? hint : undefined}
                style={fullPanel ? undefined : { height: 40, fontSize: 14, padding: '0 18px' }}
              >
                <MIcon name={running ? 'hourglass_top' : 'link'} size={16} />
                {running ? t('Reconnecting') : single ? t(recovering && singleResult ? 'Try again' : 'Connect') : (tried > 0 ? (targets.length === 1 ? t('Try again {targets} server', { targets: targets.length }) : t('Try again {targets} servers', { targets: targets.length })) : (targets.length === 1 ? t('Reconnect {targets} server', { targets: targets.length }) : t('Reconnect {targets} servers', { targets: targets.length })))}
              </button>
            )}
          </div>
        </footer>
      </div>
    </div>,
    document.body,
  );
}

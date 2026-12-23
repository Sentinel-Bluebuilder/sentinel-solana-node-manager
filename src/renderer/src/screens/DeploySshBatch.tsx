import { pricesError } from '../lib/price';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { NodeKeyChoice, nodeKeyField, type NodeKeyKind } from '../components/NodeKeyChoice';
import { PageHeader } from '../components/PageHeader';
import { MIcon } from '../components/MIcon';
import { ModalLayer } from '../components/ModalLayer';
import { TrustServerKey, serverKeyChanged } from '../components/TrustServerKey';
import { useApp } from '../store/app';
import { ProtocolTiles } from './DeployLocal';
import { ALL_PROTOCOLS, DeploymentProtocolPicker, deployProtocols, nodePortCount, useCompactDeployLayout, useMultiProtocol, PROTOCOL_OPTIONS } from '../components/DeploymentForm';
import { batchFunding, DEFAULT_PARALLEL, MAX_BATCH_ROWS, maxFirstPort, nextPortForHost, overlappingRowIds, parseBatchCsv, PARALLEL_CHOICES, PUBLIC_RPC_BATCH_LIMIT, respacePorts, runHostPool, serverBlocks, TEST_PARALLEL, usesOnlyPublicRpc } from '../lib/batch-pool';
import { TablePager, usePager } from '../components/TablePager';
import { InfoTip } from '../components/InfoTip';
import './nodes.css';
import { followBatchJob, newRow, useBatch, type Row, type RowStatus } from '../store/batch';
import type {
  SSHCredentials,
  SSHTestResult,
  VpnServiceType,
} from '../../../shared/types';
import { rich, t } from '../i18n';

function applyUrlPattern(pattern: string, host: string, nodePort: number): string {
  return pattern.replace(/\{host\}/g, host).replace(/\{port\}/g, String(nodePort));
}

// Accept "host", "host:port", or schemed http(s)://host[:port]. Strip
// scheme + trailing slashes. Reject anything containing a path, query,
// fragment, whitespace, or non-host characters — those would later be
// passed to dvpnd init --api-addrs and written into the node config.
const REMOTE_URL_HOST_RE = /^[a-zA-Z0-9.\-]{1,253}(?::[0-9]{1,5})?$/;
function effectiveRemoteUrl(row: Row, pattern: string): string {
  const raw = (row.remoteUrlOverride.trim() || applyUrlPattern(pattern.trim(), row.host, row.nodePort))
    .replace(/^https?:\/\//i, '')
    .replace(/\/+$/, '');
  if (!raw) return '';
  if (!REMOTE_URL_HOST_RE.test(raw)) return '';
  return raw;
}

function statusTone(s: RowStatus): { color: string; label: string } {
  switch (s) {
    case 'idle': return { color: 'var(--text-muted)', label: t('Idle') };
    case 'testing': return { color: 'var(--text)', label: t('Testing') };
    case 'test-ok': return { color: 'var(--green)', label: t('SSH OK') };
    case 'test-fail': return { color: 'var(--red)', label: t('Test failed') };
    case 'queued': return { color: 'var(--text-muted)', label: t('Queued') };
    case 'deploying': return { color: 'var(--accent)', label: t('Deploying') };
    case 'done': return { color: 'var(--green)', label: t('Done') };
    case 'error': return { color: 'var(--red)', label: t('Error') };
  }
}

function BatchSharedSettings({ compact, onClose, children }: { compact: boolean; onClose: () => void; children: ReactNode }) {
  const panel = (
    <section id="batch-shared-settings" className={compact ? 'card batch-shared-dialog' : 'card overflow-hidden'}>
      {compact && (
        <header className="card-header">
          <h2 className="card-title">{t('Shared settings')}</h2>
          <button type="button" className="btn btn-ghost btn-sm" onClick={onClose} aria-label={t('Close')}>
            <MIcon name="close" size={16} />
          </button>
        </header>
      )}
      {children}
    </section>
  );
  return compact ? <ModalLayer label={t('Shared settings')} onClose={onClose}>{panel}</ModalLayer> : panel;
}

export function DeploySshBatch() {
  const compact = useCompactDeployLayout();
  const compactProtocols = useCompactDeployLayout(760);
  const { navigate, pushToast, wallet, settings, nodes } = useApp();

  // Shared deploy params.
  const [service, setService] = useState<VpnServiceType>('wireguard');
  const [nodeKey, setNodeKey] = useState<NodeKeyKind>('separate');
  // Every protocol on by default, WireGuard the main one (owner 12-21); the main-protocol list shows at once.
  const [services, setServices] = useState<VpnServiceType[]>(ALL_PROTOCOLS);
  const multiProtocol = useMultiProtocol();
  const [gigabytePrice, setGigabytePrice] = useState('0.002');
  const [hourlyPrice, setHourlyPrice] = useState('0.001');
  const [remoteUrlPattern, setRemoteUrlPattern] = useState('{host}:{port}');
  // Ticked by default, as on the single-server screen: without it every server loses its login at each app restart.
  const [rememberLogin, setRememberLogin] = useState(true);

  // A batch is two servers or more, so the list opens with two rows.
  const { rows, setRows, updateRow, running, stopping } = useBatch();
  const pager = usePager(rows.length, 'batch.pageSize');
  const [paste, setPaste] = useState('');
  const [pasteOpen, setPasteOpen] = useState(false);
  const [paramsExpanded, setParamsExpanded] = useState<boolean>();
  const paramsOpen = paramsExpanded ?? !compact;
  const paramsToggle = useRef<HTMLButtonElement>(null);
  const closeParams = () => {
    setParamsExpanded(false);
    paramsToggle.current?.focus();
  };
  const [cliOpen, setCliOpen] = useState(false);
  // How many servers deploy at once. One server still takes one deploy at a time (main refuses a second).
  const [parallel, setParallel] = useState<number>(DEFAULT_PARALLEL);
  const [credsRowId, setCredsRowId] = useState<string | null>(null);

  // The list lives in store/batch.ts and outlasts the page: leaving keeps a running batch going and keeps a list
  // not yet deployed (rows, keys, test verdicts) for when the user comes back. A wallet change clears it (store/app.ts).

  const credsForRow = (row: Row): SSHCredentials => {
    const host = row.host.trim();
    const username = row.username.trim();
    const port = row.port;
    if (row.authOverride === 'password') {
      return {
        host,
        port,
        username,
        password: row.passwordOverride ?? '',
      };
    }
    return {
      host,
      port,
      username,
      privateKey: row.privateKeyOverride ?? '',
      passphrase: row.passphraseOverride || undefined,
    };
  };

  const rowCredsValid = (row: Row): boolean => {
    if (row.authOverride === 'password') return (row.passwordOverride ?? '').length > 0;
    return (row.privateKeyOverride ?? '').trim().length > 0;
  };

  // Nodes on the same server need separate port blocks; a new server starts again at 41000. The block grows with the
  // protocols (5 ports for one, 11 for all six), so the highest first port and the overlap check follow it.
  const blockSize = nodePortCount(multiProtocol ? services : [service]);
  // Nodes already on these servers hold their ports too, each with its own block (phase 4b-D, D1). A node this batch
  // deployed is its own row, not a neighbour: matched by server and first port.
  const ownRows = new Set(rows.filter((r) => r.status === 'queued' || r.status === 'deploying' || r.status === 'done').map((r) => `${r.host.trim().toLowerCase()}:${r.nodePort}`));
  const existing = serverBlocks(nodes).filter((b) => !ownRows.has(`${b.host}:${b.port}`));
  const existingKey = existing.map((b) => `${b.host}:${b.port}:${b.size}`).join('|');
  const onServer = (host: string) => existing.filter((b) => b.host === host.trim().toLowerCase());
  const overlapping = overlappingRowIds(rows, blockSize, existing);
  const portOk = (r: Row) => Number.isInteger(r.nodePort) && r.nodePort >= 1024 && r.nodePort <= maxFirstPort(blockSize) && !overlapping.has(r.id);
  const validRows = rows.filter((r) => r.host.trim() && r.username.trim() && r.moniker.trim().length >= 3 && portOk(r));
  const credentialsValid = validRows.length > 0 && validRows.every(rowCredsValid);
  const priceError = pricesError([gigabytePrice, hourlyPrice]);
  const pricesValid = !priceError;
  const canRun = !running && credentialsValid && validRows.some((r) => r.status !== 'done') && pricesValid;
  // Rows already deployed stay in the list but are never tested or deployed again.
  const toDeploy = validRows.filter((r) => r.status !== 'done' && !r.portsClosed);
  const closedRows = validRows.filter((r) => r.portsClosed && r.status === 'test-fail').length;
  const allTestedOk = validRows.length > 0 && toDeploy.length > 0 && validRows.every((r) => r.status === 'test-ok' || r.status === 'done' || r.portsClosed);

  const portsOnHost = (list: readonly Row[], host: string) =>
    list.filter((r) => r.host.trim().toLowerCase() === host.trim().toLowerCase()).map((r) => r.nodePort);
  // A new row copies the last row's server (several nodes per server is the usual case), so it
  // takes that server's next free block; the host can then be changed.
  const addRow = () => {
    const host = rows[rows.length - 1]?.host ?? '';
    const next = newRow({ host, nodePort: nextPortForHost(host.trim() ? portsOnHost(rows, host) : [], blockSize, host.trim() ? onServer(host) : []) });
    setRows((prev) => [...prev, next]);
    pager.setPage(Math.floor(rows.length / pager.pageSize)); // show the page the new row lands on
  };
  const removeRow = (id: string) => setRows((prev) => (prev.length === 1 ? prev : prev.filter((r) => r.id !== id)));

  const importPaste = () => {
    const maxNodePort = maxFirstPort(blockSize);
    const { lines, problems } = parseBatchCsv(paste, maxNodePort);
    if (problems.length > 0) {
      // Nothing is loaded and the text stays open, so the lines can be corrected in place.
      const shown = problems.slice(0, 3).map(({ line, kind, value }) =>
        kind === 'host'
          ? t('Line {line} has no server address.', { line })
          : kind === 'ssh-port'
            ? t('Line {line}: "{value}" is not an SSH port (1–65535).', { line, value })
            : t('Line {line}: "{value}" is not a node port (1024–{maxNodePort}).', { line, value, maxNodePort }),
      );
      if (problems.length > 3) shown.push(t('Lines with a problem: {count}', { count: problems.length }));
      pushToast({ title: t('Nothing was imported'), body: shown.join(' '), tone: 'error' });
      return;
    }
    if (lines.length === 0) {
      pushToast({ title: t('Nothing was imported'), body: t('The list has no servers.'), tone: 'warn' });
      return;
    }
    const parsed: Row[] = [];
    for (const { host, username, sshPort, moniker, nodePort } of lines.slice(0, MAX_BATCH_ROWS)) {
      parsed.push(newRow({
        host,
        username,
        port: sshPort,
        moniker: moniker ?? `dvpn-${Math.random().toString(36).slice(2, 6)}`,
        nodePort: nodePort ?? nextPortForHost(portsOnHost(parsed, host), blockSize, onServer(host)),
      }));
    }
    if (lines.length > MAX_BATCH_ROWS) {
      pushToast({
        title: t('Only the first {MAX_BATCH_ROWS} lines were loaded', { MAX_BATCH_ROWS }),
        body: t('{lines} more lines were left out. Deploy them in a second batch.', { lines: lines.length - MAX_BATCH_ROWS }),
        tone: 'warn',
      });
    }
    pager.setPage(0);
    setRows(parsed);
    setPaste('');
    setPasteOpen(false);
    pushToast({ title: t('Imported'), body: (parsed.length === 1 ? t('{parsed} host loaded', { parsed: parsed.length }) : t('{parsed} hosts loaded', { parsed: parsed.length })), tone: 'success' });
  };

  /** Another server, port or address: what was tested no longer counts. */
  const editRow = (r: Row, patch: Partial<Row>) =>
    updateRow(r.id, { ...patch, ...(r.status === 'test-ok' || r.status === 'test-fail' ? { status: 'idle' as const, testMessage: undefined, portsClosed: false, skipPortCheck: false } : {}) });

  // More protocols make every block bigger, and a server typed into a row may already carry other rows: rows that now
  // clash move to that server's next free block. Rows deploying or deployed keep their ports. A port typed by hand is
  // not moved; it is marked instead.
  const hostsKey = rows.map((r) => `${r.id}:${r.host.trim().toLowerCase()}`).join('|');
  useEffect(() => {
    if (running) return;
    const fixed = new Set<RowStatus>(['queued', 'deploying', 'done']);
    const status = new Map(rows.map((r) => [r.id, r.status]));
    const moved = respacePorts(rows, blockSize, (id) => !fixed.has(status.get(id) ?? 'idle'), existing);
    if (moved.size === 0) return;
    setRows((prev) => prev.map((r) => {
      const port = moved.get(r.id);
      if (port === undefined) return r;
      const retest = r.status === 'test-ok' || r.status === 'test-fail';
      return { ...r, nodePort: port, ...(retest ? { status: 'idle' as const, testMessage: undefined, portsClosed: false, skipPortCheck: false } : {}) };
    }));
    // Only a change of block size or servers re-spaces; rows is read fresh inside.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [blockSize, hostsKey, existingKey, running]);

  const testAll = async () => {
    const targets = rows.filter((r) => r.host.trim() && r.username.trim() && r.status !== 'done');
    const missing = targets.filter((r) => !rowCredsValid(r));
    if (missing.length > 0) {
      pushToast({
        title: t('Credentials missing'),
        body: (missing.length === 1 ? t('{missing} host needs a key or password. Click the key icon on each row to set it.', { missing: missing.length }) : t('{missing} hosts need a key or password. Click the key icon on each row to set it.', { missing: missing.length })),
        tone: 'warn',
      });
      return;
    }
    if (targets.length === 0) return;

    setRows((prev) => prev.map((r) => (targets.find((t) => t.id === r.id) ? { ...r, status: 'testing', testMessage: undefined, portsClosed: false, skipPortCheck: false } : r)));

    // A pool, not all at once: 1,000 simultaneous SSH handshakes swamp this computer and the servers.
    await runHostPool(targets, TEST_PARALLEL, async (r) => {
      try {
        const result: SSHTestResult = await window.api.ssh.test(credsForRow(r), false, {
          address: effectiveRemoteUrl(r, remoteUrlPattern).replace(/:\d+$/, ''), first: r.nodePort, count: blockSize, batch: true,
        });
        const closed = result.ok && !!result.reach && !result.reach.ok;
        updateRow(r.id, {
          status: result.ok && !closed ? 'test-ok' : 'test-fail',
          portsClosed: closed && !result.reach?.busy.length,
          testMessage: closed ? result.reach?.message : result.ok ? `${result.latencyMs}ms, ${result.osInfo}` : result.message,
        });
      } catch (e) {
        updateRow(r.id, { status: 'test-fail', testMessage: (e as Error).message });
      }
    });
  };

  const deployAll = async () => {
    if (!wallet?.address) {
      navigate({ name: 'wallet-setup' });
      return;
    }
    if (!canRun) return;
    if (!allTestedOk) {
      pushToast({ title: t('Test SSH first'), body: t('Run "Test all" and resolve any failures before deploying.'), tone: 'warn' });
      return;
    }
    // Deploys run side by side, so each one's own balance check sees the whole balance: check the
    // batch total up front instead, or the last nodes fail half-built with an empty wallet.
    const read = wallet?.balanceReadAt === undefined ? undefined : wallet;
    const funding = batchFunding(toDeploy.length, read?.balanceSOL, read?.balanceDVPN);
    if (!funding.ok) {
      pushToast({
        title: t('Not enough in the wallet'),
        body: t('{toDeploy} nodes need {needSol} SOL and {needDvpn} tDVPN (bonds come back when a node is removed). This wallet covers {affordable}. Add funds or deploy fewer hosts.', { toDeploy: toDeploy.length, needSol: funding.needSol, needDvpn: funding.needDvpn, affordable: funding.affordable }),
        tone: 'warn',
      });
      return;
    }
    const run = Symbol();
    useBatch.setState({ running: true, run, stopping: false });
    const isCurrentRun = () => useBatch.getState().run === run;

    // Solana has no per-wallet sequence numbers, so different servers deploy at the same time.
    // One server still takes one deploy at a time: main refuses a second deploy to a busy host.
    setRows((prev) => prev.map((r) => (toDeploy.find((v) => v.id === r.id) ? { ...r, status: 'queued', phase: undefined, percent: undefined, message: undefined } : r)));

    await runHostPool(toDeploy, parallel, async (row) => {
      try {
        const { jobId } = await window.api.deploy.start({
          target: 'remote',
          walletAddress: wallet.address ?? undefined,
          ...nodeKeyField(nodeKey),
          moniker: row.moniker.trim(),
          ...deployProtocols(multiProtocol, service, services),
          port: row.nodePort,
          gigabytePriceDVPN: Number(gigabytePrice) || 0,
          hourlyPriceDVPN: Number(hourlyPrice) || 0,
          remoteUrl: effectiveRemoteUrl(row, remoteUrlPattern) || undefined,
          ssh: credsForRow(row),
          skipPortCheck: row.skipPortCheck,
          rememberLogin,
        });
        if (!isCurrentRun()) return;
        // A frame that beat the job id here was taken for a single deploy: clear it from the top bar.
        if (useApp.getState().progress?.jobId === jobId) useApp.getState().setProgress(null);
        // Hold this server's slot until its deploy ends.
        await followBatchJob(row.id, jobId);
      } catch (e) {
        updateRow(row.id, { status: 'error', message: (e as Error).message });
      }
    }, () => !isCurrentRun() || useBatch.getState().stopping);

    if (!isCurrentRun()) return;
    const ids = new Set(toDeploy.map((r) => r.id));
    const ended = useBatch.getState().rows.filter((r) => ids.has(r.id));
    const done = ended.filter((r) => r.status === 'done').length;
    const failed = ended.filter((r) => r.status === 'error').length;
    // Servers that never started (Stop was pressed) are ready to deploy again.
    setRows((prev) => prev.map((r) => (r.status === 'queued' ? { ...r, status: 'test-ok' } : r)));
    useBatch.setState({ running: false, run: null, stopping: false });
    useApp.getState().pushToast({
      title: t('Batch finished: {done} of {ended} nodes deployed', { done, ended: ended.length }),
      body: failed > 0 ? t('{failed} failed. The reason is on each row.', { failed }) : nodeKeyField(nodeKey).nodeKey ? t('Your wallet phrase brings these nodes back. There is nothing new to save.') : t('Save each recovery phrase from the node\'s own page.'),
      tone: failed > 0 ? 'warn' : 'success',
    });
  };

  const cliCommands = useMemo(() => {
    return validRows.map((r) => {
      const url = effectiveRemoteUrl(r, remoteUrlPattern);
      const auth = r.authOverride === 'password' ? '--ssh-password "<password>"' : '--ssh-key-file "<path to the private key file>"';
      return `deploy.start --target remote --moniker ${r.moniker} --gb ${Number(gigabytePrice) || 0} --hr ${Number(hourlyPrice) || 0} ${multiProtocol && services.length > 1 ? `--protocols ${services.join(',')}` : `--service ${multiProtocol ? services[0] : service}`}${nodeKeyField(nodeKey).nodeKey ? ' --node-key wallet' : ''} --port ${r.nodePort}${url ? ` --host ${url}` : ''}${rememberLogin ? ' --remember' : ''} --ssh-host ${r.host.trim()} --ssh-user ${r.username.trim()} --ssh-port ${r.port} ${auth}`;
    });
  }, [validRows, gigabytePrice, hourlyPrice, service, services, multiProtocol, remoteUrlPattern, nodeKey, rememberLogin]);

  const cliBlock = useMemo(() => cliCommands.join('\n\n'), [cliCommands]);

  const copyCli = async () => {
    try {
      await navigator.clipboard.writeText(cliBlock);
      pushToast({ title: t('Copied'), body: (cliCommands.length === 1 ? t('{cliCommands} command on clipboard', { cliCommands: cliCommands.length }) : t('{cliCommands} commands on clipboard', { cliCommands: cliCommands.length })), tone: 'success' });
    } catch (e) {
      pushToast({ title: t('Copy failed'), body: (e as Error).message, tone: 'error' });
    }
  };

  // Aggregate header counts.
  const counts = useMemo(() => {
    const total = rows.length;
    const tested = rows.filter((r) => r.status === 'test-ok').length;
    const deploying = rows.filter((r) => r.status === 'deploying' || r.status === 'queued').length;
    const done = rows.filter((r) => r.status === 'done').length;
    const failed = rows.filter((r) => r.status === 'test-fail' || r.status === 'error').length;
    return { total, tested, deploying, done, failed };
  }, [rows]);

  const protocolNames = (multiProtocol ? services : [service]).map(
    (id) => PROTOCOL_OPTIONS.find((option) => option.id === id)?.label ?? id,
  );

  // Close CLI drawer on Escape.
  useEffect(() => {
    if (!cliOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setCliOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [cliOpen]);

  // Close the per-host credentials dialog on Escape, like every other dialog (screen audit 2026-12-16: it stayed open).
  useEffect(() => {
    if (!credsRowId) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setCredsRowId(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [credsRowId]);

  return (
    <div className="batch-page data-page data-page-fit gap-2 relative">
      <PageHeader
        title={t('Many cloud servers')}
        subtitle={t('Deploy to up to 1,000 servers in one batch. Several servers deploy at the same time, and it keeps going if you leave this page.')}
        right={
          <div className="flex items-center gap-1 p-0.5 rounded-md" style={{ background: 'var(--bg-input)', border: '1px solid var(--border)' }}>
            <button
              className="btn btn-secondary btn-sm"
              onClick={() => navigate({ name: 'deploy-ssh' })}
              title={t('Switch to single host')}
            >
              <MIcon name="cloud" size={14} />{' '}{t('Single host')}
            </button>
            <button className="btn btn-primary btn-sm" style={{ pointerEvents: 'none' }} title={t('Batch')}>
              <MIcon name="grid_view" size={14} />{' '}{t('Batch')}
            </button>
          </div>
        }
      />

      <div className="batch-toolbar">
        <div className="batch-toolbar-row">
          <button type="button" className="batch-settings-toggle" ref={paramsToggle}
            aria-haspopup={compact ? 'dialog' : undefined}
            aria-expanded={paramsOpen} aria-controls={paramsOpen ? 'batch-shared-settings' : undefined}
            onClick={() => setParamsExpanded(!paramsOpen)}>
            <span className="batch-settings-mark"><MIcon name="tune" size={18} /></span>
            {t('Shared settings')}
            <MIcon name="expand_more" size={15} className="batch-settings-chevron" />
          </button>

          <button type="button" className="batch-settings-summary" onClick={() => setParamsExpanded(true)}
            aria-haspopup={compact ? 'dialog' : undefined}
            title={t('Open shared settings')}>
            <span><small>{t('Protocol')}</small><strong className="row-text" title={protocolNames.join(' + ')}>
              {protocolNames[0]}{protocolNames.length > 1 && ` +${protocolNames.length - 1}`}
            </strong></span>
            <span><small>tDVPN / GB</small><strong className="row-text">{gigabytePrice || '—'}</strong></span>
            <span><small>{t('tDVPN / hr')}</small><strong className="row-text">{hourlyPrice || '—'}</strong></span>
            <span><small>{t('Public URL')}</small><code className="row-text" dir="ltr" title={remoteUrlPattern}>{remoteUrlPattern || '—'}</code></span>
          </button>

          <div className="batch-toolbar-actions">
            <button type="button" className="btn btn-ghost btn-sm" aria-expanded={pasteOpen}
              onClick={() => setPasteOpen((open) => !open)} title={t('Import hosts from CSV')}>
              <MIcon name="upload" size={15} />{' '}{t('Import CSV')}
            </button>
            <button type="button" className="btn btn-secondary btn-sm"
              onClick={() => setCliOpen(true)} title={t('Open CLI automation drawer')}>
              <MIcon name="terminal" size={15} />{' '}{t('Automate via CLI')}
              {cliCommands.length > 0 && <span className="batch-command-count">{cliCommands.length}</span>}
            </button>
          </div>
        </div>
      </div>

      {/* Collapsible shared params panel */}
      {paramsOpen && (
        <BatchSharedSettings compact={compact} onClose={closeParams}>
          <div className="card-body batch-shared-body">
            <div>
              {/* The multi-protocol picker carries its own "VPN protocols" heading. */}
              {!multiProtocol && <div className="field-label">{t('Protocol')}</div>}
              {multiProtocol ? (
                <DeploymentProtocolPicker compact={compactProtocols} value={service} onChange={setService} values={services} onChangeValues={setServices} />
              ) : (
                <ProtocolTiles value={service} onChange={setService} />
              )}
            </div>
            <div className="batch-shared-rates">
              <label>
                <span className="field-label">tDVPN / GB</span>
                <input value={gigabytePrice} onChange={(e) => setGigabytePrice(e.target.value)}
                  type="number" step="0.0001" min="0.000001" className="field-input" aria-invalid={!!pricesError([gigabytePrice])} />
              </label>
              <label>
                <span className="field-label">{t('tDVPN / hour')}</span>
                <input value={hourlyPrice} onChange={(e) => setHourlyPrice(e.target.value)}
                  type="number" step="0.0001" min="0.000001" className="field-input" aria-invalid={!!pricesError([hourlyPrice])} />
              </label>
              <label>
                <span className="field-label">{t('Public URL pattern')}</span>
                <input value={remoteUrlPattern} onChange={(e) => setRemoteUrlPattern(e.target.value)}
                  placeholder="{host}:{port}" className="field-input mono-inline" />
              </label>
            </div>
            <div className="batch-shared-options">
              <div className="text-[11px]" style={{ color: 'var(--text-dim)' }}>
                {priceError && <span className="block" role="alert" style={{ color: 'var(--warn)' }}>{priceError}</span>}
                {t('Set the SSH key or password per host using the credentials button on each row. Both prices must be greater than 0 (the lease price defaults to the hourly price).')}
              </div>
              <label className="flex items-start gap-2 text-[13px]" style={{ color: 'var(--text)', lineHeight: 1.4 }}>
                <input type="checkbox" checked={rememberLogin} onChange={(e) => setRememberLogin(e.target.checked)} className="mt-0.5" />
                <span>{t('Remember login on this computer')}</span>
              </label>
            </div>
          </div>
        </BatchSharedSettings>
      )}

      {/* CSV paste import */}
      {pasteOpen && (
        <div className="card overflow-hidden">
          <div className="card-body flex flex-col gap-2 py-2">
            <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
              {rich('Paste CSV: <0/>, one host per line (max {MAX_BATCH_ROWS}).', { MAX_BATCH_ROWS }, [<code className="mono-inline">host, user, sshPort, moniker, nodePort</code>])}
            </div>
            <textarea
              rows={3}
              className="field-input mono-inline text-xs"
              placeholder={t('1.2.3.4, root, 22, dvpn-a, 41000\n5.6.7.8, root, 22, dvpn-b, 41000')}
              value={paste}
              onChange={(e) => setPaste(e.target.value)}
            />
            <div className="flex justify-end gap-2">
              <button className="btn btn-ghost btn-sm" onClick={() => { setPaste(''); setPasteOpen(false); }}>
                {t('Cancel')}
              </button>
              <button className="btn btn-secondary btn-sm" onClick={importPaste} disabled={!paste.trim()}>
                {t('Import & replace rows')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* DOMINANT: hosts table */}
      <div className="card data-panel overflow-hidden">
        <div className="card-header flex items-center justify-between py-2">
          <div className="card-title flex items-center gap-2">
            <MIcon name="cloud" size={14} />
            {t('Hosts ({rows})', { rows: rows.length })}
          </div>
          <div className="flex items-center gap-3 text-[11px]" style={{ color: 'var(--text-muted)' }}>
            <span>{rich('<0>{tested}</0> tested', { tested: counts.tested }, [<b style={{ color: 'var(--green)' }} />])}</span>
            <span>{rich('<0>{deploying}</0> in flight', { deploying: counts.deploying }, [<b style={{ color: 'var(--accent)' }} />])}</span>
            <span>{rich('<0>{done}</0> done', { done: counts.done }, [<b style={{ color: 'var(--green)' }} />])}</span>
            <span>{rich('<0>{failed}</0> failed', { failed: counts.failed }, [<b style={{ color: 'var(--red)' }} />])}</span>
          </div>
        </div>
        <div className="list-scroll data-viewport overflow-auto" style={{ maxHeight: 560 }} key={pager.page + ":" + pager.pageSize}>
          <div className="list-sticky-header grid text-[11px] uppercase tracking-wider px-2 py-1.5"
            style={{ gridTemplateColumns: 'minmax(0,1.5fr) 80px minmax(0,0.9fr) minmax(0,1.2fr) 80px minmax(0,1.4fr) 96px 76px 28px', gap: '4px', color: 'var(--text-muted)', borderBottom: '1px solid var(--border)' }}>
            <div className="row-text">{t('Host')}</div>
            <div className="row-text">{t('SSH port')}</div>
            <div className="row-text">{t('SSH user')}</div>
            <div className="row-text">{t('Moniker')}</div>
            <div className="row-text" title={t('Node listen port (dvpn service public port)')}>{t('Port')}</div>
            <div className="row-text">{t('Public URL')}</div>
            <div className="text-center row-text">{t('Credentials')}</div>
            <div className="text-center row-text">{t('Status')}</div>
            <div />
          </div>
          {rows.slice(pager.rowStart, pager.rowEnd).map((r) => {
            const tone = statusTone(r.status);
            const portValid = portOk(r);
            const credSet = rowCredsValid(r);
            return (
              <div key={r.id} className="grid items-start px-2 py-1.5"
                style={{ gridTemplateColumns: 'minmax(0,1.5fr) 80px minmax(0,0.9fr) minmax(0,1.2fr) 80px minmax(0,1.4fr) 96px 76px 28px', gap: '4px', borderBottom: '1px solid var(--border)' }}>
                <input className="field-input mono-inline text-xs" style={{ minWidth: 0 }} value={r.host}
                  onChange={(e) => editRow(r, { host: e.target.value })} placeholder="1.2.3.4" />
                <input className="field-input text-xs" style={{ minWidth: 0 }} type="number" value={r.port}
                  onChange={(e) => updateRow(r.id, { port: Number(e.target.value) || 22 })} />
                <input className="field-input mono-inline text-xs" style={{ minWidth: 0 }} value={r.username}
                  onChange={(e) => updateRow(r.id, { username: e.target.value })} />
                <input className="field-input mono-inline text-xs" style={{ minWidth: 0 }} value={r.moniker}
                  onChange={(e) => updateRow(r.id, { moniker: e.target.value })} />
                <input className="field-input text-xs" style={{ minWidth: 0 }} type="number" value={r.nodePort || ''}
                  onChange={(e) => editRow(r, { nodePort: Number(e.target.value) })}
                  aria-invalid={!portValid} title={overlapping.has(r.id) ? t('Ports overlap another node') : undefined} />
                <input className="field-input mono-inline text-xs" style={{ minWidth: 0 }} value={r.remoteUrlOverride}
                  onChange={(e) => editRow(r, { remoteUrlOverride: e.target.value })}
                  placeholder={applyUrlPattern(remoteUrlPattern, r.host || t('host'), r.nodePort)} />
                <button
                  onClick={() => setCredsRowId(r.id)}
                  disabled={running}
                  title={credSet
                    ? (r.authOverride === 'password' ? t('Password set, click to edit') : t('SSH key set, click to edit'))
                    : t('Click to set SSH key or password for this host')}
                  className="self-center"
                  style={{
                    height: 26,
                    width: '100%',
                    minWidth: 0,
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: 4,
                    padding: '0 6px',
                    borderRadius: 6,
                    fontSize: 11,
                    fontWeight: 500,
                    cursor: running ? 'not-allowed' : 'pointer',
                    background: 'transparent',
                    color: credSet ? 'var(--green)' : 'var(--red)',
                    border: `1px solid ${credSet ? 'var(--border)' : 'color-mix(in srgb, var(--red) 50%, transparent)'}`,
                  }}
                >
                  <MIcon
                    name={credSet ? 'check_circle' : 'add'}
                    size={13}
                  />
                  <span>
                    {credSet
                      ? (r.authOverride === 'password' ? t('Pass') : t('Key'))
                      : t('Set')}
                  </span>
                </button>
                <div className="text-[11px] flex flex-col self-center text-center" style={{ minWidth: 0, overflow: 'hidden' }}>
                  <span className="row-text" style={{ color: tone.color, fontWeight: 500 }}>{r.status === 'test-fail' && r.portsClosed ? t('Ports closed') : t(tone.label)}</span>
                  {r.status === 'deploying' && (
                    <span className="row-text" style={{ color: 'var(--text-muted)' }}>{r.percent ?? 0}% {r.phase ?? ''}</span>
                  )}
                  {r.testMessage && r.status === 'test-ok' && (
                    <span className="row-text" title={t(r.testMessage)} style={{ color: 'var(--text-muted)' }}>{t(r.testMessage)}</span>
                  )}
                  {r.status === 'test-fail' && serverKeyChanged(r.testMessage) && (
                    <span className="mt-1"><TrustServerKey host={r.host.trim()} port={Number(credsForRow(r).port) || 22} disabled={running}
                      onTrusted={() => updateRow(r.id, { status: 'idle', testMessage: undefined })} /></span>
                  )}
                </div>
                <button
                  className="btn btn-ghost btn-sm self-center"
                  onClick={() => removeRow(r.id)}
                  disabled={rows.length === 1 || running}
                  title={t('Remove row')}
                  style={{ padding: 2 }}
                >
                  <MIcon name="close" size={14} />
                </button>
                {/* Why it failed, in full: the status column is too narrow for a sentence. */}
                {((r.status === 'test-fail' && r.testMessage) || (r.status === 'error' && r.message)) && (
                  <div className="text-[12px]" style={{ gridColumn: '1 / -1', color: 'var(--text-muted)', overflowWrap: 'anywhere' }}>
                    {t((r.status === 'error' ? r.message : r.testMessage)!)}
                    {r.status === 'test-fail' && r.portsClosed && !running && (
                      <>{' '}<button type="button" className="dl-text-action" title={t('Users cannot reach the node until the ports are open.')}
                        onClick={() => updateRow(r.id, { status: 'test-ok', portsClosed: false, skipPortCheck: true, testMessage: undefined })}>{t('Deploy anyway')}</button></>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
        {/* Up to 1,000 rows: page them like My Nodes, so only one page of inputs is on screen. */}
        <TablePager pager={pager} />
      </div>

      {/* A big batch on the free public RPC gets rate-limited (HTTP 429) and deploys fail mid-way. */}
      {validRows.length > PUBLIC_RPC_BATCH_LIMIT && usesOnlyPublicRpc(settings?.rpcUrls) && (
        <div className="flex items-start gap-2 px-3 py-2 rounded-md text-xs" role="status"
          style={{ background: 'var(--yellow-dim)', border: '1px solid var(--warn)' }}>
          <MIcon name="warning" size={14} />
          <span>
            {rich('{validRows} nodes on the public Solana devnet RPC will hit its rate limit. Add your own RPC address in <0>Settings</0> before deploying.', { validRows: validRows.length }, [<a href="#settings" onClick={(e) => { e.preventDefault(); navigate({ name: 'settings' }); }}
              style={{ color: 'var(--accent)', textDecoration: 'underline', cursor: 'pointer' }} />])}
          </span>
        </div>
      )}

      {counts.done > 0 && !nodeKeyField(nodeKey).nodeKey && (
        <div className="flex items-start gap-2 px-3 py-2 rounded-md text-xs" role="status"
          style={{ background: 'var(--bg-input)', border: '1px solid var(--border)' }}>
          <MIcon name="key" size={14} />
          <span>
            {rich('Every node has its own recovery phrase. Open the node in <0>My Nodes</0> and choose Recovery phrase to save it.', undefined, [<a href="#nodes" onClick={(e) => { e.preventDefault(); navigate({ name: 'nodes' }); }}
              style={{ color: 'var(--accent)', textDecoration: 'underline', cursor: 'pointer' }} />])}
          </span>
        </div>
      )}

      <div className="dl-batch-key"><NodeKeyChoice value={nodeKey} onChange={setNodeKey} disabled={running} several /></div>

      {/* Sticky action bar */}
      <div
        className="flex items-center justify-between gap-2 px-2 py-2 rounded-md"
        style={{ background: 'var(--bg-input)', border: '1px solid var(--border)' }}
      >
        <button className="btn btn-secondary btn-sm" onClick={addRow} disabled={running || rows.length >= MAX_BATCH_ROWS}
          title={t('Append another host row')}>
          <MIcon name="add" size={14} />{' '}{t('Add host')}
        </button>
        <div className="flex items-center gap-2">
          <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
            {t('{validRows} valid, {tested} ready', { validRows: validRows.length, tested: counts.tested })}{closedRows > 0 && `, ${t('{closed} left out, ports closed', { closed: closedRows })}`}
          </span>
          {/* Segmented, like Rows per page on My Nodes: the native dropdown did not show the choice. */}
          <div className="flex items-center gap-2">
            <span className="text-xs" style={{ color: 'var(--text-dim)' }}>{t('Servers at once')}</span>
            <div className="nd-hosting" role="group" aria-label={t('Servers deployed at the same time')}>
              {PARALLEL_CHOICES.map((n) => (
                <button type="button" key={n} aria-pressed={n === parallel} onClick={() => setParallel(n)} disabled={running}>
                  {n}
                </button>
              ))}
            </div>
            <InfoTip
              placement="above"
              label={t('About servers at once')}
              text={t('How many servers deploy at the same time. Choose a larger number to finish big batches sooner. Nodes on the same server deploy one at a time. Each node needs 0.06 SOL and a 1 tDVPN bond, which is returned when the node is removed.')}
            />
          </div>
          {/* Enabled without credentials on purpose: testAll then names how many rows still need a key (journey 04). */}
          <button className="btn btn-secondary" onClick={testAll} disabled={running || validRows.length === 0}>
            <MIcon name="network_check" size={14} />{' '}{t('Test all SSH')}
          </button>
          {running && (
            <button className="btn btn-secondary" disabled={stopping} onClick={() => useBatch.setState({ stopping: true })}
              title={t('Deploys already started will finish. No new ones start.')}>
              <MIcon name="stop" size={14} /> {stopping ? t('Stopping') : t('Stop')}
            </button>
          )}
          <button
            className="btn btn-primary"
            onClick={deployAll}
            disabled={running || (!!wallet?.address && (!canRun || !allTestedOk))}
            title={wallet?.address && !allTestedOk ? t('Run "Test all" until every host shows SSH OK.') : undefined}
          >
            {running ? t('Deploying')
              : !wallet?.address ? t('Create or restore a wallet')
              : toDeploy.length === 0 && counts.done > 0 ? t('All deployed')
              : counts.done > 0 ? t('Deploy the rest ({toDeploy})', { toDeploy: toDeploy.length })
              : t('Deploy all ({toDeploy})', { toDeploy: toDeploy.length })}
            <MIcon name="arrow_forward" size={14} />
          </button>
        </div>
      </div>

      {/* CLI slide-over drawer */}
      {cliOpen && (
        <>
          <div
            onClick={() => setCliOpen(false)}
            style={{
              // Pinned to the window, not the page: on a page taller than the window the panel ran off the bottom and
              // its code box could not be seen whole (screen audit 2026-12-16).
              position: 'fixed',
              inset: 0,
              background: 'rgba(0,0,0,0.45)',
              zIndex: 40,
            }}
          />
          <aside
            role="dialog"
            aria-label={t('CLI automation')}
            style={{
              position: 'fixed',
              top: 0,
              insetInlineEnd: 0,
              bottom: 0,
              width: 'min(520px, 92%)',
              background: 'var(--bg)',
              borderInlineStart: '1px solid var(--border)',
              boxShadow: '0 0 24px rgba(0,0,0,0.4)',
              zIndex: 50,
              display: 'flex',
              flexDirection: 'column',
            }}
          >
            <div className="flex items-center justify-between px-3 py-2"
              style={{ borderBottom: '1px solid var(--border)' }}>
              <div className="flex items-center gap-2">
                <MIcon name="terminal" size={16} />
                <div className="card-title">{t('Automate via CLI')}</div>
                <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                  {cliCommands.length === 1 ? t('{cliCommands} command', { cliCommands: cliCommands.length }) : t('{cliCommands} commands', { cliCommands: cliCommands.length })}
                </span>
              </div>
              <button className="btn btn-ghost btn-sm" onClick={() => setCliOpen(false)} title={t('Close (Esc)')}>
                <MIcon name="close" size={16} />
              </button>
            </div>

            <div className="flex flex-col gap-2 p-3 flex-1 min-h-0 overflow-auto">
              <div className="text-xs" style={{ color: 'var(--text)' }}>
                {rich('Pipe these one-shot commands through the <0>in-app CLI</0> or your shell with <1/>.', undefined, [<a
                  href="#cli"
                  onClick={(e) => { e.preventDefault(); navigate({ name: 'cli' }); }}
                  style={{ color: 'var(--accent)', textDecoration: 'underline', cursor: 'pointer' }}
                 />, <code className="mono-inline">sentinel-node-manager -e &quot;…&quot;</code>])}
              </div>
              <ol className="list-decimal ps-4 flex flex-col gap-1 text-xs" style={{ color: 'var(--text-muted)' }}>
                <li>
                  {rich('Start the CLI server in <0>Settings → CLI server</0> (or enable auto-start).', undefined, [<a
                    href="#settings"
                    onClick={(e) => { e.preventDefault(); navigate({ name: 'settings' }); }}
                    style={{ color: 'var(--accent)', textDecoration: 'underline', cursor: 'pointer' }}
                   />])}
                </li>
                <li>{rich('Replace <0/> / <1/> with the real value (the key is read from the file by the app, never echoed).', undefined, [<code>&lt;path to the private key file&gt;</code>, <code>&lt;password&gt;</code>])}</li>
                <li>{t('Lines for different servers can run at the same time; wait for one server\'s deploy to finish before the next on that server.')}</li>
                <li>{rich('Track each job with <0/>.', undefined, [<code>deploy.status &lt;jobId&gt;</code>])}</li>
              </ol>

              <div className="flex items-center gap-2">
                <button className="btn btn-secondary btn-sm flex-1" onClick={copyCli} disabled={cliCommands.length === 0}>
                  <MIcon name="content_copy" size={14} />{' '}{t('Copy all')}
                </button>
                <a
                  href="#cli"
                  onClick={(e) => { e.preventDefault(); navigate({ name: 'cli' }); }}
                  className="btn btn-primary btn-sm flex-1"
                  style={{ textDecoration: 'none' }}
                >
                  <MIcon name="arrow_forward" size={14} />{' '}{t('Open CLI screen')}
                </a>
              </div>

              <pre
                className="text-xs mono-inline p-3 overflow-auto flex-1 min-h-0"
                style={{
                  background: 'var(--bg-input)',
                  border: '1px solid var(--border)',
                  borderRadius: 'var(--radius-md)',
                  color: 'var(--text)',
                  whiteSpace: 'pre-wrap',
                  wordBreak: 'break-all',
                }}
              >
{cliBlock || `# ${t('Add at least one valid host to generate commands.')}`}
              </pre>
            </div>
          </aside>
        </>
      )}

      {credsRowId && (() => {
        const row = rows.find((x) => x.id === credsRowId);
        if (!row) return null;
        const effectiveMode: 'key' | 'password' = row.authOverride ?? 'key';
        const onClose = () => setCredsRowId(null);
        return (
          <>
            <div
              onClick={onClose}
              style={{
                position: 'fixed',
                inset: 0,
                background: 'rgba(0,0,0,0.45)',
                zIndex: 60,
              }}
            />
            <div
              role="dialog"
              aria-label={t('Per-host credentials')}
              style={{
                position: 'fixed',
                top: '50%',
                left: '50%',
                transform: 'translate(-50%, -50%)',
                width: 'min(440px, 92%)',
                maxHeight: '90vh',
                overflowY: 'auto',
                background: 'var(--bg)',
                border: '1px solid var(--border)',
                borderRadius: 'var(--radius-md)',
                boxShadow: '0 0 32px rgba(0,0,0,0.55)',
                zIndex: 70,
                display: 'flex',
                flexDirection: 'column',
              }}
            >
              <div
                className="flex items-center justify-between px-3 py-2"
                style={{ borderBottom: '1px solid var(--border)' }}
              >
                <div className="flex items-center gap-2">
                  <MIcon name="vpn_key" size={16} />
                  <div className="card-title row-text">{t('Credentials for {host}', { host: row.host || t('this host') })}</div>
                </div>
                <button className="btn btn-ghost btn-sm" onClick={onClose} title={t('Close')}>
                  <MIcon name="close" size={16} />
                </button>
              </div>

              <div className="flex flex-col gap-2 p-3">
                <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                  {t('Set the SSH credential for this host. Each host needs its own key or password.')}
                </div>

                <div className="flex gap-2">
                  <button
                    className={`btn flex-1 btn-sm ${effectiveMode === 'key' ? 'btn-primary' : 'btn-secondary'}`}
                    onClick={() => updateRow(row.id, { authOverride: 'key' })}
                  >
                    <MIcon name="key" size={14} />{' '}{t('SSH key')}
                  </button>
                  <button
                    className={`btn flex-1 btn-sm ${effectiveMode === 'password' ? 'btn-primary' : 'btn-secondary'}`}
                    onClick={() => updateRow(row.id, { authOverride: 'password' })}
                  >
                    <MIcon name="password" size={14} />{' '}{t('Password')}
                  </button>
                </div>

                {effectiveMode === 'key' ? (
                  <>
                    <textarea
                      rows={4}
                      placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
                      value={row.privateKeyOverride ?? ''}
                      onChange={(e) =>
                        updateRow(row.id, {
                          authOverride: 'key',
                          privateKeyOverride: e.target.value,
                        })
                      }
                      className="field-input mono-inline text-xs"
                    />
                    <input
                      type="password"
                      placeholder={t('Passphrase (optional)')}
                      value={row.passphraseOverride ?? ''}
                      onChange={(e) =>
                        updateRow(row.id, {
                          authOverride: 'key',
                          passphraseOverride: e.target.value,
                        })
                      }
                      className="field-input"
                    />
                  </>
                ) : (
                  <input
                    type="password"
                    placeholder={t('SSH password for this host')}
                    value={row.passwordOverride ?? ''}
                    onChange={(e) =>
                      updateRow(row.id, {
                        authOverride: 'password',
                        passwordOverride: e.target.value,
                      })
                    }
                    className="field-input"
                  />
                )}

                <div className="flex items-center justify-end gap-2 pt-1">
                  <button className="btn btn-primary btn-sm" onClick={onClose}>
                    {t('Done')}
                  </button>
                </div>
              </div>
            </div>
          </>
        );
      })()}
    </div>
  );
}

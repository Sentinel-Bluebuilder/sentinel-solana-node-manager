import { useCallback, useEffect, useRef, useState } from 'react';
import { MIcon } from '../components/MIcon';
import { InfoTip } from '../components/InfoTip';
import { PageHeader } from '../components/PageHeader';
import { DetailsCard, Fact, PortList, VERDICT_ICON, VERDICT_TONE, type PortRow } from '../components/NetworkDetails';
import { RelaySetup } from '../components/RelaySetup';
import { TablePager, usePager } from '../components/TablePager';
import { useApp } from '../store/app';
import { checkNodeFromOutside, noteCheck, readNetwork, readRelay, useNetwork } from '../store/network';
import { judgeNetwork, rangeText, type NetworkFacts, type PortRange, type OutsideCheck, type RelayStatus } from '../../../shared/network';
import './system.css';
import './network.css';
import { fmtBytes, fmtCount } from '../lib/format';
import { fixed, t } from '../i18n';

/** Refused before the server was asked: there is no login for it. */
const loginMissing = (message: string | undefined): boolean => /not saved on this computer/i.test(message ?? '');

const portPagination = { storageKey: 'network.ports.pageSize', pageSizes: [5, 10, 25, 50] } as const;

const previewFacts = {
  checkedAt: '', online: true, localIp: '192.168.1.20', gateway: '192.168.1.1', publicIp: '203.0.113.42',
  provider: 'Example ISP', router: { wanIp: '203.0.113.42' }, route: [], ownRoute: [], missing: [],
  adapter: { name: 'Ethernet', kind: 'wired', speedMbps: 1000 }, latencyMs: 14, dns: ['192.168.1.1'],
  details: { docker: true, udp: 'same', ipv6Works: false, firewall: { name: 'UFW', on: true } },
} satisfies NetworkFacts;
const previewRows: PortRow[] = [20000, 20010].map((first, i) => ({
  id: `preview-${i}`, name: `demo-node-0${i + 1}`, range: { first, last: first + 4 }, viaRelay: false,
}));
const previewResults: Record<string, OutsideCheck> = Object.fromEntries(previewRows.map(row => [
  row.id, { host: previewFacts.publicIp, port: row.range.first, state: 'open', from: [], tried: [], at: '' },
]));
const previewOutside = previewResults[previewRows[0].id];
const previewStatus = { facts: previewFacts, outside: previewOutside, verdict: judgeNetwork(previewFacts, previewOutside) };
const previewRelay: RelayStatus = { state: 'none', relay: null, nodeIds: [], otherNodes: 0 };

/** Can this network host a node, why, and what to do about it. */
export function Network() {
  const { nodes, nodesRead, nodesReadFailed, navigate, pushToast, confirm, wallet } = useApp();
  const network = useNetwork();
  const [preview, setPreview] = useState(false);
  const status = preview ? previewStatus : network.status;
  const relay = preview ? previewRelay : network.relay;
  const [reading, setReading] = useState(true);
  const [failed, setFailed] = useState('');
  const [setup, setSetup] = useState(false);
  const [checking, setChecking] = useState<string | null>(null);
  const checked = preview ? previewResults : network.checks;
  const [routerBusy, setRouterBusy] = useState(false);
  const [relayBusy, setRelayBusy] = useState(false);
  const [relayUnread, setRelayUnread] = useState(false);
  const [portSearch, setPortSearch] = useState('');
  const liveList = useRef({ search: '', page: 0 });
  const live = useRef(true);

  const refreshRelay = useCallback(async () => {
    if (!wallet?.address) return;
    try {
      await readRelay();
      if (live.current) setRelayUnread(false);
    } catch (err) {
      console.warn('relay status not read', err);
      if (live.current) setRelayUnread(true);
    }
  }, [wallet?.address]);

  const read = useCallback(async (fresh: boolean) => {
    setReading(true);
    setFailed('');
    try {
      await readNetwork(fresh);
      // The verdict is on screen; cable or Wi-Fi, firewall and the rest follow.
      await readNetwork(false, true);
    } catch (err) {
      if (live.current) setFailed((err as Error).message);
    } finally {
      if (live.current) setReading(false);
    }
  }, []);

  useEffect(() => {
    live.current = true;
    void read(false);
    void refreshRelay();
    return () => { live.current = false; };
  }, [read, refreshRelay]);

  const locals = nodes.filter((n) => n.target === 'local' && !n.removalStage);
  const rowOf = (n: (typeof nodes)[number]): PortRow => ({
    id: n.id, name: n.moniker, host: n.target === 'remote' ? n.remoteUrl || n.host : undefined, onServer: n.target === 'remote',
    range: { first: n.port, last: n.port + (n.portCount ?? 5) - 1 }, viaRelay: !!relay?.relay && n.target === 'local' && n.remoteUrl === relay.relay.publicIp,
  });
  const rows = preview ? previewRows : locals.map(rowOf);
  const nextNode: PortRow = { id: 'next', name: t('Next node'), range: { first: 20000, last: 20004 }, viaRelay: false };
  const localProbe = rows[0] ?? nextNode;
  const servers = preview ? [] : nodes.filter((n) => n.target === 'remote' && !n.removalStage).map(rowOf);
  const nodeCount = rows.length + servers.length;
  const portsStatus = preview || nodeCount > 0 || !wallet ? undefined
    : nodesReadFailed ? 'unavailable' : !nodesRead ? 'loading' : undefined;
  const query = portSearch.trim().toLowerCase();
  const port = /^\d{1,5}$/.test(query) ? Number(query) : undefined;
  const matches = (row: PortRow) => row.name.toLowerCase().includes(query)
    || row.host?.toLowerCase().includes(query)
    || rangeText([row.range]).includes(query)
    || (port !== undefined && port >= row.range.first && port <= row.range.last);
  const matchingLocals = rows.filter(matches);
  const matchingServers = servers.filter(matches);
  const portPager = usePager(matchingLocals.length + matchingServers.length, portPagination);
  const localPage = matchingLocals.slice(portPager.rowStart, portPager.rowEnd);
  const serverPage = matchingServers.slice(Math.max(0, portPager.rowStart - matchingLocals.length), Math.max(0, portPager.rowEnd - matchingLocals.length));

  const checkPort = async (row: PortRow) => {
    setChecking(row.id);
    try {
      if (row.id === 'next') noteCheck(row.id, await window.api.network.checkPort(row.range.first));
      else await checkNodeFromOutside(row.id);
      if (!row.host) await readNetwork(false, true);
    } catch (err) {
      pushToast({ tone: 'error', title: t('Port test failed'), body: t((err as Error).message) });
    } finally {
      setChecking(null);
    }
  };

  const openPorts = async (range: PortRange) => {
    setRouterBusy(true);
    try {
      const r = await window.api.network.openPorts(range);
      if (r.ok) {
        pushToast({ tone: 'success', title: t('Ports opened on the router'), body: t('Ports {ports}, TCP and UDP, now lead to this computer.', { ports: rangeText([range]) }) });
        await checkPort(localProbe);
      } else pushToast({ tone: 'error', title: t('The router did not open the ports'), body: r.error && t(r.error) });
    } catch (err) {
      pushToast({ tone: 'error', title: t('The router did not open the ports'), body: (err as Error).message });
    } finally {
      setRouterBusy(false);
    }
  };

  const recheckRelay = async () => {
    setRelayBusy(true);
    try {
      const r = await window.api.relay.recheck();
      if (r.ok) pushToast({ tone: 'success', title: t('The relay works'), body: t('The tunnel is up and every node port is open.') });
      else pushToast({ tone: 'error', title: t('The relay does not work'), body: r.error && t(r.error) });
    } catch (err) {
      const message = (err as Error).message;
      if (loginMissing(message)) setSetup(true);
      else pushToast({ tone: 'error', title: t('The relay does not work'), body: message });
    } finally {
      setRelayBusy(false);
      void refreshRelay();
    }
  };

  const removeRelay = async (forgetServer = false, noLogin = false): Promise<void> => {
    const users = relay?.nodeIds.length ?? 0;
    const ok = await confirm({
      title: forgetServer ? t('Remove the relay only here?') : t('Remove the relay?'),
      body: [
        noLogin ? t('The login of the server is not saved. To clean the server too, press Repair, enter the login, then remove the relay.') : '',
        forgetServer ? t('The server is not cleaned. Delete it at your provider.') : t('The tunnel is taken off the server and this computer. The server itself stays rented until you cancel it.'),
        users > 0 ? t('Your nodes on it get the public address of this connection back and restart. Users cannot reach them if your provider blocks incoming connections.') : '',
      ].filter(Boolean).join(' '),
      confirmLabel: t('Remove relay'),
      tone: 'danger',
    });
    if (!ok) return;
    setRelayBusy(true);
    try {
      const r = await window.api.relay.remove({ forgetServer });
      if (r.ok) pushToast({ tone: r.error ? 'warn' : 'success', title: t('Relay removed'), body: r.error && t(r.error) });
      else {
        pushToast({ tone: 'error', title: t('The relay was not removed'), body: r.error && t(r.error) });
        setRelayBusy(false);
        // Only the server stands in the way: without it the relay can still be taken off this computer.
        if (!forgetServer && r.serverFailed) return await removeRelay(true, loginMissing(r.error));
      }
    } catch (err) {
      pushToast({ tone: 'error', title: t('The relay was not removed'), body: (err as Error).message });
    } finally {
      setRelayBusy(false);
      void refreshRelay();
    }
  };

  const f = status?.facts;
  const v = status?.verdict;
  const outside = status?.outside;
  const hasRelay = !!relay?.relay;
  // Until the status is here, a relay that exists must not look like none.
  const relayLoading = !preview && !!wallet?.address && !relay && !relayUnread;
  const canOpen = v?.code === 'ports' && !!f?.router?.wanIp;
  const openRelaySetup = () => wallet?.address ? setSetup(true) : navigate({ name: 'wallet-setup' });

  return (
    <div className="sy-page nw-page data-page">
      <PageHeader title={t('Network')} right={<>
        {preview && <span className="sy-tag sy-tone-accent">{t('Simulation')}</span>}
        <button type="button" className="btn btn-secondary" onClick={() => {
          if (!preview) liveList.current = { search: portSearch, page: portPager.page };
          setPortSearch(preview ? liveList.current.search : '');
          portPager.setPage(preview ? liveList.current.page : 0);
          setPreview(!preview);
        }}>
          {preview ? t('Exit preview') : t('Preview reachable connection')}
        </button>
        {!preview && <button type="button" className="btn btn-secondary" disabled={reading} onClick={() => { void read(true); void refreshRelay(); }}>
          <MIcon name="refresh" size={14} />{reading ? t('Reading') : t('Check again')}
        </button>}
      </>} />

      {!preview && failed && <section className="card nw-verdict sy-tone-red" role="alert"><MIcon name="error" size={26} /><div><h2>{t('The network could not be read')}</h2><p>{t(failed)}</p></div></section>}
      {!status && !failed && (
        <section className="card nw-verdict sy-tone-off" role="status">
          <span className="sy-spin" aria-hidden />
          <div><h2>{t('Reading your network')}</h2><p>{t('Asking the router and looking up the public address. This takes a few seconds.')}</p></div>
        </section>
      )}

      {f && v && (
        <>
          <section className={`card nw-verdict sy-tone-${VERDICT_TONE[v.code]}`}>
            <MIcon name={VERDICT_ICON[v.code]} size={26} />
            <div>
              <h2>{t(v.title)}</h2>
              <p>{t(v.body)}</p>
              {!v.sure && v.code !== 'unknown' && <p className="sy-caption">{t('Test a public port to see whether this network accepts incoming connections.')}</p>}
              {(v.code === 'carrier' || v.code === 'closed') && relay?.state === 'working' && <p className="nw-fixed"><MIcon name="check" size={14} />{t('Your relay gets around this.')}</p>}
              <div className="nw-actions">
                {v.code === 'reachable' && outside?.state === 'open' && outside.host === f.publicIp && (
                  <dl className="nw-check-result">
                    <div><dt>{t('Public address')}</dt><dd><bdi>{outside.host}</bdi></dd></div>
                    <div><dt>{t('Port')}</dt><dd><bdi>TCP {outside.port}</bdi></dd></div>
                  </dl>
                )}
                {canOpen && <button type="button" className="btn btn-primary" disabled={routerBusy} onClick={() => void openPorts(localProbe.range)}>{routerBusy ? t('Opening') : t('Open ports on the router')}</button>}
                {(v.code === 'carrier' || v.code === 'closed' || v.code === 'two-routers' || v.code === 'unknown') && !hasRelay && (
                  <button type="button" className={`btn ${v.code === 'carrier' ? 'btn-primary' : 'btn-secondary'}`} onClick={openRelaySetup}>{t('Set up a relay')}</button>
                )}
                {v.code === 'carrier' && <button type="button" className="btn btn-secondary" onClick={() => navigate({ name: 'deploy-ssh' })}>{t('Deploy on a server instead')}</button>}
                {v.code !== 'offline' && v.code !== 'vpn' && v.code !== 'reachable' && (
                  <button type="button" className="btn btn-secondary" disabled={checking !== null} onClick={() => void checkPort(localProbe)}>
                    {checking !== null ? t('Testing port') : t('Test public port')}
                  </button>
                )}
                {(v.code === 'reachable' || v.code === 'direct' || v.code === 'ports') && rows.length === 0 && (
                  <button type="button" className="btn btn-secondary" onClick={() => navigate({ name: 'deploy-local' })}>{t('Deploy locally')}</button>
                )}
              </div>
            </div>
          </section>

          <DetailsCard f={f} code={v.code} />
        </>
      )}

      <div className="sy-grid nw-tools">
        <section className="card sy-card nw-tool" aria-labelledby="nw-node-ports-title">
          <header className="card-header sy-head">
            <div className="nw-tool-heading">
              <h2 className="card-title" id="nw-node-ports-title">{t('Node ports')}</h2>
              <span className="nw-node-count">{fmtCount(nodeCount)}</span>
              <InfoTip text={t('Tests the first TCP port in each node’s range.')} align="left" />
            </div>
            <input className="field-input nw-port-search" type="search" aria-label={t('Search nodes')} placeholder={t('Search nodes')}
              value={portSearch} onChange={event => { setPortSearch(event.target.value); portPager.setPage(0); }} />
          </header>
          <div className="nw-port-list" role="group" aria-label={t('Node ports')} tabIndex={0} data-full-page={portPager.fullPage || undefined}
            key={`${portPager.page}:${portPager.pageSize}:${query}`}>
            {servers.length > 0 && localPage.length > 0 && <div className="nw-group sy-label">{t('This computer')}</div>}
            {portPager.total === 0 && <p className="nw-empty sy-caption" role="status">{portsStatus === 'loading' ? t('Loading')
              : portsStatus === 'unavailable' ? t('The node list could not be read') : nodeCount ? t('No nodes match.') : !wallet?.address && !preview ? t('No wallet yet') : t('No nodes yet.')}</p>}
            {status && !portsStatus && nodeCount === 0 && !query && portPager.page === 0 && <PortList rows={[nextNode]} results={checked} checking={checking} onCheck={checkPort} />}
            <PortList rows={localPage} fill={portPager.fullPage} relayState={relay?.state} results={checked} checking={preview ? null : checking} onCheck={preview ? undefined : checkPort} />
            {serverPage.length > 0 && <div className="nw-group sy-label">{t('Servers')}</div>}
            <PortList rows={serverPage} fill={portPager.fullPage} results={checked} checking={checking} onCheck={checkPort} />
            {(v?.code === 'ports' || v?.code === 'two-routers') && f?.gateway && (
              <div className="sy-foot sy-caption">
                {t('On the router, forward these ports, TCP and UDP, to {localIp}.', { localIp: f.localIp ?? t('this computer') })}{' '}
                <a className="sy-link" href={`http://${f.gateway}/`} target="_blank" rel="noreferrer">{t('Open the router page')}</a>
              </div>
            )}
          </div>
          <footer className="nw-ports-footer">
            <nav aria-label={t('Node ports')}><TablePager pager={portPager} compact status={portsStatus} /></nav>
          </footer>
        </section>

        <section className="card sy-card nw-tool nw-relay-card" aria-labelledby="nw-relay-title">
          <header className="card-header sy-head">
            <div className="nw-tool-heading">
              <MIcon name="device_hub" size={16} /><h2 className="card-title" id="nw-relay-title">{t('Relay')}</h2>
              {relay && <span className={`sy-tag sy-tone-${relay.state === 'working' ? 'green' : relay.state === 'none' || relay.state === 'docker-off' ? 'off' : 'red'}`}>
                {relay.state === 'working' ? t('Working') : relay.state === 'none' ? t('Not set') : relay.state === 'docker-off' ? t('Docker is off') : relay.state === 'ports-closed' ? t('Ports closed') : relay.state === 'damaged' ? t('Settings damaged') : t('Not connected')}</span>}
            </div>
            {!relay?.relay && !relayLoading && !relayUnread && (preview || wallet?.address) && <button type="button" className="btn btn-secondary btn-sm" disabled={preview} onClick={openRelaySetup}>{t('Set up a relay')}</button>}
          </header>
          <div className="nw-relay-body" role="group" aria-label={t('Relay')} tabIndex={0}>
            {relayLoading ? <p className="nw-relay-intro" role="status">{t('Checking')}</p> : relay?.relay ? (
              <>
                <dl className="nw-relay-metrics">
                  <Fact label={t('Address')} value={relay.relay.publicIp} mono />
                  <Fact label={t('Nodes using it')} value={String(relay.nodeIds.length)} />
                  {!relay.otherNodes && relay.receivedBytes !== undefined && <Fact label={t('Traffic since it started')} value={fmtBytes(relay.receivedBytes + (relay.sentBytes ?? 0))} />}
                  <Fact label={t('Port ranges')} value={fmtCount(relay.relay.ranges.length)} />
                </dl>
                <section className="nw-forwarded-ports" aria-labelledby="nw-forwarded-title">
                  <h3 id="nw-forwarded-title">{t('Ports')}</h3>
                  {relay.relay.ranges.length ? <ul>
                    {relay.relay.ranges.map(range => <li key={range.first}><bdi dir="ltr">{rangeText([range])}</bdi></li>)}
                  </ul> : <p className="sy-caption">{t('Not known')}</p>}
                </section>
              </>
            ) : relayUnread ? (
              <div className="nw-relay-intro" role="alert">
                <p>{t('Not available')}</p>
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => void refreshRelay()}>{t('Retry')}</button>
              </div>
            ) : !wallet?.address && !preview ? (
              <p className="nw-relay-intro" role="status">{t('No wallet yet')}</p>
            ) : (
              <>
                {relay?.state === 'damaged' && <p className="nw-note nw-bad" role="alert">{t('The saved relay settings are damaged. Set up the relay again with the same server.')}</p>}
                <p className="nw-relay-intro">{v?.code === 'reachable' ? t('A relay is optional here. Use one if you want users to connect through a server with a different public address.') : t('Use a relay when your provider blocks incoming connections or you cannot forward ports on your router.')}</p>
                <div className="nw-relay-help">
                  <h3>{t('How the relay works')}</h3>
                  <p>{t('A relay is a small server of yours with a public address. Users connect to it, and it passes their traffic to your node through a tunnel. Your node keeps running on this computer.')}</p>
                  <dl className="nw-relay-guide">
                    <div>
                      <dt>{t('Server and SSH access')}</dt>
                      <dd>{t('Have a Debian or Ubuntu server with a public IPv4 address and an SSH login ready. Keep Docker running on this computer.')}</dd>
                    </div>
                    <div>
                      <dt>{t('After setup')}</dt>
                      <dd>{t('Choose which local nodes use the relay. Each selected node restarts with the relay’s public address.')}</dd>
                    </div>
                  </dl>
                </div>
              </>
            )}
          </div>
          {relay?.relay && (
            <footer className="sy-foot nw-actions nw-relay-actions">
              <button type="button" className="btn btn-secondary btn-sm" disabled={relayBusy} onClick={() => void recheckRelay()}><MIcon name="refresh" size={14} />{relayBusy ? t('Working') : t('Check')}</button>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => setSetup(true)} disabled={relayBusy}><MIcon name="build" size={14} />{t('Repair')}</button>
              <InfoTip text={t('Check tests the tunnel and the forwarded ports. Use Repair if the relay stops working.')} label={t('Check and repair')} placement="above" align="left" />
              <button type="button" className="btn btn-ghost btn-sm" disabled={relayBusy} onClick={() => void removeRelay()}>{t('Remove')}</button>
            </footer>
          )}
        </section>
      </div>

      {!preview && setup && <RelaySetup relay={relay?.relay} onClose={() => setSetup(false)} onChanged={() => void refreshRelay()} />}
    </div>
  );
}

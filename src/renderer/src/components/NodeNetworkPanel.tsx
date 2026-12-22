import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { keepAnswer, keptAnswer } from '../lib/kept-answers';
import type { DeployedNode, RecoveryServerView } from '../../../shared/types';
import { rangeText, type NetworkFacts, type NetworkVerdictCode, type NodeNetwork } from '../../../shared/network';
import { t } from '../i18n';
import { countryName } from '../lib/country-name';
import { useApp } from '../store/app';
import { checkNodeFromOutside, readNetwork, readRelay, useNetwork } from '../store/network';
import { useNodeWay } from './ConnectLine';
import { CountryFlag } from './CountryFlag';
import { MIcon } from './MIcon';
import { Fact, NetworkFactsView, PortList, VERDICT_ICON, VERDICT_TONE, type PortRow } from './NetworkDetails';
import { ReconnectServersModal } from './ReconnectServersModal';

/** Nothing read yet, or nothing to read: every field keeps its place and says so. */
const NO_FACTS: NetworkFacts = { checkedAt: '', online: false, dns: [], route: [], ownRoute: [], missing: [] };

export function UnavailableNodeNetwork() {
  return <div className="nw-page nw-node">
    <section className="card nw-verdict sy-tone-off" role="status">
      <span className="nw-verdict-icon"><MIcon name="travel_explore" size={17} /></span>
      <div className="nw-node-verdict-copy"><h2>{t('No wallet yet')}</h2></div>
    </section>
    <section className="card sy-card nw-details" aria-label={t('Connection')}>
      <header className="card-header sy-head">
        <h2 className="card-title">{t('Connection')}</h2>
        <button type="button" className="btn btn-secondary btn-sm" disabled>
          <MIcon name="refresh" size={14} />{t('Check again')}
        </button>
      </header>
      <NetworkFactsView f={NO_FACTS} code="unknown" settled />
    </section>
    <div className="sy-grid nw-tools">
      <section className="card sy-card nw-tool" aria-label={t('Node ports')}>
        <header className="card-header sy-head"><h2 className="card-title">{t('Node ports')}</h2></header>
        <p className="nw-empty">{t('Not available')}</p>
      </section>
      <section className="card sy-card nw-tool" aria-label={t('Public address')}>
        <header className="card-header sy-head"><h2 className="card-title">{t('Public address')}</h2></header>
        <dl className="nw-facts nw-one">
          <Fact label={t('Address')} mono />
          <Fact label={t('Provider')} />
          <Fact label={t('Location')} />
          <Fact label={t('Network number (ASN)')} />
        </dl>
      </section>
    </div>
  </div>;
}

/** The Network tab of a node, here or on a server: the Network page, for the one connection this node uses. */
export function NodeNetworkPanel({ node }: { node: DeployedNode }) {
  const pushToast = useApp((s) => s.pushToast);
  const refreshNodes = useApp((s) => s.refreshNodes);
  const relay = useNetwork((s) => s.relay);
  const verdict = useNetwork((s) => s.status?.verdict);
  const lastCheck = useNetwork((s) => s.checks[node.id]);
  /** When the node was last seen not answering; 0 while it answers. */
  const downAt = useApp((s) => {
    const live = s.liveStatuses[node.id];
    return live?.serverDown || live?.answers === false ? live.checkedAt ?? Infinity : 0;
  });
  const serverOff = useApp((s) => s.liveStatuses[node.id]?.serverDown === true);
  // The last reading of this node shows at once after a reload and is read again underneath: the tab said
  // "Reading your network" for ~1.3 s on every visit (screen audit 2026-12-16).
  const keptKey = `node-network:${node.id}:${node.simulationState ?? ''}`;
  const [network, setNetwork] = useState<NodeNetwork | null>(() => keptAnswer<NodeNetwork>(keptKey) ?? null);
  const [failed, setFailed] = useState('');
  const [reading, setReading] = useState(true);
  const [checking, setChecking] = useState<string | null>(null);
  const [servers, setServers] = useState<RecoveryServerView[] | null>(null);
  const turn = useRef(0);
  const local = node.target === 'local';
  const way = useNodeWay(node.remoteUrl);

  const read = useCallback(async (fresh: boolean) => {
    const mine = ++turn.current;
    setReading(true);
    setFailed('');
    if (local) void readRelay().catch((err: unknown) => console.warn('relay status not read', err));
    try {
      const found = await window.api.network.node(node.id, fresh);
      // The same reading for the banner here, the Network page and the sidebar.
      if (local) void readNetwork(false, true).catch((err: unknown) => console.warn('network status not read', err));
      if (found) keepAnswer(keptKey, found);
      if (mine === turn.current) setNetwork(found);
    } catch (err) {
      if (mine === turn.current) setFailed((err as Error).message);
    } finally {
      if (mine === turn.current) setReading(false);
    }
  }, [node.id, node.remoteUrl, local, keptKey]);

  useEffect(() => {
    setNetwork(keptAnswer<NodeNetwork>(keptKey) ?? null);
    void read(false);
    return () => { turn.current++; };
  }, [read, keptKey]);

  // The server was reconnected while this page was open.
  const noLogin = network?.problem?.code === 'login';
  useEffect(() => {
    if (!noLogin) return;
    window.api.nodes.sshConnected(node.id).then((connected) => { if (connected) void read(false); }, (err: unknown) => console.warn('server login not read', err));
  }, [noLogin, node, read]);

  const checkPort = async () => {
    setChecking(node.id);
    try {
      await checkNodeFromOutside(node.id);
    } catch (err) {
      pushToast({ tone: 'error', title: t('Port test failed'), body: t((err as Error).message) });
    } finally {
      setChecking(null);
    }
  };
  const openReconnect = async () => {
    const host = node.host ?? '';
    const known = await window.api.nodes.recoveryServers().catch((err: unknown) => {
      console.warn('servers not read', err);
      return [];
    });
    // This server is in the list in any case: the window opens with it selected.
    const listed = known.some((one) => one.host.toLowerCase() === host.toLowerCase() && one.port === (node.sshPort ?? 22));
    setServers(listed || !host ? known : [{ host, port: node.sshPort ?? 22, pendingRemoval: !!node.removalStage, listedWaiting: 1, discovered: 0, connected: false }, ...known]);
  };

  const address = network?.address || node.remoteUrl || node.host;
  const ports = rangeText([{ first: node.port, last: node.port + (node.portCount ?? 5) - 1 }]);
  const viaRelay = local && !!relay?.relay && node.remoteUrl === relay.relay.publicIp;
  const relayDown = viaRelay && relay?.state !== 'working' && relay?.state !== 'docker-off';
  // An answer for an address the node no longer publishes says nothing about this one, and an "open" from before the node went down is over.
  const check = lastCheck && (!network?.address || lastCheck.host === network.address) && !(lastCheck.state === 'open' && Date.parse(lastCheck.at) < downAt) ? lastCheck : undefined;
  // "Reachable" stands for this node's own port here, not for another one on the same connection.
  const code: NetworkVerdictCode = check?.state === 'open' ? 'reachable'
    : viaRelay || !network || network.code === 'reachable' ? 'unknown' : network.code;
  const row: PortRow = {
    id: node.id, name: t('First port {port}', { port: node.port }), host: address,
    range: { first: node.port, last: node.port + (node.portCount ?? 5) - 1 }, viaRelay: false,
  };
  const found = network?.facts ?? NO_FACTS;
  const facts = local && network ? found : { ...found, publicIp: found.publicIp ?? address };
  const unread = !network || !!network.problem;

  const again = <button type="button" className="btn btn-primary" disabled={reading} onClick={() => void read(true)}>{reading ? t('Reading') : t('Try again')}</button>;
  const reconnect = noLogin && !serverOff && (
    <button type="button" className="btn btn-primary btn-sm" onClick={() => void openReconnect()}>
      <MIcon name="link" size={14} />{t('Reconnect server')}
    </button>
  );
  const outside = (
    <button type="button" className="btn btn-secondary" disabled={checking !== null} onClick={() => void checkPort()}>
      {checking ? t('Testing port') : t('Test public port')}
    </button>
  );
  const banner: { tone: 'green' | 'yellow' | 'red' | 'off'; icon?: string; title: string; body: string; actions?: ReactNode } | null =
    !network && !failed ? { tone: 'off', title: local ? t('Reading your network') : t('Reading the server’s network'), body: t('This takes a few seconds.') }
    // Before every other reason: no login, firewall rule or router setting helps while the server is off.
    : serverOff ? { tone: 'off', icon: 'cloud_off', title: t('This server is off'), body: t('Its network is read again when the server is on.'), actions: again }
    : failed ? { tone: 'yellow', icon: 'signal_disconnected', title: t('The network could not be read'), body: t(failed), actions: again }
    : noLogin ? null
    : network?.problem ? {
      tone: 'yellow', icon: 'signal_disconnected', title: t('The server’s network could not be read'),
      body: t(network.problem.message ?? ''), actions: <>{again}{outside}</>,
    }
    : relayDown ? { tone: 'red', icon: 'lan', title: way.title, body: t('Users cannot reach a node here until the relay is repaired.') }
    : check?.state === 'open' ? { tone: 'green', icon: 'check_circle', title: t('Public port reachable'), body: t('The test reached {address} on TCP port {port}.', { address: check.host, port: check.port }) }
    : check?.state === 'closed' ? {
      tone: 'red', icon: 'block', title: t('Public port unreachable'),
      body: local ? t('Forward TCP and UDP ports {ports} on your router, or use a relay.', { ports })
        : t('Allow TCP and UDP ports {ports} in your server provider’s firewall.', { ports }),
      actions: outside,
    }
    : local && !viaRelay && verdict && verdict.code !== 'unknown' && verdict.code !== 'reachable' ? {
      tone: VERDICT_TONE[verdict.code], icon: VERDICT_ICON[verdict.code], title: t(verdict.title), body: t(verdict.body), actions: outside,
    }
    : check?.state === 'unknown' ? {
      tone: 'off', icon: 'travel_explore', title: t('Port test inconclusive'), body: t('Run the test again to confirm public reachability.'), actions: outside,
    }
    : { tone: 'off', icon: 'travel_explore', title: t('Public port not tested'), body: t('Test whether a connection from the internet can reach this node’s first TCP port.'), actions: outside };

  const place = [facts.city, facts.country && countryName(facts.country.toUpperCase())].filter(Boolean).join(', ');

  return (
    // loading-region while busy: a designed, announced wait (aria-busy on the region), not a silent loader.
    <div className={`nw-page nw-node${reading ? ' loading-region' : ''}`} aria-busy={reading}>
      {banner && <section className={`card nw-verdict sy-tone-${banner.tone}`} role={banner.tone === 'yellow' || banner.tone === 'red' ? 'alert' : 'status'}>
        {banner.icon ? <span className="nw-verdict-icon"><MIcon name={banner.icon} size={17} /></span> : <span className="sy-spin" aria-hidden />}
        <div className="nw-node-verdict-copy">
          <h2>{banner.title}</h2>
          {banner.body && <p>{banner.body}</p>}
        </div>
        {banner.actions && <div className="nw-actions">{banner.actions}</div>}
      </section>}

      <section className={`card sy-card nw-details${unread ? ' is-unread' : ''}`} aria-labelledby="node-network-title">
        <header className="card-header sy-head">
          <div className="nw-tool-heading">
            <h2 className="card-title" id="node-network-title">{t('Connection')}</h2>
            <span className="sy-caption">{local ? way.title : t('Directly to the server')}</span>
          </div>
          <div className="nw-actions">
            {reconnect}
            <button type="button" className="btn btn-secondary btn-sm" disabled={reading} onClick={() => void read(true)}>
              <MIcon name="refresh" size={14} />{reading ? t('Reading') : t('Check again')}
            </button>
          </div>
        </header>
        <NetworkFactsView f={facts} code={code} server={!local} settled={!reading}
          relay={viaRelay && relay?.relay ? { ip: relay.relay.publicIp, down: relayDown } : undefined} />
      </section>

      <div className="sy-grid nw-tools">
        <section className="card sy-card nw-tool" aria-labelledby="node-ports-title">
          <header className="card-header sy-head"><h2 className="card-title" id="node-ports-title">{t('Node ports')}</h2></header>
          <PortList rows={[row]} results={check ? { [node.id]: check } : {}} checking={checking} onCheck={checkPort} />
          <footer className="nw-ports-footer"><p className="sy-caption">{t('Tests the first TCP port in each node’s range.')}</p></footer>
        </section>
        <section className="card sy-card nw-tool" aria-labelledby="node-address-title">
          <header className="card-header sy-head"><h2 className="card-title" id="node-address-title">{t('Public address')}</h2></header>
          <dl className="nw-facts nw-one">
            <Fact label={t('Address')} value={address && <bdi>{address}</bdi>} mono />
            <Fact label={t('Provider')} value={viaRelay ? t('Your relay server') : facts.provider} wait={reading && !network} />
            <Fact label={t('Location')} value={!viaRelay && place && <span className="nw-place"><CountryFlag code={facts.country} />{place}</span>} wait={reading && !network} />
            <Fact label={t('Network number (ASN)')} value={!viaRelay && facts.asn ? `AS${facts.asn}` : undefined} wait={reading && !network} />
          </dl>
        </section>
      </div>

      {servers && (
        <ReconnectServersModal open servers={servers} initialHost={node.host ?? ''} initialPort={node.sshPort ?? 22} onClose={() => setServers(null)}
          onFinished={() => { void refreshNodes(); void read(true); }} />
      )}
    </div>
  );
}

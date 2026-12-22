import type { ReactNode } from 'react';
import { isCarrierIp, isPrivateIp, rangeText, type NetworkFacts, type NetworkVerdictCode, type OutsideCheck, type PortRange, type RelayStatus } from '../../../shared/network';
import { fixed, t } from '../i18n';
import { MIcon } from './MIcon';
import '../screens/system.css';
import '../screens/network.css';

// Shared by the Network page and the Network tab of a node, so both always look the same.

export const VERDICT_TONE: Record<NetworkVerdictCode, 'green' | 'yellow' | 'red' | 'off'> = {
  reachable: 'green', direct: 'green', ports: 'yellow', 'two-routers': 'yellow', carrier: 'red', closed: 'red', vpn: 'yellow', unknown: 'off', offline: 'red',
};
export const VERDICT_ICON: Record<NetworkVerdictCode, string> = {
  reachable: 'check_circle', direct: 'check_circle', ports: 'router', 'two-routers': 'router', carrier: 'block', closed: 'block', vpn: 'vpn_lock', unknown: 'help', offline: 'cloud_off',
};

export interface PortRow {
  id: string;
  name: string;
  /** A server's address; absent for a node on this computer. */
  host?: string;
  /** On a server: its provider’s firewall may close the ports. */
  onServer?: boolean;
  range: PortRange;
  viaRelay: boolean;
}

// ─── Nodes and their ports ───

export function PortList({ rows, fill, relayState, results, checking, onCheck }: { rows: PortRow[]; fill?: boolean; relayState?: RelayStatus['state']; results: Record<string, OutsideCheck>; checking: string | null; onCheck?: (row: PortRow) => Promise<void> }) {
  if (!rows.length) return null;
  return (
    <ul className="nw-ports" style={fill ? { flexGrow: rows.length } : undefined}>
      {rows.map((r) => {
        const o = results[r.id];
        const ports = t('Ports {ports}, TCP and UDP', { ports: rangeText([r.range]) });
        return (
          <li key={r.id}>
            <div className="nw-port-detail">
              <div className="sy-text row-text" dir="auto" title={r.name}>{r.name}</div>
              <div className="sy-caption row-text" title={r.host ? `${r.host}, ${ports}` : ports}>
                {r.host && <><bdi>{r.host}</bdi>{', '}</>}
                <span>{ports}</span>
              </div>
              {o?.error && <div className="sy-caption">{t(o.error)}</div>}
              {o?.state === 'closed' && r.onServer && <div className="sy-caption">{t('Allow TCP and UDP ports {ports} in your server provider’s firewall.', { ports: rangeText([r.range]) })}</div>}
            </div>
            <div className="nw-port-actions">
              {r.viaRelay ? <span className={`sy-tag sy-tone-${relayState === 'working' ? 'green' : 'red'}`}>{relayState === 'working' ? t('Through the relay') : relayState === 'ports-closed' ? t('Relay ports closed') : t('Relay not connected')}</span> : (
                <>
                  {o && <span className={`sy-tag sy-tone-${o.state === 'open' ? 'green' : o.state === 'closed' ? 'red' : 'off'}`} title={o.tried.join(', ')}>
                    {o.state === 'open' ? t('Port open') : o.state === 'closed' ? t('Port unreachable') : o.tried.length ? t('Inconclusive') : t('Test unavailable')}</span>}
                  <button type="button" className="btn btn-secondary btn-sm" disabled={!onCheck || checking !== null} onClick={() => void onCheck?.(r)}>{checking === r.id ? t('Testing port') : t('Test public port')}</button>
                </>
              )}
            </div>
          </li>
        );
      })}
    </ul>
  );
}

// ─── The way to the internet ───

interface ViewProps {
  f: NetworkFacts;
  code: NetworkVerdictCode;
  /** The facts are of a server, not of this computer. */
  server?: boolean;
  /** Users come in through this relay. */
  relay?: { ip: string; down: boolean };
  /** Reading has ended: what is missing now stays missing. */
  settled?: boolean;
}

function NetworkPath({ f, code, server, relay }: ViewProps) {
  const way = f.route.length ? f.route : f.ownRoute;
  const second = way.find((h) => h.ttl === 2)?.ip;
  const homeSecond = !!second?.startsWith('192.168.');
  const provider = way.filter((h) => h.ttl > (homeSecond ? 2 : 1) && (isPrivateIp(h.ip) || isCarrierIp(h.ip))).map((h) => h.ip!);
  const stops: { icon: string; label: string; detail?: string; addressLabel?: string; title?: string; blocked?: boolean }[] = [
    { icon: server ? 'dns' : 'computer', label: server ? t('Server') : t('This computer'), detail: f.localIp, addressLabel: t('Local address') },
    ...(!server && (f.gateway || !f.checkedAt) && code !== 'direct' ? [{ icon: 'router', label: t('Router'), detail: f.gateway, addressLabel: t('Router address'), title: f.router?.wanIp ? `${t('Router’s internet address')}: ${f.router.wanIp}` : undefined }] : []),
    ...(homeSecond ? [{ icon: 'router', label: t('Second router'), detail: second, blocked: code === 'two-routers' }] : []),
    { icon: 'cell_tower', label: t('Provider'), detail: [f.provider ?? provider[0], f.country].filter(Boolean).join(', ') || undefined, blocked: code === 'carrier' },
    ...(relay ? [{ icon: 'lan', label: t('Relay'), detail: relay.down ? t('Not connected') : t('Working'), blocked: relay.down }] : []),
    { icon: 'public', label: t('Internet'), detail: relay?.ip ?? f.publicIp, addressLabel: t('Public address') },
  ];
  return (
    <section className="nw-path" aria-label={t('Way to the internet')}>
      {stops.map((s, i) => (
        <div key={i} className={`nw-stop${s.blocked ? ' is-blocked' : ''}`}>
          <MIcon name={s.icon} size={20} />
          <div className="sy-label">{s.label}</div>
          <div className={`nw-stop-value${s.detail ? '' : ' nw-missing'}`} dir="auto" title={s.title}>{s.addressLabel && <span className="sr-only">{s.addressLabel} </span>}{s.detail ?? '—'}</div>
          {s.blocked && <div className="nw-stop-note">{t('Incoming stops here')}</div>}
          {code === 'reachable' && s.icon === 'public' && <div className="nw-stop-note nw-stop-open">{t('Reachable')}</div>}
        </div>
      ))}
    </section>
  );
}

// ─── Everything that was read ───

export function Fact({ label, value, mono, wait, className }: { label: string; value?: ReactNode; mono?: boolean; wait?: boolean; className?: string }) {
  return <div className={className}><dt className="sy-label">{label}</dt><dd className={wait || !value ? 'sy-text nw-missing' : mono ? 'sy-mono' : 'sy-text'}>{wait ? t('Reading') : value || t('Not known')}</dd></div>;
}

/** The path and the eight fields, for this computer and for a node’s server. */
export function NetworkFactsView({ f, code, server, relay, settled }: ViewProps) {
  const d = f.details;
  const a = f.adapter;
  const wait = !d && !settled;
  const kind = a && (a.kind === 'wired' ? t('Cable') : a.kind === 'wireless' ? t('Wi-Fi') : a.kind === 'tunnel' ? t('VPN') : a.name);
  const speed = a?.speedMbps ? (a.speedMbps >= 1000 ? `${fixed(a.speedMbps / 1000, 2)} Gbit/s` : `${a.speedMbps} Mbit/s`) : undefined;
  return (
    <>
      <NetworkPath f={f} code={code} server={server} relay={relay} />
      <dl className="nw-details-facts">
        <Fact label={t('Connection')} value={[kind, a?.wifiName].filter(Boolean).join(', ')} wait={wait} />
        <Fact label={t('Link speed')} value={speed} wait={wait} />
        {server ? <Fact label={t('Largest packet (MTU)')} value={a?.mtu && `${a.mtu} B`} wait={wait} />
          : <Fact label={t('Wi-Fi signal')} value={a?.signalPercent !== undefined ? `${a.signalPercent} %` : d && '—'} wait={wait} />}
        <Fact label={t('Delay to the internet')} value={f.latencyMs === undefined ? undefined : `${f.latencyMs} ms`} wait={wait && !f.checkedAt} />
      </dl>
      <dl className="nw-details-facts">
        <Fact label={t('DNS servers')} value={f.dns.slice(0, 3).join(', ')} mono wait={wait && !f.checkedAt} />
        <Fact label={t('IPv6')} value={!d ? undefined : d.ipv6 ? (d.ipv6Works ? t('Works') : t('Address, no connection')) : t('None')} wait={wait} />
        <Fact label={t('Outgoing UDP')} value={d?.udp === 'same' ? t('Works') : d?.udp === 'changes' ? t('Works, port changes per target') : d?.udp === 'blocked' ? t('Blocked') : undefined} wait={wait} />
        <Fact label={t('Firewall')} value={d?.firewall ? !d.firewall.name ? t('None') : `${d.firewall.name}, ${d.firewall.on ? t('on') : t('off')}` : undefined} wait={wait} />
      </dl>
    </>
  );
}

export function DetailsCard({ f, code }: { f: NetworkFacts; code: NetworkVerdictCode }) {
  return <section className="card sy-card nw-details" aria-label={t('Connection')}><NetworkFactsView f={f} code={code} /></section>;
}

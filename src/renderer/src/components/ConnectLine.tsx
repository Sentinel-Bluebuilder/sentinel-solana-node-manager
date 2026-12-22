import { useState } from 'react';
import { MIcon } from './MIcon';
import { RelaySetup } from './RelaySetup';
import { useApp } from '../store/app';
import { readNetwork, readRelay, useNetwork } from '../store/network';
import { nodeWay, type NodeWay } from '../../../shared/network';
import { t } from '../i18n';
import '../screens/network.css';

// ─── How do users get to a node on this computer? ───
// The same answer before the deploy, during it and on the node's page.

const LOOK: Record<NodeWay, { icon: string; tone: 'green' | 'yellow' | 'red' | 'off' }> = {
  relay: { icon: 'swap_calls', tone: 'green' },
  'relay-down': { icon: 'warning', tone: 'red' },
  blocked: { icon: 'warning', tone: 'red' },
  direct: { icon: 'check_circle', tone: 'green' },
  ports: { icon: 'router', tone: 'yellow' },
  other: { icon: 'public', tone: 'off' },
  unknown: { icon: 'help', tone: 'off' },
};

/** `host`: the address the node publishes; empty = the one a deploy would choose. */
export function useNodeWay(host?: string): { way: NodeWay; title: string } {
  const { status, relay } = useNetwork();
  const way = nodeWay(status, relay, host?.trim());
  const title = way === 'relay' ? t('Through your relay, {ip}', { ip: relay?.relay?.publicIp ?? '' })
    : way === 'relay-down' ? (relay?.state === 'ports-closed' ? t('Relay ports closed') : t('Relay not connected'))
    : way === 'blocked' ? t('Users cannot connect')
    : way === 'direct' ? t('Directly to this computer')
    : way === 'ports' ? t('Directly, once the router’s ports are open')
    : way === 'other' ? t('Through {host}', { host: host?.trim() ?? '' })
    : status ? t('Not known yet') : t('Reading your network');
  return { way, title };
}

export function ConnectLine({ host, ports }: { host?: string; ports?: string }) {
  const { navigate, wallet } = useApp();
  const { status, relay } = useNetwork();
  const [setup, setSetup] = useState(false);
  const { way, title } = useNodeWay(host);
  const body = way === 'relay' ? t('Your relay server passes users on to this computer.')
    : way === 'relay-down' ? (relay?.state === 'ports-closed'
      ? t('The relay is connected, but its server does not let users in. Press Repair to see what is closed.')
      : t('Users cannot reach a node here until the relay is repaired.'))
    : way === 'blocked' ? (status?.verdict.code === 'carrier'
      ? t('Your provider blocks incoming connections. A relay gets around this.')
      : t('The public port test could not connect. Forward the node’s ports on your router, or use a relay.'))
    : way === 'direct' ? t('No relay is needed.')
    : way === 'ports' ? (ports ? t('Forward ports {ports}, TCP and UDP, to this computer.', { ports }) : t('Forward the node’s ports, TCP and UDP, to this computer.'))
    : way === 'other' ? t('Make sure this address leads to this computer.')
    : status ? t(status.verdict.title) : '';
  const refresh = () => Promise.all([readNetwork(), readRelay()]).catch((err: unknown) => console.warn('connection not read', err));
  const openSetup = () => (wallet?.address ? setSetup(true) : navigate({ name: 'wallet-setup' }));
  return (
    <div className={`nw-way sy-tone-${LOOK[way].tone}`} role="status">
      <MIcon name={LOOK[way].icon} size={20} aria-hidden />
      <div className="nw-way-text">
        <div className="sy-caption">{t('How users connect')}</div>
        <div className="nw-way-title">{title}</div>
        {body && <div className="sy-caption">{body}</div>}
      </div>
      <div className="nw-actions">
        {way === 'blocked' && <button type="button" className="btn btn-primary btn-sm" onClick={openSetup}>{t('Set up a relay')}</button>}
        {way === 'relay-down' && <button type="button" className="btn btn-primary btn-sm" onClick={openSetup}>{t('Repair')}</button>}
        {way === 'blocked' && <button type="button" className="btn btn-secondary btn-sm" onClick={() => navigate({ name: 'deploy-ssh' })}>{t('Deploy on a server instead')}</button>}
        {(way === 'ports' || way === 'unknown') && status && <button type="button" className="btn btn-secondary btn-sm" onClick={() => navigate({ name: 'network' })}>{t('Open Network')}</button>}
      </div>
      {setup && <RelaySetup relay={relay?.relay} onClose={() => setSetup(false)} onChanged={() => void refresh()} />}
    </div>
  );
}

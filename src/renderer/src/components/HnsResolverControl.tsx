import { useState } from 'react';
import { Switch } from './Switch';
import { InfoTip } from './InfoTip';
import { useApp } from '../store/app';
import type { DeployedNode, NodeLiveStatus } from '../../../shared/types';
import { msg, t } from '../i18n';

/** Plain-words explanation shown behind the "?" next to every HNS switch. */
export const HNS_HELP =
  msg('With this on, your node answers every DNS lookup its users make, whatever DNS server their device uses. Names under the usual top-level domains (.com, .org, country codes) are sent to Cloudflare DNS (1.1.1.1). All other names are looked up on the Handshake (HNS) blockchain, so users can open Handshake sites. The node downloads Handshake’s block headers once (about 210 MB, a few minutes) and then about 1 MB an hour. It needs outbound TCP to Handshake peers. Memory: about 160 MB during the first sync, then about 20 MB. Off by default; you can change it later on the node’s page.');

/** Deploy-page switch: "HNS Resolver" + the "?" help. */
export function HnsDeploySwitch({ checked, onChange }: { checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <Switch checked={checked} onChange={onChange} label={t('HNS Resolver')} />
      <InfoTip text={t(HNS_HELP)} label={t('What is the HNS Resolver?')} />
    </span>
  );
}

/** What the node's HNS resolver is doing right now, from the record + the last live probe. */
export function hnsState(node: DeployedNode, status: NodeLiveStatus | null): {
  label: string;
  tone: 'ok' | 'warn' | 'err' | 'muted';
} {
  if (!node.handshakeDns) return { label: t('Off'), tone: 'muted' };
  if (node.hnsdError) return { label: t('Not running'), tone: 'err' };
  // A restart or protocol switch recreates the container: the last probe is stale until it settles.
  if (status?.configChange) return { label: t('Restarting'), tone: 'warn' };
  // 0.3.1 images route users' DNS through the node; older images run hnsd for the node only.
  if (status?.hnsdRunning === true && status.hnsRouting === true) {
    // 0.3.5+: "running" alone doesn't mean HNS names resolve; the chain must be synced.
    const s = status.hnsSync;
    if (s?.state === 'stalled')
      return {
        label:
          s.height === undefined
            ? t('Not syncing: no Handshake peers. Allow outbound TCP from the node.')
            : t('Not syncing: no new block for {Math} min. Allow outbound TCP from the node.', { Math: Math.floor((s.ageSec ?? 0) / 60) }),
        tone: 'err',
      };
    if (s?.state === 'starting') return { label: t('Starting, connecting to Handshake peers'), tone: 'warn' };
    if (s?.state === 'syncing') return { label: t('Syncing the Handshake chain, {percent}%', { percent: s.percent ?? 0 }), tone: 'warn' };
    // NM-C9-4: older image: works, but misses later HNS fixes (Hysteria2 users, sync status).
    if (status.hnsImageOutdated) return { label: t('Routing users’ DNS, Restart to update the node image (HNS fixes)'), tone: 'warn' };
    return { label: t('Routing users’ DNS'), tone: 'ok' };
  }
  if (status?.hnsdRunning === true) return { label: t('Running, users not routed (Restart to update the node image)'), tone: 'warn' };
  if (status?.hnsdRunning === false) return { label: t('Not running'), tone: 'err' };
  return { label: t('On'), tone: 'muted' }; // enabled, not probed yet (node stopped or first poll)
}

const CHIP: Record<'ok' | 'warn' | 'err' | 'muted', string> = {
  ok: 'chip chip-ok',
  warn: 'chip chip-warn',
  err: 'chip chip-err',
  muted: 'chip chip-muted',
};

/** Small chip for headers: shown only while the resolver is on. */
export function HnsChip({ node, status }: { node: DeployedNode; status: NodeLiveStatus | null }) {
  if (!node.handshakeDns) return null;
  const s = hnsState(node, status);
  return (
    <span className={CHIP[s.tone]} title={t('HNS resolver: {label}', { label: t(s.label) })} style={{ fontSize: 11, padding: '4px 8px' }}>
      {t('HNS: {label}', { label: t(s.label) })}
    </span>
  );
}

/**
 * HNS resolver row for the node page: status + a switch that turns hnsd on or off.
 * The change edits the node config and restarts the daemon, so it asks first.
 */
export function HnsResolverControl({ node, status }: { node: DeployedNode; status: NodeLiveStatus | null }) {
  const { pushToast, refreshNodes, confirm } = useApp();
  const [busy, setBusy] = useState(false);
  const s = hnsState(node, status);
  const enabled = Boolean(node.handshakeDns);
  // The switch restarts the node: on a closed account that would start it again, and before the chain has answered
  // nobody knows whether it is closed (screen audit 2026-12-16: a closed node offered "The node restarts").
  const closed = status?.chainStatus === 'not-found';
  const unread = !status && Boolean(node.registeredOnChain);
  const blocked = Boolean(node.removalStage) || closed || unread;
  const blockedWhy = node.removalStage ? t('This node is being removed.')
    : closed ? t('This node account is closed, so the node cannot restart with the resolver.')
    : unread ? t('Checking the node on chain.') : undefined;

  const toggle = async (next: boolean) => {
    const ok = await confirm({
      title: next ? t('Turn on the HNS resolver?') : t('Turn off the HNS resolver?'),
      body: node.status === 'offline'
        ? t('The node starts with the new setting.')
        : t('The node restarts. Open sessions drop for a few seconds and reconnect.'),
      tone: 'info',
      confirmLabel: next ? t('Turn on') : t('Turn off'),
    });
    if (!ok) return;
    setBusy(true);
    try {
      const r = await window.api.nodes.setHandshakeDns({ nodeId: node.id, enabled: next });
      if (!r.ok) throw new Error(r.error);
      pushToast({ title: (next ? t('HNS resolver on') : t('HNS resolver off')), body: node.status === 'offline' ? t('The node starts with the new setting.') : next ? t('The resolver is running.') : t('The resolver is stopped.'), tone: 'success' });
    } catch (e) {
      pushToast({ title: t('HNS resolver change failed'), body: (e as Error).message, tone: 'error' });
    } finally {
      setBusy(false);
      await refreshNodes();
    }
  };

  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center gap-2 flex-wrap">
        <Switch
          checked={enabled}
          onChange={(v) => void toggle(v)}
          disabled={busy || blocked}
          label={busy ? t('Applying') : enabled ? t('On') : t('Off')}
          title={blockedWhy}
        />
        {enabled && <span className={CHIP[s.tone]} style={{ fontSize: 11, padding: '4px 8px' }}>{t(s.label)}</span>}
        <InfoTip text={t(HNS_HELP)} label={t('What is the HNS Resolver?')} align="left" />
      </div>
      {enabled && node.hnsdError && (
        <div className="text-[11px] whitespace-pre-wrap" style={{ color: 'var(--red)' }} role="alert">
          {node.hnsdError}
        </div>
      )}
    </div>
  );
}

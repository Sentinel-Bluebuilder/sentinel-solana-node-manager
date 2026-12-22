import { canWithdraw, unreadRevenueText, withdrawableText } from '../lib/claim';
import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import type { DeployedNode } from '../../../shared/types';
import { PageHeader } from '../components/PageHeader';
import { QRCode } from '../components/QRCode';
import { MIcon } from '../components/MIcon';
import { WalletPhrase } from '../components/WalletPhrase';
import { TestEscrowCard } from '../components/TestEscrowCard';
import { useApp } from '../store/app';
import { logoutText } from '../lib/logout-text';
import { figure, fmtSol, fmtSpendable } from '../lib/format';
import { WalletHistory } from './WalletHistory';
import { WalletTransfer } from './WalletTransfer';
import './wallet.css';
import { numberFormat, t } from '../i18n';

const walletBalance = numberFormat({ minimumFractionDigits: 2, maximumFractionDigits: 6 });
const assetMarks = {
  tDVPN: './brand/sentinel-shield-transparent.png',
  SOL: './brand/solana-mark.svg',
} as const;

function WalletAssetRow({ name, ticker, value, detail }: {
  name: string;
  ticker: keyof typeof assetMarks;
  value: string;
  detail?: string;
}) {
  return (
    <div className="wl-asset-row">
      <span className="wl-coin"><img alt="" src={assetMarks[ticker]} /></span>
      <div className="wl-asset-copy">
        <h3>{name}</h3>
        <p>{ticker}</p>
      </div>
      <strong title={detail}><bdi>{value}</bdi></strong>
    </div>
  );
}

function WalletPicker({ nodes, selected, onSelect }: {
  nodes: DeployedNode[]; selected?: DeployedNode; onSelect: (id: string) => void;
}) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [filter, setFilter] = useState('');
  const [highlighted, setHighlighted] = useState<string>();
  const query = filter.trim().toLowerCase();
  const matches = nodes.filter((node) => (node.moniker || node.name).toLowerCase().includes(query));
  const options = ['app', ...matches.map((node) => node.id)];
  const active = highlighted && options.includes(highlighted) ? highlighted : query ? matches[0]?.id : undefined;
  const walletLabel = t('App wallet');
  const currentLabel = selected ? selected.moniker || selected.name : walletLabel;
  const pickerLabel = t('Wallet to view');

  useEffect(() => {
    const panel = popup.current!;
    const focusSearch = () => {
      if (panel.matches(':popover-open')) search.current?.focus();
    };
    panel.addEventListener('toggle', focusSearch);
    return () => panel.removeEventListener('toggle', focusSearch);
  }, []);

  function choose(value: string) {
    onSelect(value);
    popup.current?.hidePopover();
    trigger.current?.focus();
  }

  function handleSearchKey(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Enter' && active) {
      event.preventDefault();
      choose(active);
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    const index = active ? options.indexOf(active) : event.key === 'ArrowUp' ? options.length : -1;
    const next = Math.max(0, Math.min(options.length - 1, index + (event.key === 'ArrowDown' ? 1 : -1)));
    setHighlighted(options[next]);
    document.getElementById(`${id}-${options[next]}`)?.scrollIntoView({ block: 'nearest' });
  }

  const option = (value: string, label: string) => {
    const isSelected = value === (selected?.id ?? 'app');
    return <div key={value} id={`${id}-${value}`} role="option" aria-selected={isSelected}
      data-active={active === value || undefined} className="wl-wallet-option" onClick={() => choose(value)}>
      {isSelected && <MIcon name="check" size={15} />}<span dir="auto">{label}</span>
    </div>;
  };

  return <>
    <button ref={trigger} type="button" className="wl-select-wrap wl-wallet-trigger" title={currentLabel}
      aria-label={`${pickerLabel}: ${currentLabel}`} aria-haspopup="dialog" {...{ popovertarget: id }}
      onClick={() => {
        setFilter('');
        setHighlighted(undefined);
        if (list.current) list.current.scrollTop = 0;
      }}>
      <MIcon name="account_balance_wallet" size={17} />
      <span className="node-name-label" dir="auto">{currentLabel}</span>
      <MIcon name="expand_more" size={15} />
    </button>
    <div ref={popup} id={id} role="dialog" aria-label={pickerLabel} className="wl-wallet-popover" {...{ popover: 'auto' }}
      onBlur={(event) => {
        if (event.relatedTarget && event.relatedTarget !== trigger.current && !event.currentTarget.contains(event.relatedTarget)) {
          event.currentTarget.hidePopover();
        }
      }}>
      <div className="act-search wl-wallet-search">
        <MIcon className="act-search-ic" name="search" size={15} />
        <input ref={search} className="field-input" role="combobox" aria-label={t('Search nodes')} aria-autocomplete="list"
          aria-expanded="true" aria-controls={`${id}-list`} aria-activedescendant={active ? `${id}-${active}` : undefined}
          placeholder={t('Search nodes')} autoComplete="off" spellCheck={false} value={filter}
          onKeyDown={handleSearchKey} onChange={(event) => {
            setFilter(event.target.value);
            setHighlighted(undefined);
            if (list.current) list.current.scrollTop = 0;
          }} />
      </div>
      <div ref={list} id={`${id}-list`} role="listbox" aria-label={pickerLabel} className="wl-wallet-options">
        {option('app', walletLabel)}
        {matches.length > 0 && <div role="group" aria-labelledby={`${id}-nodes`} className="wl-wallet-group">
          <div id={`${id}-nodes`}>{t('Node wallets')}</div>
          {matches.map((node) => option(node.id, node.moniker || node.name))}
        </div>}
      </div>
      {query && matches.length === 0 && <p className="wl-wallet-empty" role="status">{t('No nodes match.')}</p>}
    </div>
  </>;
}

function CopyAddress({ address, iconOnly = false }: { address: string; iconOnly?: boolean }) {
  const [copied, setCopied] = useState(false);
  const pushToast = useApp((s) => s.pushToast);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1400);
    return () => window.clearTimeout(timer);
  }, [copied]);

  async function copy() {
    try {
      await navigator.clipboard.writeText(address);
      setCopied(true);
    } catch (err) {
      console.warn('[wallet] clipboard unavailable', (err as Error)?.message ?? String(err));
      pushToast({ title: t('Could not copy address'), body: t('Select the receiving address to copy it manually.'), tone: 'error' });
    }
  }
  return (
    <button type="button" className={iconOnly ? 'wl-copy-address' : 'btn btn-primary'} onClick={copy}
      aria-label={copied ? t('Address copied') : t('Copy receiving address')}
      title={iconOnly ? (copied ? t('Copied') : t('Copy address')) : address}>
      <MIcon name={copied ? 'check' : 'content_copy'} size={14} />
      {!iconOnly && (copied ? t('Copied') : t('Copy address'))}
    </button>
  );
}

function WalletDialog({ title, dismiss, busy, children }: {
  title: string; dismiss: () => void; busy: boolean; children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const previousTitle = useRef(title);
  useEffect(() => {
    const el = ref.current!;
    el.showModal();
    return () => el.close();
  }, []);
  useEffect(() => {
    if (previousTitle.current !== title) {
      ref.current?.querySelector<HTMLElement>('h2')?.focus();
      previousTitle.current = title;
    }
  }, [title]);
  return (
    <dialog ref={ref} aria-labelledby="wl-dialog-title" className="wl-dialog"
      onCancel={(e) => { e.preventDefault(); if (!busy) dismiss(); }}>
      <header className="wl-dialog-head">
        <h2 id="wl-dialog-title" tabIndex={-1}>{title}</h2>
        <button className="btn btn-ghost btn-sm" aria-label={t('Close dialog')} disabled={busy} onClick={dismiss}>
          <MIcon name="close" size={18} />
        </button>
      </header>
      {children}
    </dialog>
  );
}

interface NodeWalletScope {
  id: string;
  available: number;
  balanceText: string;
  balanceDetail: string;
  locked: boolean;
  onWithdraw: () => void;
}

type WalletScope = NodeWalletScope | { id: string; unavailable: true };

export function Wallet({ scope }: { scope?: WalletScope } = {}) {
  const { wallet, nodes, liveStatuses, refreshWallet, refreshNodes, refreshStatus, confirm, pushToast, logoutWallet, navigate } = useApp();
  const [selection, setSelection] = useState('app');
  const [panel, setPanel] = useState<'send' | 'receive' | 'phrase' | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [sending, setSending] = useState(false);
  const [transferTitle, setTransferTitle] = useState(t('Send funds'));
  useEffect(() => {
    setPanel(null);
    setSending(false);
  }, [wallet?.address]);

  const unavailable = !!scope && 'unavailable' in scope;
  const node = unavailable ? undefined : nodes.find((item) => item.id === (scope?.id ?? selection));
  const withdrawal = scope && !('unavailable' in scope) ? scope : undefined;
  const address = unavailable ? undefined : node ? node.operatorAddress : wallet?.address;
  // A wallet whose balance was never read from chain shows a dash, not 0.
  const balance = unavailable ? undefined : node ? node.balanceDVPN : wallet?.balanceReadAt === undefined ? undefined : wallet.balanceDVPN;
  const sol = unavailable ? undefined : node ? node.balanceSOL : wallet?.balanceReadAt === undefined ? undefined : wallet.balanceSOL;
  const feeBalance = sol === undefined ? '—' : fmtSol(sol);
  const displayBalance = balance === undefined ? '—' : walletBalance.format(balance);
  const revenueStatus = withdrawal ? liveStatuses[withdrawal.id] : undefined;
  const revenue = revenueStatus?.revenueDVPN;
  const cachedRevenue = revenue != null && Boolean(revenueStatus?.revenueReadAt);
  const hasPhrase = Boolean(wallet?.address && wallet.hasMnemonic && wallet.secretKind !== 'keyfile');
  const secret = wallet?.secretKind === 'keyfile' ? t('key file') : t('recovery phrase');
  // Some of the sum is a remembered value (the chain did not answer): marked with a star and a title.
  // The count beside the sum covers the same nodes as the sum.
  const payingNodes = nodes.filter(canWithdraw).length;
  const revenueRemembered = nodes.some((n) => canWithdraw(n) && liveStatuses[n.id]?.revenueReadAt);
  // The same nodes and the same sum as Claim all on My Nodes and Earnings (lib/claim.ts).
  const totalNodeBalance = withdrawableText(nodes.filter(canWithdraw), liveStatuses);
  const totalUnread = unreadRevenueText(nodes.filter(canWithdraw), liveStatuses);

  async function refresh() {
    setRefreshing(true);
    // Node balances and revenue come from the status read, not from the stored list.
    try { await Promise.all([refreshWallet(true), refreshNodes(), ...nodes.map((n) => refreshStatus(n.id, true).catch((err: unknown) => console.warn('wallet: node status not read', n.id, err)))]); }
    finally { setRefreshing(false); }
  }

  async function logout() {
    const ok = await confirm({
      variant: 'wallet-logout',
      title: t('Log out of this wallet?'),
      body: logoutText(wallet, nodes),
      tone: 'danger', confirmLabel: t('Log out'), requireType: 'LOGOUT',
    });
    if (!ok) return;
    try {
      await logoutWallet(wallet?.address ?? null);
      pushToast({ title: t('Logged out'), body: t('The wallet was removed from this device.'), tone: 'success' });
    } catch (err) {
      pushToast({ title: t('Logout failed'), body: err instanceof Error ? err.message : String(err), tone: 'error' });
    }
  }

  return (
    <div className="wl-page data-page data-page-fit">
      {!scope && <PageHeader title={t('Wallet')} right={<>
        <button className="btn btn-secondary" onClick={refresh} disabled={refreshing}>
          <MIcon name="refresh" size={15} />{refreshing ? t('Refreshing') : t('Refresh balances')}
        </button>
        {hasPhrase && <button className="btn btn-secondary" onClick={() => setPanel('phrase')}><MIcon name="key" size={15} />{t('Show recovery phrase')}</button>}
        {wallet?.address
          ? <button className="btn btn-ghost" onClick={logout}><MIcon name="logout" size={15} />{t('Log out')}</button>
          : <button className="btn btn-primary" onClick={() => navigate({ name: 'wallet-setup' })}><MIcon name="add" size={15} />{t('Create or restore a wallet')}</button>}
      </>} />}

      {!scope && !node && hasPhrase && !wallet?.phraseChecked && (
        <div className="callout callout-warn wl-unchecked" role="status">
          <div><strong>{t('Check that you saved your recovery phrase')}</strong>
            <p>{t('No copy of it was confirmed here yet. Without a copy, this wallet is lost if this computer is.')}</p></div>
        </div>
      )}
      <div className="wl-overview">
        <section className="card wl-account" aria-label={t('Selected wallet')}>
          <div className="wl-account-top">
            {scope ? <span className="wl-select-wrap wl-node-title"><MIcon name="account_balance_wallet" size={17}/>{t('Node wallet')}</span>
              : <WalletPicker nodes={nodes} selected={node} onSelect={setSelection} />}
            <span className="wl-network"><img alt="" src="./brand/solana-mark.svg" />Solana devnet</span>
          </div>
          <div className="wl-balance">
            <h2>{scope ? t('Ready to withdraw') : node ? t('Node wallet balance') : t('Wallet balance')}</h2>
            <p title={withdrawal?.balanceDetail} aria-description={withdrawal?.balanceDetail}>
              <bdi>{withdrawal?.balanceText ?? displayBalance}</bdi> <small>tDVPN</small>
            </p>
          </div>
          <footer className="wl-account-foot">
            <div className="wl-account-address">
              <span>{t('Wallet address')}</span>
              <div className="wl-address-row">
                {address ? <>
                  <bdi className="wl-full-address" dir="ltr" title={address}><span className="row-text">{address.slice(0, -6)}</span>{address.slice(-6)}</bdi>
                  <CopyAddress key={address} address={address} iconOnly />
                </> : <span className="wl-full-address">—</span>}
              </div>
            </div>
            <div className="wl-actions">
              {scope ? (
                <button className="btn btn-primary" disabled={!withdrawal || withdrawal.locked || withdrawal.available < 0.000001} onClick={withdrawal?.onWithdraw}><MIcon name="payments" size={16}/>{t('Withdraw')}</button>
              ) : node ? (
                <button className="btn btn-primary" onClick={() => navigate({ name: 'node-details', id: node.id })}>
                  <MIcon name="dns" size={16} />{t('Open node')}
                </button>
              ) : (
                <button className="btn btn-primary" disabled={!address} onClick={() => { setTransferTitle(t('Send funds')); setPanel('send'); }}>
                  <MIcon name="north_east" size={16} />{t('Send')}
                </button>
              )}
              <button className="btn btn-secondary" disabled={!address} onClick={() => setPanel('receive')}>
                <MIcon name="south_west" size={16} />{t('Receive')}
              </button>
            </div>
          </footer>
        </section>

        <section className="card wl-assets">
          <header className="wl-panel-head"><h2>{t('Assets')}</h2><span>{t('Balance')}</span></header>
          <WalletAssetRow name="Sentinel" ticker="tDVPN" value={balance === undefined ? '—' : fmtSpendable(balance)} />
          <WalletAssetRow name="Solana" ticker="SOL" value={feeBalance} />
          {scope ? (
            <WalletAssetRow name={t('Revenue (unwithdrawn)')} ticker="tDVPN"
              value={revenue == null ? '—' : figure.format(revenue) + (cachedRevenue ? ' *' : '')}
              detail={cachedRevenue ? t('Solana could not be read, last known value') : undefined} />
          ) : node ? <p className="wl-asset-note"><MIcon name="lock" size={15} />{t('Manage withdrawals from the node’s details.')}</p> :
            <button className="wl-fleet" onClick={() => navigate({ name: 'nodes' })}>
              <MIcon name="dns" size={16} /><span>{payingNodes === 1 ? t('To withdraw from {nodes} node', { nodes: payingNodes }) : t('To withdraw from {nodes} nodes', { nodes: payingNodes })}</span>
              <strong title={revenueRemembered ? t('Solana could not be read, last known value') : totalUnread}>{totalNodeBalance} tDVPN{revenueRemembered ? ' *' : ''}</strong><MIcon name="chevron_right" size={16} />
            </button>}
        </section>
      </div>

      {!node && !scope && <TestEscrowCard />}
      <WalletHistory nodeId={scope?.id ?? node?.id} unavailable={unavailable || (!node && !wallet?.address)} />

      {panel === 'receive' && address && <WalletDialog title={t('Receive funds')} busy={false} dismiss={() => setPanel(null)}>
        <div className="wl-receive">
          <p>{t('Send SOL or tDVPN to this address on Solana devnet.')}</p>
          <div className="wl-qr"><QRCode key={address} value={address} size={160} /></div>
          <h3>{node?.moniker || t('App wallet')}</h3>
          <p className="wl-full-address">{address}</p>
          <CopyAddress address={address} />
        </div>
      </WalletDialog>}
      {panel === 'phrase' && hasPhrase && <WalletDialog title={t('Recovery phrase')} busy={false} dismiss={() => setPanel(null)}>
        <WalletPhrase onDone={() => setPanel(null)} />
      </WalletDialog>}
      {panel === 'send' && !node && wallet?.address && <WalletDialog title={transferTitle} busy={sending} dismiss={() => setPanel(null)}>
        <WalletTransfer wallet={wallet} onBusy={setSending} onTitle={setTransferTitle} onDone={() => setPanel(null)} />
      </WalletDialog>}
    </div>
  );
}

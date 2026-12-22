import { GitHubMark } from './GitHubMark';
import { useEffect, useRef, type ReactElement } from 'react';
import { useApp, type Route } from '../store/app';
import { readNetwork, readRelay, useNetworkBlocked } from '../store/network';
import { logoutText } from '../lib/logout-text';
import { MIcon } from './MIcon';
import { NetworkIcon } from './NetworkIcon';
import { nodeSectionIcons } from './node-section-icons';
import { type Msg, msg, rich, t } from '../i18n';

interface Item {
  key: string;
  label: Msg;
  icon: string | ReactElement;
  route?: Route;
  comingSoon?: boolean;
}

const TOP: Item[][] = [
  [
    { key: 'overview', label: msg('Overview'), icon: nodeSectionIcons.Overview, route: { name: 'overview' } },
    { key: 'nodes', label: msg('My Nodes'), icon: 'dns', route: { name: 'nodes' } },
    { key: 'activity', label: msg('Activity'), icon: 'history', route: { name: 'activity' } },
  ],
  [
    { key: 'deploy-local', label: msg('Deploy locally'), icon: 'install_desktop', route: { name: 'deploy-local' } },
    { key: 'deploy-ssh', label: msg('Deploy via SSH'), icon: 'cloud_upload', route: { name: 'deploy-ssh' } },
    { key: 'manage-docker', label: msg('Manage Docker'), icon: <span className="sidebar-docker-mark" />, route: { name: 'manage-docker' } },
    { key: 'network', label: msg('Network'), icon: <NetworkIcon size={20} />, route: { name: 'network' } },
  ],
  [
    { key: 'usage', label: msg('Usage'), icon: nodeSectionIcons.Usage, route: { name: 'usage' } },
    { key: 'earnings', label: msg('Earnings'), icon: nodeSectionIcons.Earnings, route: { name: 'earnings' } },
    { key: 'wallet', label: msg('Wallet'), icon: nodeSectionIcons.Wallet, route: { name: 'wallet' } },
    { key: 'cli', label: msg('CLI'), icon: 'terminal', route: { name: 'cli' } },
  ],
];

const BOTTOM: Item[] = [
  { key: 'system', label: msg('System'), icon: 'memory', route: { name: 'system' } },
  { key: 'on-chain-specs', label: msg('On-Chain Specs'), icon: 'fact_check', route: { name: 'on-chain-specs' } },
  { key: 'github-verify', label: msg('GitHub Verify'), icon: <GitHubMark size={18} />, route: { name: 'github-verify' } },
  { key: 'settings', label: msg('Settings'), icon: nodeSectionIcons.Settings, route: { name: 'settings' } },
  { key: 'help', label: msg('Help'), icon: 'support', route: { name: 'help' } },
];

export function Sidebar() {
  const { route, navigate, wallet, logoutWallet, confirm, pushToast } = useApp();
  const activeKey = activeKeyFor(route);
  const blocked = useNetworkBlocked();
  const relayDown = useApp((s) => Object.values(s.liveStatuses).some((l) => l.relayDown));

  // Once at the start and when the connection comes back; the Network page keeps it current after that.
  useEffect(() => {
    const read = () => {
      readNetwork().catch((err: unknown) => console.warn('network not read', err));
      if (wallet?.address) readRelay().catch((err: unknown) => console.warn('relay not read', err));
    };
    read();
    window.addEventListener('online', read);
    return () => window.removeEventListener('online', read);
  }, [wallet?.address]);

  // One message per start, when a node here is affected and the page does not say it itself; the triangle stays.
  const strandedNode = useApp((s) => s.nodes.some((n) => n.target === 'local' && !n.removalStage && s.liveStatuses[n.id]?.usersBlocked));
  const told = useRef(false);
  useEffect(() => {
    if (!strandedNode || told.current) return;
    told.current = true;
    if (['deploy-local', 'progress', 'network', 'node-details'].includes(route.name)) return;
    pushToast({ tone: 'warn', title: t('Users cannot reach your local node'), body: t('This network lets nobody in. Open Network to fix it.') });
  }, [strandedNode, pushToast, route.name]);

  // The node checks notice a network that opens or closes, and a relay that goes or comes back.
  const strandedWas = useRef(strandedNode);
  useEffect(() => {
    if (strandedWas.current === strandedNode) return;
    strandedWas.current = strandedNode;
    readNetwork().catch((err: unknown) => console.warn('network not read', err));
  }, [strandedNode]);
  const relayWas = useRef(relayDown);
  useEffect(() => {
    if (relayWas.current === relayDown) return;
    relayWas.current = relayDown;
    readRelay().catch((err: unknown) => console.warn('relay not read', err));
  }, [relayDown]);

  const onLogout = async () => {
    const ok = await confirm({
      variant: 'wallet-logout',
      title: t('Log out of this wallet?'),
      body: logoutText(wallet, useApp.getState().nodes),
      tone: 'danger',
      confirmLabel: t('Log out'),
      requireType: 'LOGOUT',
    });
    if (!ok) return;
    try {
      await logoutWallet(wallet?.address ?? null);
      pushToast({
        title: t('Logged out'),
        body: t('The wallet was removed from this device.'),
        tone: 'success',
      });
    } catch (err) {
      pushToast({
        title: t('Logout failed'),
        body: err instanceof Error ? err.message : String(err),
        tone: 'error',
      });
    }
  };

  const renderItem = (it: Item) => {
    const active = it.key === activeKey;
    const icon = (
      <span className="sidebar-icon" aria-hidden="true">
        {typeof it.icon === 'string' ? <MIcon name={it.icon} size={it.key === 'activity' ? 18 : 20} filled={active} /> : it.icon}
      </span>
    );
    if (it.comingSoon || !it.route) {
      return (
        <button
          key={it.key}
          disabled
          className="no-drag nav-item w-full justify-between"
          style={{ opacity: 0.55, cursor: 'not-allowed' }}
          title={t('Coming soon')}
        >
          <span className="flex items-center gap-2">
            {icon}
            <span>{t(it.label)}</span>
          </span>
          <span
            className="text-[11px] uppercase tracking-wider px-1.5 py-0.5 rounded"
            style={{
              background: 'var(--bg-input)',
              border: '1px solid var(--border)',
              color: 'var(--text-dim)',
              letterSpacing: '0.06em',
            }}
          >
            {t('Soon')}
          </span>
        </button>
      );
    }
    const route = it.route;
    return (
      <button
        key={it.key}
        onClick={() => navigate(route)}
        aria-current={active ? 'page' : undefined}
        className={`no-drag nav-item w-full ${active ? 'active' : ''}`}
      >
        {icon}
        <span>{t(it.label)}</span>
        {it.key === 'network' && blocked && (
          <span className="ms-auto flex" role="img" aria-label={t('Users cannot reach this computer')} title={t('Users cannot reach this computer')} style={{ color: 'var(--red)' }}>
            <MIcon name="warning" size={16} />
          </span>
        )}
      </button>
    );
  };

  const platform = window.api.platform;
  const isMac = platform === 'darwin';
  const isWin = platform === 'win32';
  return (
    <aside
      className="app-sidebar flex-shrink-0 flex flex-col h-full overflow-y-auto"
      style={{
        width: 'var(--sidebar-w)',
        background: 'var(--bg)',
        borderInlineEnd: '1px solid var(--border)',
      }}
    >
      <div className="sidebar-brand drag-region px-5 flex items-center gap-3 flex-shrink-0" data-mac={isMac || undefined}>
        <img
          src="./brand/sentinel-shield-transparent.png"
          alt="Sentinel"
          width={34}
          height={34}
          style={{ display: 'block', flexShrink: 0 }}
        />
        <div className="leading-tight min-w-0 flex-1">
          <div
            className="font-medium text-[20px] flex items-center gap-2.5"
            style={{ color: 'var(--text)' }}
          >
            {/* Standard 1.8.0 lockup. The row keeps its 20 px box (25 px line), so the shield and the Windows mark stay where they were. */}
            <span style={{ fontSize: 15, lineHeight: '25px', letterSpacing: '0.12em', marginInlineEnd: '-0.12em', textTransform: 'uppercase' }}>Sentinel</span>
            {isWin && (
              <svg
                aria-label="Windows"
                role="img"
                width={17}
                height={17}
                viewBox="0 0 16 16"
                style={{
                  flexShrink: 0,
                  color: '#0078D4',
                  display: 'block',
                  transform: 'translateY(0.5px)',
                }}
              >
                <path
                  fill="currentColor"
                  d="M0 2.25 6.546 1.36v6.39H0V2.25Zm0 11.5L6.546 14.64v-6.39H0v5.5Zm7.273.89L16 16V8.25H7.273v6.39ZM7.273 1.36V7.75H16V0L7.273 1.36Z"
                />
              </svg>
            )}
          </div>
          <div
            className="text-[11px] font-medium uppercase"
            style={{ color: 'var(--text-dim)', letterSpacing: '0.11em' }}
          >
            {t('Node Manager')}
          </div>
        </div>
      </div>

      <nav aria-label={t('Main navigation')} className="sidebar-main-nav mx-3 grow">
        {TOP.map((group) => (
          <div key={group[0].key} className="sidebar-group">
            {group.map(renderItem)}
          </div>
        ))}
      </nav>
      <nav aria-label={t('Utilities')} className="sidebar-utilities sidebar-divider mx-3">
        {BOTTOM.map(renderItem)}
      </nav>
      {wallet?.address ? (
        <div
          className="sidebar-wallet sidebar-divider mx-3"
        >
          <button
            onClick={() => void onLogout()}
            className="no-drag nav-item w-full justify-between"
            title={wallet.address}
          >
            <span className="flex items-center gap-2.5 min-w-0">
              <span className="sidebar-icon"><MIcon name="logout" size={20} /></span>
              <span className="flex flex-col items-start min-w-0">
                <span>{t('Log out')}</span>
                <span
                  className="mono-inline truncate text-[11px]"
                  style={{ color: 'var(--text-dim)', maxWidth: '140px' }}
                >
                  {wallet.address.slice(0, 10)}…{wallet.address.slice(-4)}
                </span>
              </span>
            </span>
          </button>
        </div>
      ) : (
        <div
          className="sidebar-wallet sidebar-divider mx-3"
        >
          <button
            onClick={() => navigate({ name: 'wallet-setup' })}
            className="sidebar-wallet-setup no-drag nav-item"
            style={{
              background: 'color-mix(in srgb, var(--accent) 14%, transparent)',
              border: '1px solid color-mix(in srgb, var(--accent) 38%, transparent)',
              borderRadius: 'var(--radius-md)',
              color: 'var(--accent-bright)',
            }}
            title={t('Create or restore a wallet')}
          >
            <span className="sidebar-icon"><MIcon name="account_balance_wallet" size={17} /></span>
            <span className="sr-only">{t('No wallet yet')}</span>
            <span>{t('Create / Restore wallet')}</span>
          </button>
        </div>
      )}
      {/* Attribution required by the Sentinel dVPN License §4. The link opens in the OS browser (setWindowOpenHandler). */}
      <footer className="sidebar-footer">
        <a className="no-drag sidebar-attribution" href="https://sentinel.co" target="_blank" rel="noreferrer">
          <span className="sidebar-shield" aria-hidden="true" />
          <span>
            {rich('Built on <0>Sentinel</0>', undefined, [<strong />])}
            <span className="sidebar-attribution-domain" dir="ltr">sentinel.co</span>
          </span>
        </a>
        <a
          className="no-drag sidebar-footer-github"
          href="https://github.com/Sentinel-Bluebuilder/sentinel-solana-node-manager"
          target="_blank"
          rel="noreferrer"
          aria-label={`${t('Node Manager')} (GitHub)`}
          title={`${t('Node Manager')} (GitHub)`}
        >
          <GitHubMark size={16} />
        </a>
      </footer>
    </aside>
  );
}

function activeKeyFor(route: Route): Route['name'] {
  if (route.name === 'wallet-setup') return 'wallet';
  if (route.name === 'node-details') return 'nodes';
  if (route.name === 'deploy-ssh-batch') return 'deploy-ssh';
  if (route.name === 'progress') return route.origin === 'ssh' ? 'deploy-ssh' : 'deploy-local';
  return route.name;
}

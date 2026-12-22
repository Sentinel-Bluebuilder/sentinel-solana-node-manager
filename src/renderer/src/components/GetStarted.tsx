import { useCallback, useEffect, useState } from 'react';
import { useApp } from '../store/app';
import { MIcon } from './MIcon';
import { fmtSpendable } from '../lib/format';
import { t } from '../i18n';
import { isAway } from '../lib/presence';

// ─── Get started ───
// First-node checklist. NOT shown anywhere: the owner took it off the homepage (2026-12-21). Kept with its tests. Every step
// reads live state (wallet balance, Docker), so the user always sees the one thing left to do.

/** Per node: 0.05 SOL on the node key + fees, and the 1 tDVPN bond (Onboarding slide 4). */
const NEED_SOL = 0.06;
const NEED_DVPN = 1;

type Step = { done: boolean; title: string; body: string; action?: { label: string; icon: string; run: () => void } };

export function GetStarted() {
  const { wallet, nodes, nodesRead, navigate, refreshWallet, pushToast } = useApp();
  const [docker, setDocker] = useState<'checking' | 'running' | 'off'>('checking');
  const [copied, setCopied] = useState(false);

  const checkDocker = useCallback(async () => {
    setDocker('checking');
    try {
      const o = await window.api.docker.overview();
      setDocker(o.reachable ? 'running' : 'off');
    } catch (err) {
      console.warn('get-started: docker overview failed', err);
      setDocker('off');
    }
  }, []);

  // Only once the list was read: at start-up it is empty for a moment, and a wallet with nodes was shown "Deploy your
  // first node" (screen audit 2026-12-16).
  const shown = nodesRead && nodes.length === 0 && Boolean(wallet?.address);
  const sol = wallet?.balanceSOL ?? 0;
  const dvpn = wallet?.balanceDVPN ?? 0;
  const funded = sol >= NEED_SOL && dvpn >= NEED_DVPN;

  useEffect(() => {
    if (shown) void checkDocker();
  }, [shown, checkDocker]);

  // The balance is asked for often only while this list waits for the first money. Away from the
  // computer the wallet timer goes on at its slow pace.
  useEffect(() => {
    if (!shown || funded) return undefined;
    const id = setInterval(() => {
      if (!isAway()) void refreshWallet();
    }, 20_000);
    return () => clearInterval(id);
  }, [shown, funded, refreshWallet]);

  if (!shown || !wallet?.address) return null;

  // A balance nobody has read yet is not an empty one: it does not stop a deploy, which reads it again.
  const read = wallet.balanceReadAt !== undefined;
  const unfunded = read && !funded;
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(wallet.address ?? '');
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch (err) {
      console.warn('get-started: copy address failed', err);
      useApp.getState().pushToast({ tone: 'error', title: t('Could not copy'), body: t('Select the text to copy it manually.') });
    }
  };

  const startDocker = async () => {
    try {
      const res = await window.api.docker.start();
      if (!res.started) throw new Error(res.error ?? t('Launcher did not spawn.'));
      setTimeout(() => void checkDocker(), 15_000);
    } catch (err) {
      pushToast({ title: t('Could not start Docker Desktop'), body: err instanceof Error ? err.message : String(err), tone: 'error' });
    }
  };

  const steps: Step[] = [
    { done: true, title: t('Wallet ready'), body: t('Your wallet is set up and encrypted on this computer.') },
    {
      done: funded,
      title: funded ? t('Wallet funded') : !read ? t('Balance not read yet') : t('Fund your wallet: {NEED_SOL} SOL and {NEED_DVPN} tDVPN per node', { NEED_SOL, NEED_DVPN }),
      body: funded
        ? t('{sol} SOL and {dvpn} tDVPN available.', { sol: fmtSpendable(sol, 9), dvpn: fmtSpendable(dvpn) })
        : !read
          ? t('Solana has not answered yet. A deploy checks the balance again before it sends anything. Each node needs {NEED_SOL} SOL and {NEED_DVPN} tDVPN.', { NEED_SOL, NEED_DVPN })
          : t('Send devnet SOL and tDVPN to {address}. Now: {sol} SOL, {dvpn} tDVPN.', { address: wallet.address, sol: fmtSpendable(sol, 9), dvpn: fmtSpendable(dvpn) }),
      action: funded ? undefined : { label: copied ? t('Copied') : t('Copy address'), icon: copied ? 'check' : 'content_copy', run: () => void copy() },
    },
    {
      done: false,
      title: t('Choose where your node runs'),
      body:
        docker === 'running'
          ? t('Docker is running, so you can host here, or on any Linux server you reach over SSH.')
          : docker === 'checking'
            ? t('Checking for Docker on this computer')
            : t('To host here, start Docker Desktop. Or host on a Linux server over SSH.'),
    },
  ];

  return (
    <div className="card" data-testid="get-started">
      <div className="card-header">
        <div className="card-title flex items-center gap-2">
          <MIcon name="rocket_launch" size={16} />{' '}{t('Deploy your first node')}
        </div>
      </div>
      <div className="card-body flex flex-col gap-3">
        {steps.map((s, i) => (
          <div key={s.title} className="flex items-start gap-3">
            <div
              className="h-6 w-6 shrink-0 rounded-full grid place-items-center text-[11px] font-medium"
              style={{
                background: s.done ? 'color-mix(in srgb, var(--green) 20%, transparent)' : 'var(--bg-input)',
                color: s.done ? 'var(--green)' : 'var(--text-dim)',
                border: '1px solid var(--border)',
              }}
            >
              {s.done ? <MIcon name="check" size={14} /> : i + 1}
            </div>
            <div className="flex-1 min-w-0">
              <div className="text-sm font-medium" style={{ color: 'var(--text)' }}>{t(s.title)}</div>
              <div className="text-xs break-words" style={{ color: 'var(--text-muted)' }}>{t(s.body)}</div>
            </div>
            {s.action && (
              <button className="btn btn-ghost shrink-0" onClick={s.action.run}>
                <MIcon name={s.action.icon} size={14} /> {t(s.action.label)}
              </button>
            )}
          </div>
        ))}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-2 mt-1">
          <button
            className="btn btn-primary"
            disabled={unfunded || docker !== 'running'}
            title={unfunded ? t('Fund the wallet first') : docker !== 'running' ? t('Docker is not running on this computer') : undefined}
            onClick={() => navigate({ name: 'deploy-local' })}
          >
            <MIcon name="desktop_windows" size={14} />{' '}{t('Deploy locally')}
          </button>
          <button
            className="btn btn-primary"
            disabled={unfunded}
            title={unfunded ? t('Fund the wallet first') : undefined}
            onClick={() => navigate({ name: 'deploy-ssh' })}
          >
            <MIcon name="cloud" size={14} />{' '}{t('Deploy via SSH')}
          </button>
        </div>
        {docker === 'off' && (
          <div className="flex flex-wrap gap-2">
            <button className="btn btn-ghost" onClick={() => void startDocker()}>
              <MIcon name="play_arrow" size={14} />{' '}{t('Start Docker Desktop')}
            </button>
            <a className="btn btn-ghost" href="https://www.docker.com/products/docker-desktop/" target="_blank" rel="noreferrer">
              <MIcon name="download" size={14} />{' '}{t('Get Docker Desktop')}
            </a>
            <button className="btn btn-ghost" onClick={() => void checkDocker()}>
              <MIcon name="refresh" size={14} />{' '}{t('Check again')}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

import { Fragment, useEffect } from 'react';
import { useApp } from './store/app';
import { Layout } from './components/Layout';
import { WalletSetup } from './screens/WalletSetup';
import { Overview } from './screens/Overview';
import { Nodes } from './screens/Nodes';
import { NodeDetails } from './screens/NodeDetails';
import { DeployLocal } from './screens/DeployLocal';
import { DeploySsh } from './screens/DeploySsh';
import { DeploySshBatch } from './screens/DeploySshBatch';
import { Progress } from './screens/Progress';
import { Wallet } from './screens/Wallet';
import { Earnings } from './screens/Earnings';
import { Usage } from './screens/Usage';
import { Settings } from './screens/Settings';
import { Help } from './screens/Help';
import { ManageDocker } from './screens/ManageDocker';
import { Network } from './screens/Network';
import { CLI } from './screens/CLI';
import { Activity } from './screens/Activity';
import { System } from './screens/System';
import { GitHubVerify } from './screens/GitHubVerify';
import { OnChainSpecs } from './screens/OnChainSpecs';
import { t, useLocale } from './i18n';
import { BootPending } from './components/BootPending';
import { warmAnswers } from './lib/warm-answers';

export default function App() {
  useLocale(); // every screen is drawn again when the language changes
  const { route, walletEpoch, bootstrap, walletBootstrapped, bootError } = useApp();

  useEffect(() => {
    void bootstrap();
  }, [bootstrap]);

  // Every page opens with its figures: the first view of each is read right after start-up, per wallet.
  const hasWallet = useApp((s) => s.wallet !== null && s.wallet !== undefined);
  useEffect(() => (walletBootstrapped && hasWallet ? warmAnswers() : undefined), [walletBootstrapped, hasWallet, walletEpoch]);

  if (bootError) {
    return (
      <div className="h-full w-full grid place-items-center p-6" style={{ background: 'var(--bg)' }}>
        <div className="max-w-lg w-full card">
          <div className="card-header">
            <div className="card-title" style={{ color: 'var(--red)' }}>
              {t('Could not start the manager')}
            </div>
          </div>
          <div className="card-body flex flex-col gap-3">
            <div className="text-xs" style={{ color: 'var(--text-muted)' }}>
              {t('The main process couldn\'t respond on startup. Your node, if it\'s already running in Docker, keeps earning. Reloading the window usually fixes this.')}
            </div>
            <pre
              className="text-[11px] mono-inline p-2 overflow-auto max-h-40"
              style={{
                background: 'var(--bg-input)',
                border: '1px solid var(--border)',
                borderRadius: 'var(--radius-md)',
                color: 'var(--text)',
              }}
            >
              {bootError}
            </pre>
            <button className="btn btn-primary w-full" onClick={() => window.location.reload()}>
              {t('Reload window')}
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (!walletBootstrapped) {
    return (
      <BootPending label={t('Initializing')} />
    );
  }

  return (
    <Layout>
      {route.name === 'wallet-setup' && <WalletSetup />}
      {route.name === 'settings' && <Settings />}
      {route.name === 'help' && <Help />}
      {route.name === 'github-verify' && <GitHubVerify />}
      <Fragment key={walletEpoch}>
        {route.name === 'overview' && <Overview />}
        {route.name === 'nodes' && <Nodes />}
        {route.name === 'node-details' && <NodeDetails id={route.id} section={route.section} setting={route.setting} kinds={route.kinds} />}
        {route.name === 'deploy-local' && <DeployLocal />}
        {route.name === 'deploy-ssh' && <DeploySsh />}
        {route.name === 'deploy-ssh-batch' && <DeploySshBatch />}
        {route.name === 'progress' && (
          <Progress jobId={route.jobId} moniker={route.moniker} origin={route.origin} />
        )}
        {route.name === 'usage' && <Usage report={route} />}
        {route.name === 'earnings' && <Earnings report={route} />}
        {route.name === 'wallet' && <Wallet />}
        {route.name === 'manage-docker' && <ManageDocker />}
        {route.name === 'network' && <Network />}
        {route.name === 'cli' && <CLI />}
        {route.name === 'activity' && <Activity />}
        {route.name === 'on-chain-specs' && <OnChainSpecs />}
        {route.name === 'system' && <System />}
      </Fragment>
    </Layout>
  );
}

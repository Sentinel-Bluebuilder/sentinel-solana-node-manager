import { useState, type ReactNode } from 'react';
import { DeploymentFunding, DEPLOY_MIN_DVPN, useCompactDeployLayout } from './DeploymentForm';
import { MIcon } from './MIcon';
import { rich, t } from '../i18n';

interface Props {
  mode: 'local' | 'ssh';
  portRange: string | null;
  publicHost: string;
  showChecksFirst?: boolean;
  /** One of the checks has a problem: its tab shows the warning sign. */
  attention?: boolean;
  children: ReactNode;
}

const regularViews = ['rules', 'setup', 'guide'] as const;
const compactViews = ['rules', 'setup', 'funding', 'guide'] as const;
type View = typeof compactViews[number];

function GuideTopic({ title, children }: { title: string; children: ReactNode }) {
  return (
    <details className="dl-guide" name="deployment-guide">
      <summary>{title}<MIcon name="expand_more" size={16} /></summary>
      <p>{children}</p>
    </details>
  );
}

function DeploymentSteps({ local, compact }: { local: boolean; compact: boolean }) {
  const title = t('What happens during deployment');
  const steps = (
    <ol className="dl-deploy-steps">
      <li><strong>{t('Check the host')}</strong>{local ? t('Check Docker, available ports and wallet funds on this computer.') : t('Connect over SSH and install Docker if the server needs it.')}</li>
      <li>{rich('<0>Prepare the image</0>Use the checksum-verified download or build from source, as selected in Settings.', undefined, [<strong />])}</li>
      <li>{rich('<0>Fund the node key</0>Send 0.05 SOL for rent and fees plus the required tDVPN bond.', undefined, [<strong />])}</li>
      <li><strong>{t('Initialize the node')}</strong>{local ? t('Create the node identity, TLS pin and configuration on this computer.') : t('Create the node identity and transfer its key over SFTP with owner-only permissions.')}</li>
      <li>{rich('<0>Register on devnet</0>The node key signs the transaction that opens the on-chain account.', undefined, [<strong />])}</li>
      <li>{rich('<0>Start and verify</0>Start the container with its public ports and wait for its listing.', undefined, [<strong />])}</li>
    </ol>
  );
  return compact ? (
    <details className="dl-guide dl-guide-steps">
      <summary>{title}<MIcon name="expand_more" size={16} /></summary>
      {steps}
    </details>
  ) : (
    <>
      <header className="dl-panel-head"><h2>{title}</h2></header>
      {steps}
    </>
  );
}

export function DeploymentSidebar({ mode, portRange, publicHost, showChecksFirst, attention, children }: Props) {
  const local = mode === 'local';
  const compact = useCompactDeployLayout();
  const [selectedView, setView] = useState<View>(() => showChecksFirst ? 'setup' : 'rules');
  const view = selectedView === 'funding' && !compact ? 'rules' : selectedView;
  const labels: Record<View, string> = {
    rules: t('Rules'),
    setup: local ? t('Checks') : t('Network'),
    funding: t('Wallet'),
    guide: t('Guide'),
  };
  return (
    <aside className="card dl-context" aria-label={local ? t('Local deployment information') : t('SSH deployment information')}>
      <div className="dl-view-switch" role="group" aria-label={t('Deployment information view')}>
        {(compact ? compactViews : regularViews).map((item) => (
          <button type="button" key={item} aria-pressed={view === item} title={item === 'setup' && attention ? t('Needs attention') : undefined} onClick={() => setView(item)}>
            <span>{labels[item]}</span>
            {item === 'setup' && (
              <span className="dl-view-warning-slot" aria-hidden="true">
                {attention && <MIcon name="warning" size={14} className="dl-view-warning" />}
              </span>
            )}
          </button>
        ))}
      </div>
      <div className="dl-context-body" key={view}>
        {view === 'rules' && (
          <section className="card dl-panel">
            <header className="dl-panel-head">
              <h2>{t('Deployment rules')}</h2>
              <a className="dl-text-action" href="https://explorer.solana.com/address/J52dyXW3a6mkatvrQct3fo6dA9vqUtcsdBt5gGqrTBXs?cluster=devnet"
                title={t('View the Solana devnet program')} target="_blank" rel="noreferrer">
                Solana devnet <MIcon name="open_in_new" size={13} />
              </a>
            </header>
            <dl className="dl-rule-list">
              <div><dt>{t('Host')}</dt><dd>{local
                ? t('Keep Docker and this computer online to serve users.')
                : t('Ubuntu or Debian with root or passwordless sudo. Setup can install Docker.')}</dd></div>
              <div><dt>{t('Public ports')}</dt><dd>{portRange ? (local
                ? t('Forward TCP and UDP {portRange} from your public IP to this computer.', { portRange })
                : t('Allow TCP and UDP {portRange} in the server and provider firewalls.', { portRange }))
                : t('Enter a valid first port to see the required TCP and UDP range.')}</dd></div>
              <div><dt>{t('Bond')}</dt><dd>{t('{DEPLOY_MIN_DVPN} tDVPN minimum, locked until one hour after removal.', { DEPLOY_MIN_DVPN })}</dd></div>
              <div><dt>{t('Listing')}</dt><dd>{t('Valid for 24 hours. A running node renews it before it ends.')}</dd></div>
              <div><dt>{t('Pricing')}</dt><dd>{t('tDVPN rates per GB, hour and lease-hour, from 0.000001 to 1,000,000,000.')}</dd></div>
              <div><dt>{t('Settlement')}</dt><dd>{t('Nodes redeem vouchers signed by users on chain. Protocol fee is 2%.')}</dd></div>
            </dl>
          </section>
        )}
        {(view === 'funding' || (!compact && view === 'rules')) && <DeploymentFunding />}
        {view === 'setup' && <>
          {children}
          <details className="dl-access" open={!compact}>
            <summary className="dl-panel-head"><span>{t('Public access')}</span><span className="dl-access-range">{portRange ?? t('Invalid range')}</span><MIcon name="expand_more" size={16} /></summary>
            <div className="dl-network">
              <dl>
                <div><dt>{t('Public host')}</dt><dd>{publicHost || (local ? t('Detect at deploy') : t('Uses the SSH host'))}</dd></div>
                <div><dt>{t('Inbound traffic')}</dt><dd>{t('TCP and UDP')}</dd></div>
                <div><dt>{local ? t('Router forwarding') : t('Provider firewall')}</dt><dd>{local ? t('Route the full range to this computer.') : t('Allow the full range in the security group.')}</dd></div>
                <div><dt>{local ? t('Public IP') : t('Server firewall')}</dt><dd>{local ? t('Behind carrier-grade NAT, use a public endpoint that forwards connections here.') : t('Allow the same range on the host. SSH access only verifies the login port.')}</dd></div>
              </dl>
              <p>{t('After deployment, run Test node from My Nodes to check that users can connect.')}</p>
            </div>
          </details>
        </>}
        {view === 'guide' && (
          <section className="card dl-panel">
            <DeploymentSteps local={local} compact={compact} />
            <GuideTopic title={t('After deployment')}>{t('Open My Nodes and run Test node to check that users can connect. If the signed hardware report is published, Activity shows its transaction signature.')}</GuideTopic>
            <GuideTopic title={local ? t('Keeping the node online') : t('Keys and reconnection')}>
              {local
                ? t('Minimize to tray keeps monitoring active when you close the window. To leave the container running when you quit the app, turn off Stop nodes on exit and keep Docker running.')
                : t('The node key controls its on-chain account. The app encrypts its backup and writes the key to the server over SFTP with owner-only permissions. SSH logins last for the session. After a restart, use Reconnect servers in My Nodes. Choose Remember logins there to save them with OS encryption.')}
            </GuideTopic>
            <GuideTopic title={t('Hardware report contents')}>{rich('The <0/> SPL Memo records the CPU model, host cores and RAM, and the cores and RAM available to the container. The operator reports those figures. The chain verifies the signature, while hardware measurements remain self-reported.', undefined, [<code>specs:v1</code>])}</GuideTopic>
          </section>
        )}
      </div>
    </aside>
  );
}

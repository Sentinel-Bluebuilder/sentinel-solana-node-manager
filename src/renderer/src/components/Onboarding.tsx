import { useState } from 'react';
import type { ReactNode } from 'react';
import { useApp } from '../store/app';
import { MIcon } from './MIcon';
import { t } from '../i18n';
import './onboarding.css';

/**
 * First-run welcome. Four steps, all listed at the side and open in any order; it can be skipped
 * at any point. Persisted via `settings.seenOnboarding`.
 */
export function Onboarding() {
  const { settings, saveSettings } = useApp();
  const [slide, setSlide] = useState(0);
  // The furthest step opened: the ones before it are marked as seen in the list.
  const [furthest, setFurthest] = useState(0);

  if (!settings || settings.seenOnboarding) return null;

  const done = async () => {
    await saveSettings({ seenOnboarding: true });
  };

  const slides = [
    {
      name: t('Welcome'),
      art: <ArtNetwork />,
      title: t('Welcome to Sentinel Node Manager'),
      body: t('A node gives people a private way onto the open internet. They pay it in tDVPN for what they use, and this app sets the node up and looks after it.'),
      facts: [
        { icon: 'sell', name: t('Three prices, all yours'), text: t('Per gigabyte, per hour, and per hour for a provider who leases the node. The program keeps a fee from each payment.') },
        { icon: 'vpn_lock', name: t('Six VPN protocols'), text: t('WireGuard, AmneziaWG, V2Ray, Xray, OpenVPN and Hysteria2.'), chips: PROTOCOLS },
        { icon: 'science', logo: SOLANA, name: t('Solana devnet'), text: t('This version runs on devnet. SOL and tDVPN here are test tokens.') },
      ],
    },
    {
      name: t('Where it runs'),
      art: <ArtHosting />,
      title: t('Run it on this computer or on a server'),
      body: t('The app installs the node in Docker, funds its key, opens it on Solana and keeps it running. You choose where it lives.'),
      facts: [
        { icon: 'laptop_windows', logo: DOCKER, name: t('This computer'), text: t('Up to 3 nodes, with Docker running. Users reach them through open ports on your router, or through a relay.') },
        { icon: 'dns', name: t('A server over SSH'), text: t('Ubuntu or Debian with root or passwordless sudo. Setup can install Docker.') },
        { icon: 'lan', name: t('Many at once'), text: t('Deploy to a whole list of servers in one run.') },
      ],
    },
    {
      name: t('Wallet and keys'),
      art: <ArtWallet />,
      title: t('One wallet, and a key for every node'),
      body: t('The wallet funds each node and receives what you withdraw. Earnings collect on the node, which signs with a key of its own. You choose that key when you deploy, and it cannot be changed later.'),
      facts: [
        { icon: 'key', name: t('A new key'), text: t('The node gets its own 24 words. Save them: your wallet phrase does not bring this node back.') },
        { icon: 'account_tree', name: t('Your wallet phrase'), text: t('The key is derived from your phrase at {path}. The phrase alone restores the node, its bond and its earnings.', { path: `\u2066${NODE_KEY_PATH}\u2069` }) },
        { icon: 'description', name: t('A key-file wallet'), text: t('A key file has no phrase, so its nodes always get a new key.') },
      ],
    },
    {
      name: t('What a node needs'),
      art: <ArtFunding />,
      title: t('Each node needs 1 tDVPN and 0.06 SOL'),
      body: t('Send both to your wallet before you deploy. You find its address on the Wallet page.'),
      facts: [
        { icon: 'lock', logo: SHIELD, name: t('1 tDVPN bond'), text: t('Locked while the node runs. After you remove the node it returns to your wallet, 1 hour later on devnet today.') },
        { icon: 'receipt_long', logo: SOLANA, name: '0.06 SOL', text: t('0.05 goes to the node for rent and about a year of hourly check-ins. 0.01 stays in the wallet to pay for the transfer.') },
        { icon: 'undo', name: t('It comes back'), text: t('Remove a node and what is left on it returns with the bond.') },
      ],
    },
  ] as const satisfies readonly Slide[];

  const open = (next: number) => {
    setSlide(next);
    setFurthest((seen) => Math.max(seen, next));
  };
  const s = slides[slide];
  const last = slide === slides.length - 1;

  return (
    <div className="ob-scrim no-drag" data-onboarding>
      <div className="ob-panel" role="dialog" aria-modal="true" aria-labelledby="ob-title">
        <div className="ob-rail">
          <div className="ob-brand">Sentinel Node Manager</div>
          <ol className="ob-steps">
            {slides.map((item, i) => (
              <li key={item.name}>
                <button
                  type="button"
                  className="ob-step"
                  data-ob-step={i + 1}
                  data-seen={i < furthest && i !== slide ? '' : undefined}
                  aria-current={i === slide ? 'step' : undefined}
                  onClick={() => open(i)}
                >
                  <span className="ob-step-n">{i < furthest && i !== slide ? <MIcon name="check" size={14} aria-hidden /> : i + 1}</span>
                  <span className="ob-step-name">{item.name}</span>
                </button>
              </li>
            ))}
          </ol>
        </div>

        <div className="ob-main">
          {/* Keyed by step, so each drawing comes in afresh. */}
          <div className="ob-art" key={slide} aria-hidden>{s.art}</div>
          <div className="ob-copy" key={`copy-${slide}`}>
            <div className="ob-count">
              <span className="ob-count-n" aria-hidden>{String(slide + 1).padStart(2, '0')}</span>
              <span className="ob-count-bars" aria-hidden>
                {slides.map((item, i) => <i key={item.name} data-on={i === slide ? '' : undefined} data-done={i < slide ? '' : undefined} />)}
              </span>
              <span className="ob-count-text">{t('Step {slide} of {slides}', { slide: slide + 1, slides: slides.length })}</span>
            </div>
            <h2 className="ob-title" id="ob-title">{s.title}</h2>
            <p className="ob-body">{s.body}</p>
            <dl className="ob-facts">
              {s.facts.map((fact: Fact) => (
                <div key={fact.icon}>
                  <dt>
                    <span className="ob-fact-icon" aria-hidden>
                      {fact.logo ? <img src={fact.logo} alt="" /> : <MIcon name={fact.icon} size={24} weight={200} />}
                    </span>
                    {fact.name}
                  </dt>
                  {fact.chips ? (
                    // The names are the text; the logos are for the eye.
                    <dd className="ob-chips" aria-label={fact.text}>
                      {fact.chips.map((chip) => (
                        <span key={chip.name} className="ob-chip"><img src={chip.logo} alt="" />{chip.name}</span>
                      ))}
                    </dd>
                  ) : <dd>{fact.text}</dd>}
                </div>
              ))}
            </dl>
          </div>
          <div className="ob-actions">
            <button className="btn btn-ghost" onClick={done}>
              {t('Skip')}
            </button>
            <span className="ob-spacer" />
            {slide > 0 && (
              <button className="btn btn-secondary" onClick={() => open(slide - 1)}>
                <MIcon name="arrow_back" size={14} />
                {t('Back')}
              </button>
            )}
            {last ? (
              <button className="btn btn-primary" onClick={done}>
                {t('Get started')}
                <MIcon name="check" size={14} />
              </button>
            ) : (
              <button className="btn btn-primary" onClick={() => open(slide + 1)}>
                {t('Next')}
                <MIcon name="arrow_forward" size={14} />
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

// The logos the app already ships, shown wherever their names are.
const SHIELD = './brand/sentinel-shield.svg';
const SOLANA = './brand/solana-mark.svg';
const DOCKER = './brand/docker.svg';
const PROTOCOLS = [
  { name: 'WireGuard', logo: './brand/protocols/wireguard.svg' },
  { name: 'AmneziaWG', logo: './brand/protocols/amneziawg.svg' },
  { name: 'V2Ray', logo: './brand/protocols/v2ray.png' },
  { name: 'Xray', logo: './brand/protocols/xray.svg' },
  { name: 'OpenVPN', logo: './brand/protocols/openvpn.svg' },
  { name: 'Hysteria2', logo: './brand/protocols/hysteria2.svg' },
] as const;

interface Fact { icon: string; logo?: string; name: string; text: string; chips?: ReadonlyArray<{ name: string; logo: string }> }
interface Slide { name: string; art: ReactNode; title: string; body: string; facts: readonly Fact[] }

/** As `nodeKeyPath` in the main process makes them; N counts the wallet's nodes. */
const NODE_KEY_PATH = "m/44'/501'/7368'/N'";

// ─── Drawings ───
// One set, built from the page's own parts: glass tiles, light icons, a fine wire between them.
// The Sentinel shield is the master file, shown as it is: no plate, ring or glow on it (standard K1).

const Shield = ({ size }: { size: number }) => (
  <img className="ob-shield" src="./brand/sentinel-shield.svg" alt="" height={size} width={Math.round((size * 45) / 48)} />
);

function Tile({ icon, lead, small, faint, badgeLogo, children }: {
  icon?: string;
  lead?: boolean;
  small?: boolean;
  faint?: boolean;
  badgeLogo?: string;
  children?: ReactNode;
}) {
  return (
    <span className="ob-tile" data-lead={lead ? '' : undefined} data-small={small ? '' : undefined} data-faint={faint ? '' : undefined}>
      {icon && <MIcon name={icon} size={small ? 26 : 40} weight={200} />}
      {children}
      {badgeLogo && <span className="ob-tile-badge"><img src={badgeLogo} alt="" /></span>}
    </span>
  );
}

const Wire = ({ back }: { back?: boolean }) => <span className="ob-wire" data-back={back ? '' : undefined} />;

/** Step 1: the app's own lockup, large: the vector shield beside the written name (standard K3). */
function ArtNetwork() {
  return (
    <div className="ob-scene">
      <div className="ob-lockup">
        <Shield size={72} />
        <div>
          <span className="ob-lockup-name">Sentinel</span>
          <span className="ob-lockup-product">Node Manager</span>
        </div>
      </div>
    </div>
  );
}

/** Step 2: the app puts a node on this computer and on a server. */
function ArtHosting() {
  return (
    <div className="ob-scene">
      <Tile icon="laptop_windows" />
      <Wire back />
      <Shield size={56} />
      <Wire />
      <Tile icon="dns" />
    </div>
  );
}

/** Step 3: every node pays into the one wallet. */
function ArtWallet() {
  return (
    <div className="ob-scene">
      <Tile icon="deployed_code" small faint />
      <Tile icon="deployed_code" small />
      <Wire />
      <Tile icon="account_balance_wallet" lead />
      <Wire back />
      <Tile icon="deployed_code" small />
      <Tile icon="deployed_code" small faint />
    </div>
  );
}

/** Step 4: the two amounts a node takes. */
function ArtFunding() {
  return (
    <div className="ob-scene">
      <Tile><span className="ob-fig">1</span><small><img src={SHIELD} alt="" />tDVPN</small></Tile>
      <span className="ob-plus"><MIcon name="add" size={18} weight={300} /></span>
      <Tile><span className="ob-fig">0.06</span><small><img src={SOLANA} alt="" />SOL</small></Tile>
      <Wire />
      <Tile icon="deployed_code" lead />
    </div>
  );
}

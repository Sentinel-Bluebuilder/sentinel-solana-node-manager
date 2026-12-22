import { MIcon } from './MIcon';
import { ModalLayer } from './ModalLayer';
import { msg, t } from '../i18n';

// ─── How the wallet is kept ───
// Opened by "Learn more" on the wallet setup page. Every statement here is a row of
// docs/KEY-SECURITY.md ("What holds today" and "Known limits"): change them together.

const HOLDS = [
  {
    icon: 'shield_lock',
    title: msg('Locked by your operating system'),
    body: msg('Before anything is saved, the phrase or key file is encrypted by the system\'s own vault: Windows DPAPI, macOS Keychain or the Linux keyring. Without one, the app refuses to save a wallet.'),
  },
  {
    icon: 'password',
    title: msg('A standard 24-word phrase'),
    body: msg('A new wallet gets 24 words made to the BIP-39 standard. It counts only after you type some of the words back from your written copy.'),
  },
  {
    icon: 'content_paste_off',
    title: msg('Phrases do not linger'),
    body: msg('A copied phrase leaves the clipboard after one minute or when the app closes. Phrases and keys are hidden in every log.'),
  },
  {
    icon: 'lock',
    title: msg('Optional app password'),
    body: msg('Set one in Settings to lock the wallet, node keys and saved server logins with AES-256. It protects the files from other programs on this computer. A forgotten password cannot be reset.'),
  },
  {
    icon: 'dns',
    title: msg('Each node has its own key'),
    body: msg('A node signs with its own key, a plain file kept next to the node. It is a new key with its own 24 words, or one derived from your wallet phrase, and never the wallet\'s own key. It holds that node\'s bond and unpaid earnings.'),
  },
  {
    icon: 'edit_note',
    title: msg('Only you hold the way back'),
    body: msg('Nobody can restore a lost recovery phrase or key file. Keep your own copy somewhere safe and offline.'),
  },
] as const;

const LIMITS = [
  msg('On Windows, without an app password, other programs running under your account can open the saved wallet.'),
  msg('Windows clipboard history (Win+V), if you turned it on, keeps a copied phrase.'),
  msg('A node test runs on the node\'s server by default and puts the wallet key there for the minutes of the test. Run the test from this computer to keep the key here.'),
] as const;

export function KeySafetyDialog({ onClose }: { onClose: () => void }) {
  const title = t('How your wallet is kept safe');
  return (
    <ModalLayer label={title} onClose={onClose} closeOnBackdrop>
      <div className="ws-safe" onClick={(e) => e.stopPropagation()}>
        <header className="ws-safe-head">
          <span className="ws-safe-mark" aria-hidden><MIcon name="lock" size={24} /></span>
          <div className="ws-safe-heading">
            <h2>{title}</h2>
            <p>{t('Your recovery phrase or key file is encrypted on this computer. This is what the app does with it, and what it cannot protect you from.')}</p>
          </div>
          <button type="button" className="btn btn-ghost btn-sm ws-safe-x" onClick={onClose} aria-label={t('Close')}>
            <MIcon name="close" size={16} />
          </button>
        </header>

        <div className="ws-safe-scroll" tabIndex={0}>
          <ul className="ws-safe-grid">
            {HOLDS.map((item) => (
              <li key={item.icon}>
                <span className="ws-safe-icon" aria-hidden><MIcon name={item.icon} size={18} /></span>
                <div>
                  <h3>{t(item.title)}</h3>
                  <p>{t(item.body)}</p>
                </div>
              </li>
            ))}
          </ul>

          <section className="ws-safe-limits">
            <h3>{t('Good to know')}</h3>
            <ul>
              {LIMITS.map((line) => (
                <li key={line as unknown as string}>
                  <MIcon name="info" size={15} aria-hidden />
                  <span>{t(line)}</span>
                </li>
              ))}
            </ul>
          </section>
        </div>

        <footer className="ws-safe-foot">
          <button type="button" className="btn btn-primary" onClick={onClose}>{t('Close')}</button>
        </footer>
      </div>
    </ModalLayer>
  );
}

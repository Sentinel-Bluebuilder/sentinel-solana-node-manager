import { useEffect, useRef, useState } from 'react';
import type { CSSProperties, MouseEvent, ReactNode } from 'react';
import { PageHeader } from '../components/PageHeader';
import { MIcon } from '../components/MIcon';
import { QRCode } from '../components/QRCode';
import { KeySafetyDialog } from '../components/KeySafetyDialog';
import { useApp } from '../store/app';
import { DEPLOY_MIN_DVPN, DEPLOY_MIN_SOL } from '../components/DeploymentForm';
import { fmtSpendable, shortAddr } from '../lib/format';
import { pickCheckPositions } from '../../../shared/phrase-check';
import { PhraseCheck, PhraseWords } from '../components/PhraseCheck';
import type { PhraseWallets, WalletState } from '../../../shared/types';
import { fixed, rich, t } from '../i18n';
import { copySecret } from '../lib/copy-secret';
import './wallet-setup.css';

export function WalletSetup() {
  const { wallet, setWallet, navigate, pushToast, confirm, chainHealth } = useApp();
  const rpcDown = chainHealth.length > 0 && chainHealth.every((h) => !h.reachable);

  // Creating, restoring or importing replaces the wallet secret on disk. Never silently.
  const confirmReplace = async (): Promise<boolean> => {
    if (!wallet?.address) return true;
    const held = wallet.balanceReadAt === undefined ? { balanceDVPN: '—', balanceSOL: '—' } : { balanceDVPN: fmtSpendable(wallet.balanceDVPN), balanceSOL: fmtSpendable(wallet.balanceSOL ?? 0, 9) };
    return confirm({
      title: t('Replace the current wallet?'),
      body: (wallet.secretKind === 'keyfile' ? t('The wallet {address} ({balanceDVPN} tDVPN, {balanceSOL} SOL) will be removed from this device. Only its key file can restore it. Type REPLACE to continue.', { address: wallet.address, ...held }) : t('The wallet {address} ({balanceDVPN} tDVPN, {balanceSOL} SOL) will be removed from this device. Only its recovery phrase can restore it. Type REPLACE to continue.', { address: wallet.address, ...held })),
      tone: 'danger',
      confirmLabel: t('Replace wallet'),
      requireType: 'REPLACE',
    });
  };
  const [mode, setMode] = useState<'choose' | 'restore' | 'pick' | 'keyfile' | 'reveal' | 'funded'>(
    wallet?.address ? 'funded' : 'choose',
  );
  const [mnemonic, setMnemonic] = useState('');
  const [freshMnemonic, setFreshMnemonic] = useState<{ address: string; phrase: string } | null>(null);
  const [confirmedBackup, setConfirmedBackup] = useState(false);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [chainError, setChainError] = useState<string | null>(null);
  const [aboutKeys, setAboutKeys] = useState(false);

  const address = wallet?.address;
  const lastAddress = useRef(address);
  useEffect(() => {
    if (lastAddress.current === address) return;
    lastAddress.current = address;
    if (drafted.current) dropDraft(); // another wallet was opened or logged out meanwhile
    setMnemonic('');
    setConfirmedBackup(false);
    setCopied(false);
    setError(null);
    setChainError(null);
    setMode(address ? 'funded' : 'choose');
  }, [address]);

  function acceptWallet(result: WalletState, requestEpoch: number): boolean {
    const current = useApp.getState();
    if (!result.address) return false;
    if (current.walletEpoch !== requestEpoch) {
      return current.walletEpoch === requestEpoch + 1 && current.wallet?.address === result.address;
    }
    setWallet(result);
    return true;
  }

  // A new phrase that is left unchecked leaves nothing behind.
  const dropDraft = () => {
    setFreshMnemonic(null);
    setConfirmedBackup(false);
    setCopied(false);
    window.api.wallet.discardDraft().catch((err: unknown) => console.warn('[wallet setup] draft not dropped', err));
  };
  const drafted = useRef(false);
  drafted.current = freshMnemonic !== null;
  useEffect(() => () => {
    if (drafted.current) window.api.wallet.discardDraft().catch((err: unknown) => console.warn('[wallet setup] draft not dropped', err));
  }, []);

  const doCreate = async () => {
    const requestEpoch = useApp.getState().walletEpoch;
    setError(null);
    if (!(await confirmReplace())) return;
    setBusy(true);
    try {
      const draft = await window.api.wallet.draft(address ?? null);
      if (useApp.getState().walletEpoch !== requestEpoch) return;
      setConfirmedBackup(false);
      setFreshMnemonic({ address: draft.address, phrase: draft.mnemonic });
      setMode('reveal');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  // The words were right: only now is the wallet saved and signed in.
  const saveCreated = async () => {
    if (!freshMnemonic || busy) return;
    const requestEpoch = useApp.getState().walletEpoch;
    setError(null);
    setBusy(true);
    try {
      const created = await window.api.wallet.create(freshMnemonic.address, address ?? null);
      if (!acceptWallet(created, requestEpoch)) return;
      setFreshMnemonic(null);
      setMode('funded');
      pushToast({ title: t('Wallet created'), body: shortAddr(created.address, 10, 6), tone: 'success' });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  // A wallet file that does not open: nothing can be created over it, so the person needs a way on.
  const [unreadable, setUnreadable] = useState<false | 'file' | 'keychain'>(false);
  useEffect(() => {
    if (address) {
      setUnreadable(false);
      return;
    }
    let current = true;
    window.api.wallet.get().then(
      (w) => { if (current) setUnreadable(w.vaultUnreadable !== true ? false : w.keychainRefused ? 'keychain' : 'file'); },
      (err: unknown) => console.warn('[wallet setup] wallet state not read', err),
    );
    return () => { current = false; };
  }, [address]);
  const setAside = async () => {
    setError(null);
    setBusy(true);
    try {
      const { path, wallet: opened } = await window.api.wallet.setAsideUnreadable();
      setUnreadable(false);
      if (path) pushToast({ title: t('Wallet file set aside'), body: path, tone: 'success' });
      else setWallet(opened); // it opens after all
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const [found, setFound] = useState<PhraseWallets | null>(null);

  const mnemonicWordCount = mnemonic.trim().split(/\s+/).filter(Boolean).length;
  const validBip39Lengths = [12, 15, 18, 21, 24];
  const mnemonicLengthOk = validBip39Lengths.includes(mnemonicWordCount);

  // Other wallets make other addresses from the same words. When one of those has funds, the person chooses.
  const openPhrase = async (path?: string) => {
    const requestEpoch = useApp.getState().walletEpoch;
    const words = mnemonic.trim();
    setError(null);
    setBusy(true);
    try {
      if (!path) {
        const list = await window.api.wallet.phraseWallets(words);
        if (!list.read || list.wallets.some((w) => !w.standard && (w.balanceSOL > 0 || w.balanceDVPN > 0))) {
          setFound(list);
          setMode('pick');
          return;
        }
      }
      const w = path
        ? await window.api.wallet.restore(words, address ?? null, path)
        : await window.api.wallet.restore(words, address ?? null);
      // The phrase has done its work: it must not be on screen again if this form is reopened.
      setMnemonic('');
      setFound(null);
      if (!acceptWallet(w, requestEpoch)) return;
      setMode('funded');
      pushToast({
        title: t('Wallet restored'),
        body: shortAddr(w.address, 10, 6),
        tone: 'success',
      });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const doRestore = async () => {
    setError(null);
    if (!mnemonicLengthOk) {
      setError(
        t('A phrase has 12, 15, 18, 21 or 24 words. You entered {mnemonicWordCount}.', { mnemonicWordCount }),
      );
      return;
    }
    if (!(await confirmReplace())) return;
    await openPhrase();
  };

  // Import a solana-keygen key file (64-byte JSON). The file's text goes to the
  // main process, which encrypts it with the OS keychain before writing anything.
  const doImportKeyFile = async (file: File | undefined) => {
    const requestEpoch = useApp.getState().walletEpoch;
    if (!file) return;
    setError(null);
    if (file.size > 4096) {
      setError(t('That file is too large to be a key file.'));
      return;
    }
    if (!(await confirmReplace())) return;
    setBusy(true);
    try {
      const w = await window.api.wallet.importKey(await file.text(), address ?? null);
      if (!acceptWallet(w, requestEpoch)) return;
      setMode('funded');
      pushToast({ title: t('Wallet imported from key file'), body: shortAddr(w.address, 10, 6), tone: 'success' });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  // The funded view needs a wallet. Logging out while this screen is still mounted (right after
  // Create → Continue) used to leave it on 'funded' with no wallet, which renders nothing.
  useEffect(() => {
    if (mode === 'funded' && !wallet?.address) setMode('choose');
  }, [mode, wallet?.address]);

  const doRefresh = async () => {
    const requestEpoch = useApp.getState().walletEpoch;
    setRefreshing(true);
    setChainError(null);
    try {
      // Asked directly, not through the store: the store keeps the last wallet on a failure, and
      // this screen has to say that the balance was not read.
      const next = await window.api.wallet.refreshBalance();
      if (useApp.getState().walletEpoch === requestEpoch) setWallet(next);
    } catch (e) {
      if (useApp.getState().walletEpoch === requestEpoch) setChainError((e as Error).message);
    } finally {
      setRefreshing(false);
    }
  };

  // Probe chain on entry to the funded view so a balance of 0 with a
  // dead RPC surfaces as "chain unreachable" instead of "wallet empty".
  useEffect(() => {
    if (mode !== 'funded' || busy || !wallet?.address) return;
    let cancelled = false;
    (async () => {
      try {
        const next = await window.api.wallet.refreshBalance();
        if (!cancelled) {
          setWallet(next);
          setChainError(null);
        }
      } catch (e) {
        if (!cancelled) setChainError((e as Error).message);
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, busy, wallet?.address]);

  const copyAddress = async () => {
    if (!wallet?.address) return;
    try {
      await navigator.clipboard.writeText(wallet.address);
    } catch (e) {
      console.warn('[wallet setup] copy failed', e);
      pushToast({ title: t('Could not copy address'), body: t('Select the receiving address to copy it manually.'), tone: 'error' });
      return;
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 1400);
  };

  return (
    <div className={mode === 'choose' ? 'ws-stage' : 'flex flex-col gap-5 max-w-4xl mx-auto w-full pb-6'}>
      <PageHeader
        title={t('Wallet setup')}
        subtitle={t('Your recovery phrase or key file is encrypted and stays on this device.')}
      />

      {mode === 'choose' && (
        <div className="ws-center">
          <div className="ws-choices">
            <ChoiceCard
              index={1}
              art={<ArtCreate />}
              title={t('Create new wallet')}
              desc={t('Get a new 24-word recovery phrase. Write it down before you go on.')}
              cta={busy ? t('Working') : t('Create wallet')}
              busy={busy}
              onClick={doCreate}
              lead
            />
            <ChoiceCard
              index={2}
              art={<ArtPhrase />}
              title={t('Enter a recovery phrase')}
              desc={t('For a wallet you already have. Nodes made from its phrase come back too.')}
              cta={t('Enter phrase')}
              busy={busy}
              onClick={() => { setError(null); setMode('restore'); }}
            />
            <ChoiceCard
              index={3}
              art={<ArtKeyFile />}
              title={t('Use a key file')}
              desc={t('A Solana key file (.json). It has no recovery phrase, so the file is the only way back in.')}
              cta={t('Use key file')}
              busy={busy}
              onClick={() => { setError(null); setMode('keyfile'); }}
            />
          </div>
          {error && <div className="callout callout-danger">{t(error)}</div>}
          {unreadable === 'keychain' && (
            <div className="callout callout-warn ws-unreadable" role="alert">
              <div>
                <strong>{t('The app may not use its keychain key, so your saved wallet stays closed')}</strong>
                <p>
                  {window.api.platform === 'darwin'
                    ? t('macOS did not let the app use its keychain key. Quit the app, open it again and choose Always Allow when macOS asks. Your wallet file is kept.')
                    : t('The system keychain did not give the app its key. Unlock or turn on the keychain, then quit and open the app again. Your wallet file is kept.')}
                </p>
              </div>
            </div>
          )}
          {unreadable === 'file' && (
            <div className="callout callout-warn ws-unreadable" role="alert">
              <div>
                <strong>{t('A saved wallet on this computer cannot be opened')}</strong>
                <p>{t('Restart the app first, that may help. To use another wallet, set the old file aside. It is not deleted.')}</p>
              </div>
              <button type="button" className="btn btn-secondary" disabled={busy} onClick={() => void setAside()}>{t('Set it aside')}</button>
            </div>
          )}
          <div className="ws-trust">
            <span className="ws-trust-mark" aria-hidden><MIcon name="lock" size={20} /></span>
            <p>{t('Your recovery phrase or key file is encrypted and stays on this device.')}</p>
            <button type="button" className="btn btn-secondary" onClick={() => setAboutKeys(true)}>
              {t('Learn more')}
              <MIcon name="arrow_forward" size={14} />
            </button>
          </div>
          {aboutKeys && <KeySafetyDialog onClose={() => setAboutKeys(false)} />}
        </div>
      )}

      {mode === 'restore' && (
        <section className="card ws-setup-panel" aria-labelledby="ws-restore-title">
          <header>
            <h2 id="ws-restore-title">{t('Enter your recovery phrase')}</h2>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => { setMnemonic(''); setError(null); setMode('choose'); }} disabled={busy}>
              <MIcon name="arrow_back" size={14} />{t('Back')}
            </button>
          </header>
          <div className="ws-key-grid">
            <div className="ws-restore-input">
              <div className="ws-restore-label">
                <label htmlFor="ws-restore-phrase">{t('Recovery phrase')}</label>
                <span>{t('BIP-39')}</span>
              </div>
              <textarea
                id="ws-restore-phrase"
                value={mnemonic}
                onChange={(e) => setMnemonic(e.target.value)}
                rows={4}
                placeholder={t('tribe solution puppy eager nasty lonely …')}
                className="field-input"
                spellCheck={false}
                autoCapitalize="none"
                autoComplete="off"
                aria-describedby="ws-restore-count"
                aria-invalid={mnemonicWordCount > 0 && !mnemonicLengthOk}
              />
              <p id="ws-restore-count" className="ws-restore-count" data-valid={mnemonicLengthOk || undefined} role="status">
                {mnemonicWordCount === 0
                  ? t('Awaiting input')
                  : mnemonicLengthOk
                  ? t('{mnemonicWordCount} words, valid length', { mnemonicWordCount })
                  : t('{mnemonicWordCount} words. Needs 12, 15, 18, 21 or 24.', { mnemonicWordCount })}
              </p>
              {error && <div className="callout callout-danger text-xs" role="alert">{t(error)}</div>}
              <button
                className="btn btn-primary"
                onClick={doRestore}
                disabled={busy || !mnemonicLengthOk}
              >
                {busy ? t('Restoring') : t('Restore wallet')}
                <MIcon name="arrow_forward" size={14} />
              </button>
            </div>
            <dl className="ws-key-notes">
              <div><dt><MIcon name="lock" size={17} />{t('On this device')}</dt>
                <dd>{t('Paste your recovery phrase. It is encrypted at once and never saved as plain text.')}</dd></div>
              <div><dt><MIcon name="settings_backup_restore" size={17} />{t('Node recovery')}</dt>
                <dd>{t('Nodes made with “Use my wallet phrase” come back with their keys. You can withdraw from them at once.')}</dd></div>
              <div><dt><MIcon name="visibility" size={17} />{t('View only')}</dt>
                <dd>{t('Other nodes this wallet paid for are shown view only. Connect their server to manage them.')}</dd></div>
            </dl>
          </div>
        </section>
      )}

      {mode === 'pick' && found && (
        <section className="card ws-setup-panel" aria-labelledby="ws-pick-title">
          <header>
            <h2 id="ws-pick-title">{t('Choose your wallet')}</h2>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => { setFound(null); setError(null); setMode('restore'); }} disabled={busy}>
              <MIcon name="arrow_back" size={14} />{t('Back')}
            </button>
          </header>
          <div className="ws-phrase-body">
            <p className="ws-phrase-help">{found.read
              ? t('This phrase opens more than one address. Choose yours.')
              : t('The balances could not be read. Compare the addresses with your old wallet.')}</p>
            <div className="ws-pick">
              {found.wallets.map((w) => (
                <button key={w.path} type="button" disabled={busy} onClick={() => void openPhrase(w.path)}>
                  <span className="ws-pick-name">{w.standard ? t('Standard (Phantom, Solflare)')
                    : w.account ? t('Account {n}', { n: w.account })
                    : w.path === 'solana-keygen' ? t('Solana command line') : t('Older wallets, Ledger')}</span>
                  <span className="ws-pick-funds">{found.read ? `${fmtSpendable(w.balanceDVPN)} tDVPN, ${fmtSpendable(w.balanceSOL, 9)} SOL` : '—'}</span>
                  <bdi dir="ltr" className="mono-inline">{w.address}</bdi>
                </button>
              ))}
            </div>
            {error && <div className="callout callout-danger text-xs" role="alert">{t(error)}</div>}
          </div>
        </section>
      )}

      {mode === 'keyfile' && (
        <section className="card ws-key-import ws-setup-panel" aria-labelledby="ws-key-import-title">
          <header>
            <h2 id="ws-key-import-title">{t('Use a key file')}</h2>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => { setError(null); setMode('choose'); }} disabled={busy}>
              <MIcon name="arrow_back" size={14} />{t('Back')}
            </button>
          </header>
          <div className="ws-key-grid">
            <div className="ws-key-picker">
              <span className="ws-key-format" aria-hidden="true"><MIcon name="data_object" size={24} />.json</span>
              <h3>{t('Solana keypair file')}</h3>
              <p id="ws-key-format">{t('Choose a JSON file containing a 64-byte Solana keypair. Files up to 4 KiB are supported.')}</p>
              <label className={`btn btn-primary ws-key-choose${busy ? ' opacity-60' : ''}`}>
                <MIcon name="folder_open" size={16} />
                {busy ? t('Working') : t('Choose key file')}
                <input
                  type="file"
                  accept=".json,application/json"
                  className="sr-only"
                  disabled={busy}
                  aria-describedby="ws-key-format"
                  onChange={(e) => {
                    void doImportKeyFile(e.target.files?.[0]);
                    e.target.value = ''; // choosing the same file again must work
                  }}
                />
              </label>
              {error && <div className="callout callout-danger text-xs" role="alert">{t(error)}</div>}
            </div>
            <dl className="ws-key-notes">
              <div><dt><MIcon name="lock" size={17} />{t('On this device')}</dt>
                <dd>{t('The app stores an encrypted copy and leaves your original file unchanged.')}</dd></div>
              <div><dt><MIcon name="settings_backup_restore" size={17} />{t('Node recovery')}</dt>
                <dd>{t('The app checks wallet history for nodes after import. Node keys created from a recovery phrase still require that phrase.')}</dd></div>
            </dl>
          </div>
          <aside className="ws-key-backup">
            <MIcon name="warning" size={19} />
            <div><h3>{t('Keep an offline backup')}</h3>
              <p>{t('Importing a key file does not create a recovery phrase. Keep a secure copy of the file to restore this wallet.')}</p></div>
          </aside>
        </section>
      )}

      {mode === 'reveal' && freshMnemonic && (
        <MnemonicReveal
          mnemonic={freshMnemonic.phrase}
          copied={copied}
          onCopy={async () => {
            await copySecret(freshMnemonic.phrase);
            setCopied(true);
            setTimeout(() => setCopied(false), 1400);
          }}
          confirmedBackup={confirmedBackup}
          onConfirm={(v) => setConfirmedBackup(v)}
          onContinue={() => void saveCreated()}
          onBack={() => { dropDraft(); setError(null); setMode(address ? 'funded' : 'choose'); }}
          busy={busy}
          error={error}
        />
      )}

      {mode === 'funded' && wallet?.address && (
        <>
          <div className="card">
            <div className="card-header">
              <div className="card-title">{t('Funding status')}</div>
              {wallet.balanceReadAt === undefined ? (
                <span className="chip chip-muted">{t('Balance not read yet')}</span>
              ) : wallet.balanceDVPN >= DEPLOY_MIN_DVPN && (wallet.balanceSOL ?? 0) >= DEPLOY_MIN_SOL ? (
                <span className="chip chip-success">
                  <MIcon name="verified" size={12} />
                  {t('Ready')}
                </span>
              ) : (
                <span className="chip chip-warn">{t('Not funded yet')}</span>
              )}
            </div>
            <div className="card-body flex flex-col gap-4">
              <div className="flex flex-col sm:flex-row items-start sm:items-center gap-4">
                <QRCode value={wallet.address} size={104} />
                <div className="flex-1 min-w-0 w-full">
                  <div
                    className="text-[11px] uppercase tracking-wider mb-1"
                    style={{ color: 'var(--text-dim)' }}
                  >
                    {t('Wallet address')}
                  </div>
                  <div
                    className="mono-inline text-[13px] break-all leading-relaxed"
                    style={{ color: 'var(--text)' }}
                  >
                    {wallet.address}
                  </div>
                  <div
                    className="mt-2 flex items-center gap-3 text-[11px]"
                    style={{ color: 'var(--text-dim)' }}
                  >
                    <span>{shortAddr(wallet.address, 10, 8)}</span>
                    <button
                      onClick={copyAddress}
                      className="flex items-center gap-1"
                      style={{ color: 'var(--accent)' }}
                    >
                      <MIcon name="content_copy" size={12} />
                      {copied ? t('Copied') : t('Copy')}
                    </button>
                  </div>
                </div>
              </div>
              {(chainError || rpcDown) && (
                <div className="callout callout-danger text-xs flex items-start gap-2">
                  <MIcon name="cloud_off" size={14} />
                  <div className="flex-1">
                    <div className="font-medium">{t('Cannot reach Solana devnet')}</div>
                    <div style={{ color: 'var(--text-muted)' }}>
                      {t('The balance may be out of date. No endpoint answered')}
                      {chainError ? <>: <span className="mono-inline">{t(chainError)}</span></> : t('. Check Settings.')}
                    </div>
                  </div>
                </div>
              )}
              <div className="grid grid-cols-2 gap-6">
                <div>
                  <div
                    className="text-[11px] uppercase tracking-wider"
                    style={{ color: 'var(--text-dim)' }}
                  >
                    {t('Current balance')}
                  </div>
                  <div
                    className="mt-1 text-2xl font-medium"
                    style={{ color: 'var(--text)' }}
                  >
                    {wallet.balanceReadAt === undefined ? '—' : fmtSpendable(wallet.balanceDVPN)}{' '}
                    <span className="text-lg" style={{ color: 'var(--text-muted)' }}>
                      tDVPN
                    </span>
                    <span className="text-sm ms-2" style={{ color: 'var(--text-muted)' }}>
                      {t('and {balanceSOL} SOL', { balanceSOL: wallet.balanceReadAt === undefined ? '—' : fmtSpendable(wallet.balanceSOL ?? 0, 9) })}
                    </span>
                  </div>
                </div>
                <div>
                  <div
                    className="text-[11px] uppercase tracking-wider"
                    style={{ color: 'var(--text-dim)' }}
                  >
                    {t('Recommended for deploy')}
                  </div>
                  <div
                    className="mt-1 text-2xl font-medium"
                    style={{ color: 'var(--text)' }}
                  >
                    {rich('1 tDVPN + 0.06 SOL <0>per node</0>', undefined, [<span className="text-lg" style={{ color: 'var(--text-muted)' }} />])}
                  </div>
                </div>
              </div>
              <div
                className="text-xs leading-relaxed px-3 py-2.5"
                style={{
                  background: 'var(--bg-input)',
                  border: '1px solid var(--border)',
                  borderRadius: 'var(--radius-md)',
                  color: 'var(--text-muted)',
                }}
              >
                {rich('<0>How it works.</0> This wallet funds each new node (a 1 tDVPN bond plus SOL for fees) and receives what your nodes earn. Each node has its own key, kept encrypted in this app. When you deploy, you choose whether that key comes from your wallet phrase or gets its own 24 words.', undefined, [<b style={{ color: 'var(--text)' }} />])}
              </div>
            </div>
          </div>

          <div className="flex items-center justify-between">
            <button
              className="btn btn-ghost"
              onClick={() => setMode('choose')}
            >
              <MIcon name="arrow_back" size={14} />
              {t('Back to selection')}
            </button>
            <div className="flex gap-2">
              <button
                className="btn btn-secondary"
                onClick={doRefresh}
                disabled={refreshing}
              >
                <MIcon name="refresh" size={14} />
                {refreshing ? t('Querying chain') : t('Refresh balance')}
              </button>
              <button
                className="btn btn-primary"
                onClick={() => navigate({ name: 'overview' })}
              >
                {t('Proceed to dashboard')}
                <MIcon name="arrow_forward" size={14} />
              </button>
            </div>
          </div>
        </>
      )}
    </div>
  );
}

function MnemonicReveal({
  mnemonic,
  copied,
  onCopy,
  confirmedBackup,
  onConfirm,
  onContinue,
  onBack,
  busy,
  error,
}: {
  mnemonic: string;
  copied: boolean;
  onCopy: () => void | Promise<void>;
  confirmedBackup: boolean;
  onConfirm: (v: boolean) => void;
  /** The words were right. */
  onContinue: () => void;
  /** Leave without this wallet: nothing of it was saved. */
  onBack: () => void;
  busy: boolean;
  error: string | null;
}) {
  const [revealed, setRevealed] = useState(false);
  const words = mnemonic.trim().split(/\s+/);
  // Q0297: Continue opens a check of a few words by position; a wrong or empty word keeps the card open.
  // The words are not in the DOM while the check shows (PhraseCheck.tsx).
  const [checking, setChecking] = useState(false);
  const [positions, setPositions] = useState<number[]>([]);

  if (checking) {
    return (
      <section className="card ws-setup-panel" data-phrase-check aria-labelledby="ws-check-title">
        <header>
          <h2 id="ws-check-title">{t('Check your recovery phrase')}</h2>
          <MIcon name="fact_check" size={20} />
        </header>
        <PhraseCheck mnemonic={mnemonic} positions={positions} busy={busy} error={error}
          onShowAgain={() => { setRevealed(true); setChecking(false); }} onRight={onContinue} />
      </section>
    );
  }

  return (
    <section className="card ws-setup-panel" aria-labelledby="ws-record-title">
      <header>
        <h2 id="ws-record-title">{t('Record your recovery phrase')}</h2>
        <span className="ws-once"><MIcon name="hourglass_top" size={15} />{t('Not saved yet')}</span>
        <button type="button" className="btn btn-ghost btn-sm" onClick={onBack}>
          <MIcon name="arrow_back" size={14} />{t('Back')}
        </button>
      </header>
      <div className="ws-phrase-body">
        <p className="ws-phrase-help">{t('Write these {words} words down in order. Anyone with them can spend your funds. The wallet is saved once you have checked your copy.', { words: words.length })}</p>
        {revealed ? (
          <PhraseWords mnemonic={mnemonic} />
        ) : (
          <button type="button" className="ws-reveal" onClick={() => setRevealed(true)}>
            <MIcon name="visibility" size={22} />
            <strong>{t('Click to reveal phrase')}</strong>
            <span>{t('Make sure no one can see your screen')}</span>
          </button>
        )}
        <div className="ws-phrase-tools">
          <button className="btn btn-secondary btn-sm" onClick={() => void onCopy()} disabled={!revealed}>
            <MIcon name="content_copy" size={14} />
            {copied ? t('Copied') : t('Copy phrase')}
          </button>
          {revealed && (
            <button
              className="btn btn-ghost text-xs"
              onClick={() => setRevealed(false)}
              title={t('Hide the phrase')}
            >
              <MIcon name="visibility_off" size={14} />
              {t('Hide')}
            </button>
          )}
          <span className="ws-word-total">{t('{words} words, BIP-39', { words: words.length })}</span>
        </div>
        <div className="ws-phrase-footer">
          <label className="ws-backup-confirm">
            <input
              type="checkbox"
              checked={confirmedBackup}
              onChange={(e) => onConfirm(e.target.checked)}
              className="h-4 w-4 mt-0.5 flex-shrink-0"
            />
            <span className="leading-snug">
              {t('I saved my recovery phrase. Without it, the wallet cannot be recovered.')}
            </span>
          </label>
          <button
            className="btn btn-primary"
            disabled={!confirmedBackup}
            onClick={() => {
              if (!positions.length) setPositions(pickCheckPositions(words.length));
              setChecking(true);
            }}
          >
            {t('Continue')}
            <MIcon name="arrow_forward" size={14} />
          </button>
        </div>
      </div>
    </section>
  );
}

// ─── The three ways in ───
// One panel per way to sign in. The whole panel is the button; its drawing is lit when still and
// runs while the panel is hovered or focused (wallet-setup.css).

function ChoiceCard({
  index,
  art,
  title,
  desc,
  cta,
  onClick,
  busy,
  lead,
}: {
  index: number;
  art: ReactNode;
  title: string;
  desc: string;
  cta: string;
  onClick: () => void;
  busy: boolean;
  lead?: boolean;
}) {
  // The light under the pointer: its place is kept on the panel as two CSS variables.
  const follow = (e: MouseEvent<HTMLButtonElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    e.currentTarget.style.setProperty('--mx', `${e.clientX - box.left}px`);
    e.currentTarget.style.setProperty('--my', `${e.clientY - box.top}px`);
  };
  return (
    <button
      type="button"
      className={`ws-card${lead ? ' ws-card-lead' : ''}`}
      data-choice={index}
      onClick={onClick}
      onMouseMove={follow}
      disabled={busy}
    >
      <span className="ws-art" aria-hidden>{art}</span>
      <span className="ws-body">
        <span className="ws-title">{title}</span>
        <span className="ws-desc">{desc}</span>
      </span>
      <span className="ws-cta">
        {cta}
        <MIcon name="arrow_forward" size={16} aria-hidden />
      </span>
    </button>
  );
}

/** The round blue mark each drawing carries in its corner. */
function Badge({ x, y, children }: { x: number; y: number; children: ReactNode }) {
  return (
    <g transform={`translate(${x} ${y})`}>
      <circle className="ws-badge" r={17} />
      <g className="ws-glyph">{children}</g>
    </g>
  );
}

/** Widths of the 24 words, so the grid reads as text and not as a table. */
const WORD_WIDTHS = [20, 14, 24, 17, 22, 12, 16, 24, 13, 21, 18, 25, 23, 15, 19, 12, 24, 17, 14, 22, 25, 16, 20, 13];

/** Create: 24 empty places, and a new word written into each. */
function ArtCreate() {
  return (
    <svg viewBox="10 8 268 162" role="presentation" focusable="false">
      {WORD_WIDTHS.map((w, i) => {
        const x = 18 + (i % 6) * 42;
        const y = 32 + Math.floor(i / 6) * 27;
        return (
          <g key={i}>
            <rect className="ws-slot" x={x} y={y} width={34} height={18} rx={9} />
            <rect className="ws-word" x={x + 5} y={y + 6} width={w} height={6} rx={3} style={{ animationDelay: `${i * 70}ms` }} />
          </g>
        );
      })}
      <Badge x={256} y={148}>
        <path d="M-6 0H6M0-6V6" />
      </Badge>
    </svg>
  );
}

/** Lines of a phrase as somebody types it: [x, width] of every word. */
const TYPED_LINES: Array<Array<[number, number]>> = [
  [[36, 38], [84, 26], [120, 44], [174, 30], [214, 30]],
  [[36, 30], [76, 46], [132, 28], [170, 40]],
  [[36, 42], [88, 24], [122, 36]],
];

/** Enter a phrase: a text field, words arriving one after another, the caret after the last. */
function ArtPhrase() {
  let n = 0;
  return (
    <svg viewBox="10 8 268 162" role="presentation" focusable="false">
      <rect className="ws-frame" x={18} y={28} width={244} height={114} rx={12} />
      {TYPED_LINES.map((line, row) => line.map(([x, w]) => {
        const delay = n++ * 110;
        return <rect key={`${row}-${x}`} className="ws-typed" x={x} y={50 + row * 26} width={w} height={10} rx={5} style={{ animationDelay: `${delay}ms` }} />;
      }))}
      <rect className="ws-caret" x={164} y={98} width={2} height={18} rx={1} />
      <Badge x={256} y={148}>
        <path d="M-6.5 0A6.5 6.5 0 1 1 0 6.5" />
        <path d="M-9.9-2.8L-6.5 0.9L-3.1-2.8" />
      </Badge>
    </svg>
  );
}

/** Use a key file: a sheet holding the 64 bytes of a Solana key, inside a place to drop it. */
function ArtKeyFile() {
  return (
    <svg viewBox="10 8 268 162" role="presentation" focusable="false">
      <rect className="ws-drop" x={18} y={16} width={244} height={138} rx={14} />
      <g className="ws-file">
        <path className="ws-sheet" d="M106 28H162L182 48V134a8 8 0 0 1-8 8H106a8 8 0 0 1-8-8V36a8 8 0 0 1 8-8Z" />
        <path className="ws-fold" d="M162 28V40a8 8 0 0 0 8 8H182" />
        {Array.from({ length: 64 }, (_, i) => {
          const level = 0.22 + (((i * 29 + 7) % 5) * 0.19);
          return (
            <circle
              key={i}
              className="ws-byte"
              cx={112 + (i % 8) * 8}
              cy={66 + Math.floor(i / 8) * 8}
              r={2}
              style={{ ['--o' as string]: level.toFixed(2), animationDelay: `${((i * 37) % 64) * 38}ms` } as CSSProperties}
            />
          );
        })}
        <Badge x={182} y={136}>
          <circle cx={-5} cy={0} r={4} />
          <path d="M-1 0H9M5.5 0V3.5M9 0V2.5" />
        </Badge>
      </g>
    </svg>
  );
}

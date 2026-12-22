import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { WalletSetup } from '../../src/renderer/src/screens/WalletSetup';
import { useApp } from '../../src/renderer/src/store/app';

/**
 * Smoke-test the first-launch flow: "Create new wallet" reaches the
 * mnemonic-reveal step and blocks on the "I backed it up" checkbox before
 * proceeding to funding status.
 */

const FAKE_ADDRESS = 'sent1yftwk6a4h5fk4xzp3znk6puqj92uxw7jhxwd76';
const FAKE_MNEMONIC = 'tribe solution puppy eager nasty lonely advice gym worth above oblige rocket salmon merit cloth exchange ranch bulk flock quote orient vehicle flush vessel';

beforeEach(() => {
  const api = {
    wallet: {
      draft: vi.fn().mockResolvedValue({ address: FAKE_ADDRESS, mnemonic: FAKE_MNEMONIC }),
      discardDraft: vi.fn().mockResolvedValue(undefined),
      create: vi.fn().mockResolvedValue({ address: FAKE_ADDRESS, balanceDVPN: 0, createdAt: new Date().toISOString(), hasMnemonic: true }),
      restore: vi.fn(),
      get: vi.fn().mockResolvedValue({ address: null }),
      phraseWallets: vi.fn().mockResolvedValue({ read: true, wallets: [] }),
      setAsideUnreadable: vi.fn(),
      refreshBalance: vi.fn().mockResolvedValue({
        address: FAKE_ADDRESS,
        balanceDVPN: 5,
        createdAt: new Date().toISOString(),
        hasMnemonic: true,
      }),
      send: vi.fn(),
      qrSvg: vi.fn().mockResolvedValue('<svg></svg>'),
    },
  };
  (globalThis as unknown as { window: { api: unknown } }).window.api = api;
  // clipboard is a getter-only prop on the navigator from happy-dom; stub
  // via defineProperty.
  Object.defineProperty(navigator, 'clipboard', {
    value: { writeText: vi.fn() },
    writable: true,
    configurable: true,
  });

  // reset the store to baseline for each test
  useApp.setState({
    route: { name: 'wallet-setup' },
    wallet: null,
    walletBootstrapped: true,
    toasts: [],
    confirmPrompt: null,
    events: [],
    nodes: [],
    settings: null,
    chainHealth: [],
    liveStatuses: {},
    nodeHistory: {},
    progress: null,
    history: [],
    online: true,
  });
});

afterEach(() => cleanup());

describe('WalletSetup', () => {
  it('shows the three choice cards on first render', () => {
    render(<WalletSetup />);
    expect(screen.getByText(/Create new wallet/i)).toBeDefined();
    expect(screen.getByText('Enter a recovery phrase')).toBeDefined();
    expect(screen.getByText('Use a key file')).toBeDefined();
  });

  it('creates a wallet and requires backup confirmation before continue', async () => {
    const user = userEvent.setup();
    render(<WalletSetup />);

    // The "Create wallet" CTA is one of multiple buttons on screen — find
    // the one whose accessible label matches the current copy.
    const buttons = screen.getAllByRole('button');
    const initBtn = buttons.find((b) =>
      /Create wallet/i.test(b.textContent ?? '') && !/Restore/i.test(b.textContent ?? ''),
    );
    expect(initBtn).toBeDefined();
    await user.click(initBtn!);

    const firstWord = FAKE_MNEMONIC.split(/\s+/)[0];
    const reveal = await screen.findByRole('button', { name: /Click to reveal phrase/ });
    expect(screen.queryByText(firstWord)).toBeNull();
    await user.click(reveal);
    const wordEl = await screen.findByText(firstWord);
    expect(wordEl).toBeDefined();

    const continueBtn = screen.getByRole('button', { name: /Continue/i });
    expect(continueBtn.getAttribute('disabled')).not.toBeNull();

    const checkbox = screen.getByRole('checkbox');
    await user.click(checkbox);

    expect(continueBtn.getAttribute('disabled')).toBeNull();
  });

  // Q0297: Continue opens a 3-word check; a wrong word blocks, the right words finish.
  async function toCheck() {
    const user = userEvent.setup();
    const { container } = render(<WalletSetup />);
    const initBtn = screen.getAllByRole('button').find((b) =>
      /Create wallet/i.test(b.textContent ?? '') && !/Restore/i.test(b.textContent ?? ''),
    );
    await user.click(initBtn!);
    await user.click(await screen.findByRole('button', { name: /Click to reveal phrase/ }));
    await screen.findByText(FAKE_MNEMONIC.split(/\s+/)[0]);
    await user.click(screen.getByRole('checkbox'));
    await user.click(screen.getByRole('button', { name: /Continue/i }));
    const asks = [...container.querySelectorAll('[data-phrase-ask]')] as HTMLInputElement[];
    return { user, container, asks };
  }

  it('Q0297: a wrong word is rejected and the phrase is not in the DOM during the check', async () => {
    const { user, container, asks } = await toCheck();
    expect(asks.length).toBe(3);
    expect(container.querySelector('[data-phrase-word]')).toBeNull();
    const words = FAKE_MNEMONIC.split(/\s+/);
    for (const a of asks) await user.type(a, words[Number(a.dataset.phraseAsk) - 1]);
    await user.clear(asks[1]);
    await user.type(asks[1], 'zzzz');
    await user.click(container.querySelector('[data-phrase-check-submit]') as HTMLElement);
    expect(container.querySelector('[data-phrase-wrong]')?.getAttribute('data-phrase-wrong')).toBe(asks[1].dataset.phraseAsk);
    expect(screen.queryByText(/Funding status/i)).toBeNull();
  });

  it('Q0297: the right words reach the funded view', async () => {
    const { user, container, asks } = await toCheck();
    const words = FAKE_MNEMONIC.split(/\s+/);
    for (const a of asks) await user.type(a, words[Number(a.dataset.phraseAsk) - 1]);
    await user.click(container.querySelector('[data-phrase-check-submit]') as HTMLElement);
    expect(container.querySelector('[data-phrase-wrong]')).toBeNull();
    expect(await screen.findByText(/Funding status/i)).toBeDefined();
  });

  it('nothing is saved or signed in before the words are right, and then it is', async () => {
    const before = useApp.getState().walletEpoch;
    const { user, container, asks } = await toCheck();
    const words = FAKE_MNEMONIC.split(/\s+/);
    const untouched = () => {
      expect(window.api.wallet.create).not.toHaveBeenCalled();
      expect(useApp.getState().wallet).toBeNull();
      expect(useApp.getState().walletEpoch).toBe(before);
      expect(useApp.getState().toasts).toEqual([]);
    };
    untouched();
    for (const a of asks) await user.type(a, 'zzzz');
    await user.click(container.querySelector('[data-phrase-check-submit]') as HTMLElement);
    untouched();
    for (const a of asks) { await user.clear(a); await user.type(a, words[Number(a.dataset.phraseAsk) - 1]); }
    await user.click(container.querySelector('[data-phrase-check-submit]') as HTMLElement);
    await screen.findByText(/Funding status/i);
    expect(window.api.wallet.create).toHaveBeenCalledWith(FAKE_ADDRESS, null);
    expect(useApp.getState().wallet?.address).toBe(FAKE_ADDRESS);
  });

  it('Back, or leaving the page, drops the phrase and keeps the wallet that was there', async () => {
    const old = { address: 'OldWallet', balanceDVPN: 1, createdAt: null, hasMnemonic: true };
    const { user } = await toCheck();
    act(() => useApp.setState({ wallet: null }));
    await user.click(screen.getByRole('button', { name: /Show the phrase again/ }));
    await user.click(screen.getByRole('button', { name: /^Back$/ }));
    expect(screen.getByText(/Create new wallet/i)).toBeDefined();
    expect(window.api.wallet.discardDraft).toHaveBeenCalledTimes(1);
    cleanup();

    vi.mocked(window.api.wallet.refreshBalance).mockResolvedValue(old as never);
    useApp.setState({ wallet: old as never });
    const view = render(<WalletSetup />);
    await user.click(screen.getByRole('button', { name: /Back to selection/ }));
    await user.click(screen.getAllByRole('button').find((b) => /Create wallet/i.test(b.textContent ?? ''))!);
    act(() => useApp.getState().resolveConfirm(true));
    await screen.findByRole('button', { name: /Click to reveal phrase/ });
    expect(useApp.getState().wallet?.address).toBe('OldWallet');
    view.unmount();
    expect(window.api.wallet.discardDraft).toHaveBeenCalledTimes(2);
    expect(window.api.wallet.create).not.toHaveBeenCalled();
    expect(useApp.getState().wallet?.address).toBe('OldWallet');
  });

  it('restore asks which address when another one of the phrase has funds', async () => {
    const user = userEvent.setup();
    const at = (path: string, address: string, balanceSOL: number, standard = false) => ({ path, address, standard, balanceSOL, balanceDVPN: 0 });
    vi.mocked(window.api.wallet.phraseWallets).mockResolvedValue({ read: true, wallets: [at("m/44'/501'/0'/0'", 'AAA', 0, true), at("m/44'/501'/0'", 'BBB', 2)] });
    vi.mocked(window.api.wallet.refreshBalance).mockResolvedValue({ address: 'BBB', balanceDVPN: 0, createdAt: null, hasMnemonic: true });
    vi.mocked(window.api.wallet.restore).mockResolvedValue({ address: 'BBB', balanceDVPN: 0, createdAt: null, hasMnemonic: true });
    render(<WalletSetup />);
    await user.click(screen.getByRole('button', { name: /Enter phrase/ }));
    await user.type(screen.getByRole('textbox'), FAKE_MNEMONIC);
    await user.click(screen.getByRole('button', { name: /Restore wallet/ }));
    await screen.findByText('Choose your wallet');
    expect(window.api.wallet.restore).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: /BBB/ }));
    expect(window.api.wallet.restore).toHaveBeenCalledWith(FAKE_MNEMONIC, null, "m/44'/501'/0'");
    expect(useApp.getState().wallet?.address).toBe('BBB');
  });

  it('a wallet file that does not open is told, and can be set aside', async () => {
    const user = userEvent.setup();
    vi.mocked(window.api.wallet.get).mockResolvedValue({ address: null, vaultUnreadable: true } as never);
    vi.mocked(window.api.wallet.setAsideUnreadable).mockResolvedValue({ path: 'C:/x', wallet: { address: null } as never });
    render(<WalletSetup />);
    await user.click(await screen.findByRole('button', { name: 'Set it aside' }));
    expect(screen.queryByText(/cannot be opened/)).toBeNull();
  });

  it('a wallet the keychain refused gets the reopen advice, not Set it aside (macOS Deny)', async () => {
    vi.mocked(window.api.wallet.get).mockResolvedValue({ address: null, vaultUnreadable: true, keychainRefused: true } as never);
    render(<WalletSetup />);
    expect((await screen.findByRole('alert')).textContent).toMatch(/keychain/);
    expect(screen.queryByRole('button', { name: 'Set it aside' })).toBeNull();
    expect(screen.queryByText(/set the old file aside/)).toBeNull();
  });

  it('a failed save is shown on the check, and Check can be pressed again', async () => {
    vi.mocked(window.api.wallet.create).mockRejectedValueOnce(new Error('disk full'));
    const { user, container, asks } = await toCheck();
    const words = FAKE_MNEMONIC.split(/\s+/);
    for (const a of asks) await user.type(a, words[Number(a.dataset.phraseAsk) - 1]);
    const submit = container.querySelector('[data-phrase-check-submit]') as HTMLElement;
    await user.click(submit);
    expect((await screen.findByRole('alert')).textContent).toContain('disk full');
    expect(useApp.getState().wallet).toBeNull();
    await user.click(submit);
    expect(await screen.findByText(/Funding status/i)).toBeDefined();
  });

  it('log out while the recovery phrase is on the page removes the phrase (W28)', async () => {
    const user = userEvent.setup();
    useApp.setState({ wallet: { address: 'OldWallet', balanceDVPN: 1, createdAt: null, hasMnemonic: true } as never });
    render(<WalletSetup />);
    await user.click(screen.getByRole('button', { name: /Back to selection/ }));
    await user.click(screen.getAllByRole('button').find((b) => /Create wallet/i.test(b.textContent ?? ''))!);
    act(() => useApp.getState().resolveConfirm(true));
    const word = FAKE_MNEMONIC.split(/\s+/)[0];
    await user.click(await screen.findByRole('button', { name: /Click to reveal phrase/ }));
    await screen.findByText(word);
    act(() => useApp.getState().setWallet(null));
    expect(screen.queryByText(word)).toBeNull();
    expect(screen.getByText(/Create new wallet/i)).toBeDefined();
  });

  it('log out while on the funded view falls back to Create / Restore (no blank screen)', async () => {
    const { user, container, asks } = await toCheck();
    const words = FAKE_MNEMONIC.split(/\s+/);
    for (const a of asks) await user.type(a, words[Number(a.dataset.phraseAsk) - 1]);
    await user.click(container.querySelector('[data-phrase-check-submit]') as HTMLElement);
    await screen.findByText(/Funding status/i);
    act(() => useApp.setState({ wallet: null }));
    expect(await screen.findByText(/Create new wallet/i)).toBeDefined();
  });
});

// Coverage-map gap closed (12-22): the key-safety dialog was never opened by a test.
describe('KeySafetyDialog: How your wallet is kept safe', () => {
  it('Learn more opens it with what the app protects and what it cannot; Close and Escape close it', async () => {
    const user = userEvent.setup();
    render(<WalletSetup />);
    await user.click(await screen.findByRole('button', { name: /Learn more/ }));
    expect(await screen.findByRole('heading', { name: 'How your wallet is kept safe' })).toBeTruthy();
    expect(screen.getByText('Locked by your operating system')).toBeTruthy();
    expect(screen.getByText('Only you hold the way back')).toBeTruthy();
    await user.click(screen.getAllByRole('button', { name: 'Close' })[0]);
    expect(screen.queryByRole('heading', { name: 'How your wallet is kept safe' })).toBeNull();
    await user.click(screen.getByRole('button', { name: /Learn more/ }));
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('heading', { name: 'How your wallet is kept safe' })).toBeNull();
  });
});

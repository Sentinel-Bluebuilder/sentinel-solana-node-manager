import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { WalletSetup } from '../../src/renderer/src/screens/WalletSetup';
import { Wallet } from '../../src/renderer/src/screens/Wallet';
import { Onboarding } from '../../src/renderer/src/components/Onboarding';
import { GetStarted } from '../../src/renderer/src/components/GetStarted';
import { Sidebar } from '../../src/renderer/src/components/Sidebar';
import { ConfirmModal } from '../../src/renderer/src/components/ConfirmModal';
import { ToastStack } from '../../src/renderer/src/components/Toast';
import { ErrorBoundary } from '../../src/renderer/src/components/ErrorBoundary';
import { LanguagePicker } from '../../src/renderer/src/components/LanguagePicker';
import { TablePager, usePager } from '../../src/renderer/src/components/TablePager';
import { useApp } from '../../src/renderer/src/store/app';
import type { WalletState } from '../../src/shared/types';

// Rows A1 to A7, B2, B4, B5, B6, B7 and B8 of memory/TEST-MATRIX.md.

const ADDRESS = '42tTD4uQeZ1PAeq4bUCCfPUzsZFRWnW4knCbyp9F1gBh';
// Public test data, never funded.
const PHRASE = 'electric monitor gentle copper nerve ordinary solution echo twenty brick cement bench';
const wallet = { address: ADDRESS, balanceDVPN: 5, balanceSOL: 1, balanceReadAt: 1, createdAt: null, hasMnemonic: true, secretKind: 'mnemonic' } as unknown as WalletState;
const real = useApp.getState();
const api = { wallet: {} as Record<string, ReturnType<typeof vi.fn>>, docker: {} as Record<string, ReturnType<typeof vi.fn>>, events: {} as Record<string, unknown> };
const navigate = vi.fn();
const unhandled = vi.fn();

beforeEach(() => {
  window.localStorage.clear();
  navigate.mockReset();
  unhandled.mockReset();
  process.on('unhandledRejection', unhandled);
  api.wallet = {
    get: vi.fn().mockResolvedValue({ address: null }), phraseWallets: vi.fn().mockResolvedValue({ read: true, wallets: [] }),
    draft: vi.fn().mockResolvedValue({ address: ADDRESS, mnemonic: PHRASE }), discardDraft: vi.fn().mockResolvedValue(undefined), create: vi.fn().mockResolvedValue(wallet), restore: vi.fn().mockResolvedValue(wallet), importKey: vi.fn().mockResolvedValue(wallet),
    refreshBalance: vi.fn().mockResolvedValue(wallet), logout: vi.fn().mockResolvedValue(undefined), qrSvg: vi.fn().mockResolvedValue('<svg></svg>'), history: vi.fn().mockResolvedValue([]),
  };
  api.docker = { overview: vi.fn().mockResolvedValue({ reachable: true }), start: vi.fn().mockResolvedValue(undefined) };
  api.events = { list: vi.fn().mockResolvedValue([]), onChanged: () => () => undefined };
  (globalThis as unknown as { window: { api: unknown } }).window.api = { ...api, platform: 'win32', nodes: { testEscrow: () => new Promise(() => undefined) } };
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: vi.fn().mockResolvedValue(undefined) }, writable: true, configurable: true });
  Object.assign(HTMLElement.prototype, { showPopover: () => undefined, hidePopover: () => undefined });
  useApp.setState({ ...real, route: { name: 'wallet-setup' }, navigate, wallet: null, walletBootstrapped: true, toasts: [], confirmPrompt: null, nodes: [], nodesRead: true, liveStatuses: {}, chainHealth: [], settings: null }, true);
});
afterEach(async () => {
  vi.useRealTimers();
  cleanup();
  await new Promise((r) => setTimeout(r, 0));
  process.off('unhandledRejection', unhandled);
});
const click = (name: RegExp | string) => fireEvent.click(screen.getByRole('button', { name }));
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 20)); });

describe('A1: the welcome slides', () => {
  it.each([0, 1, 2, 3])('Skip on slide %i, and Get started at the end, store it once', async (slides) => {
    const saveSettings = vi.fn().mockResolvedValue(undefined);
    useApp.setState({ settings: { seenOnboarding: false } as never, saveSettings });
    render(<Onboarding />);
    for (let i = 0; i < slides; i++) click(/Next/);
    expect(screen.getByText(`Step ${slides + 1} of 4`)).toBeTruthy();
    click(slides === 3 ? /Get started/ : /Skip/);
    await settle();
    expect(saveSettings.mock.calls).toEqual([[{ seenOnboarding: true }]]);
  });
  it('is a modal dialog named by its title', () => {
    useApp.setState({ settings: { seenOnboarding: false } as never, saveSettings: vi.fn().mockResolvedValue(undefined) });
    render(<Onboarding />);
    const dialog = screen.getByRole('dialog', { name: 'Welcome to Sentinel Node Manager' });
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    click(/Next/);
    expect(screen.getByRole('dialog', { name: 'Run it on this computer or on a server' })).toBe(dialog);
  });
  it('is not shown again', () => {
    useApp.setState({ settings: { seenOnboarding: true } as never });
    const { container } = render(<Onboarding />);
    expect(container.textContent).toBe('');
  });
});

describe('A2: create a wallet', () => {
  const toPhrase = async () => {
    const view = render(<WalletSetup />);
    click(/Create wallet/);
    await screen.findByText(/Record your recovery phrase/);
    return view;
  };
  const answer = (container: HTMLElement, change: (word: string, i: number) => string) => {
    const words = PHRASE.split(' ');
    ([...container.querySelectorAll('[data-phrase-ask]')] as HTMLInputElement[]).forEach((el, i) => fireEvent.change(el, { target: { value: change(words[Number(el.dataset.phraseAsk) - 1], i) } }));
    click('Check');
  };

  it('reveal, copy and hide; copying is not possible while it is hidden', async () => {
    await toPhrase();
    const copy = () => screen.getByRole('button', { name: /Copy phrase|Copied/ }) as HTMLButtonElement;
    expect(copy().disabled).toBe(true);
    click(/Click to reveal/);
    fireEvent.click(copy());
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(PHRASE);
    click(/Hide/);
    expect(copy().disabled).toBe(true);
  });

  it.each([
    ['every word empty', () => ''], ['the first word wrong', (w: string, i: number) => (i ? w : 'abandon')], ['the last word wrong', (w: string, i: number) => (i === 2 ? 'abandon' : w)],
  ])('%s: stays, also after showing the phrase again', async (_what, change) => {
    const { container } = await toPhrase();
    fireEvent.click(screen.getByRole('checkbox'));
    click(/Continue/);
    answer(container, change);
    expect(screen.getByRole('alert')).toBeTruthy();
    click(/Show the phrase again/);
    expect(screen.getByText(/Record your recovery phrase/)).toBeTruthy();
    click(/Continue/);
    answer(container, (w) => ` ${w.toUpperCase()} `);
    expect(await screen.findByText('Funding status')).toBeTruthy();
    expect(container.textContent).not.toContain(PHRASE.split(' ')[0]);
  });

  it('a failure is shown, and no phrase screen appears', async () => {
    api.wallet.draft.mockRejectedValue(new Error('This computer cannot safely save your wallet key.'));
    render(<WalletSetup />);
    click(/Create wallet/);
    expect(await screen.findByText(/cannot safely save/)).toBeTruthy();
  });

  it.each([true, false])('with a wallet present it asks first; answer %s', async (yes) => {
    useApp.setState({ wallet });
    render(<WalletSetup />);
    click(/Back to selection/);
    click(/Create wallet/);
    expect(useApp.getState().confirmPrompt?.requireType).toBe('REPLACE');
    act(() => useApp.getState().resolveConfirm(yes));
    await settle();
    expect(api.wallet.draft).toHaveBeenCalledTimes(yes ? 1 : 0);
    expect(api.wallet.create).not.toHaveBeenCalled();
  });
});

describe('A3 and A4: restore', () => {
  const open = () => { render(<WalletSetup />); click(/Enter phrase/); return screen.getByRole('textbox') as HTMLTextAreaElement; };
  const go = () => screen.getByRole('button', { name: /^(arrow_forward)?Restore wallet/ }) as HTMLButtonElement;
  const file = (body: string) => {
    const input = document.querySelector('input[type=file]') as HTMLInputElement;
    fireEvent.change(input, { target: { files: [new File([body], 'id.json')] } });
  };

  it.each(Array.from({ length: 26 }, (_, i) => i))('%i words', (n) => {
    const box = open();
    fireEvent.change(box, { target: { value: Array(n).fill('bench').join(' \n ') } });
    expect(go().disabled).toBe(![12, 15, 18, 21, 24].includes(n));
  });

  it('sends the phrase once for two quick clicks', async () => {
    const box = open();
    fireEvent.change(box, { target: { value: ` ${PHRASE} ` } });
    fireEvent.click(go());
    await act(async () => undefined); // two real clicks never come in the same instant
    const again = screen.queryByRole('button', { name: /Restor(e wallet|ing)/ });
    if (again) fireEvent.click(again);
    await settle();
    expect(api.wallet.restore.mock.calls).toEqual([[PHRASE, null]]);
    expect(screen.getByText('Funding status')).toBeTruthy();
  });

  it('a refused phrase is explained and stays in the box', async () => {
    api.wallet.restore.mockRejectedValue(new Error("That recovery phrase doesn't look right."));
    const box = open();
    fireEvent.change(box, { target: { value: PHRASE } });
    fireEvent.click(go());
    expect(await screen.findByText(/doesn't look right/)).toBeTruthy();
    expect(box.value).toBe(PHRASE);
  });

  it('after a restore the phrase is not on any later screen', async () => {
    const box = open();
    fireEvent.change(box, { target: { value: PHRASE } });
    fireEvent.click(go());
    await screen.findByText('Funding status');
    click(/Back to selection/);
    click(/Enter phrase/);
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('');
  });

  it('an old error is gone after Back', async () => {
    api.wallet.restore.mockRejectedValue(new Error("That recovery phrase doesn't look right."));
    const box = open();
    fireEvent.change(box, { target: { value: PHRASE } });
    fireEvent.click(go());
    await screen.findByText(/doesn't look right/);
    click('Back');
    expect(screen.queryByText(/doesn't look right/)).toBeNull();
  });

  it('a key file is imported; a refused, a too large and no file are not', async () => {
    render(<WalletSetup />);
    click(/Use key file/);
    expect(screen.getByText(/Keep a secure copy of the file to restore this wallet/)).toBeTruthy();
    fireEvent.change(document.querySelector('input[type=file]') as HTMLInputElement, { target: { files: [] } });
    file('1'.repeat(5000));
    expect(await screen.findByText(/too large/)).toBeTruthy();
    expect(api.wallet.importKey).not.toHaveBeenCalled();
    api.wallet.importKey.mockRejectedValueOnce(new Error('That key file is not a Solana key'));
    file('{}');
    expect(await screen.findByText(/not a Solana key/)).toBeTruthy();
    file('[1]');
    expect(await screen.findByText('Funding status')).toBeTruthy();
    expect(api.wallet.importKey.mock.calls).toEqual([['{}', null], ['[1]', null]]);
  });
});

describe('A5: the funded screen', () => {
  it('says so when the balance could not be read', async () => {
    api.wallet.refreshBalance.mockRejectedValue(new Error('no endpoint answered'));
    useApp.setState({ wallet: { ...wallet, balanceDVPN: 0, balanceSOL: 0 } });
    render(<WalletSetup />);
    click(/Refresh balance/);
    await settle();
    expect(screen.getByText(/Cannot reach Solana devnet/)).toBeTruthy();
  });
  it('copies the whole address, shows the new balance, and goes on', async () => {
    api.wallet.refreshBalance.mockResolvedValue({ ...wallet, balanceDVPN: 7 });
    useApp.setState({ wallet });
    render(<WalletSetup />);
    click(/Copy/);
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(ADDRESS);
    click(/Refresh balance/);
    await settle();
    expect(useApp.getState().wallet?.balanceDVPN).toBe(7);
    click(/Proceed to dashboard/);
    expect(navigate).toHaveBeenCalledWith({ name: 'overview' });
  });
});

describe('A6: log out', () => {
  const places = [['side bar', Sidebar], ['Wallet page', Wallet]] as const;
  it.each(places.flatMap(([where, C]) => (['mnemonic', 'keyfile'] as const).flatMap((kind) => [true, false].map((yes) => [where, kind, yes, C] as const))))('%s, %s, answer %s', async (_w, kind, yes, C) => {
    useApp.setState({ wallet: { ...wallet, secretKind: kind } as WalletState });
    render(<C />);
    click(/Log out/);
    const ask = useApp.getState().confirmPrompt;
    expect(ask?.requireType).toBe('LOGOUT');
    expect(ask?.body).toContain(kind === 'keyfile' ? 'key file' : 'recovery phrase');
    act(() => useApp.getState().resolveConfirm(yes));
    await settle();
    expect(api.wallet.logout).toHaveBeenCalledTimes(yes ? 1 : 0);
    expect(useApp.getState().wallet === null).toBe(yes);
  });
  it.each(places)('%s: a log out that fails says why, and the wallet stays', async (_w, C) => {
    api.wallet.logout.mockRejectedValue(new Error('The file is in use.'));
    useApp.setState({ wallet });
    render(<C />);
    click(/Log out/);
    act(() => useApp.getState().resolveConfirm(true));
    await settle();
    expect(useApp.getState().toasts.map((x) => [x.tone, x.body])).toEqual([['error', 'The file is in use.']]);
    expect(useApp.getState().wallet?.address).toBe(ADDRESS);
  });
});

describe('A7: Deploy your first node', () => {
  const funds = [[0, 0, false], [0.06, 1, true], [0.059, 1, false], [0.06, 0.996, false], [5, 0, false], [0, 5, false]] as const;
  it.each(funds.flatMap(([sol, dvpn, ok]) => ([true, false, 'error'] as const).map((docker) => [sol, dvpn, docker, ok] as const)))('%d SOL, %d tDVPN, Docker %s', async (sol, dvpn, docker, funded) => {
    if (docker === 'error') api.docker.overview.mockRejectedValue(new Error('off'));
    else api.docker.overview.mockResolvedValue({ reachable: docker });
    useApp.setState({ wallet: { ...wallet, balanceSOL: sol, balanceDVPN: dvpn } });
    const { container } = render(<GetStarted />);
    await settle();
    const b = (name: RegExp) => screen.getByRole('button', { name }) as HTMLButtonElement;
    expect(b(/Deploy locally/).disabled).toBe(!(funded && docker === true));
    expect(b(/Deploy via SSH/).disabled).toBe(!funded);
    expect(Boolean(screen.queryByRole('button', { name: /Check again/ }))).toBe(docker !== true);
    // The amount shown must not look like enough when it is not.
    if (!funded && dvpn < 1) expect(container.textContent).not.toMatch(/Now: [\d.]+ SOL, 1(\.00)? tDVPN/);
    if (!funded && sol < 0.06) expect(container.textContent).not.toMatch(/Now: 0\.06/);
  });
  it('Check again notices Docker, and a failed start does not go unhandled', async () => {
    api.docker.overview.mockResolvedValueOnce({ reachable: false });
    api.docker.start.mockRejectedValue(new Error('Docker Desktop is not installed.'));
    useApp.setState({ wallet });
    render(<GetStarted />);
    await settle();
    click(/Start Docker Desktop/);
    await settle();
    expect(unhandled).not.toHaveBeenCalled();
    click(/Check again/);
    await settle();
    expect(screen.queryByRole('button', { name: /Check again/ })).toBeNull();
  });
});

describe('B2: the side bar', () => {
  const entries: Array<[string, string]> = [['Overview', 'overview'], ['My Nodes', 'nodes'], ['Activity', 'activity'], ['Deploy locally', 'deploy-local'], ['Deploy via SSH', 'deploy-ssh'], ['Manage Docker', 'manage-docker'],
    ['Usage', 'usage'], ['Earnings', 'earnings'], ['Wallet', 'wallet'], ['CLI', 'cli'], ['On-Chain Specs', 'on-chain-specs'], ['System', 'system'], ['Settings', 'settings'], ['Help', 'help']];
  it.each(entries)('%s opens %s, and only that one is marked', (label, name) => {
    useApp.setState({ wallet, route: { name } as never });
    render(<Sidebar />);
    const named = screen.getAllByRole('button').filter((x) => x.textContent?.endsWith(label) && !/Log out/.test(x.textContent));
    expect(named).toHaveLength(1);
    fireEvent.click(named[0]);
    expect(navigate).toHaveBeenCalledWith(expect.objectContaining({ name }));
    expect(screen.getAllByRole('button').filter((x) => x.getAttribute('aria-current') === 'page' || /\bactive\b/.test(x.className))).toEqual(named);
  });
});

describe('B4: the language list', () => {
  it('opens on the current language, arrows go round, Escape closes and gives the focus back', () => {
    render(<LanguagePicker />);
    const button = screen.getByRole('button', { name: /Language/ });
    fireEvent.click(button);
    const items = screen.getAllByRole('menuitemradio');
    expect(items).toHaveLength(11);
    expect(document.activeElement).toBe(items[0]);
    for (let i = 1; i <= items.length; i++) {
      fireEvent.keyDown(document.activeElement as Element, { key: 'ArrowDown' });
      expect(document.activeElement).toBe(items[i % items.length]);
    }
    fireEvent.keyDown(document.activeElement as Element, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(items.at(-1));
    fireEvent.keyDown(document.activeElement as Element, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(button);
  });
});

describe('B5: the question dialog', () => {
  it('a second question answers the first one with no, so nothing waits for ever', async () => {
    const answers: boolean[] = [];
    void useApp.getState().confirm({ title: 'one' } as never).then((x) => answers.push(x));
    void useApp.getState().confirm({ title: 'two' } as never);
    await settle();
    expect(answers).toEqual([false]);
  });
  it('takes the focus, so the keyboard works on it and not on the page behind', () => {
    const behind = vi.fn();
    render(<><button onClick={behind}>Stop</button><ConfirmModal /></>);
    screen.getByText('Stop').focus();
    act(() => void useApp.getState().confirm({ title: 'Stop it?' } as never));
    expect(screen.getByText('Stop it?').closest('.fixed')?.contains(document.activeElement)).toBe(true);
  });
});

describe('B6: messages', () => {
  it('each one goes by itself after its own time, also when others come and go', () => {
    vi.useFakeTimers();
    render(<ToastStack />);
    act(() => void useApp.getState().pushToast({ title: 'first', tone: 'info', durationMs: 1000 }));
    act(() => { vi.advanceTimersByTime(900); });
    act(() => void useApp.getState().pushToast({ title: 'second', tone: 'error', durationMs: 1000 }));
    act(() => { vi.advanceTimersByTime(101); });
    expect([screen.queryByText('first'), Boolean(screen.queryByText('second'))]).toEqual([null, true]);
    click('Dismiss');
    expect(screen.queryByText('second')).toBeNull();
  });
  it('a failure stays longer, and nothing leaves while it is being read', () => {
    vi.useFakeTimers();
    render(<ToastStack />);
    act(() => void useApp.getState().pushToast({ title: 'plain', tone: 'info' }));
    act(() => void useApp.getState().pushToast({ title: 'failure', tone: 'error' }));
    act(() => { vi.advanceTimersByTime(4000); });
    const stack = screen.getByText('plain').closest('.toast')!.parentElement as HTMLElement;
    fireEvent.mouseEnter(stack);
    act(() => { vi.advanceTimersByTime(60_000); });
    expect(screen.queryByText('plain')).toBeTruthy();
    fireEvent.mouseLeave(stack);
    act(() => { vi.advanceTimersByTime(1001); });
    expect([screen.queryByText('plain'), Boolean(screen.queryByText('failure'))]).toEqual([null, true]);
    act(() => { vi.advanceTimersByTime(7000); });
    expect(screen.queryByText('failure')).toBeNull();
  });
  it('a burst does not push an error away', () => {
    render(<ToastStack />);
    act(() => {
      useApp.getState().pushToast({ title: 'Withdrawal failed', tone: 'error' });
      for (let i = 0; i < 6; i++) useApp.getState().pushToast({ title: `n${i}`, tone: 'info' });
    });
    expect(screen.queryByText('Withdrawal failed')).toBeTruthy();
  });
});

describe('B7: pages of a table', () => {
  function Table({ rows }: { rows: number }) {
    const pager = usePager(rows, 'matrix-pager');
    return <><output>{pager.rowStart}-{pager.rowEnd}</output><TablePager pager={pager} /></>;
  }
  const shown = () => screen.getByRole('status').textContent;

  it.each([10, 25, 50, 100].flatMap((size) => [0, 1, size - 1, size, size + 1, size * 7 + 3].map((rows) => [size, rows] as const)))('%i a page, %i rows: every row once, no empty page', (size, rows) => {
    render(<Table rows={rows} />);
    click(String(size));
    let from = 0;
    for (;;) {
      const to = Math.min(rows, from + size);
      expect(shown()).toBe(`${from}-${to}`);
      const next = screen.getByRole('button', { name: 'Next page' }) as HTMLButtonElement;
      if (to >= rows) { expect(next.disabled).toBe(true); break; }
      fireEvent.click(next);
      from = to;
    }
    expect(window.localStorage.getItem('matrix-pager')).toBe(String(size));
  });
  it.each([['1', '0-10'], ['10', '90-100'], ['0', '0-10'], ['11', '0-10'], ['2.5', '0-10'], ['-3', '0-10'], ['', '0-10']])('jump to "%s"', (page, want) => {
    render(<Table rows={100} />);
    const box = screen.getByRole('spinbutton', { name: 'Go to page' }) as HTMLInputElement;
    fireEvent.change(box, { target: { value: page } });
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(shown()).toBe(want);
  });
  it('jumps inside a parent form without submitting that form', () => {
    const submit = vi.fn();
    render(<form onSubmit={submit}><Table rows={100} /></form>);
    const box = screen.getByRole('spinbutton', { name: 'Go to page' });
    fireEvent.change(box, { target: { value: '8' } });
    expect(fireEvent.keyDown(box, { key: 'Enter' })).toBe(false);
    expect(shown()).toBe('70-80');
    expect(submit).not.toHaveBeenCalled();
  });

  it('a list that gets shorter shows its new last page', () => {
    const view = render(<Table rows={100} />);
    const box = screen.getByRole('spinbutton', { name: 'Go to page' });
    fireEvent.change(box, { target: { value: '10' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    view.rerender(<Table rows={33} />);
    expect(shown()).toBe('30-33');
    view.rerender(<Table rows={0} />);
    expect(shown()).toBe('0-0');
  });
});

describe('B8: an error inside a screen', () => {
  it('is shown, and Try again brings the screen back', async () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let broken = true;
    const Screen = () => { if (broken) throw new Error('boom'); return <p>fine</p>; };
    render(<ErrorBoundary><Screen /></ErrorBoundary>);
    expect(screen.getByText('Something went wrong')).toBeTruthy();
    click(/Try again/);
    expect(screen.getByText('Something went wrong')).toBeTruthy();
    broken = false;
    click(/Try again/);
    await waitFor(() => expect(screen.getByText('fine')).toBeTruthy());
    quiet.mockRestore();
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { WalletPhrase } from '../../src/renderer/src/components/WalletPhrase';
import { useApp } from '../../src/renderer/src/store/app';

// Public test data, never funded.
const PHRASE = 'electric monitor gentle copper nerve ordinary solution echo twenty brick cement bench';
const wallet = { address: 'A', balanceDVPN: 0, createdAt: null, hasMnemonic: true, secretKind: 'mnemonic' as const };
const onDone = vi.fn();
const reveal = vi.fn();
const phraseChecked = vi.fn();

function start(on: boolean) {
  (globalThis as unknown as { window: { api: unknown } }).window.api = {
    security: { status: vi.fn().mockResolvedValue({ on, locked: false }) },
    wallet: { revealPhrase: reveal, phraseChecked },
  };
  return render(<WalletPhrase onDone={onDone} />);
}

describe('the wallet phrase again', () => {
  beforeEach(() => {
    onDone.mockReset();
    reveal.mockReset().mockResolvedValue(PHRASE);
    phraseChecked.mockReset().mockResolvedValue({ ...wallet, phraseChecked: true });
    useApp.setState({ wallet, toasts: [] });
  });
  afterEach(() => cleanup());

  it('with an app password: nothing without it, a wrong one is told, the right one shows the words', async () => {
    const user = userEvent.setup();
    start(true);
    const field = await screen.findByLabelText('App password');
    const show = screen.getByRole('button', { name: /Show recovery phrase/ }) as HTMLButtonElement;
    expect(show.disabled).toBe(true);
    reveal.mockRejectedValueOnce(new Error('Wrong password.'));
    await user.type(field, 'nope{Enter}');
    expect((await screen.findByRole('alert')).textContent).toContain('Wrong password.');
    expect((field as HTMLInputElement).value).toBe('');
    await user.type(field, 'right one{Enter}');
    expect(await screen.findByText('electric')).toBeDefined();
    expect(reveal.mock.calls).toEqual([['nope'], ['right one']]);
  });

  it('a copy that was never checked is checked here, and only right words count', async () => {
    const user = userEvent.setup();
    const { container } = start(false);
    const show = screen.getByRole('button', { name: /Show recovery phrase/ });
    await vi.waitFor(() => expect((show as HTMLButtonElement).disabled).toBe(false));
    await user.click(show);
    await user.click(await screen.findByRole('button', { name: 'Check my copy' }));
    expect(container.querySelector('[data-phrase-word]')).toBeNull();
    const asks = [...container.querySelectorAll('[data-phrase-ask]')] as HTMLInputElement[];
    await user.click(screen.getByRole('button', { name: 'Check' }));
    expect(phraseChecked).not.toHaveBeenCalled();
    for (const a of asks) await user.type(a, PHRASE.split(' ')[Number(a.dataset.phraseAsk) - 1]);
    await user.click(screen.getByRole('button', { name: 'Check' }));
    await vi.waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(useApp.getState().wallet?.phraseChecked).toBe(true);
  });
});

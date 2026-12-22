import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ChainHostCard } from '../../src/renderer/src/components/ChainHostCard';
import { WalletTransfer } from '../../src/renderer/src/screens/WalletTransfer';
import { useApp } from '../../src/renderer/src/store/app';
import { setLocale, t } from '../../src/renderer/src/i18n';
import type { WalletState } from '../../src/shared/types';

// Messages written by the main process arrive as English sentences. A screen that shows one without t()
// shows English in every language, though the sentence is in the catalog (audit area E, 2026-12-16).

const ME = '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin';
const TO = '4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T';

beforeAll(() => setLocale('de'));
afterAll(() => setLocale('en'));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('a message from the main process is shown in the chosen language', () => {
  it('Settings, chain-call server: a refused connection', async () => {
    const said = 'The wallet was changed during the connection test.';
    vi.stubGlobal('api', {
      nodes: {
        chainHost: vi.fn().mockResolvedValue(null),
        setChainHost: vi.fn().mockResolvedValue({ ok: false, error: said, label: null }),
      },
    });
    render(<ChainHostCard />);
    fireEvent.change(screen.getByLabelText(t('Server address')), { target: { value: 'h1.example' } });
    fireEvent.change(screen.getByLabelText(t('SSH private key')), { target: { value: 'key' } });
    fireEvent.click(screen.getByRole('button', { name: t('Connect') }));
    const alert = await screen.findByRole('alert');
    expect(t(said)).not.toBe(said);
    expect(alert.textContent).toBe(t(said));
  });

  it('Wallet, send: a transfer the main process refused', async () => {
    const said = 'Amount must be greater than 0.';
    vi.stubGlobal('api', { wallet: { send: vi.fn().mockResolvedValue({ ok: false, error: said, errorCode: 'invalid-amount' }) } });
    useApp.setState({ refreshWallet: vi.fn().mockResolvedValue(true), refreshNodes: vi.fn().mockResolvedValue(undefined), refreshEvents: vi.fn().mockResolvedValue(undefined) });
    render(<WalletTransfer wallet={{ address: ME, balanceDVPN: 12.5, balanceSOL: 1, createdAt: '', hasMnemonic: true } as WalletState}
      onBusy={() => undefined} onTitle={() => undefined} onDone={() => undefined} />);
    fireEvent.change(screen.getByLabelText(t('Recipient address')), { target: { value: TO } });
    fireEvent.change(screen.getByLabelText(t('tDVPN amount')), { target: { value: '1' } });
    fireEvent.click(screen.getByRole('button', { name: new RegExp(t('Review transfer')) }));
    fireEvent.click(screen.getByRole('button', { name: new RegExp(t('Confirm and send')) }));
    const alert = await screen.findByRole('alert');
    expect(t(said)).not.toBe(said);
    expect(alert.textContent).toBe(t(said));
  });
});

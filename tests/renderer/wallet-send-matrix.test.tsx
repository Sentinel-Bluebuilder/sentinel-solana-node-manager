import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { WalletTransfer } from '../../src/renderer/src/screens/WalletTransfer';
import { ConfirmModal } from '../../src/renderer/src/components/ConfirmModal';
import { useApp } from '../../src/renderer/src/store/app';
import type { WalletState } from '../../src/shared/types';

// Rows B5, H1 and H2 of memory/TEST-MATRIX.md: the send dialog and the confirm dialog.

const ME = '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin';
const TO = '4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T';
const send = vi.fn();
const onBusy = vi.fn();
const onDone = vi.fn();

function mount(over: Partial<WalletState> = {}) {
  render(<WalletTransfer wallet={{ address: ME, balanceDVPN: 12.5, balanceSOL: 1, createdAt: '', hasMnemonic: true, ...over } as WalletState} onBusy={onBusy} onTitle={() => undefined} onDone={onDone} />);
}
const type = (label: string | RegExp, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const reviewButton = () => screen.getByRole('button', { name: /Review transfer/ }) as HTMLButtonElement;
const sendButton = () => screen.getByRole('button', { name: /Confirm and send|Sending/ }) as HTMLButtonElement;

beforeEach(() => {
  send.mockReset().mockResolvedValue({ ok: true, txHash: 'sig', height: 10, gasUsed: 5000 });
  onBusy.mockReset();
  onDone.mockReset();
  (globalThis as unknown as { window: { api: unknown } }).window.api = { wallet: { send } };
  useApp.setState({ refreshWallet: vi.fn().mockResolvedValue(undefined), refreshNodes: vi.fn().mockResolvedValue(undefined), refreshEvents: vi.fn().mockResolvedValue(undefined), confirmPrompt: null });
});
afterEach(cleanup);

describe('H1: what is sent is what was typed', () => {
  const cases = ['', '1.25'].flatMap((token) => ['', '0.1'].flatMap((sol) => ['', 'thanks'].map((memo) => ({ token, sol, memo }))));
  it.each(cases)('tDVPN "$token", SOL "$sol", memo "$memo"', async ({ token, sol, memo }) => {
    mount();
    type('Recipient address', ` ${TO} `);
    type('tDVPN amount', token);
    type('SOL amount', sol);
    type(/^Memo/, memo);
    if (!token && !sol) {
      expect(reviewButton().disabled).toBe(true);
      return;
    }
    fireEvent.click(reviewButton());
    expect(send).not.toHaveBeenCalled();
    expect(screen.getByText(TO)).toBeTruthy();
    fireEvent.click(sendButton());
    await screen.findByRole('button', { name: 'Done' });
    expect(send.mock.calls).toEqual([[{ from: ME, to: TO, amountDVPN: Number(token), amountSOL: sol ? 0.1 : undefined, memo: memo || undefined }]]);
  });

  it.each([12.5, 0.1 + 0.2, 0.000001, 1_234_567.654321])('Max fills in a tDVPN amount that can be sent, from %d', (balanceDVPN) => {
    mount({ balanceDVPN });
    type('Recipient address', TO);
    fireEvent.click(screen.getByRole('button', { name: 'Maximum tDVPN amount' }));
    expect(reviewButton().disabled).toBe(false);
  });

  it.each([1, 0.5, 0.0009025, 0.00091])('Max fills in a SOL amount that can be sent, from %d SOL', (balanceSOL) => {
    mount({ balanceSOL });
    type('Recipient address', TO);
    fireEvent.click(screen.getByRole('button', { name: 'Maximum SOL amount' }));
    expect(reviewButton().disabled).toBe(false);
  });
});

describe('W43 and W42: what the send window says afterwards', () => {
  const go = () => {
    mount();
    type('Recipient address', TO);
    type('tDVPN amount', '1');
    fireEvent.click(reviewButton());
    expect(screen.getByText(/only if this address never held tDVPN/)).toBeTruthy();
    fireEvent.click(sendButton());
  };
  it('not known whether it arrived: the transaction to look at, and no button that sends again', async () => {
    send.mockResolvedValue({ ok: false, txHash: 'sig', error: 'The transaction may have been sent', errorCode: 'unconfirmed' });
    go();
    expect((await screen.findByRole('link', { name: /View transaction/ })).getAttribute('href')).toContain('/tx/sig');
    expect(screen.getByRole('alert').textContent).toContain('may have been sent');
    expect(screen.queryByRole('button', { name: /Confirm and send|Back/ })).toBeNull();
  });
  it('a first payment to an address: what its tDVPN account cost', async () => {
    send.mockResolvedValue({ ok: true, txHash: 'sig', height: 10, gasUsed: 5000, accountRent: 767_350 });
    go();
    await screen.findByRole('button', { name: 'Done' });
    expect(screen.getAllByText('< 0.01 SOL').length).toBeGreaterThan(0); // two decimals on every figure (design standard 1.15)
  });
});

describe('H2: what must not go out', () => {
  it.each([
    ['empty', ''], ['Cosmos', 'sent1yftwk6a4h5fk4xzp3znk6puqj92uxw7jhxwd76'], ['short', TO.slice(0, 20)], ['a letter that is not used', `0${TO.slice(1)}`],
    ['own address', ME], ['two addresses', `${TO} ${TO}`],
  ])('address: %s', (_why, to) => {
    mount();
    type('Recipient address', to);
    type('tDVPN amount', '1');
    expect(reviewButton().disabled).toBe(true);
  });

  it.each(['0', '-1', '1e3', '1,5', '0.0000001', '12.500001', 'abc', '.', ' '])('tDVPN amount "%s"', (amount) => {
    mount();
    type('Recipient address', TO);
    type('tDVPN amount', amount);
    expect(reviewButton().disabled).toBe(true);
  });

  it.each(['0', '-1', '1', '0.9999', '0.0000000001'])('SOL amount "%s" of 1 SOL', (amount) => {
    mount();
    type('Recipient address', TO);
    type('SOL amount', amount);
    expect(reviewButton().disabled).toBe(true);
  });

  // A memo longer than a Solana transaction can carry passed Review and failed at send as "transaction too large".
  it.each([['513 letters', 'a'.repeat(513)], ['171 three-byte signs (513 bytes)', '€'.repeat(171)]])('memo of %s', (_why, memo) => {
    mount();
    type('Recipient address', TO);
    type('tDVPN amount', '1');
    type(/^Memo/, memo);
    expect(reviewButton().disabled).toBe(true);
    expect(screen.getByText(/Memo is too long/).textContent).toMatch(/512 bytes/);
  });

  it('a memo of exactly 512 bytes can be reviewed and is sent whole', async () => {
    mount();
    type('Recipient address', TO);
    type('tDVPN amount', '1');
    type(/^Memo/, '€'.repeat(170) + 'ab');
    fireEvent.click(reviewButton());
    fireEvent.click(sendButton());
    await screen.findByRole('button', { name: 'Done' });
    expect(send.mock.calls[0][0].memo).toBe('€'.repeat(170) + 'ab');
  });

  it('a wallet with no SOL for the fee', () => {
    mount({ balanceSOL: 0 });
    type('Recipient address', TO);
    type('tDVPN amount', '1');
    expect(reviewButton().disabled).toBe(true);
    expect(screen.getByRole('alert').textContent).toMatch(/SOL for network fees/);
  });

  it('a second click while the first is on its way', async () => {
    let finish: (v: unknown) => void = () => undefined;
    send.mockReturnValue(new Promise((r) => (finish = r)));
    mount();
    type('Recipient address', TO);
    type('tDVPN amount', '1');
    fireEvent.click(reviewButton());
    const b = sendButton();
    fireEvent.click(b);
    fireEvent.click(b);
    expect((screen.getByRole('button', { name: 'Back' }) as HTMLButtonElement).disabled).toBe(true);
    finish({ ok: true, txHash: 'sig' });
    await screen.findByRole('button', { name: 'Done' });
    expect(send).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: /Confirm and send/ })).toBeNull();
  });

  it('after a failure: the reason is shown, the fields are kept, and it can be sent again', async () => {
    send.mockResolvedValueOnce({ ok: false, error: 'Not enough SOL.', errorCode: 'insufficient-funds' });
    mount();
    type('Recipient address', TO);
    type('tDVPN amount', '1');
    fireEvent.click(reviewButton());
    fireEvent.click(sendButton());
    expect((await screen.findByRole('alert')).textContent).toBe('Not enough SOL.');
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect((screen.getByLabelText('tDVPN amount') as HTMLInputElement).value).toBe('1');
    fireEvent.click(reviewButton());
    fireEvent.click(sendButton());
    await screen.findByRole('button', { name: 'Done' });
  });
});

describe('B5: the confirm dialog', () => {
  const ask = (over: object = {}) => {
    render(<ConfirmModal />);
    return useApp.getState().confirm({ title: 'Withdraw?', body: 'x', tone: 'info', confirmLabel: 'Withdraw now', ...over });
  };
  it.each([
    ['Confirm', true, () => fireEvent.click(screen.getByRole('button', { name: 'Withdraw now' }))],
    ['Cancel', false, () => fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))],
    ['Escape', false, () => fireEvent.keyDown(window, { key: 'Escape' })],
    ['Enter on a harmless question', true, () => fireEvent.keyDown(window, { key: 'Enter' })],
    // Tab to Cancel, then Enter: the key belongs to the button that has the focus.
    ['Enter while Cancel has the focus', false, () => {
      const cancel = screen.getByRole('button', { name: 'Cancel' });
      cancel.focus();
      if (fireEvent.keyDown(cancel, { key: 'Enter' })) fireEvent.click(cancel);
    }],
  ] as const)('%s answers %s', async (_how, answer, act) => {
    const asked = ask();
    await screen.findByText('Withdraw?');
    act();
    await expect(asked).resolves.toBe(answer);
  });

  it('a dangerous question is not answered by Enter', async () => {
    void ask({ tone: 'danger' });
    await screen.findByText('Withdraw?');
    fireEvent.keyDown(window, { key: 'Enter' });
    expect(useApp.getState().confirmPrompt).not.toBeNull();
  });

  it('a typed name must match', async () => {
    const asked = ask({ tone: 'danger', requireType: 'node-1' });
    await screen.findByText('Withdraw?');
    const yes = screen.getByRole('button', { name: 'Withdraw now' }) as HTMLButtonElement;
    for (const wrong of ['', 'node', 'NODE-1', 'node-11']) {
      fireEvent.change(screen.getByRole('textbox'), { target: { value: wrong } });
      expect(yes.disabled).toBe(true);
    }
    fireEvent.change(screen.getByRole('textbox'), { target: { value: ' node-1 ' } });
    await waitFor(() => expect(yes.disabled).toBe(false));
    fireEvent.click(yes);
    await expect(asked).resolves.toBe(true);
  });
});

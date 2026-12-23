import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { installDialogFocus } from '../../src/renderer/src/lib/dialog-focus';

// ─── Tab must not leave an open window ───

let undo = () => undefined as void;
beforeEach(() => { undo = installDialogFocus(); });
afterEach(() => { undo(); cleanup(); });

const Page = ({ question = false }: { question?: boolean }) => (
  <div>
    <button>behind</button>
    {question && (
      <div style={{ zIndex: 60 }}><div role="alertdialog"><button>no</button><button>yes</button></div></div>
    )}
    <div style={{ zIndex: 40 }}><div role="dialog"><input aria-label="price" /><button disabled>off</button><button>save</button></div></div>
    <button>after</button>
  </div>
);

const walk = async (n: number, shift = false) => {
  const user = userEvent.setup();
  const seen: string[] = [];
  for (let i = 0; i < n; i++) {
    await user.tab({ shift });
    const el = document.activeElement as HTMLElement;
    seen.push(el.getAttribute('aria-label') ?? el.textContent ?? '');
  }
  return seen;
};

describe('Tab with a window open', () => {
  it('goes round inside it, forwards and backwards', async () => {
    render(<Page />);
    expect(await walk(4)).toEqual(['price', 'save', 'price', 'save']);
    screen.getByLabelText('price').focus();
    expect(await walk(2, true)).toEqual(['save', 'price']);
  });

  it('comes back in when the focus is on the page behind', async () => {
    render(<Page />);
    screen.getByText('after').focus();
    expect(await walk(1)).toEqual(['price']);
  });

  it('stays in the question on top, not in the window under it', async () => {
    render(<Page question />);
    expect(await walk(3)).toEqual(['no', 'yes', 'no']);
  });

  // Journey 19 (C12, CI 51097574306): the Wallet page keeps its closed wallet picker (role=dialog, popover) in
  // the page. It was taken for the open window: Tab moved focus nowhere, 60 presses out of 60.
  it('a closed popover or hidden dialog is no window: Tab walks the page', async () => {
    render(
      <div>
        <button>a</button>
        {/* Closed, as Chromium shows it: its own sheet hides a popover that is not open (display: none). */}
        <div role="dialog" style={{ display: 'none' }} {...{ popover: 'auto' }}><button>picker</button></div>
        <dialog role="dialog" style={{ display: 'none' }}><button>shut</button></dialog>
        <button>b</button>
      </div>,
    );
    expect(await walk(2)).toEqual(['a', 'b']);
  });

  it('without a window, walks the page as before', async () => {
    render(<div><button>a</button><button>b</button></div>);
    expect(await walk(2)).toEqual(['a', 'b']);
  });
});

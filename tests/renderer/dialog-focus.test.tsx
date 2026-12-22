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

  it('without a window, walks the page as before', async () => {
    render(<div><button>a</button><button>b</button></div>);
    expect(await walk(2)).toEqual(['a', 'b']);
  });
});

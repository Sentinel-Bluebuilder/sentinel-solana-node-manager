import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
import fs from 'node:fs';
import path from 'node:path';
import { Wallet } from '../../src/renderer/src/screens/Wallet';
import { useApp } from '../../src/renderer/src/store/app';
import type { WalletState } from '../../src/shared/types';

// Journey 10, run 50784739888: on the Wallet page the address card cut the address to 119 px at 1024x640 (264 px at
// 1280x720) with no way to read the hidden part in place. CLAUDE.md "Text overflow": a clipped compact label is a
// `.row-text`, which scrolls in place on hover or focus (and by hand with reduced motion).

const real = useApp.getState();
const ADDRESS = '3zHqUK1cGq1X17GLuZaTNaGB3PwjwVH7LiYSKRw4mE2A';
const api = () => new Proxy({ platform: 'linux' } as Record<string, unknown>, {
  get: (own, group: string) => own[group] ?? new Proxy({}, {
    get: (_t, method: string) => {
      if (/^on[A-Z]/.test(method)) return () => () => undefined;
      if (`${group}.${method}` === 'earnings.summary' || group === 'usage') return vi.fn().mockRejectedValue(new Error('not read'));
      return vi.fn().mockResolvedValue(/list|history|discovered|servers|savedLogins/i.test(method) ? [] : { ok: true, nodes: [] });
    },
  }),
});

beforeEach(() => {
  window.localStorage.clear();
  (globalThis as unknown as { window: { api: unknown } }).window.api = api();
  useApp.setState({ ...real, navigate: vi.fn(), refreshStatus: vi.fn().mockResolvedValue(undefined), refreshNodes: vi.fn().mockResolvedValue(undefined), refreshWallet: vi.fn().mockResolvedValue(undefined), toasts: [], confirmPrompt: null, wallet: { address: ADDRESS, balanceDVPN: 5, balanceSOL: 1 } as WalletState }, true);
});
afterEach(async () => {
  cleanup();
  await new Promise((r) => setTimeout(r, 0));
});

describe('Wallet page address', () => {
  it('the part that can be cut scrolls in place (.row-text), the whole address stays in the DOM with a copy action', async () => {
    render(<Wallet />);
    await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
    const full = document.querySelector('.wl-address-row .wl-full-address');
    expect(full?.textContent).toBe(ADDRESS);
    const cut = full?.querySelector(':scope > span');
    expect(cut?.classList.contains('row-text'), 'clipped part is a .row-text').toBe(true);
    expect(document.querySelector('.wl-address-row .wl-copy-address')).not.toBeNull();
  });

  it('no wallet.css rule hides the overflow of that part (it would stop the in-place scroll)', () => {
    const css = fs.readFileSync(path.join(__dirname, '../../src/renderer/src/screens/wallet.css'), 'utf8');
    const rules = [...css.matchAll(/([^{}]+)\{([^}]*)\}/g)].filter(([, sel]) => /\.wl-full-address\s*>\s*span/.test(sel));
    for (const [, sel, body] of rules) expect(body, sel.trim()).not.toMatch(/overflow(-x)?\s*:\s*(hidden|clip)/);
  });
});

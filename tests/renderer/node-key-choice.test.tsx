import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { NodeKeyChoice, nodeKeyField } from '../../src/renderer/src/components/NodeKeyChoice';
import { DeployLocal } from '../../src/renderer/src/screens/DeployLocal';
import { DeploySsh } from '../../src/renderer/src/screens/DeploySsh';
import { logoutText } from '../../src/renderer/src/lib/logout-text';
import { nodeKeyPath } from '../../src/main/services/keys';
import { useApp } from '../../src/renderer/src/store/app';
import type { DeployedNode, WalletState } from '../../src/shared/types';

// The key a new node gets, chosen on the deploy pages, and what the log-out dialog says about such nodes.

const start = vi.fn();
const real = useApp.getState();
const wallet = (secretKind: 'mnemonic' | 'keyfile') => ({ address: 'w', balanceDVPN: 5, balanceSOL: 1, balanceReadAt: 1, hasMnemonic: true, secretKind }) as unknown as WalletState;
const own = () => screen.getByRole('radio', { name: /Create a new key/ }) as HTMLInputElement;
const phrase = () => screen.getByRole('radio', { name: /Use my wallet phrase/ }) as HTMLInputElement;
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 5)); });

beforeEach(() => {
  window.localStorage.clear();
  start.mockReset().mockResolvedValue({ jobId: 'job' });
  (globalThis as unknown as { window: { api: unknown } }).window.api = {
    system: { report: async () => ({ osCompatible: true, memoryOk: true, dockerReachable: true, osLabel: 'Linux', memoryMb: 16384, cpuModel: 'cpu', cpuCores: 8 }) },
    docker: { overview: async () => ({ reachable: true, ncpu: 4, totalMemoryMb: 8192 }) },
    deploy: { start, capabilities: async () => ({ multiProtocol: true }), onProgress: () => () => undefined },
    ssh: { test: async () => ({ ok: true, latencyMs: 5, osInfo: 'Linux', message: 'ok' }) },
  };
  useApp.setState({ ...real, navigate: vi.fn(), pushToast: vi.fn(), nodes: [], settings: null, refreshSettings: async () => undefined, wallet: wallet('mnemonic') }, true);
});
afterEach(cleanup);

async function deploy(where: 'local' | 'ssh', before?: () => void) {
  render(where === 'local' ? <DeployLocal /> : <DeploySsh />);
  await settle();
  if (where === 'ssh') {
    fireEvent.change(screen.getByLabelText('Target host'), { target: { value: '198.51.101.7' } });
    fireEvent.change(screen.getByLabelText('SSH Password'), { target: { value: 'secret' } });
  }
  before?.();
  fireEvent.click(screen.getByRole('button', { name: /Deploy (local )?node/ }));
  await settle();
  expect(start).toHaveBeenCalledTimes(1);
  return start.mock.calls[0][0] as { nodeKey?: string };
}

describe.each(['local', 'ssh'] as const)('deploy %s', (where) => {
  it('a separate key is the default and the request stays as before', async () => {
    expect(await deploy(where, () => expect(own().checked).toBe(true))).not.toHaveProperty('nodeKey');
  });

  it('the wallet phrase is sent only when chosen, and choosing back undoes it', async () => {
    expect((await deploy(where, () => fireEvent.click(phrase()))).nodeKey).toBe('wallet');
    cleanup();
    start.mockClear();
    expect(await deploy(where, () => { fireEvent.click(phrase()); fireEvent.click(own()); })).not.toHaveProperty('nodeKey');
  });

  it('a wallet from a key file cannot choose the phrase', async () => {
    useApp.setState({ wallet: wallet('keyfile') });
    const sent = await deploy(where, () => {
      expect(phrase().disabled).toBe(true);
      expect(screen.getByText(/A key file holds one private key, not the phrase/)).toBeTruthy();
    });
    expect(sent).not.toHaveProperty('nodeKey');
  });
});

it('switching to a key-file wallet after choosing the phrase falls back to a separate key', () => {
  useApp.setState({ wallet: wallet('keyfile') });
  render(<NodeKeyChoice value="wallet" onChange={() => undefined} />);
  expect(own().checked).toBe(true);
  expect(nodeKeyField('wallet')).toEqual({});
});

it('the phrase option of a key-file wallet is a warning: hovering anywhere on it says why and what to do', () => {
  const show = vi.fn();
  Object.assign(HTMLElement.prototype, { showPopover: show, hidePopover: () => undefined });
  useApp.setState({ wallet: wallet('keyfile') });
  render(<NodeKeyChoice value="separate" onChange={() => undefined} />);
  const option = phrase().closest('label')!;
  expect(option.hasAttribute('data-blocked')).toBe(true);
  expect(own().closest('label')!.hasAttribute('data-blocked')).toBe(false);
  fireEvent.mouseEnter(option.parentElement!);
  expect(show).toHaveBeenCalledTimes(1);
  const tip = document.getElementById(phrase().getAttribute('aria-describedby')!)!;
  expect(tip.textContent).toMatch(/Not available with this wallet.*key file.*Sign in with a wallet that has a recovery phrase/);
  expect(screen.getByRole('img', { name: /Not available with this wallet/ }).tabIndex).toBe(0);
});

it('each key has one line under it, and one tooltip next to the heading explains both', () => {
  const onChange = vi.fn();
  Object.assign(HTMLElement.prototype, { showPopover: () => undefined, hidePopover: () => undefined });
  render(<NodeKeyChoice value="separate" onChange={onChange} />);
  expect(screen.getByText('24 new words to save')).toBeTruthy();
  expect(screen.getByText('Derived from your phrase')).toBeTruthy();
  const tips = screen.getAllByRole('tooltip', { hidden: true }).map((e) => e.textContent);
  expect(tips).toHaveLength(1);
  expect(tips[0]).toContain('New random key with its own 24 words.');
  expect(tips[0]).toContain(nodeKeyPath(0).replace(/0'$/, "N'"));
  for (const b of screen.getAllByRole('button', { name: 'More info' })) fireEvent.click(b);
  expect(onChange).not.toHaveBeenCalled();
});

describe('log-out text', () => {
  const node = (address?: string) => ({ keySource: address ? { kind: 'wallet', wallet: address, index: 0 } : undefined }) as unknown as DeployedNode;

  it('counts only the nodes made from the phrase that leaves', () => {
    expect(logoutText(wallet('mnemonic'), [node(), node('other')])).not.toContain('made from this phrase');
    expect(logoutText(wallet('mnemonic'), [node(), node('w'), node('other')])).toContain('1 node was made from this phrase');
    expect(logoutText(wallet('mnemonic'), [node('w'), node('w')])).toContain('2 nodes were made from this phrase');
  });

  it('a key-file wallet is told that the file is the only way back', () => {
    expect(logoutText(wallet('keyfile'), [])).toContain('only way back into this wallet');
  });
});

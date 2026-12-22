import { expect, it, vi } from 'vitest';
import { render, screen, within, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Horizon } from '../../src/renderer/src/screens/overview/horizon';
import { networkSummary, type HomeData } from '../../src/renderer/src/screens/overview/shared';

vi.mock('../../src/renderer/src/screens/overview/Globe', () => ({ Globe: () => null }));

it('reconciles country rows to the network total and keeps Usage navigation available', async () => {
  const data = {
    nodes: [{ operatorAddress: 'owner', country: 'IN' }],
    wallet: null, events: [], statuses: {}, online: 0, total: 1, earnings: 0, pending: 0, earned: null,
    hasNodes: true, updated: '', stale: false, networkAt: Date.now(), networkState: 'ready', refresh: vi.fn(), go: vi.fn(),
    network: [
      { address: 'local', owner: 'owner', country: 'IN', listed: true },
      { address: 'other', owner: 'other', country: 'FR', listed: true },
      { address: 'unreported', owner: 'third', country: '', listed: true },
      { address: 'placeholder', owner: 'fourth', country: 'ZZ', listed: true },
      { address: 'ended', owner: 'fifth', country: '', listed: false },
    ],
  } as unknown as HomeData;
  const net = networkSummary(data);
  expect(net.listedCountries).toBe(2);
  expect(net.countries.reduce((sum, row) => sum + row.listed, net.listedWithoutCountry)).toBe(net.listed);
  try {
    render(<Horizon d={data} />);
    screen.getByRole('button', { name: 'Inspect listed nodes by country' }).focus();
    await userEvent.keyboard('{Enter}');
    const dialog = screen.getByRole('dialog', { name: 'Listed nodes by country' });
    expect(within(dialog).getByRole('row', { name: 'Country not reported 2 0' })).toBeTruthy();
    await userEvent.click(within(dialog).getByRole('button', { name: 'View usage in India' }));
    expect(data.go).toHaveBeenCalledWith(expect.objectContaining({ name: 'usage', view: expect.objectContaining({ filter: { country: ['IN'] } }) }));
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
  } finally {
    cleanup();
  }
});

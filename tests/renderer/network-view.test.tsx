import { expect, it, vi } from 'vitest';
import { networkSummary, type HomeData } from '../../src/renderer/src/screens/overview/shared';
import { networkViewOf } from '../../src/shared/network-view';
import type { NetworkNode } from '../../src/shared/types';

vi.mock('../../src/renderer/src/screens/overview/Globe', () => ({ Globe: () => null }));

// ─── The home page's network snapshot: what it uses, not every account (data efficiency pass 3) ───
// It sent every node account on the program in full: 20 KB a call on devnet, ~150 KB at 1,100 nodes, for a page
// that counts listed nodes by country and marks the wallet's own.

const key = (prefix: string, i: number) => `${prefix}${String(i).padStart(43 - prefix.length, 'A')}X`;
const COUNTRIES = ['US', 'DE', 'FR', 'IN', 'SG', 'BR', 'JP', '', 'ZZ'];

function program(count: number): NetworkNode[] {
  return Array.from({ length: count }, (_, i) => ({
    address: key('pda', i), owner: key('own', i), country: COUNTRIES[i % COUNTRIES.length]!, listed: i % 4 !== 0, protocols: 63,
  }));
}

const mine = [
  { operatorAddress: key('own', 1), nodePda: key('pda', 1), country: 'DE' }, // listed
  { operatorAddress: key('own', 4), nodePda: key('pda', 4), country: 'SG' }, // on chain, not listed
  { operatorAddress: 'notonchain', nodePda: undefined, country: 'FR' }, // never listed
];

const home = (network: HomeData['network'], networkAccounts?: number) =>
  ({ nodes: mine, network, networkAccounts } as unknown as HomeData);

it('gives the home page the same figures from a fraction of the bytes', () => {
  const all = program(1_100);
  const view = networkViewOf({ nodes: all, fetchedAt: 1 }, mine);
  // Same summary as from the full list: countries, listed, own nodes, the account total.
  expect(networkSummary(home(view.nodes, view.accounts))).toEqual(networkSummary(home(all)));
  expect(view.accounts).toBe(1_100);
  expect(view.nodes.every((n) => n.listed)).toBe(true);
  // Owner and address only on the wallet's own nodes.
  expect(view.nodes.filter((n) => n.owner !== undefined).map((n) => n.owner)).toEqual([key('own', 1)]);
  const before = JSON.stringify({ nodes: all, fetchedAt: 1 }).length;
  const after = JSON.stringify(view).length;
  expect(before).toBeGreaterThan(130_000);
  expect(after).toBeLessThan(50_000);
});

it('still reads an answer in the old shape (no account total)', () => {
  const all = program(40);
  expect(networkSummary(home(all)).accounts).toBe(40);
});

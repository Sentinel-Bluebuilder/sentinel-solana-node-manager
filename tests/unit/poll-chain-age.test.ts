// ─── A node that has just started reads the chain fresh (phase 4b-A, A2, 12-22) ───
// Killed at "Node opened on chain", then started: the daemon lists the node within seconds, but the status check reused
// a chain read up to 355 s old (window hidden), which still said "not listed", so the node read "loading" for 5 min
// (chaos run 50877583346, both lanes). Nodes waiting to come up are few: they read the chain every round.
import { describe, expect, it } from 'vitest';
import { pollChainAgeMs } from '../../src/shared/node-health';

describe('how old a chain read the node check may use', () => {
  it('is fresh for a node that is starting', () => {
    expect(pollChainAgeMs('loading', 295_000)).toBe(0);
  });
  it('is the round pace plus a minute for every other node', () => {
    expect(pollChainAgeMs('online', 295_000)).toBe(355_000);
    expect(pollChainAgeMs('error', 25_000)).toBe(85_000);
    expect(pollChainAgeMs('offline', 25_000)).toBe(85_000);
  });
});

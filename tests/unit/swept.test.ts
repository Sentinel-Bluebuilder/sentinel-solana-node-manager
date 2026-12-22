import { expect, it } from 'vitest';
import { sweptBeyondBond } from '../../src/shared/swept';
import type { AppEvent } from '../../src/shared/types';

const bond = (id: string) => ({ kind: 'bond-withdrawn', relatedNodeId: id, amountDVPN: 1 }) as AppEvent;

it('records earnings swept with a bond, without counting the bond twice', () => {
  expect(sweptBeyondBond(1.06181, 'a', [bond('a'), bond('b')])).toBe(0.06181);
  expect(sweptBeyondBond(1, 'a', [bond('a')])).toBeUndefined();
});

it('records the whole amount when no bond entry exists (a failed deploy)', () => {
  expect(sweptBeyondBond(1, 'a', [bond('b')])).toBe(1);
  expect(sweptBeyondBond(0, 'a', [])).toBeUndefined();
});

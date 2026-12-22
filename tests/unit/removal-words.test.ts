import { describe, expect, it } from 'vitest';
import type { RemovalStage } from '../../src/shared/types';
import { removalLabel, removalStep } from '../../src/renderer/src/lib/removal';

const ALL: RemovalStage[] = ['redeem', 'stop', 'delist', 'close', 'unbonding', 'withdraw-bond', 'sweep', 'done'];

describe('what a removal says', () => {
  it('never shows the internal name of a step', () => {
    for (const stage of ALL) {
      expect(removalLabel(stage)).not.toBe('');
      expect(removalLabel(stage).split(/\W+/)).not.toContain(stage);
    }
  });

  it('counts the working steps, and an old saved delist step is part of closing', () => {
    expect(['redeem', 'stop', 'close'].map((s) => removalStep(s as RemovalStage))).toEqual(['Step 1 of 3', 'Step 2 of 3', 'Step 3 of 3']);
    expect(removalStep('delist')).toBe(removalStep('close'));
    expect(removalStep('unbonding')).toBeUndefined();
  });
});

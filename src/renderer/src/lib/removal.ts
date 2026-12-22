import type { RemovalStage } from '../../../shared/types';
import { msg, t, type Msg } from '../i18n';

// ─── What a removal is doing, in words ───

const LABEL: Record<RemovalStage, Msg> = {
  redeem: msg('Collecting pending payments'),
  stop: msg('Stopping the node'),
  delist: msg('Delisting'),
  close: msg('Closing the node'),
  unbonding: msg('Bond unlocking'),
  'withdraw-bond': msg('Withdrawing the bond'),
  sweep: msg('Returning funds to your wallet'),
  done: msg('Removed'),
};

export const removalLabel = (stage: RemovalStage): string => t(LABEL[stage]);

const WORKING: readonly { label: Msg; stages: readonly RemovalStage[] }[] = [
  { label: msg('Payments'), stages: ['redeem'] },
  { label: msg('Runtime'), stages: ['stop'] },
  { label: msg('Node account'), stages: ['delist', 'close'] },
];

/** "Step 2 of 3" until the node is closed; nothing while the bond waits. */
export function removalProgress(stage: RemovalStage) {
  const at = WORKING.findIndex(phase => phase.stages.includes(stage));
  if (at < 0) return undefined;
  const step = at + 1;
  const steps = WORKING.length;
  return { step, phases: WORKING, label: t('Step {step} of {steps}', { step, steps }) };
}

export const removalStep = (stage: RemovalStage): string | undefined => removalProgress(stage)?.label;

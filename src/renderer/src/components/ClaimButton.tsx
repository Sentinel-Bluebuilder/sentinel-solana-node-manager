import { t } from '../i18n';
import { MIcon } from './MIcon';
import { WithdrawIcon } from './WithdrawIcon';
import './claim-button.css';

export function ClaimButton({ amount, busy = false, disabled = false, singleNode = false, title, onClick }: {
  amount?: string;
  busy?: boolean;
  disabled?: boolean;
  singleNode?: boolean;
  title?: string;
  onClick: () => void;
}) {
  const label = busy ? t('Withdrawing') : singleNode ? t('Withdraw') : t('Claim all');
  const visibleAmount = busy || singleNode ? undefined : amount;

  return (
    <button type="button" className="btn btn-primary claim-button" disabled={disabled || busy} onClick={onClick}
      aria-label={visibleAmount ? t('Claim all ({totalClaimable})', { totalClaimable: visibleAmount }) : label}
      aria-busy={busy || undefined} title={title}>
      {busy ? <MIcon name="hourglass_top" size={15} /> : <WithdrawIcon size={16} />}
      <span>{label}</span>
      {visibleAmount && <bdi className="claim-button-amount">
        {/* The "+" (more nodes still being read) keeps its room when it goes: the button kept narrowing and the
            header beside it moved 7 px once every node was read (screen audit 2026-12-16). */}
        {visibleAmount.replace(/\+$/, '')}<span className="claim-button-more" data-shown={visibleAmount.endsWith('+') || undefined}>+</span>
      </bdi>}
    </button>
  );
}

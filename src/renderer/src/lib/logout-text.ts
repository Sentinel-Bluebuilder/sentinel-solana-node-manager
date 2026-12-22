import type { DeployedNode, WalletState } from '../../../shared/types';
import { t } from '../i18n';

/** What logging out means for this wallet and its nodes; one text for every log-out button. */
export function logoutText(wallet: WalletState | null, nodes: DeployedNode[]): string {
  const parts = [
    wallet?.secretKind === 'keyfile'
      ? t('The encrypted key file will be removed from this device. That file is the only way back into this wallet, so make sure you have your copy.')
      : t('The encrypted recovery phrase will be removed from this device. You need your copy of it to sign back in.'),
    t('Your nodes keep running and their keys stay on this computer. A different wallet shows only its own nodes.'),
  ];
  const fromPhrase = nodes.filter((n) => n.keySource && n.keySource.wallet === wallet?.address).length;
  if (fromPhrase === 1) parts.push(t('1 node was made from this phrase. On another computer, this phrase brings it back.'));
  if (fromPhrase > 1) parts.push(t('{fromPhrase} nodes were made from this phrase. On another computer, this phrase brings them back.', { fromPhrase }));
  return parts.join('\n\n');
}

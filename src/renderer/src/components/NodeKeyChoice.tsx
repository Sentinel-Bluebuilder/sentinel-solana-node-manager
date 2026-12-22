import { useId } from 'react';
import { useApp } from '../store/app';
import { t } from '../i18n';
import { InfoTip } from './InfoTip';
import { MIcon } from './MIcon';

/** As `nodeKeyPath` in the main process makes them; N counts the wallet's nodes. */
const NODE_KEY_PATH = "m/44'/501'/7368'/N'";

export type NodeKeyKind = 'separate' | 'wallet';

/** The key a new node gets: its own 24 words (default), or the next key of the wallet's recovery phrase. */
export function NodeKeyChoice({ value, onChange, disabled, several }: {
  value: NodeKeyKind;
  onChange: (kind: NodeKeyKind) => void;
  disabled?: boolean;
  /** The choice covers a whole batch. */
  several?: boolean;
}) {
  const keyFile = useApp((state) => state.wallet?.secretKind === 'keyfile');
  const kind = keyFile ? 'separate' : value;
  const id = useId();
  const options = [
    { kind: 'separate' as const, title: t('Create a new key'), line: t('24 new words to save') },
    { kind: 'wallet' as const, title: t('Use my wallet phrase'), line: keyFile ? t('No phrase to derive from') : t('Derived from your phrase') },
  ];
  const tip = (
    <span className="dl-key-info">
      <span className="dl-key-info-part">
        <strong>{options[0].title}</strong>
        <span>{t('New random key with its own 24 words.')}</span>
      </span>
      <span className="dl-key-info-part">
        <strong>{options[1].title}</strong>
        <span>{t('Same phrase, same key. It restores and controls the node.')}</span>
        <code dir="ltr">SLIP-0010 ({NODE_KEY_PATH})</code>
      </span>
      <span className="dl-key-info-foot">{t('Can’t be changed later.')}</span>
    </span>
  );
  // Why the phrase cannot be used, and what to do: shown on hover anywhere on the option.
  const blocked = (
    <span className="dl-key-blocked">
      <strong>{t('Not available with this wallet')}</strong>
      <span>{t('A key file holds one private key, not the phrase. Node keys can only be derived from a phrase.')}</span>
      <span>{t('Sign in with a wallet that has a recovery phrase to use it.')}</span>
    </span>
  );
  return (
    <fieldset className="dl-node-key" disabled={disabled} aria-labelledby={id}>
      <legend className="field-label">
        <span className="dl-key-title">
          <span id={id}>{several ? t('Key for these nodes') : t('Key for this node')}</span>
          <InfoTip text={tip} align="left" />
        </span>
      </legend>
      <div className="dl-choices">
        {options.map((o) => {
          const off = o.kind === 'wallet' && keyFile;
          const choice = (tipId?: string) => (
            <label key={o.kind} className="dl-choice" data-blocked={off || undefined}>
              <input type="radio" name="node-key" checked={kind === o.kind} disabled={off} aria-describedby={tipId} onChange={() => onChange(o.kind)} />
              <span className="dl-choice-copy">
                <span>{o.title}</span>
                <small>{o.line}</small>
              </span>
              {off && <span className="dl-choice-warning" role="img" tabIndex={0} aria-labelledby={tipId}><MIcon name="warning" size={16} aria-hidden /></span>}
            </label>
          );
          return off ? <InfoTip key={o.kind} text={blocked} className="dl-choice-tip" trigger={choice} /> : choice();
        })}
      </div>
    </fieldset>
  );
}

/** What the deploy request carries. A wallet from a key file has no phrase to make keys from. */
export function nodeKeyField(value: NodeKeyKind): { nodeKey?: 'wallet' } {
  return value === 'wallet' && useApp.getState().wallet?.secretKind !== 'keyfile' ? { nodeKey: 'wallet' } : {};
}

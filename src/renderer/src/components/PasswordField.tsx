import { useId, useState } from 'react';
import { t } from '../i18n';
import { MIcon } from './MIcon';

export function PasswordField({ label, value, onChange, autoFocus, disabled, fresh }: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  autoFocus?: boolean;
  disabled?: boolean;
  /** A password being chosen, not one being entered. */
  fresh?: boolean;
}) {
  const id = useId();
  const [shown, setShown] = useState(false);
  return (
    <div className="ap-field">
      <label className="field-label" htmlFor={id}>{label}</label>
      <div className="ap-input">
        <input id={id} className="field-input" type={shown ? 'text' : 'password'} value={value} autoFocus={autoFocus} disabled={disabled}
          autoComplete={fresh ? 'new-password' : 'current-password'} spellCheck={false} maxLength={1024} onChange={(e) => onChange(e.target.value)} />
        <button type="button" className="ap-eye" aria-label={shown ? t('Hide password') : t('Show password')} aria-pressed={shown} onClick={() => setShown(!shown)}>
          <MIcon name={shown ? 'visibility_off' : 'visibility'} size={18} />
        </button>
      </div>
    </div>
  );
}

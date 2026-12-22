import { t } from '../i18n';

/** Accessible on/off switch (role="switch"). Styles: `.switch` in styles/index.css. */
export function Switch({
  checked,
  onChange,
  disabled,
  label,
  title,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
  /** Text beside the switch (also its accessible name). */
  label: string;
  title?: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      disabled={disabled}
      title={title}
      aria-label={label ? undefined : title}
      onClick={() => onChange(!checked)}
      className={`switch${checked ? ' switch-on' : ''}`}
    >
      <span className="switch-track" aria-hidden="true">
        <span className="switch-thumb" />
      </span>
      {label && <span className="switch-label">{t(label)}</span>}
    </button>
  );
}

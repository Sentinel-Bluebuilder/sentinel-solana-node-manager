import { useId, useRef, type CSSProperties, type ReactNode } from 'react';
import { t } from '../i18n';
export function InfoTip({
  text,
  label = t('More info'),
  align = 'right',
  placement = 'below',
  children,
  trigger,
  className = '',
}: {
  /** Plain text, or a laid-out body: spans only, the bubble is a span. */
  text: ReactNode;
  /** A focusable illustration whose accessible name is the tooltip text. */
  children?: ReactNode;
  label?: string;
  /** Shown in place of the badge and opens the bubble from anywhere on it. Its focusable part is labelled by the given id. */
  trigger?: (bubbleId: string) => ReactNode;
  className?: string;
  /** Open the bubble above the badge, for controls at the bottom of a page. */
  placement?: 'below' | 'above';
  /** Which badge edge the bubble lines up with: 'right' opens leftwards (for right-aligned headers). */
  align?: 'left' | 'right';
}) {
  const id = useId();
  const bubble = useRef<HTMLSpanElement>(null);
  const anchor = `--info-tip-${id.replace(/:/g, '')}`;
  return (
    <span className={`info-tip info-tip-${align}${placement === 'above' ? ' info-tip-above' : ''}${className ? ` ${className}` : ''}`}
      style={{ '--tip-anchor': anchor } as CSSProperties}
      onMouseEnter={() => bubble.current?.showPopover()}
      onMouseLeave={e => {
        if (!e.currentTarget.querySelector(':focus-visible')) bubble.current?.hidePopover();
      }}
      onFocus={() => bubble.current?.showPopover()}
      onBlur={e => {
        if (!e.currentTarget.matches(':hover')) bubble.current?.hidePopover();
      }}
      onKeyDown={e => {
        if (e.key === 'Escape') bubble.current?.hidePopover();
      }}>
      {trigger ? trigger(id) : children ? (
        <span role="img" tabIndex={0} aria-labelledby={id} className="info-tip-illustration">
          {children}
        </span>
      ) : (
        <button type="button" className="info-tip-badge" aria-label={label} aria-describedby={id}>
          ?
        </button>
      )}
      <span ref={bubble} {...{ popover: 'manual' }} role="tooltip" id={id} className="info-tip-bubble">
        {text}
      </span>
    </span>
  );
}

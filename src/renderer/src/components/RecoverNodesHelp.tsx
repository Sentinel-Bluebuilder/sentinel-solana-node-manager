import { useEffect, useId, useRef, useState } from 'react';
import { MIcon } from './MIcon';
import { type Msg, msg, t } from '../i18n';

// ─── Recover nodes explainer ───
// The "?" beside the Recover nodes button. Opens on hover, keyboard focus or click (click pins it
// open until a click outside or Escape), so it works with a mouse, a keyboard and a touch screen.

const STEPS: { icon: string; title: Msg; body: Msg }[] = [
  {
    icon: 'manage_search',
    title: msg('Scan your wallet'),
    body: msg('Reads your wallet’s history for every node it funded. Free, and nothing is sent.'),
  },
  {
    icon: 'visibility',
    title: msg('See them in the list'),
    body: msg('Nodes made from your wallet phrase return with their keys. The others are view only.'),
  },
  {
    icon: 'link',
    title: msg('Connect server'),
    body: msg('Choose a server in the Restore access panel.'),
  },
];

export function RecoverNodesHelp({ align = 'right' }: { align?: 'left' | 'right' | 'center' }) {
  const id = useId();
  const [pinned, setPinned] = useState(false);
  const root = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    if (!pinned) return;
    const onDown = (e: MouseEvent) => {
      if (root.current && !root.current.contains(e.target as Node)) setPinned(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPinned(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [pinned]);

  return (
    <span ref={root} className={`recover-help recover-help-${align}${pinned ? ' is-open' : ''}`}>
      <button
        type="button"
        className="recover-help-badge"
        aria-label={t('How does Recover nodes work?')}
        aria-describedby={id}
        aria-expanded={pinned}
        onClick={() => setPinned((v) => !v)}
      >
        ?
      </button>
      <span role="tooltip" id={id} className="recover-help-card">
        <span className="recover-help-head">
          <span className="recover-help-icon">
            <MIcon name="restore" size={16} />
          </span>
          <span>
            <span className="recover-help-title">{t('Recover nodes')}</span>
            <span className="recover-help-sub">{t('Lost your node list? Your wallet still knows them.')}</span>
          </span>
        </span>
        <span className="recover-help-steps">
          {STEPS.map((s, i) => (
            <span key={s.icon} className="recover-help-step">
              <span className="recover-help-num">{i + 1}</span>
              <span>
                <span className="recover-help-step-title">
                  <MIcon name={s.icon} size={13} /> {t(s.title)}
                </span>
                <span className="recover-help-step-body">{t(s.body)}</span>
              </span>
            </span>
          ))}
        </span>
        <span className="recover-help-foot">
          <MIcon name="verified_user" size={13} />
          {t('Safe to run any time. It never changes or removes a node.')}
        </span>
      </span>
    </span>
  );
}

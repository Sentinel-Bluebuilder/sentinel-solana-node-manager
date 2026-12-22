import { useEffect, useRef, useState } from 'react';
import { useApp } from '../store/app';
import { MIcon } from './MIcon';
import { t } from '../i18n';
import './toast.css';

/**
 * Toast stack, rendered as a fixed-position portal in the top-right.
 * Toasts are pushed onto the Zustand store from anywhere in the app via
 * `useApp.getState().pushToast(...)`.
 */
export function ToastStack() {
  const { toasts, dismissToast } = useApp();
  // Each toast gets its own time once; pushing or dismissing a sibling must not restart the others. The time stands
  // still while the pointer or the keyboard is on the stack, so a message cannot leave while it is being read.
  const clocks = useRef(new Map<string, { left: number; until: number; timer?: ReturnType<typeof setTimeout> }>());
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const paused = toasts.length > 0 && (hovered || focused);
  useEffect(() => {
    const live = new Set(toasts.map((t) => t.id));
    for (const toast of toasts) {
      const clock = clocks.current.get(toast.id) ?? { left: toast.durationMs ?? (toast.tone === 'error' || toast.tone === 'warn' ? 12_000 : 5000), until: 0 };
      clocks.current.set(toast.id, clock);
      if (paused && clock.timer) {
        clearTimeout(clock.timer);
        clock.timer = undefined;
        clock.left = Math.max(1000, clock.until - Date.now());
      } else if (!paused && !clock.timer) {
        clock.until = Date.now() + clock.left;
        clock.timer = setTimeout(() => dismissToast(toast.id), clock.left);
      }
    }
    for (const [id, clock] of clocks.current) {
      if (!live.has(id)) {
        clearTimeout(clock.timer);
        clocks.current.delete(id);
      }
    }
    // Nothing left to point at: the next message must not start paused.
    if (toasts.length === 0) {
      setHovered(false);
      setFocused(false);
    }
  }, [toasts, paused, dismissToast]);
  useEffect(() => () => clocks.current.forEach((clock) => clearTimeout(clock.timer)), []);

  return (
    <div className="fixed top-4 end-4 z-50 flex flex-col gap-2 max-w-[calc(100vw-32px)] w-[372px]"
      onMouseEnter={() => setHovered(true)} onMouseLeave={() => setHovered(false)}
      onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}>
      {toasts.map((toast) => {
        const tone = toast.tone ?? 'info';
        return (
          <div key={toast.id} role="status" className="toast no-drag" data-tone={tone}>
            <span className="toast-mark">
              {toast.busy
                ? <span className="toast-spin" />
                : <MIcon name={tone === 'success' ? 'check_circle' : tone === 'error' ? 'error' : tone === 'warn' ? 'warning' : 'info'} size={21} />}
            </span>
            <div className="toast-main">
              <div className="toast-title">{t(toast.title)}</div>
              {toast.body && <div className="toast-body">{t(toast.body)}</div>}
              {toast.data && <div className="toast-data"><bdi>{toast.data}</bdi></div>}
              {toast.action && (
                <button
                  type="button"
                  className="toast-action"
                  onClick={() => {
                    toast.action?.onClick();
                    setFocused(false);
                    dismissToast(toast.id);
                  }}
                >
                  {t(toast.action.label)}
                </button>
              )}
            </div>
            <button
              type="button"
              onClick={() => {
                // The focused button goes with its message, and a removed button sends no blur.
                setFocused(false);
                dismissToast(toast.id);
              }}
              className="toast-x"
              aria-label={t('Dismiss')}
            >
              <MIcon name="close" size={17} />
            </button>
          </div>
        );
      })}
    </div>
  );
}

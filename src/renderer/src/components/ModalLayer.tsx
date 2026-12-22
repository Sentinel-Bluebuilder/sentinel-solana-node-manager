import { useEffect, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

/** The focus goes into the window when it opens: its first field, else the window itself. */
const takeFocus = (el: HTMLDivElement | null): void => {
  if (!el || el.contains(document.activeElement)) return;
  (el.querySelector<HTMLElement>('input, select, textarea') ?? el).focus();
};

/**
 * The dark layer every window of a page lies on, with Escape to close. It is attached to the document and not
 * to the page: a page animates with a transform, and inside it "fixed" is measured from the scrolled page, so
 * a window opened after scrolling lay above the visible part (W39).
 */
export function ModalLayer({ label, onClose, closeOnBackdrop = false, children }: {
  label?: string;
  onClose: () => void;
  closeOnBackdrop?: boolean;
  children: ReactNode;
}) {
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && close.current();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  return createPortal(
    <div className="fixed inset-0 z-40 grid place-items-center bg-black/60 backdrop-blur-sm no-drag" role="dialog" aria-modal="true" aria-label={label}
      tabIndex={-1} ref={takeFocus} onClick={(e) => closeOnBackdrop && e.target === e.currentTarget && onClose()}>
      {children}
    </div>,
    document.body,
  );
}

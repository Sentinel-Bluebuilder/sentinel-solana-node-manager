// Every text the interface cuts with an ellipsis slides to its full length (owner 2026-12-21: "full length
// following our scroll structure"). The second line lists the places that cut text with their own rule.
const ROW_TEXT = '.node-name-label, .row-text, .tbl-line, .tbl-sub, '
  + '.dl-rate-unit, .dl-choice small, .dl-batch-summary, .er-leaders td, .er-table tbody td, .er-tx-cell .er-tx > span:first-child, .hz-wallet-account .hz-mono, .wl-tx-link span:first-child, .report-pair .er-card-b > .er-chart + :is(.sy-caption, .us-trend-note)';
const REVEALED = 'data-name-revealed';
const START_DELAY_MS = 350;
const PIXELS_PER_MS = 0.045;

function overflow(label: HTMLElement): number {
  return label.scrollWidth - label.clientWidth;
}

function scrollDirection(label: HTMLElement): 1 | -1 {
  return getComputedStyle(label).direction === 'rtl' ? -1 : 1;
}

function overflowingLabel(element: HTMLElement): HTMLElement | undefined {
  if (element.matches(ROW_TEXT) && overflow(element) > 1) return element;
  return Array.from(element.querySelectorAll<HTMLElement>(ROW_TEXT)).find(label => overflow(label) > 1);
}

function pointerLabel(target: EventTarget | null): HTMLElement | null {
  return target instanceof Element ? target.closest<HTMLElement>(ROW_TEXT) : null;
}

/** Reveal clipped text within its own scroll area so surrounding controls stay put. */
export function installRowTextScroll(): () => void {
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  let active: HTMLElement | null = null;
  let frame = 0;

  function reset() {
    cancelAnimationFrame(frame);
    if (active) {
      active.removeAttribute(REVEALED);
      active.scrollLeft = 0;
    }
    active = null;
  }

  function reveal(label: HTMLElement) {
    if (label !== active) reset();
    cancelAnimationFrame(frame);
    active = label;
    label.setAttribute(REVEALED, '');
  }

  function start(label: HTMLElement) {
    if (label === active || overflow(label) <= 1 || reducedMotion.matches) return;
    reset();
    active = label;
    const direction = scrollDirection(label);
    const startTime = performance.now() + START_DELAY_MS;
    let distance = overflow(label);

    function advance(now: number) {
      if (!label.isConnected || label.clientWidth === 0) { reset(); return; }
      if (now >= startTime && !label.hasAttribute(REVEALED)) {
        label.setAttribute(REVEALED, '');
        distance = overflow(label);
      }
      const offset = Math.max(0, Math.min(distance, (now - startTime) * PIXELS_PER_MS));
      label.scrollLeft = direction * offset;
      if (offset < distance) frame = requestAnimationFrame(advance);
    }
    frame = requestAnimationFrame(advance);
  }

  function enter(event: PointerEvent) {
    if (event.pointerType === 'touch') return;
    const label = pointerLabel(event.target);
    if (label && label !== pointerLabel(event.relatedTarget)) start(label);
  }

  function leave(event: PointerEvent) {
    if (event.pointerType !== 'touch' && active && pointerLabel(event.target) === active &&
        pointerLabel(event.relatedTarget) !== active) reset();
  }

  function touch(event: PointerEvent) {
    if (event.pointerType !== 'touch') return;
    const label = pointerLabel(event.target);
    if (label && overflow(label) > 1) reveal(label);
    else reset();
  }

  function focus(event: FocusEvent) {
    if (!(event.target instanceof HTMLElement) || !event.target.matches(':focus-visible')) return;
    const label = overflowingLabel(event.target);
    if (label) start(label);
  }

  function blur(event: FocusEvent) {
    if (event.target instanceof HTMLElement && active && event.target.contains(active)) reset();
  }

  function scrollBy(label: HTMLElement, delta: number): boolean {
    reveal(label);
    const end = scrollDirection(label) * overflow(label);
    const previous = label.scrollLeft;
    label.scrollLeft = Math.max(Math.min(0, end), Math.min(Math.max(0, end), previous + delta));
    return previous !== label.scrollLeft;
  }

  function wheel(event: WheelEvent) {
    const horizontal = Math.abs(event.deltaX) > Math.abs(event.deltaY);
    if (event.defaultPrevented || event.ctrlKey || (!horizontal && !event.shiftKey)) return;
    const label = pointerLabel(event.target);
    if (!label || overflow(label) <= 1) return;
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? label.clientWidth : 1;
    const delta = horizontal ? event.deltaX : event.deltaY * scrollDirection(label);
    if (scrollBy(label, delta * unit)) event.preventDefault();
  }

  function key(event: KeyboardEvent) {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
        !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    const target = event.target;
    if (!(target instanceof HTMLElement) || target.closest('input, textarea, select, [role="combobox"], [contenteditable]')) return;
    const label = overflowingLabel(target);
    if (!label) return;
    const step = Math.max(24, label.clientWidth * 0.6);
    switch (event.key) {
      case 'ArrowLeft': scrollBy(label, -step); break;
      case 'ArrowRight': scrollBy(label, step); break;
      case 'Home': reveal(label); label.scrollLeft = 0; break;
      case 'End': reveal(label); label.scrollLeft = scrollDirection(label) * overflow(label); break;
    }
    event.preventDefault();
  }

  document.addEventListener('pointerover', enter);
  document.addEventListener('pointerout', leave);
  document.addEventListener('pointerdown', touch);
  document.addEventListener('focusin', focus);
  document.addEventListener('focusout', blur);
  document.addEventListener('wheel', wheel, { passive: false });
  document.addEventListener('keydown', key);
  window.addEventListener('blur', reset);
  window.addEventListener('resize', reset);
  reducedMotion.addEventListener('change', reset);

  return () => {
    reset();
    document.removeEventListener('pointerover', enter);
    document.removeEventListener('pointerout', leave);
    document.removeEventListener('pointerdown', touch);
    document.removeEventListener('focusin', focus);
    document.removeEventListener('focusout', blur);
    document.removeEventListener('wheel', wheel);
    document.removeEventListener('keydown', key);
    window.removeEventListener('blur', reset);
    window.removeEventListener('resize', reset);
    reducedMotion.removeEventListener('change', reset);
  };
}

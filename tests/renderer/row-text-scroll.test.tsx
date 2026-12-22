import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installRowTextScroll } from '../../src/renderer/src/lib/row-text-scroll';

const fullName = 'Sentinel-node-with-a-long-name-and-a-distinct-ending';

function label(className = 'row-text', clientWidth = 100, scrollWidth = 280) {
  const element = document.createElement('span');
  element.className = className;
  element.textContent = fullName;
  Object.defineProperties(element, {
    clientWidth: { value: clientWidth },
    scrollWidth: { value: scrollWidth },
  });
  document.body.append(element);
  return element;
}

function pointer(target: Element, type: string, options?: PointerEventInit) {
  target.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType: 'mouse', ...options }));
}

function key(target: Element, name: string) {
  const event = new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  return event.defaultPrevented;
}

describe('compact text reveal', () => {
  let dispose: () => void;
  let motion: EventTarget & { matches: boolean };
  let frames: Map<number, FrameRequestCallback>;
  let nextFrame: number;

  beforeEach(() => {
    motion = Object.assign(new EventTarget(), { matches: false });
    vi.spyOn(window, 'matchMedia').mockReturnValue(motion as MediaQueryList);
    frames = new Map();
    nextFrame = 0;
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      frames.set(++nextFrame, callback);
      return nextFrame;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
    dispose = installRowTextScroll();
  });

  afterEach(() => {
    dispose();
    document.body.replaceChildren();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function advance(now: number) {
    const callbacks = [...frames.values()];
    frames.clear();
    for (const callback of callbacks) callback(now);
  }

  it.each(['row-text', 'node-name-label', 'tbl-line', 'tbl-sub'])(
    'reveals the end of an overflowing %s in place and restores it on exit', className => {
      const text = label(className);
      const now = performance.now();
      pointer(text, 'pointerover');
      advance(now + 100);
      expect(text.hasAttribute('data-name-revealed')).toBe(false);
      advance(now + 2_000);
      expect(text.scrollLeft).toBeGreaterThan(0);
      expect(text.scrollLeft).toBeLessThan(180);
      expect(text.hasAttribute('data-name-revealed')).toBe(true);
      advance(now + 10_000);
      expect(text.scrollLeft).toBe(180);
      expect(text.textContent).toBe(fullName);
      expect(frames.size).toBe(0);
      pointer(text, 'pointerout');
      expect(text.hasAttribute('data-name-revealed')).toBe(false);
      expect(text.scrollLeft).toBe(0);
    },
  );

  it('leaves fitting labels and ordinary vertical list scroll alone', () => {
    const fitting = label('row-text', 100, 100);
    pointer(fitting, 'pointerover');
    expect(frames.size).toBe(0);
    expect(key(fitting, 'End')).toBe(false);
    const overflowing = label();
    const event = new WheelEvent('wheel', { deltaY: 50, bubbles: true, cancelable: true });
    overflowing.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
    expect(overflowing.scrollLeft).toBe(0);
  });

  it('supports keyboard focus and manual reveal with reduced motion', () => {
    motion.matches = true;
    const button = document.createElement('button');
    document.body.append(button);
    const text = label();
    button.append(text);
    vi.spyOn(button, 'matches').mockReturnValue(true);
    button.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    expect(frames.size).toBe(0);
    expect(key(button, 'ArrowRight')).toBe(true);
    expect(text.scrollLeft).toBe(60);
    expect(key(button, 'End')).toBe(true);
    expect(text.scrollLeft).toBe(180);
    expect(text.hasAttribute('data-name-revealed')).toBe(true);
    key(button, 'Home');
    expect(text.scrollLeft).toBe(0);
    button.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    expect(text.hasAttribute('data-name-revealed')).toBe(false);
  });

  it('reveals focused text automatically when motion is enabled', () => {
    const text = label();
    vi.spyOn(text, 'matches').mockReturnValue(true);
    text.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    advance(performance.now() + 10_000);
    expect(text.scrollLeft).toBe(180);
    window.dispatchEvent(new Event('resize'));
    expect(text.scrollLeft).toBe(0);
  });

  it('scrolls in RTL with Shift+wheel or a physical left arrow', () => {
    const text = label();
    text.style.direction = 'rtl';
    pointer(text, 'pointerover');
    const event = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 32 });
    // happy-dom's WheelEvent omits the modifier properties from MouseEvent.
    Object.defineProperty(event, 'shiftKey', { value: true });
    text.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(text.scrollLeft).toBe(-32);
    expect(frames.size).toBe(0);
    key(text, 'ArrowLeft');
    expect(text.scrollLeft).toBe(-92);
    key(text, 'End');
    expect(text.scrollLeft).toBe(-180);
  });

  it('enables native horizontal touch scrolling without starting an animation', () => {
    const text = label();
    pointer(text, 'pointerdown', { pointerType: 'touch' });
    expect(text.hasAttribute('data-name-revealed')).toBe(true);
    expect(frames.size).toBe(0);
    pointer(text, 'pointerout', { pointerType: 'touch' });
    expect(text.hasAttribute('data-name-revealed')).toBe(true);
    pointer(document.body, 'pointerdown', { pointerType: 'touch' });
    expect(text.hasAttribute('data-name-revealed')).toBe(false);
  });
});

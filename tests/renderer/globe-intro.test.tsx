import { StrictMode } from 'react';
import { cleanup, render, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { Globe } from '../../src/renderer/src/screens/overview/Globe';

vi.mock('../../src/renderer/src/screens/overview/globe-land.json?raw', () => ({
  default: JSON.stringify({ countries: { IN: [20, 77], US: [38, -97], NL: [52, 5] } }),
}));

it('keeps the same land projection when country data changes during the opening', async () => {
  let scheduled: FrameRequestCallback | undefined;
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { scheduled = callback; return 1; });
  vi.stubGlobal('cancelAnimationFrame', () => { scheduled = undefined; });
  const observer = class { observe() {} disconnect() {} };
  vi.stubGlobal('IntersectionObserver', observer);
  vi.stubGlobal('ResizeObserver', observer);
  vi.stubGlobal('Path2D', class { moveTo() {} lineTo() {} });
  const ctx = {
    createImageData: (width: number, height: number) => ({ width, height, data: new Uint8ClampedArray(width * height * 4) }),
    putImageData: vi.fn(), clearRect: vi.fn(), setTransform: vi.fn(), drawImage: vi.fn(), stroke: vi.fn(),
    createRadialGradient: () => ({ addColorStop() {} }), fillRect: vi.fn(), beginPath: vi.fn(), arc: vi.fn(), fill: vi.fn(),
  };
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx as unknown as CanvasRenderingContext2D);
  vi.spyOn(HTMLCanvasElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 180, 180));
  const globe = (cc?: string) => <StrictMode><Globe focus={cc} markers={cc ? [{ cc, count: 1, mine: 0 }] : []} /></StrictMode>;
  // Hold frame time fixed to isolate country updates from the globe's normal rotation.
  const draw = (now: number) => {
    const callback = scheduled;
    scheduled = undefined;
    expect(callback).toBeDefined();
    callback!(now);
    return ctx.putImageData.mock.lastCall?.[0].data.slice() as Uint8ClampedArray;
  };
  try {
    const view = render(globe());
    await waitFor(() => expect(scheduled).toBeDefined());
    draw(100);
    const land = draw(400);
    expect(land.some(Boolean)).toBe(true);
    for (const cc of ['US', 'IN']) {
      view.rerender(globe(cc));
      expect(draw(400).every((value, i) => value === land[i])).toBe(true);
    }
  } finally {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

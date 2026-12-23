import { describe, expect, it } from 'vitest';
import { IDLE_WAIT_MS, dotScale, hexToRgb, nextFrameWait, stampDot } from '../../src/renderer/src/screens/overview/globe-draw';

const still = { visible: true, reduced: false, opening: false, handled: false, settling: false };

it('starts every dot at its original distance and settles the last one within a second', () => {
  expect(dotScale(0, 0)).toBe(1.45);
  expect(dotScale(0, 0.7)).toBe(1.45);
  expect(dotScale(200, 0)).toBeLessThan(dotScale(200, 0.7));
  expect(dotScale(780, 0)).toBe(1);
  expect(dotScale(780, 0.7)).toBeGreaterThan(1);
  expect(dotScale(990, 0.7)).toBe(1);
});

describe('when the globe draws its next frame', () => {
  it('turns at about 30 frames a second, not at every screen refresh', () => {
    expect(nextFrameWait(still)).toBe(IDLE_WAIT_MS);
    expect(IDLE_WAIT_MS).toBeGreaterThan(1000 / 60);
  });

  it('draws nothing while hidden, whatever else goes on', () => {
    expect(nextFrameWait({ ...still, visible: false, opening: true, handled: true, settling: true })).toBeNull();
  });

  it('keeps a visible globe turning unless reduced motion is enabled', () => {
    expect(nextFrameWait(still)).toBe(IDLE_WAIT_MS);
    expect(nextFrameWait({ ...still, reduced: true })).toBeNull();
  });

  it('opens and follows the hand at every refresh, and finishes easing back before it stops', () => {
    expect(nextFrameWait({ ...still, opening: true })).toBe(0);
    expect(nextFrameWait({ ...still, reduced: true, handled: true })).toBe(0);
    expect(nextFrameWait({ ...still, settling: true })).toBe(IDLE_WAIT_MS);
  });
});

describe('stampDot', () => {
  const image = (width = 9, height = 9) => ({ width, height, data: new Uint8ClampedArray(width * height * 4) });
  const at = (img: ReturnType<typeof image>, x: number, y: number) =>
    [...img.data.slice((y * img.width + x) * 4, (y * img.width + x) * 4 + 4)];

  it('fills the middle, softens the edge and leaves the rest clear', () => {
    const img = image();
    stampDot(img, 4.5, 4.5, 1.2, hexToRgb('#a8d3ef'));
    expect(at(img, 4, 4)).toEqual([168, 211, 239, 255]);
    expect(at(img, 5, 5)[3]).toBeGreaterThan(0);
    expect(at(img, 5, 5)[3]).toBeLessThan(255);
    expect(at(img, 7, 4)[3]).toBe(0);
  });

  it('keeps a bright dot over a faint one, in either order', () => {
    for (const faintFirst of [true, false]) {
      const img = image();
      const faint = () => stampDot(img, 4.5, 4.5, 1, [1, 2, 3], 0.07);
      if (faintFirst) faint();
      stampDot(img, 4.5, 4.5, 1, [200, 201, 202]);
      if (!faintFirst) faint();
      expect(at(img, 4, 4)).toEqual([200, 201, 202, 255]);
    }
  });

  it('does not wrap a dot at the edge to the other side', () => {
    const img = image();
    stampDot(img, 9, 4.5, 1.5, [9, 9, 9]);
    expect(at(img, 8, 4)[3]).toBeGreaterThan(0);
    for (let y = 0; y < 9; y++) expect(at(img, 0, y)[3]).toBe(0);
    stampDot(img, -20, -20, 1.5, [9, 9, 9]);
    expect(at(img, 0, 0)[3]).toBe(0);
  });

  it('matches full-image coverage for fractional positions, overlaps and clipped dots', () => {
    const img = image(13, 11);
    const expected = new Uint8ClampedArray(img.data.length);
    const dots = [
      [4.75, 6.25, 1.84, 1], [5, 7.5, 2, 0.07], [-0.3, 0.7, 1.12, 0.6], [12.9, 11, 2.65, 1],
      [8.5, 3.5, 0.35, 0.07], [9.5, 4.5, 0.5, 1], [8, 5, 3.5, 0.4], [5, 5, 4.25, 0.07],
    ];
    for (const [cx, cy, r, opacity] of dots) {
      stampDot(img, cx, cy, r, [60, 140, 220], opacity);
      for (let y = 0; y < img.height; y++) {
        for (let x = 0; x < img.width; x++) {
          const coverage = Math.min(1, r + 0.5 - Math.hypot(x + 0.5 - cx, y + 0.5 - cy));
          const alpha = Math.round(coverage * opacity * 255);
          const offset = (y * img.width + x) * 4;
          if (alpha > expected[offset + 3]) expected.set([60, 140, 220, alpha], offset);
        }
      }
    }
    expect(img.data).toEqual(expected);
  });
});

// J7: the journeys' screen diff (tests/e2e/journeys/screen-diff.mjs) reads the PNGs it writes, counts changed
// pixels past the anti-aliasing tolerance only, and matches screens across a shifted check number.
import zlib from 'node:zlib';
import { describe, expect, it } from 'vitest';
// @ts-expect-error plain ESM test tool without types
import { decodePng, diffImages, encodePng, screenKeys } from '../e2e/journeys/screen-diff.mjs';

type Img = { width: number; height: number; rgba: Buffer };

function solid(width: number, height: number, rgb: [number, number, number]): Img {
  const rgba = Buffer.alloc(width * height * 4);
  for (let p = 0; p < width * height; p++) rgba.set([...rgb, 255], p * 4);
  return { width, height, rgba };
}

describe('screen diff (J7)', () => {
  it('decodes what it encodes, byte for byte', () => {
    const img = solid(7, 5, [10, 200, 30]);
    img.rgba.set([1, 2, 3, 4], 4 * 12);
    const back = decodePng(encodePng(img));
    expect(back.width).toBe(7);
    expect(back.height).toBe(5);
    expect(Buffer.compare(back.rgba, img.rgba)).toBe(0);
  });

  it('decodes an RGB PNG whose rows use every filter (as Chromium writes them)', () => {
    const w = 4;
    const h = 5;
    const px = (x: number, y: number) => [(x * 40 + y * 7) & 255, (y * 50) & 255, (x * y * 9) & 255];
    const rows: Buffer[] = [];
    for (let y = 0; y < h; y++) {
      const filter = y;
      const cur = Buffer.from(Array.from({ length: w }, (_, x) => px(x, y)).flat());
      const prev = y ? Buffer.from(Array.from({ length: w }, (_, x) => px(x, y - 1)).flat()) : Buffer.alloc(w * 3);
      const enc = Buffer.alloc(w * 3);
      for (let i = 0; i < w * 3; i++) {
        const a = i >= 3 ? cur[i - 3] : 0;
        const b = prev[i];
        const c = i >= 3 ? prev[i - 3] : 0;
        const p = a + b - c;
        const pred = filter === 0 ? 0 : filter === 1 ? a : filter === 2 ? b : filter === 3 ? (a + b) >> 1
          : Math.abs(p - a) <= Math.abs(p - b) && Math.abs(p - a) <= Math.abs(p - c) ? a : Math.abs(p - b) <= Math.abs(p - c) ? b : c;
        enc[i] = (cur[i] - pred) & 255;
      }
      rows.push(Buffer.concat([Buffer.from([filter]), enc]));
    }
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(w, 0);
    ihdr.writeUInt32BE(h, 4);
    ihdr.set([8, 2, 0, 0, 0], 8);
    const chunk = (type: string, data: Buffer) => {
      const len = Buffer.alloc(4);
      len.writeUInt32BE(data.length, 0);
      return Buffer.concat([len, Buffer.from(type, 'latin1'), data, Buffer.alloc(4)]);
    };
    const png = Buffer.concat([
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(Buffer.concat(rows))), chunk('IEND', Buffer.alloc(0)),
    ]);
    const img = decodePng(png);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        expect([...img.rgba.subarray(i, i + 4)]).toEqual([...px(x, y), 255]);
      }
    }
  });

  it('counts only changes past the tolerance and boxes them', () => {
    const a = solid(10, 10, [100, 100, 100]);
    const b = solid(10, 10, [100, 100, 100]);
    b.rgba.set([110, 110, 110, 255], 4 * 5);
    b.rgba.set([200, 100, 100, 255], 4 * (3 * 10 + 4));
    b.rgba.set([100, 100, 10, 255], 4 * (7 * 10 + 8));
    const d = diffImages(a, b);
    expect(d.changed).toBe(2);
    expect(d.pct).toBeCloseTo(2);
    expect(d.box).toEqual({ x0: 4, y0: 3, x1: 8, y1: 7 });
    expect(diffImages(a, solid(10, 11, [0, 0, 0])).sizeChanged).toBe('10×10 → 10×11');
  });

  it('matches screens on journey, size and step when the check number shifts', () => {
    const base = screenKeys(['04-deploy-1024x640-03-review.png', '04-deploy-1024x640-04-review.png', 'x-FAILED.png']);
    const head = screenKeys(['04-deploy-1024x640-04-review.png', '04-deploy-1024x640-05-review.png']);
    expect([...base.keys()]).toEqual(['04-deploy-1024x640-review', '04-deploy-1024x640-review#2']);
    expect([...head.keys()]).toEqual([...base.keys()]);
    expect(head.get('04-deploy-1024x640-review#2')).toBe('04-deploy-1024x640-05-review.png');
  });
});

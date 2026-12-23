/** The cheap half of the globe: how dots become pixels, and when the next frame is due. */

export type Rgb = readonly [number, number, number];

const DOT_FLIGHT_MS = 780;
const DOT_STAGGER_MS = 300;

/** First-frame dots start 45% above the surface. Land and country lights follow the same path. */
export function dotScale(elapsed: number, delay: number): number {
  if (elapsed >= DOT_FLIGHT_MS + DOT_STAGGER_MS * 0.7) return 1;
  const progress = Math.max(0, Math.min(1, (elapsed - delay * DOT_STAGGER_MS) / DOT_FLIGHT_MS));
  return 1 + 0.45 * (1 - progress) ** 3;
}

export const hexToRgb = (hex: string): Rgb => [
  parseInt(hex.slice(1, 3), 16),
  parseInt(hex.slice(3, 5), 16),
  parseInt(hex.slice(5, 7), 16),
];

/** The part of ImageData that is written here. */
export interface Pixels {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

/**
 * Write one round dot with a soft edge. Positions and radius are in device pixels. Thousands of
 * canvas arcs per frame took three times as long as this without a graphics card.
 */
export function stampDot(img: Pixels, cx: number, cy: number, r: number, [red, green, blue]: Rgb, opacity = 1): void {
  const { data, width, height } = img;
  const reach = r + 0.5;
  // Test pixel centers: the soft edge ends half a pixel beyond the radius.
  const x0 = Math.max(0, Math.floor(cx - r));
  const x1 = Math.min(width - 1, Math.floor(cx + r));
  const y0 = Math.max(0, Math.floor(cy - r));
  const y1 = Math.min(height - 1, Math.floor(cy + r));
  const reachSquared = reach * reach;
  const solidRadius = Math.max(0, r - 0.5);
  const solidSquared = solidRadius * solidRadius;
  const fullAlpha = Math.round(opacity * 255);
  for (let y = y0; y <= y1; y++) {
    const dy = y + 0.5 - cy;
    const dySquared = dy * dy;
    let i = (y * width + x0) * 4;
    for (let x = x0; x <= x1; x++, i += 4) {
      const dx = x + 0.5 - cx;
      const distanceSquared = dx * dx + dySquared;
      if (distanceSquared >= reachSquared || data[i + 3] >= fullAlpha) continue;
      // Interior pixels have full coverage. Only the antialiased edge needs a square root.
      const alpha = distanceSquared < solidSquared ? fullAlpha :
        Math.round((reach - Math.sqrt(distanceSquared)) * opacity * 255);
      // Where two dots touch, the stronger one wins.
      if (alpha <= data[i + 3]) continue;
      data[i] = red;
      data[i + 1] = green;
      data[i + 2] = blue;
      data[i + 3] = alpha;
    }
  }
}

/** Wait between two frames of the slow turn. With the wait for the next screen refresh: about 30 a second. */
export const IDLE_WAIT_MS = 25;

export interface GlobeMotion {
  /** On screen, in a window that is not hidden. */
  visible: boolean;
  /** The person asked the system for less motion. */
  reduced: boolean;
  /** The opening animation is still running. */
  opening: boolean;
  /** Being dragged, or let go a moment ago. */
  handled: boolean;
  /** Speed or tilt is still easing back after a drag. */
  settling: boolean;
}

/** Milliseconds to wait before the next frame: 0 is the next screen refresh, null is no frame until something changes. */
export function nextFrameWait(m: GlobeMotion): number | null {
  if (!m.visible) return null;
  if (m.opening || m.handled) return 0;
  if (m.settling) return IDLE_WAIT_MS;
  return m.reduced ? null : IDLE_WAIT_MS;
}

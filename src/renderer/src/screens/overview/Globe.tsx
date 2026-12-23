import { useEffect, useRef, useState } from 'react';
import { t } from '../../i18n';
import { countryName } from '../../lib/country-name';
import { dotScale, hexToRgb, nextFrameWait, stampDot } from './globe-draw';

/**
 * Dotted globe for the homepage. Land is ~11,500 pre-sampled dots (Natural Earth, see
 * globe-land.json), each tagged with its country, held as unit vectors and rotated per frame on
 * a 2D canvas. Each marker highlights a central land dot in the country reported by the node.
 *
 * Round blue land dots sit over a navy ocean and a faint latitude/longitude grid.
 *
 * Motion: the dots are visible immediately and settle from south to north while the globe
 * turns toward the focus country. A small white light marks each visible node country. Drag to turn it.
 *
 * It draws only when something moves: about 30 frames a second while turning, every refresh while
 * opening or dragged, and nothing while the globe is offscreen or the window is hidden.
 */

export interface GlobeMarker {
  /** ISO-3166-1 alpha-2. */
  cc: string;
  /** Nodes in this country. */
  count: number;
  /** How many of them are the user's. */
  mine: number;
}

type Vec = [number, number, number];

interface Land {
  /** x, y, z per dot. */
  pts: Float32Array;
  /** Intro delay per dot, 0..0.7. */
  delay: Float32Array;
  markerDots: Map<string, number>;
}

const DEG = Math.PI / 180;
const BASE_TILT = 0.34;
const AUTO_SPEED = 0.0011; // radians per frame at 60 fps
const INTRO_MS = 2600;
/** Leave room outside the globe for its atmosphere. */
const GLOBE_RADIUS = 0.4;
const SKY_EXTENT = 1.24;
// The sun skims the upper-left horizon, above the headline in the cropped hero.
const SUN: Vec = [-0.52, 0.85, 0.08];
const ATMOSPHERE_BLUE = '46, 143, 250';
const LAND_BLUES = [
  '#21436c', '#254c79', '#295684', '#306190', '#376d9f', '#417bae',
  '#4d89bb', '#5c98c7', '#6da7d2', '#80b6dd', '#94c5e7', '#a8d3ef',
].map(hexToRgb);
const FAR_SIDE_BLUE = hexToRgb('#2e8ffa');

const unit = (lat: number, lng: number): Vec => {
  const c = Math.cos(lat * DEG);
  return [c * Math.sin(lng * DEG), Math.sin(lat * DEG), c * Math.cos(lng * DEG)];
};

function buildLand(countries: Record<string, number[]>): Land {
  let total = 0;
  for (const cc of Object.keys(countries)) total += countries[cc].length / 2;
  const pts = new Float32Array(total * 3);
  const delay = new Float32Array(total);
  const markerDots = new Map<string, number>();
  let i = 0;
  for (const cc of Object.keys(countries)) {
    const flat = countries[cc];
    const first = i;
    let sx = 0;
    let sy = 0;
    let sz = 0;
    for (let k = 0; k + 1 < flat.length; k += 2) {
      const [x, y, z] = unit(flat[k], flat[k + 1]);
      pts[i * 3] = x;
      pts[i * 3 + 1] = y;
      pts[i * 3 + 2] = z;
      // South to north, with a stable per-dot jitter so the edge of the sweep is ragged.
      const jitter = ((i * 2654435761) >>> 0) / 4294967296;
      delay[i] = ((flat[k] + 90) / 180) * 0.55 + jitter * 0.15;
      sx += x;
      sy += y;
      sz += z;
      i++;
    }
    // The geographic mean may fall offshore. Pick the country's land sample closest
    // to that direction (largest dot product on the unit sphere).
    let best = -Infinity;
    for (let dot = first; dot < i; dot++) {
      const j = dot * 3;
      const score = pts[j] * sx + pts[j + 1] * sy + pts[j + 2] * sz;
      if (score > best) {
        best = score;
        markerDots.set(cc, dot);
      }
    }
  }
  return { pts, delay, markerDots };
}

let landPromise: Promise<Land> | null = null;
function loadLand(): Promise<Land> {
  // Keep the compact JSON in its own chunk; only the first globe needs to decode it.
  landPromise ??= import('./globe-land.json?raw')
    .then(({ default: json }) => buildLand(JSON.parse(json).countries))
    .catch((err: unknown) => {
      landPromise = null;
      throw err;
    });
  return landPromise;
}

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);

/** Keep just the latest size so reopening Home can reuse the stationary sunlight. */
let cachedOcean: HTMLCanvasElement | undefined;
function sunlitOcean(size: number): HTMLCanvasElement {
  if (cachedOcean && cachedOcean.width >= size) return cachedOcean;
  // Grow in steps while the window is resized; a larger texture can always draw a smaller globe.
  size = Math.ceil(size / 64) * 64;
  const layer = document.createElement('canvas');
  layer.width = layer.height = size;
  const ctx = layer.getContext('2d');
  if (!ctx) return layer;
  const pixels = ctx.createImageData(size, size);
  const data = pixels.data;
  const radius = size / (2 * SKY_EXTENT);
  for (let row = 0; row < size; row++) {
    const y = (size / 2 - row - 0.5) / radius;
    for (let col = 0; col < size; col++) {
      const x = (col + 0.5 - size / 2) / radius;
      const squared = x * x + y * y;
      if (squared >= SKY_EXTENT * SKY_EXTENT) continue;
      const distance = Math.sqrt(squared);
      const surface = clamp01((1 - distance) * radius + 0.5);
      const towardSun = x * SUN[0] + y * SUN[1];
      // Beyond the unlit limb neither the ocean nor its atmosphere contributes a pixel.
      if (surface === 0 && towardSun <= 0) continue;
      const z = Math.sqrt(Math.max(0, 1 - squared));
      const day = clamp01(towardSun + z * SUN[2]);
      // Angular and radial falloffs are independent: a bright point on the horizon,
      // a longer arc of illuminated air, then a broad wash on the day side.
      const facing = distance > 0 ? clamp01(towardSun / distance) : 0;
      const arc = Math.pow(facing, 6);
      const glint = Math.pow(facing, 100);
      const depth = Math.max(0, 1 - distance);
      const rim = arc * Math.exp(-depth * 37);
      const dawn = glint * Math.exp(-depth * 22);
      const red = 6 + 37 * day + 70 * rim + 137 * dawn;
      const green = 19 + 57 * day + 92 * rim + 87 * dawn;
      const blue = 39 + 77 * day + 93 * rim + 56 * dawn;
      const i = (row * size + col) * 4;
      if (surface === 1) {
        data[i] = red;
        data[i + 1] = green;
        data[i + 2] = blue;
        data[i + 3] = 255;
        continue;
      }
      const altitude = Math.max(0, distance - 1);
      const skyFade = clamp01((SKY_EXTENT - distance) / 0.06);
      const haze = (1 - surface) * skyFade * (
        arc * 0.38 * Math.exp(-altitude * 16) + glint * 0.61 * Math.exp(-altitude * 49)
      );
      const alpha = surface + haze;
      if (alpha < 1 / 255) continue;
      const hotAir = glint * Math.exp(-altitude * 36);
      data[i] = (red * surface + (86 + 161 * hotAir) * haze) / alpha;
      data[i + 1] = (green * surface + (160 + 91 * hotAir) * haze) / alpha;
      data[i + 2] = (blue * surface + (232 + 23 * hotAir) * haze) / alpha;
      data[i + 3] = 255 * alpha;
    }
  }
  ctx.putImageData(pixels, 0, 0);
  cachedOcean = layer;
  return layer;
}

/** Latitude and longitude lines every 30 degrees, as runs of unit vectors. */
const GRATICULE: Vec[][] = (() => {
  const lines: Vec[][] = [];
  for (let lng = 0; lng < 360; lng += 30) {
    const line: Vec[] = [];
    for (let lat = -84; lat <= 84; lat += 4) line.push(unit(lat, lng));
    lines.push(line);
  }
  for (let lat = -60; lat <= 60; lat += 30) {
    const line: Vec[] = [];
    for (let lng = 0; lng <= 360; lng += 4) line.push(unit(lat, lng));
    lines.push(line);
  }
  return lines;
})();

const easeOut = (v: number): number => 1 - Math.pow(1 - v, 3);

interface Props {
  markers: GlobeMarker[];
  /** Country the globe turns to face when it appears. */
  focus?: string;
}

interface Hover {
  cc: string;
  count: number;
  mine: number;
  x: number;
  y: number;
}

export function Globe({ markers, focus }: Props) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const markersRef = useRef<GlobeMarker[]>(markers);
  const focusRef = useRef<string | undefined>(focus);
  const redrawRef = useRef<() => void>(() => undefined);
  const [hover, setHover] = useState<Hover | null>(null);
  const [failed, setFailed] = useState(false);

  markersRef.current = markers;
  focusRef.current = focus;

  useEffect(() => {
    redrawRef.current();
  }, [markers]);

  useEffect(() => {
    const wrap = wrapRef.current;
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!wrap || !canvas || !ctx) return undefined;

    const motionPreference = window.matchMedia('(prefers-reduced-motion: reduce)');
    let reduced = motionPreference.matches;
    let land: Land | null = null;
    let raf = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let disposed = false;
    let sizePending = true;
    let w = 0;
    let h = 0;
    let dpr = 1;
    let rot = 0;
    let tilt = BASE_TILT;
    let vel = reduced ? 0 : AUTO_SPEED;
    let dragPointer: number | null = null;
    let lastX = 0;
    let lastY = 0;
    let lastTouch = 0;
    let introStart: number | undefined;
    let lastFrame = 0;
    let onScreen = true;
    let hoverCc: string | null = null;
    let ocean: HTMLCanvasElement;
    const dots = document.createElement('canvas');
    const dotsCtx = dots.getContext('2d');
    if (!dotsCtx) return undefined;
    let dotPixels: ImageData | null = null;
    const hits: { cc: string; x: number; y: number; count: number; mine: number }[] = [];

    /** Draw a frame at the next screen refresh, whatever was planned before. */
    const redraw = () => {
      clearTimeout(timer);
      timer = undefined;
      if (!raf && !disposed) raf = requestAnimationFrame(frame);
    };

    const resize = () => {
      const box = canvas.getBoundingClientRect();
      const width = Math.max(1, Math.round(box.width));
      const height = Math.max(1, Math.round(box.height));
      const pixelRatio = Math.min(2, window.devicePixelRatio || 1);
      if (dotPixels && w === width && h === height && dpr === pixelRatio) return;
      w = width;
      h = height;
      dpr = pixelRatio;
      const pixelWidth = Math.round(w * dpr);
      const pixelHeight = Math.round(h * dpr);
      if (canvas.width !== pixelWidth) canvas.width = dots.width = pixelWidth;
      if (canvas.height !== pixelHeight) canvas.height = dots.height = pixelHeight;
      dotPixels = dotsCtx.createImageData(dots.width, dots.height);
      const radius = w * GLOBE_RADIUS;
      ocean = sunlitOcean(Math.min(768, Math.ceil(2 * radius * SKY_EXTENT * dpr)));
    };
    const viewWatch = new IntersectionObserver((entries) => {
      onScreen = entries[entries.length - 1].isIntersecting;
      redraw();
    });

    const frame = (now: number) => {
      raf = 0;
      if (!onScreen || document.hidden) return; // visibility and intersection changes wake the globe
      if (sizePending) {
        sizePending = false;
        resize();
      }
      if (!land || !dotPixels) return;
      if (introStart === undefined) {
        introStart = now;
        // Pick the heading once. Wallet and network answers can arrive on different frames.
        const cc = focusRef.current;
        const dot = cc ? land.markerDots.get(cc) : undefined;
        if (dot !== undefined) rot = -Math.atan2(land.pts[dot * 3], land.pts[dot * 3 + 2]);
      }
      if (reduced) introStart = Math.min(introStart, now - INTRO_MS);
      const dragging = dragPointer !== null;

      // Motion is per unit of time, not per frame: the same speed at 60 and 144 Hz, and no
      // lurch after a slow frame or a return from a hidden window.
      const dt = lastFrame ? Math.min(3, (now - lastFrame) / 16.667) : 1;
      lastFrame = now;
      const elapsed = now - introStart;
      const intro = clamp01(elapsed / INTRO_MS);
      if (!dragging) {
        const idle = now - lastTouch > 1800;
        vel += ((reduced ? 0 : AUTO_SPEED) - vel) * (1 - Math.pow(0.96, dt));
        rot += vel * dt;
        if (idle) tilt += (BASE_TILT - tilt) * (1 - Math.pow(0.98, dt));
      }
      const shownRot = rot + (1 - easeOut(intro)) * 2.6;

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);
      // The hero clips the bottom of a square globe. Its projection still uses the full diameter.
      const R = w * GLOBE_RADIUS;
      const cx = w / 2;
      const cy = w / 2;
      const cr = Math.cos(shownRot);
      const sr = Math.sin(shownRot);
      const ct = Math.cos(tilt);
      const st = Math.sin(tilt);

      const sky = R * SKY_EXTENT;
      ctx.drawImage(ocean, cx - sky, cy - sky, sky * 2, sky * 2);

      // Grid of latitude and longitude lines on the near side.
      const grid = new Path2D();
      for (const line of GRATICULE) {
        let pen = false;
        for (const v of line) {
          const x1 = v[0] * cr + v[2] * sr;
          const z1 = -v[0] * sr + v[2] * cr;
          const z2 = v[1] * st + z1 * ct;
          if (z2 <= 0.02) {
            pen = false;
            continue;
          }
          const gx = cx + x1 * R;
          const gy = cy - (v[1] * ct - z1 * st) * R;
          if (pen) grid.lineTo(gx, gy);
          else grid.moveTo(gx, gy);
          pen = true;
        }
      }
      ctx.strokeStyle = `rgba(${ATMOSPHERE_BLUE}, ${0.16 * intro})`;
      ctx.lineWidth = 0.6;
      ctx.stroke(grid);

      const { pts, delay } = land;
      const n = delay.length;
      const base = Math.max(0.75, R * 0.0058);
      // Read the native ImageData properties once for the whole frame.
      const pixels = { data: dotPixels.data, width: dotPixels.width, height: dotPixels.height };
      pixels.data.fill(0);
      const dotReach = base * 1.04 * dpr + 0.5;
      for (let i = 0; i < n; i++) {
        const k = dotScale(elapsed, delay[i]);
        const x = pts[i * 3];
        const y = pts[i * 3 + 1];
        const z = pts[i * 3 + 2];
        const x1 = x * cr + z * sr;
        const z1 = -x * sr + z * cr;
        const y2 = y * ct - z1 * st;
        const py = (cy - y2 * R * k) * dpr;
        if (py < -dotReach || py > pixels.height + dotReach) continue;
        const px = (cx + x1 * R * k) * dpr;
        const z2 = y * st + z1 * ct;
        if (z2 > 0) {
          // Light from the upper left; perspective controls dot size independently.
          const illumination = clamp01(x1 * SUN[0] + y2 * SUN[1] + z2 * SUN[2]);
          const band = Math.round(illumination * (LAND_BLUES.length - 1));
          stampDot(pixels, px, py, base * (0.62 + 0.42 * z2) * dpr, LAND_BLUES[band]);
        } else {
          stampDot(pixels, px, py, base * 0.55 * dpr, FAR_SIDE_BLUE, 0.07);
        }
      }
      dotsCtx.putImageData(dotPixels, 0, 0);
      ctx.drawImage(dots, 0, 0, dots.width / dpr, dots.height / dpr);

      hits.length = 0;
      for (const m of markersRef.current) {
        const dot = land.markerDots.get(m.cc);
        if (dot === undefined) continue;
        const x = pts[dot * 3], y = pts[dot * 3 + 1], z = pts[dot * 3 + 2];
        const x1 = x * cr + z * sr;
        const z1 = -x * sr + z * cr;
        const pz = y * st + z1 * ct;
        if (pz <= 0.04) continue;
        const k = dotScale(elapsed, delay[dot]);
        const px = cx + x1 * R * k;
        const py = cy - (y * ct - z1 * st) * R * k;
        const core = (1.35 + Math.min(1.1, Math.sqrt(m.count) * 0.28)) * (0.85 + 0.15 * pz);
        const spread = core * 3.6;
        // Include the 18px pointer target even when only the edge of the halo is in view.
        const reach = Math.max(spread, 18);
        if (py < -reach || py > h + reach || px < -reach || px > w + reach) continue;
        const opacity = clamp01((pz - 0.04) / 0.16);
        const phase = now * 0.0012 + m.cc.charCodeAt(1);
        const glow = reduced ? 0.24 : 0.24 + 0.045 * Math.sin(phase);
        const halo = ctx.createRadialGradient(px, py, 0, px, py, spread);
        halo.addColorStop(0, `rgba(255, 255, 255, ${opacity * glow})`);
        halo.addColorStop(0.5, `rgba(255, 255, 255, ${opacity * glow * 0.32})`);
        halo.addColorStop(1, 'rgba(255, 255, 255, 0)');
        ctx.fillStyle = halo;
        ctx.fillRect(px - spread, py - spread, spread * 2, spread * 2);
        ctx.fillStyle = `rgba(255, 255, 255, ${0.96 * opacity})`;
        ctx.beginPath();
        ctx.arc(px, py, core, 0, Math.PI * 2);
        ctx.fill();
        hits.push({ cc: m.cc, x: px, y: py, count: m.count, mine: m.mine });
      }

      // Once the globe has settled, pointer moves drive a drag. Holding still needs no frames.
      if (dragging && intro >= 1) return;
      const wait = nextFrameWait({
        visible: true,
        reduced,
        opening: intro < 1,
        handled: dragging || (lastTouch > 0 && now - lastTouch <= 1800),
        settling: Math.abs(tilt - BASE_TILT) > 0.002 || Math.abs(vel - (reduced ? 0 : AUTO_SPEED)) > 0.0001,
      });
      if (wait === 0) redraw();
      else if (wait !== null) timer = setTimeout(redraw, wait);
    };

    redrawRef.current = redraw;
    const landReady = loadLand();
    const sizeWatch = new ResizeObserver(() => {
      sizePending = true;
      redraw();
    });
    sizeWatch.observe(canvas, { box: 'device-pixel-content-box' });
    viewWatch.observe(wrap);
    window.addEventListener('focus', redraw);
    document.addEventListener('visibilitychange', redraw);
    const motionChanged = () => {
      reduced = motionPreference.matches;
      if (reduced) vel = 0;
      redraw();
    };
    motionPreference.addEventListener('change', motionChanged);

    void landReady.then(
      (l) => {
        if (disposed) return;
        land = l;
        redraw();
      },
      (err: unknown) => {
        console.error('globe: land data failed to load', err);
        if (!disposed) setFailed(true);
      },
    );
    const local = (e: PointerEvent): [number, number] => {
      const box = canvas.getBoundingClientRect();
      return [e.clientX - box.left, e.clientY - box.top];
    };
    const down = (e: PointerEvent) => {
      if (dragPointer !== null) return;
      canvas.setPointerCapture(e.pointerId);
      if (!canvas.hasPointerCapture(e.pointerId)) return;
      dragPointer = e.pointerId;
      lastX = e.clientX;
      lastY = e.clientY;
      vel = 0;
      redraw();
    };
    const move = (e: PointerEvent) => {
      if (dragPointer !== null) {
        if (e.pointerId !== dragPointer) return;
        const dx = e.clientX - lastX;
        rot += dx * 0.007;
        vel = dx * 0.007;
        tilt = Math.max(-1, Math.min(1, tilt + (e.clientY - lastY) * 0.005));
        lastX = e.clientX;
        lastY = e.clientY;
        lastTouch = performance.now();
        redraw();
        return;
      }
      const [mx, my] = local(e);
      let best: (typeof hits)[number] | null = null;
      let bestD = 18 * 18;
      for (const hit of hits) {
        const d = (hit.x - mx) ** 2 + (hit.y - my) ** 2;
        if (d < bestD) {
          bestD = d;
          best = hit;
        }
      }
      const cc = best ? best.cc : null;
      if (cc !== hoverCc) {
        hoverCc = cc;
        setHover(best ? { ...best } : null);
      }
    };
    const endDrag = () => {
      if (dragPointer === null) return;
      const id = dragPointer;
      dragPointer = null;
      lastTouch = performance.now();
      if (canvas.hasPointerCapture(id)) canvas.releasePointerCapture(id);
      redraw();
    };
    const up = (e: PointerEvent) => {
      if (dragPointer === e.pointerId) endDrag();
    };
    const leave = () => {
      if (hoverCc !== null) {
        hoverCc = null;
        setHover(null);
      }
    };
    canvas.addEventListener('pointerdown', down);
    canvas.addEventListener('pointermove', move);
    canvas.addEventListener('pointerup', up);
    canvas.addEventListener('pointercancel', up);
    canvas.addEventListener('lostpointercapture', up);
    window.addEventListener('blur', endDrag);
    canvas.addEventListener('pointerleave', leave);

    return () => {
      disposed = true;
      cancelAnimationFrame(raf);
      clearTimeout(timer);
      redrawRef.current = () => undefined;
      window.removeEventListener('focus', redraw);
      document.removeEventListener('visibilitychange', redraw);
      motionPreference.removeEventListener('change', motionChanged);
      sizeWatch.disconnect();
      viewWatch.disconnect();
      canvas.removeEventListener('pointerdown', down);
      canvas.removeEventListener('pointermove', move);
      canvas.removeEventListener('pointerup', up);
      canvas.removeEventListener('pointercancel', up);
      canvas.removeEventListener('lostpointercapture', up);
      window.removeEventListener('blur', endDrag);
      canvas.removeEventListener('pointerleave', leave);
    };
  }, []);

  return (
    <div ref={wrapRef} className="relative" style={{ width: '100%', aspectRatio: '1 / 1' }}>
      <canvas
        ref={canvasRef}
        role="img"
        aria-label={t('Globe showing the countries that have nodes')}
        style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', cursor: 'grab', touchAction: 'none' }}
      />
      {failed && (
        <div className="absolute inset-0 grid place-items-center" style={{ fontSize: 12, color: 'var(--text-muted)' }}>
          {t('The globe could not be drawn.')}
        </div>
      )}
      {hover && (
        <div
          style={{
            position: 'absolute',
            left: hover.x,
            top: hover.y - 14,
            transform: 'translate(-50%, -100%)',
            pointerEvents: 'none',
            whiteSpace: 'nowrap',
            fontSize: 11.5,
            padding: '6px 10px',
            borderRadius: 8,
            background: 'var(--bg-card-solid)',
            border: '1px solid var(--border-strong)',
            boxShadow: 'var(--shadow-md)',
            color: 'var(--text)',
          }}
        >
          <strong style={{ fontWeight: 500 }}>{countryName(hover.cc)}</strong>
          <span style={{ color: 'var(--text-dim)' }}>
            {', '}
            {hover.count} {hover.count === 1 ? t('node') : t('nodes')}
            {hover.mine > 0 ? t(', {mine} yours', { mine: hover.mine }) : ''}
          </span>
        </div>
      )}
    </div>
  );
}

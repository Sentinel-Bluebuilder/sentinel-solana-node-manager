// ─── J7: screenshot diff of the journeys' screens between two builds ───
// Compares the PNGs of two journeys runs (journeys.yml with keep_all=yes keeps one per checked screen) and writes,
// for each screen in both, how many pixels changed, where, and a diff image (changed pixels red over the base,
// dimmed). Screens only in one run are listed. Informational: a changed screen is for a person (ui) to look at,
// never a failure by itself; the run fails only when nothing could be compared.
//
//   node tests/e2e/journeys/screen-diff.mjs --base <dir> --head <dir> --out <dir> [--flag 1]
//
// Names are `<journey>-<size>-<NN>-<step>.png`; NN shifts when a journey gains a check, so screens are matched on
// journey, size and step, in order. PNG decode and encode use only zlib (8-bit RGB or RGBA, not interlaced: what
// Chromium's Page.captureScreenshot writes).
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : dflt;
};
const BASE = arg('base');
const HEAD = arg('head');
const OUT = arg('out', 'screen-diff-out');
const FLAG_PCT = Number(arg('flag', '1'));
// A channel difference up to this is anti-aliasing or colour rounding, not a change.
const TOLERANCE = 24;

// ─── PNG ───
const SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export function decodePng(buf) {
  if (!buf.subarray(0, 8).equals(SIGNATURE)) throw new Error('not a PNG');
  let off = 8;
  let ihdr = null;
  const idat = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('latin1', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') ihdr = { width: data.readUInt32BE(0), height: data.readUInt32BE(4), depth: data[8], color: data[9], interlace: data[12] };
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    off += 12 + len;
  }
  if (!ihdr) throw new Error('PNG without IHDR');
  const bpp = { 2: 3, 6: 4 }[ihdr.color];
  if (ihdr.depth !== 8 || !bpp || ihdr.interlace) throw new Error(`PNG form not handled (depth ${ihdr.depth}, colour ${ihdr.color}, interlace ${ihdr.interlace})`);
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const { width, height } = ihdr;
  const stride = width * bpp;
  const rows = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const src = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const out = rows.subarray(y * stride, (y + 1) * stride);
    const prev = y ? rows.subarray((y - 1) * stride, y * stride) : null;
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? out[i - bpp] : 0;
      const b = prev ? prev[i] : 0;
      const c = prev && i >= bpp ? prev[i - bpp] : 0;
      let v = src[i];
      if (filter === 1) v += a;
      else if (filter === 2) v += b;
      else if (filter === 3) v += (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      } else if (filter !== 0) throw new Error(`PNG row filter ${filter} unknown`);
      out[i] = v & 0xff;
    }
  }
  const rgba = Buffer.alloc(width * height * 4);
  for (let p = 0; p < width * height; p++) {
    rgba[p * 4] = rows[p * bpp];
    rgba[p * 4 + 1] = rows[p * bpp + 1];
    rgba[p * 4 + 2] = rows[p * bpp + 2];
    rgba[p * 4 + 3] = bpp === 4 ? rows[p * bpp + 3] : 255;
  }
  return { width, height, rgba };
}

export function encodePng({ width, height, rgba }) {
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  const chunk = (type, data) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length, 0);
    head.write(type, 4, 'latin1');
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
    return Buffer.concat([head, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([SIGNATURE, chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

// ─── Diff ───
export function diffImages(a, b) {
  if (a.width !== b.width || a.height !== b.height) return { sizeChanged: `${a.width}×${a.height} → ${b.width}×${b.height}` };
  const out = Buffer.alloc(a.rgba.length);
  let changed = 0;
  let box = null;
  for (let p = 0; p < a.width * a.height; p++) {
    const i = p * 4;
    const d = Math.max(Math.abs(a.rgba[i] - b.rgba[i]), Math.abs(a.rgba[i + 1] - b.rgba[i + 1]), Math.abs(a.rgba[i + 2] - b.rgba[i + 2]));
    if (d > TOLERANCE) {
      changed++;
      out.set([255, 40, 40, 255], i);
      const x = p % a.width;
      const y = Math.floor(p / a.width);
      box = box ? { x0: Math.min(box.x0, x), y0: Math.min(box.y0, y), x1: Math.max(box.x1, x), y1: Math.max(box.y1, y) } : { x0: x, y0: y, x1: x, y1: y };
    } else {
      const g = Math.round((a.rgba[i] + a.rgba[i + 1] + a.rgba[i + 2]) / 3 * 0.35);
      out.set([g, g, g, 255], i);
    }
  }
  return { changed, pct: (100 * changed) / (a.width * a.height), box, image: { width: a.width, height: a.height, rgba: out } };
}

// Journey, size and step, with NN dropped; a repeated step gets #2, #3 in order.
export function screenKeys(files) {
  const seen = new Map();
  const keys = new Map();
  for (const f of [...files].sort()) {
    const m = /^(.*)-(\d{2,})-(.+)\.png$/.exec(f);
    if (!m) continue;
    const k = `${m[1]}-${m[3]}`;
    const c = (seen.get(k) ?? 0) + 1;
    seen.set(k, c);
    keys.set(c > 1 ? `${k}#${c}` : k, f);
  }
  return keys;
}

function main() {
  if (!BASE || !HEAD) throw new Error('usage: screen-diff.mjs --base <dir> --head <dir> --out <dir> [--flag <percent>]');
  fs.mkdirSync(OUT, { recursive: true });
  const list = (d) => fs.readdirSync(d).filter((f) => f.endsWith('.png') && !f.includes('FAILED'));
  const base = screenKeys(list(BASE));
  const head = screenKeys(list(HEAD));
  const rows = [];
  for (const [k, bf] of base) {
    const hf = head.get(k);
    if (!hf) { rows.push({ k, note: 'only in the base run' }); continue; }
    try {
      const d = diffImages(decodePng(fs.readFileSync(path.join(BASE, bf))), decodePng(fs.readFileSync(path.join(HEAD, hf))));
      if (d.sizeChanged) { rows.push({ k, note: `size changed ${d.sizeChanged}`, flag: true }); continue; }
      const flag = d.pct >= FLAG_PCT;
      if (d.changed) fs.writeFileSync(path.join(OUT, `${k.replace('#', '_')}.diff.png`), encodePng(d.image));
      rows.push({ k, pct: d.pct, box: d.box, flag });
    } catch (err) {
      rows.push({ k, note: `not compared: ${err.message}`, flag: true });
    }
  }
  for (const k of head.keys()) if (!base.has(k)) rows.push({ k, note: 'only in the new run' });
  const compared = rows.filter((r) => r.pct !== undefined);
  const flagged = rows.filter((r) => r.flag);
  const fmt = (r) => r.pct === undefined
    ? `| ${r.k} | — | ${r.note} |`
    : `| ${r.k} | ${r.pct.toFixed(2)} % | ${r.box ? `x ${r.box.x0}-${r.box.x1}, y ${r.box.y0}-${r.box.y1}` : 'no change'}${r.flag ? ' **look**' : ''} |`;
  const md = [
    `### J7 screen diff: ${compared.length} screens compared, ${flagged.length} at or over ${FLAG_PCT} % changed (or not comparable)`,
    '',
    '| Screen | Pixels changed | Where |',
    '|---|---|---|',
    ...rows.sort((a, b) => (b.pct ?? 101) - (a.pct ?? 101)).map(fmt),
  ].join('\n');
  fs.writeFileSync(path.join(OUT, 'summary.md'), md + '\n');
  fs.writeFileSync(path.join(OUT, 'summary.json'), JSON.stringify(rows, null, 2));
  console.log(md);
  if (!compared.length) {
    console.log('::error::no screen was in both runs: was journeys.yml run with keep_all=yes both times?');
    process.exitCode = 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();

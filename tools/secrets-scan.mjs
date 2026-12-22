#!/usr/bin/env node
// Phase 6 secrets scan (FINAL-TEST-PLAN): reads every file under the given folders (inside .zip files too, and the
// text of .png screenshots through tesseract with --ocr) and reports any wallet secret, the RPC key or a test password.
// A hit names the file and the kind, never the secret. Exit 1 on a hit, 2 when something could not be read.
//   node tools/secrets-scan.mjs <dir>... [--ocr] [--json out.json] [--exclude <regex>]...
// --exclude: files whose path relative to <dir> matches are not read (counted as excluded), e.g. a node's own key files.
// --rpc-key-ok: files whose relative path matches may hold the RPC key (the user's own settings.json keeps the URL
//   they typed); every other check still runs on them.
// Env: DEVNET_RPC_URL / DEVNET_RPC_URL_2 (their key part is searched), SECRETS_SCAN_PASSWORDS (one per line).
// Kinds: key-file (64 numbers that form an ed25519 secret key: the last 32 bytes are the first 32's public key),
// secret-key-base58 / secret-key-hex (the same check, so signatures and addresses never match), phrase (12+ BIP-39
// words in a row; numbers between them allowed, as the reveal grid has; in OCR text 8 list words the app never says
// within 16 words read), rpc-key,
// private-key (a PEM / OpenSSH BEGIN line), password. Encrypted files (.enc) are counted and skipped: they are encrypted on purpose (ARTIFACT_PASS).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { wordlist } = require('@scure/bip39/wordlists/english');
const WORDS = new Set(wordlist);
// Words of the app's own English text (menu, labels): on a screenshot they sit next to each other and many are
// BIP-39 words ("wallet", "system", "network"), so OCR counts only list words the app itself does not say.
const UI_WORDS = (() => {
  const s = new Set();
  const add = (v) => {
    if (typeof v === 'string') {
      for (const w of v.toLowerCase().split(/[^a-z]+/)) if (w) s.add(w);
    } else if (v && typeof v === 'object') {
      for (const x of Object.values(v)) add(x);
    }
  };
  const en = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'renderer', 'src', 'i18n', 'locales', 'en.json');
  add(JSON.parse(fs.readFileSync(en, 'utf8')));
  return s;
})();

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
export function base58(bytes) {
  let n = BigInt('0x' + (Buffer.from(bytes).toString('hex') || '0'));
  let s = '';
  while (n > 0n) { s = B58[Number(n % 58n)] + s; n /= 58n; }
  for (const b of bytes) { if (b !== 0) break; s = '1' + s; }
  return s;
}
function unbase58(s) {
  let n = 0n;
  for (const c of s) { const i = B58.indexOf(c); if (i < 0) return null; n = n * 58n + BigInt(i); }
  let hex = n.toString(16);
  if (hex.length % 2) hex = '0' + hex;
  const lead = s.match(/^1*/)[0].length;
  return Buffer.concat([Buffer.alloc(lead), n === 0n ? Buffer.alloc(0) : Buffer.from(hex, 'hex')]);
}

const PKCS8 = Buffer.from('302e020100300506032b657004220420', 'hex');
/** True when the 64 bytes are an ed25519 secret key: seed (32) + its public key (32). */
export function isSecretKey(b) {
  if (!b || b.length !== 64) return false;
  try {
    const pub = crypto.createPublicKey(crypto.createPrivateKey({ key: Buffer.concat([PKCS8, b.subarray(0, 32)]), format: 'der', type: 'pkcs8' }));
    return pub.export({ format: 'der', type: 'spki' }).subarray(-32).equals(b.subarray(32));
  } catch (e) {
    return false;
  }
}

/** Key part of an RPC URL (the api-key value or the path), as leak-scan.sh takes it. */
export function rpcKey(url) {
  try {
    const u = new URL(url);
    const k = u.searchParams.get('api-key') || u.search.split('=')[1] || u.pathname.replace(/\//g, '');
    return k && k.length >= 12 ? k.slice(0, 24) : '';
  } catch (e) {
    return '';
  }
}

function phraseIn(text, ocr) {
  // Words only, numbers and list marks dropped (the reveal grid is "1 word 2 word ...").
  const toks = text.toLowerCase().split(/[^a-z0-9]+/).filter((t) => t && !/^\d+$/.test(t));
  if (!ocr) {
    let run = 0;
    for (const t of toks) { run = WORDS.has(t) ? run + 1 : 0; if (run >= 12) return true; }
    return false;
  }
  // OCR mixes columns and misreads: 8 list words the app never says, within any 16 words read.
  const odd = toks.map((t) => WORDS.has(t) && !UI_WORDS.has(t));
  for (let i = 0; i < odd.length; i++) {
    if (odd.slice(i, i + 16).filter(Boolean).length >= 8) return true;
  }
  return false;
}

/** Hits in one text: [{ kind }]. opts: { rpcKeys: [], passwords: [], ocr } */
export function scanText(text, { rpcKeys = [], passwords = [], ocr = false } = {}) {
  const hits = new Set();
  for (const m of text.matchAll(/\[\s*((?:\d{1,3}\s*,\s*){63}\d{1,3})\s*\]/g)) {
    const nums = m[1].split(',').map((x) => Number(x.trim()));
    if (nums.every((x) => x <= 255) && isSecretKey(Buffer.from(nums))) hits.add('key-file');
  }
  for (const m of text.matchAll(/[1-9A-HJ-NP-Za-km-z]{86,90}/g)) if (isSecretKey(unbase58(m[0]))) hits.add('secret-key-base58');
  for (const m of text.matchAll(/(?<![0-9a-fA-F])[0-9a-fA-F]{128}(?![0-9a-fA-F])/g)) if (isSecretKey(Buffer.from(m[0], 'hex'))) hits.add('secret-key-hex');
  // PEM / OpenSSH private key: the BEGIN line is enough (a key field on screen shows its first line at least).
  if (/BEGIN (?:[A-Z]+ )*PRIVATE KEY/.test(ocr ? text.toUpperCase() : text)) hits.add('private-key');
  if (phraseIn(text, ocr)) hits.add('phrase');
  if (rpcKeys.some((k) => k && text.includes(k))) hits.add('rpc-key');
  const flat = text.replace(/\s+/g, ' ');
  if (passwords.some((p) => p && flat.includes(p))) hits.add('password');
  return [...hits].map((kind) => ({ kind }));
}

const TEXT_MAX = 64 * 1024 * 1024;
function isBinary(buf) {
  return buf.subarray(0, 8000).includes(0);
}

function ocrText(file) {
  return execFileSync('tesseract', [file, 'stdout', '--psm', '3'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 16 << 20 });
}

/** Scans one buffer named `name`; zips are opened (also nested). Pushes into r. */
function scanBuffer(name, buf, opts, r, tmpDir) {
  const lower = name.toLowerCase();
  if (lower.endsWith('.enc')) { r.encrypted.push(name); return; }
  r.files++;
  if (lower.endsWith('.zip')) {
    const AdmZip = require('adm-zip');
    let entries;
    try {
      entries = new AdmZip(buf).getEntries();
    } catch (e) {
      r.unread.push({ file: name, why: 'zip: ' + e.message });
      return;
    }
    r.files--; // the zip itself is a container: its entries are counted
    for (const e of entries) if (!e.isDirectory) scanBuffer(`${name}!${e.entryName}`, e.getData(), opts, r, tmpDir);
    return;
  }
  if (lower.endsWith('.png') || lower.endsWith('.jpg') || lower.endsWith('.jpeg')) {
    r.images++;
    if (!opts.ocr) return;
    const tmp = path.join(tmpDir, 'ocr' + path.extname(lower));
    fs.writeFileSync(tmp, buf);
    let text;
    try {
      text = ocrText(tmp);
    } catch (e) {
      r.unread.push({ file: name, why: 'ocr: ' + (e.code || e.status || e.message) });
      return;
    }
    r.ocred++;
    for (const h of scanText(text, { ...opts, ocr: true })) r.hits.push({ file: name, kind: h.kind, via: 'ocr' });
    return;
  }
  if (buf.length > TEXT_MAX) { r.unread.push({ file: name, why: `over ${TEXT_MAX} bytes` }); return; }
  // Binary files (sqlite stores, leveldb) are still searched as latin1 text: secrets in them are plain bytes.
  const text = buf.toString(isBinary(buf) ? 'latin1' : 'utf8');
  for (const h of scanText(text, { ...opts, ocr: false })) r.hits.push({ file: name, kind: h.kind });
}

/** Scans every file under dir. Returns { files, images, ocred, encrypted, unread, hits, excluded }; names are relative.
 *  opts.exclude: RegExps tested on the relative name ('a/b.json'); a match is listed in `excluded`, never read.
 *  opts.rpcKeyOk: RegExps on the relative name; a match is read with every check except the RPC key. */
export function scanDir(dir, opts = {}) {
  const r = { files: 0, images: 0, ocred: 0, encrypted: [], unread: [], hits: [], excluded: [] };
  const exclude = opts.exclude || [];
  const tmpDir = fs.mkdtempSync(path.join(process.env.RUNNER_TEMP || fs.realpathSync(require('node:os').tmpdir()), 'scan-'));
  const walk = (d) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (ent.isFile()) {
        const rel = path.relative(dir, p).split(path.sep).join('/');
        if (exclude.some((x) => x.test(rel))) r.excluded.push(rel);
        else {
          const own = (opts.rpcKeyOk || []).some((x) => x.test(rel));
          scanBuffer(rel, fs.readFileSync(p), own ? { ...opts, rpcKeys: [] } : opts, r, tmpDir);
        }
      }
    }
  };
  try {
    walk(dir);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
  return r;
}

function main(argv) {
  const dirs = [];
  let ocr = false;
  let json = null;
  const exclude = [];
  const rpcKeyOk = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--ocr') ocr = true;
    else if (argv[i] === '--json') json = argv[++i];
    else if (argv[i] === '--exclude') exclude.push(new RegExp(argv[++i]));
    else if (argv[i] === '--rpc-key-ok') rpcKeyOk.push(new RegExp(argv[++i]));
    else dirs.push(argv[i]);
  }
  if (!dirs.length) { console.error('usage: secrets-scan.mjs <dir>... [--ocr] [--json out.json] [--exclude <regex on the relative path>]... [--rpc-key-ok <regex on the relative path>]...'); return 2; }
  if (ocr) {
    try {
      execFileSync('tesseract', ['--version'], { stdio: 'ignore' });
    } catch (e) {
      console.error('--ocr: tesseract is not installed (' + e.message + ')');
      return 2;
    }
  }
  const opts = {
    ocr,
    exclude,
    rpcKeyOk,
    rpcKeys: [process.env.DEVNET_RPC_URL, process.env.DEVNET_RPC_URL_2].map((u) => (u ? rpcKey(u) : '')).filter(Boolean),
    passwords: (process.env.SECRETS_SCAN_PASSWORDS || '').split('\n').map((s) => s.trim()).filter((s) => s.length >= 6),
  };
  const all = { files: 0, images: 0, ocred: 0, encrypted: [], unread: [], hits: [], excluded: [] };
  for (const d of dirs) {
    const r = scanDir(d, opts);
    all.files += r.files; all.images += r.images; all.ocred += r.ocred;
    for (const k of ['encrypted', 'unread', 'hits', 'excluded']) all[k].push(...r[k].map((x) => (typeof x === 'string' ? `${d}/${x}` : { ...x, file: `${d}/${x.file}` })));
  }
  for (const h of all.hits) console.log(`HIT  ${h.kind}${h.via ? ' (' + h.via + ')' : ''}  ${h.file}`);
  for (const u of all.unread) console.log(`UNREAD  ${u.file}: ${u.why}`);
  console.log(`scanned ${all.files} files (${all.images} images, ${all.ocred} read by OCR), ${all.encrypted.length} encrypted skipped, ${all.excluded.length} excluded, ` +
    `checks: rpc keys ${opts.rpcKeys.length}, passwords ${opts.passwords.length}; hits ${all.hits.length}, unread ${all.unread.length}`);
  if (json) fs.writeFileSync(json, JSON.stringify(all, null, 2));
  if (all.hits.length) return 1;
  if (all.unread.length || all.files === 0) return 2;
  return 0;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)));

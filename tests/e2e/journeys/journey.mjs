// ─── Journey driver: the PACKAGED app's window over Chrome's debugging port (FINAL-TEST-PLAN phase 2 item 2) ───
// No hook: the packaged fuses refuse `-r hook.cjs`. Safety comes from here instead: it refuses to start unless
// CI=true and the profile folder is under RUNNER_TEMP. Clicks are real pointer events (CDP Input), so a button
// a user cannot reach cannot be clicked either.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { session, sleep } from '../ui-sweep/driver-rig.mjs';

export { sleep };

// ─── DOM checks (page side): primary button reachable, bodies scroll, no clipped text ───
// Runs on the topmost open dialog, else on <main>. Returns a list of problems; empty = pass.
const CHECK_SOURCE = `(() => {
  const vw = innerWidth, vh = innerHeight, out = [];
  // Seen by a user: has a box larger than 1 px (sr-only text is for screen readers) and is not hidden.
  const shown = (e) => { const r = e.getBoundingClientRect(); const cs = getComputedStyle(e);
    return r.width > 1 && r.height > 1 && cs.visibility !== 'hidden' && cs.display !== 'none' && cs.opacity !== '0'; };
  const name = (e) => e.tagName.toLowerCase() + (e.id ? '#' + e.id : '') +
    (typeof e.className === 'string' && e.className.trim() ? '.' + e.className.trim().split(/\\s+/).slice(0, 2).join('.') : '');
  const text = (e) => (e.textContent || e.value || '').replace(/\\s+/g, ' ').trim().slice(0, 60);
  const clips = (cs, axis) => ['hidden', 'clip'].includes(axis === 'y' ? cs.overflowY : cs.overflowX);
  const scrollsX = (e) => { for (let a = e.parentElement; a && a !== document.documentElement; a = a.parentElement) {
    const cs = getComputedStyle(a); if (['auto', 'scroll', 'overlay'].includes(cs.overflowX) && a.scrollWidth > a.clientWidth + 1) return true; } return false; };
  const SCROLL_TEXT = '.node-name-label, .row-text, .tbl-line, .tbl-sub, .name-select';
  const dialogs = [...document.querySelectorAll('[role=dialog], [role=alertdialog], [aria-modal=true], dialog[open]')].filter(shown);
  const root = dialogs[dialogs.length - 1] || document.querySelector('main') || document.body;
  const rr = root.getBoundingClientRect();
  if (root !== document.body && (rr.top < -1 || rr.bottom > vh + 1 || rr.left < -1 || rr.right > vw + 1))
    out.push({ rule: 'OFF-SCREEN', el: name(root), detail: 'box ' + [rr.left, rr.top, rr.right, rr.bottom].map(Math.round).join(',') + ' in ' + vw + 'x' + vh });

  // 1. Every primary button can be reached: cut by no box that hides overflow (a user cannot scroll those; note
  //    scrollIntoView would), and inside the window once the boxes a user CAN scroll are scrolled to it.
  for (const b of root.querySelectorAll('.btn-primary, button[type=submit]')) {
    if (!shown(b)) continue;
    let cutBy = null;
    for (let a = b.parentElement; a && a !== document.documentElement && !cutBy; a = a.parentElement) {
      const cs = getComputedStyle(a); const r = b.getBoundingClientRect(); const ar = a.getBoundingClientRect();
      const scrollY = ['auto', 'scroll', 'overlay'].includes(cs.overflowY), scrollX = ['auto', 'scroll', 'overlay'].includes(cs.overflowX);
      if (scrollY) { if (r.bottom > ar.bottom) a.scrollTop += r.bottom - ar.bottom; else if (r.top < ar.top) a.scrollTop -= ar.top - r.top; }
      else if (clips(cs, 'y') && (r.bottom > ar.bottom + 1 || r.top < ar.top - 1)) cutBy = a;
      if (scrollX) { if (r.right > ar.right) a.scrollLeft += r.right - ar.right; else if (r.left < ar.left) a.scrollLeft -= ar.left - r.left; }
      else if (clips(cs, 'x') && (r.right > ar.right + 1 || r.left < ar.left - 1)) cutBy = a;
    }
    const r = b.getBoundingClientRect();
    if (cutBy) out.push({ rule: 'PRIMARY-CLIPPED', el: name(b), text: text(b), detail: 'cut by ' + name(cutBy) });
    else if (r.top < -0.5 || r.bottom > vh + 0.5 || r.left < -0.5 || r.right > vw + 0.5)
      out.push({ rule: 'PRIMARY-OUT', el: name(b), text: text(b), detail: 'box ' + [r.left, r.top, r.right, r.bottom].map(Math.round).join(',') + ' in ' + vw + 'x' + vh });
  }
  // 2. A box whose content is taller than it must scroll; content cut by overflow hidden is lost to the user.
  const CONTENT = 'button, input, select, textarea, a, p, li, label, h1, h2, h3, h4, td, th, dd, dt';
  for (const e of [root, ...root.querySelectorAll('*')]) {
    if (!shown(e) || e.closest(SCROLL_TEXT) || e.closest('[aria-hidden=true]')) continue;
    const cs = getComputedStyle(e);
    if (!clips(cs, 'y') || e.scrollHeight <= e.clientHeight + 2) continue;
    const er = e.getBoundingClientRect();
    const cut = [...e.querySelectorAll(CONTENT)].find((d) => { if (!shown(d) || d.closest(SCROLL_TEXT)) return false;
      const dr = d.getBoundingClientRect(); return dr.bottom > er.bottom + 2 || dr.top < er.top - 2; });
    if (cut) out.push({ rule: 'CONTENT-CUT', el: name(e), text: text(cut), detail: 'cannot scroll to ' + name(cut) + ' (' + e.scrollHeight + 'px in ' + e.clientHeight + 'px)' });
  }
  // 3. Text: never cut sideways, except in the scrolling-text classes (CLAUDE.md "Text overflow").
  for (const e of root.querySelectorAll('*')) {
    if (!shown(e) || e.closest(SCROLL_TEXT) || e.closest('[aria-hidden=true]')) continue;
    if (![...e.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim())) continue;
    const cs = getComputedStyle(e); const r = e.getBoundingClientRect();
    if (clips(cs, 'x') && e.scrollWidth > e.clientWidth + 1) out.push({ rule: 'TEXT-CLIPPED', el: name(e), text: text(e), detail: e.scrollWidth + 'px in ' + e.clientWidth + 'px' });
    // Past the window edge inside a box the user can scroll sideways (a wide table): reachable, not lost.
    else if ((r.right > vw + 1 || r.left < -1) && !scrollsX(e)) out.push({ rule: 'TEXT-OFF-SCREEN', el: name(e), text: text(e), detail: 'x ' + Math.round(r.left) + '..' + Math.round(r.right) + ' of ' + vw });
  }
  // 4. Every control a user can see must be on top at its centre: a click there must reach it, not a toast,
  //    overlay or stray box (12-21: toasts covered the header buttons). With a dialog open only its controls count
  //    (its backdrop covers the rest on purpose). Allowed on top: an open tooltip, a sticky header the user scrolled
  //    the control under, a label that wraps the control.
  const CONTROLS = 'button, input, select, textarea, a[href], [role=button], [role=tab], [role=checkbox], [role=switch]';
  const scope = dialogs.length ? root : document.body;
  const inView = (e, x, y) => { if (x < 0 || y < 0 || x >= vw || y >= vh) return false;
    for (let a = e.parentElement; a && a !== document.documentElement; a = a.parentElement) {
      const cs = getComputedStyle(a); if (!clips(cs, 'y') && !['auto', 'scroll', 'overlay'].includes(cs.overflowY)) continue;
      const ar = a.getBoundingClientRect(); if (x < ar.left || x > ar.right || y < ar.top || y > ar.bottom) return false; }
    return true; };
  const allowedOnTop = (top, c) => c.contains(top) || (top.tagName === 'LABEL' && top.contains(c)) ||
    !!top.closest('[role=tooltip], .info-tip-bubble, [role=menu], [role=listbox]') ||
    // The popup of an open disclosure (its trigger says aria-expanded=true), e.g. the Usage Export CSV menu (12-22).
    (() => { for (let a = top; a && a !== document.body; a = a.parentElement) { if (a.contains(c)) return false;
      if (a.querySelector('[aria-expanded="true"]')) return true; } return false; })() ||
    (() => { for (let a = top; a && a !== document.body; a = a.parentElement) if (getComputedStyle(a).position === 'sticky') return true; return false; })();
  for (const c of scope.querySelectorAll(CONTROLS)) {
    if (!shown(c) || c.disabled || c.closest('[aria-hidden=true], [inert]')) continue;
    // Not painted although laid out: inside a closed <details> (12-22: the Custom dates field read as covered), under
    // an ancestor with opacity 0 or content-visibility hidden.
    if (c.closest('details:not([open])') && !c.closest('summary')) continue;
    if (c.checkVisibility && !c.checkVisibility({ opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true })) continue;
    const r = c.getBoundingClientRect(); const x = r.left + r.width / 2, y = r.top + r.height / 2;
    if (!inView(c, x, y)) continue;
    const top = document.elementFromPoint(x, y);
    // A control that takes no clicks on purpose (pointer-events none: the "Batch" button of the page already open)
    // answers with the box it sits in (run 51367811414). Anything else on top of it is still a fault.
    if (top && getComputedStyle(c).pointerEvents === 'none' && top.contains(c)) continue;
    if (top && !allowedOnTop(top, c)) out.push({ rule: 'COVERED', el: name(c), text: text(c), detail: 'under ' + name(top) + (text(top) ? ' "' + text(top).slice(0, 30) + '"' : '') });
  }
  const seen = new Set();
  return out.filter((p) => { const k = p.rule + p.el + p.text; if (seen.has(k)) return false; seen.add(k); return true; });
})()`;

// ─── Start the packaged app ───
// C10: display scaling (Windows 125/150/200 %). The app gets Chromium's --force-device-scale-factor and the page the
// same deviceScaleFactor, so the window lays out in the same CSS size but renders at that density, as on a scaled
// screen (the real Windows setting needs a log-off). 1 = no flag, the default.
let scale = 1;
export async function launch({ exe, profile, port, width, height, log, scale: s = 1 }) {
  scale = s;
  if (process.env.CI !== 'true') throw new Error('journey driver refuses to run outside CI (CI=true)');
  const tmp = path.resolve(process.env.RUNNER_TEMP ?? '/nonexistent');
  if (!path.resolve(profile).startsWith(tmp + path.sep)) throw new Error(`profile ${profile} is not under RUNNER_TEMP`);
  fs.mkdirSync(profile, { recursive: true });
  const args = [`--user-data-dir=${profile}`, `--remote-debugging-port=${port}`];
  if (process.platform === 'linux') args.push('--no-sandbox');
  if (scale !== 1) args.push(`--force-device-scale-factor=${scale}`);
  const out = fs.openSync(log, 'a');
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(exe, args, { stdio: ['ignore', out, out], env });
  let target;
  for (let i = 0; i < 90 && !target && child.exitCode === null; i++) {
    await sleep(1000);
    try { target = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((t) => t.type === 'page' && !/devtools/.test(t.url)); } catch { /* port not open yet */ }
  }
  if (!target) { child.kill('SIGKILL'); throw new Error(`no window on port ${port} (exit ${child.exitCode})`); }
  const page = await open(target, width, height);
  return { page, child, port, close: async () => { page.close(); child.kill('SIGTERM'); for (let i = 0; i < 20 && child.exitCode === null; i++) await sleep(250); if (child.exitCode === null) child.kill('SIGKILL'); } };
}

/** Drives one page target at the journey's window size, once the app's inspect hook is there. */
async function open(target, width, height) {
  const page = await session(target.webSocketDebuggerUrl);
  await page.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: scale, mobile: false });
  for (let i = 0; i < 120 && !(await page.js('!!window.__nmInspect').catch(() => false)); i++) await sleep(500);
  await page.settle().catch(() => 0);
  return page;
}

/** The app pages on the port, each with what `probe` (a page-side expression) returns there. */
export async function pages(port, probe) {
  const list = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).filter((t) => t.type === 'page' && !/devtools/.test(t.url));
  const out = [];
  for (const target of list) {
    const s = await session(target.webSocketDebuggerUrl).catch(() => null);
    if (!s) continue;
    const value = await s.js(probe, 5000).catch(() => undefined);
    s.close();
    out.push({ target, value });
  }
  return out;
}

/** Waits for a page target whose `probe` is truthy (the simulation's own view, say) and opens it. The default covers
 * a first simulation open on a fresh profile: its worker seeds 131k sample sessions first, 42-70 s on macos-15-intel
 * (Linux runners stay under 60 s), while the live window says "Loading...". */
export async function attachWhere(port, probe, { width, height, ms = 150000, what = probe } = {}) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const hit = (await pages(port, probe).catch(() => [])).find((p) => p.value);
    if (hit) return open(hit.target, width, height);
    await sleep(500);
  }
  throw new Error(`timed out (${ms / 1000} s) waiting for a page where ${what}`);
}

// Fields that can hold a secret on screen: the phrase entry, the phrase sheet and its check, SSH keys, passwords.
export const SECRET_FIELDS = ['textarea', 'input[type=password]', '#ws-restore-phrase', '.ws-word-sheet bdi', '.ws-verify-words input'];
const MASK_ON = `(() => { const s = document.createElement('style'); s.id = 'journey-secret-mask';
  s.textContent = ${JSON.stringify(SECRET_FIELDS.join(', ') + ' { color: transparent !important; -webkit-text-fill-color: transparent !important; text-shadow: none !important; caret-color: transparent !important; }')};
  document.head.appendChild(s); return true; })()`;
const MASK_OFF = `(() => { document.getElementById('journey-secret-mask')?.remove(); return true; })()`;

// ─── A journey's toolbox ───
/**
 * J4: a page whose scripts see the run language. Every quoted string in a step's page script that is exactly an
 * English source string of the window (a key of the locale file) and starts with a capital is replaced by the
 * language's words, so `innerText.includes('Check again')` still finds the button in German. Selectors and other
 * lowercase strings are left alone; a string that is only part of a key is not translated (that check still fails).
 */
function inLanguage(page, words) {
  const lit = /'((?:[^'\\\n]|\\.)*)'|"((?:[^"\\\n]|\\.)*)"/g;
  // Keys with placeholders ("{title}, seconds", "{n} words. …"): a text the window built from one is matched by a
  // pattern of the key, its values carried over (a value that is itself a key is translated too) — 18b's
  // aria-label "Wallet balance, seconds" and 02's "11 words" message are built this way.
  const esc = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = (tpl) => {
    const names = [];
    const src = tpl.split(/(\{[a-zA-Z]+\})/).map((part) => {
      const m = /^\{([a-zA-Z]+)\}$/.exec(part);
      if (!m) return esc(part);
      names.push(m[1]);
      return '(.+?)';
    }).join('');
    return { re: new RegExp(`^${src}$`, 's'), names };
  };
  const fill = (tpl, values) => tpl.replace(/\{([a-zA-Z]+)\}/g, (m, k) => (Object.hasOwn(values, k) ? values[k] : m));
  const templates = Object.entries(words).filter(([en, here]) => typeof here === 'string' && /\{[a-zA-Z]+\}/.test(en) && /[^{}\s]/.test(en.replace(/\{[a-zA-Z]+\}/g, '')))
    .map(([en, here]) => ({ en, here, from: pattern(en), to: pattern(here) }))
    // The most specific first: "{a} in {b}" (fr "{a} en {b}") matched "11 mots. Il en faut …" and made it "Il in faut".
    .sort((x, y) => y.here.replace(/\{[a-zA-Z]+\}/g, '').length - x.here.replace(/\{[a-zA-Z]+\}/g, '').length);
  const plain = (t) => (Object.hasOwn(words, t) && typeof words[t] === 'string' ? words[t] : t);
  const forward = (text) => {
    if (Object.hasOwn(words, text) && typeof words[text] === 'string') return words[text];
    for (const t of templates) {
      const m = t.from.re.exec(text);
      if (m) return fill(t.here, Object.fromEntries(t.from.names.map((k, i) => [k, plain(m[i + 1])])));
    }
    return null;
  };
  // An attribute inside a selector: input[placeholder="IP address or hostname"], also with its quotes escaped (a selector
  // passed through JSON.stringify) — 10 and 18b found no field in German.
  const attr = /(\[(?:placeholder|aria-label|title)=)(\\?["'])(.+?)\2\]/g;
  const inAttr = (src) => src.replace(attr, (m, head, quote, text) => {
    const here = forward(text);
    if (here === null || here === text) return m;
    const inner = JSON.stringify(here).slice(1, -1);
    return `${head}${quote}${quote.length > 1 ? inner.replace(/\\/g, '\\\\').replace(/"/g, '\\"') : inner}${quote}]`;
  });
  const swap = (src) => inAttr(String(src)).replace(lit, (m, a, b) => {
    const text = a ?? b;
    if (!/^[A-Z]/.test(text) || !Object.hasOwn(words, text) || words[text] === text) return m;
    const out = JSON.stringify(words[text]);
    return a !== undefined ? `'${out.slice(1, -1).replace(/'/g, "\\'")}'` : out;
  });
  // What a page script returns goes back to English where it is exactly one window string, so a step that compares a
  // title or a message with its English text in Node still can (07: the dialog is titled "Guthaben senden").
  const back = new Map();
  for (const [en, here] of Object.entries(words)) if (typeof here === 'string' && here !== en && !back.has(here)) back.set(here, en);
  const unplain = (t) => back.get(t) ?? t;
  const backTemplate = (t) => {
    for (const x of templates) {
      const m = x.to.re.exec(t);
      if (m) return fill(x.en, Object.fromEntries(x.to.names.map((k, i) => [k, unplain(m[i + 1])])));
    }
    return t;
  };
  // Text made of several window strings run together (a dialog's title and body read as one innerText, 05/06): every
  // translated string of 8+ letters inside it goes back to English, the longest first, placeholders matched too.
  const literal = (t) => t.replace(/\{[a-zA-Z]+\}/g, '').trim().length;
  const parts = [...templates.filter((x) => literal(x.here) >= 12)
    .map((x) => ({ re: new RegExp(x.to.re.source.slice(1, -1).replace(/\(\.\+\?\)/g, '([^\u0000?.!]+?)'), 'g'), names: x.to.names, en: x.en, len: literal(x.here) })),
    ...[...back.entries()].filter(([here]) => here.length >= 8).map(([here, en]) => ({ re: new RegExp(esc(here), 'g'), names: [], en, len: here.length }))]
    .sort((x, y) => y.len - x.len);
  const pieces = (text) => {
    if (text.length < 16) return text;
    // Each match becomes a marker first, so a shorter string can never match inside an English one already put back.
    const done = [];
    let out = text;
    for (const p of parts) {
      p.re.lastIndex = 0;
      if (!p.re.test(out)) continue;
      p.re.lastIndex = 0;
      out = out.replace(p.re, (...m) => {
        done.push(p.names.length ? fill(p.en, Object.fromEntries(p.names.map((k, i) => [k, unplain(m[i + 1])]))) : p.en);
        return `\u0000${done.length - 1}\u0000`;
      });
    }
    return out.replace(/\u0000(\d+)\u0000/g, (m, i) => done[Number(i)]);
  };
  const english = (v) => {
    if (typeof v === 'string') {
      const whole = back.get(v) ?? back.get(v.trim());
      if (whole) return whole;
      // A toast read as "title | body": each part on its own (05, 09, 17 compare the English title).
      if (v.includes(' | ')) return v.split(' | ').map((part) => back.get(part.trim()) ?? backTemplate(part.trim())).join(' | ');
      // A loose key ("{a}… Cancel") can match a whole dialog and leave its other parts in the language (pt 05/06):
      // the pieces pass runs on what it leaves.
      return pieces(backTemplate(v.trim()));
    }
    if (Array.isArray(v)) return v.map(english);
    if (v && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype) {
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, english(x)]));
    }
    return v;
  };
  return new Proxy(page, {
    get(target, prop, recv) {
      if (prop === 'js') return async (expr, ...rest) => english(await target.js(swap(expr), ...rest));
      const v = Reflect.get(target, prop, recv);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
}

export function journey({ page: rawPage, outDir, size, words = null }) {
  let page = words ? inLanguage(rawPage, words) : rawPage;
  const results = [];
  // J4: in another language (run.mjs --lang) a control is found by that language's own words: every label a step
  // clicks is an English source string of the window, the key of each locale file.
  const tr = (label) => (words && typeof label === 'string' && words[label]) || label;
  let n = 0;
  const q = JSON.stringify;
  const t = {
    page,
    results,
    /** The window's words for an English source string in the language of this run (itself in English). */
    tr,
    /** Screenshot with every secret field's text made transparent (layout unchanged): the artifacts are public and
     *  the phase 6 secrets scan (tools/secrets-scan.mjs) fails on a phrase, key or password in one. */
    async screenshot(file) {
      await page.js(MASK_ON).catch((e) => console.log(`mask: ${e.message}`));
      try {
        const r = await page.send('Page.captureScreenshot', { format: 'png' });
        fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
      } finally {
        await page.js(MASK_OFF).catch((e) => console.log(`unmask: ${e.message}`));
      }
    },
    /** Drives another page from now on (the simulation view, or the app after a restart). */
    attach(next) { page = words ? inLanguage(next, words) : next; t.page = page; },
    settle: () => page.js('window.__nmInspect.settle(8000)', 12000).catch(() => 0),
    /** Waits until a page-side expression is truthy. */
    async until(expr, what, ms = 30000) {
      const end = Date.now() + ms;
      while (Date.now() < end) { if (await page.js(expr).catch(() => false)) return; await sleep(300); }
      throw new Error(`timed out (${ms / 1000} s) waiting for ${what}`);
    },
    /** Visible buttons, links and fields with their text: for error messages. */
    visible: () => page.js(`[...document.querySelectorAll('button, a, input, select, h1, h2, [role=dialog]')].filter((e) => e.getClientRects().length).map((e) => e.tagName + ' ' + (e.textContent || e.placeholder || e.name || '').replace(/\\s+/g, ' ').trim().slice(0, 50))`),
    /** Real pointer click on the visible control (button, link, role=button, label) whose text contains `label`. */
    async click(label, opts = {}) {
      // A control that closes its own page (Exit simulation destroys the sample view): the input may never be
      // acknowledged. Pressed and then gone is the expected end; the caller checks the window it lands on.
      if (opts.closesPage) {
        const { closesPage, ...rest } = opts;
        const box = await t.locate(label, rest);
        const x = box.x + box.width / 2, y = box.y + box.height / 2;
        await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
        await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
        await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 }, 5000)
          .catch((err) => { if (!/^cdp (closed|timeout)/.test(err.message)) throw err; });
        return;
      }
      // A toast (top-right by design, gone after 5-12 s) may sit over a header button: wait like a person would.
      const end = Date.now() + 20000;
      for (;;) {
        try { return await t.clickNow(label, opts); } catch (err) {
          if (!/is covered by DIV\.toast/.test(err.message) || Date.now() > end) throw err;
          console.log(`wait  "${label}" is under a toast; waiting for it to leave`);
          // A pointer resting on the stack pauses its clock (Toast.tsx): move it to the window's bottom-left corner.
          await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 2, y: await page.js('window.innerHeight - 2') });
          await sleep(1000);
        }
      }
    },
    async clickNow(label, opts = {}) {
      await page.clickAt(await t.locate(label, opts));
      await sleep(150);
      await t.settle();
    },
    /** The box of the visible, enabled, uncovered control whose text contains `label` (scrolled into view). */
    async locate(label, { within = '', exact = false, sel = 'button, a, [role=button], [role=tab], label, summary, [role=menuitem], [role=option]' } = {}) {
      label = tr(label);
      const box = await page.js(`(() => {
        const scope = ${q(within)} ? [...document.querySelectorAll(${q(within)})].pop() : document;
        if (!scope) return null;
        const norm = (s) => (s || '').replace(/\\s+/g, ' ').trim();
        const els = [...scope.querySelectorAll(${q(sel)})]
          .filter((e) => e.getClientRects().length && !e.disabled);
        const hit = els.filter((e) => ${exact} ? norm(e.textContent) === ${q(label)} : norm(e.textContent).includes(${q(label)}) || e.getAttribute('aria-label') === ${q(label)});
        const e = hit.sort((a, b) => norm(a.textContent).length - norm(b.textContent).length)[0];
        if (!e) return null;
        e.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        const r = e.getBoundingClientRect();
        const x = r.left + r.width / 2, y = r.top + r.height / 2;
        const top = document.elementFromPoint(x, y);
        return { x: r.left, y: r.top, width: r.width, height: r.height, covered: !(top && (e === top || e.contains(top))) && (top ? top.tagName + '.' + top.className : 'nothing') };
      })()`);
      if (!box) throw new Error(`no enabled control "${label}" ${within ? 'in ' + within : ''}; visible: ${(await t.visible()).join(' | ')}`);
      if (box.covered) throw new Error(`"${label}" is covered by ${box.covered}`);
      return box;
    },
    /** Types into the field found by selector (focus by click, then real key input). */
    async type(selector, value) {
      const box = await page.js(`(() => { const e = document.querySelector(${q(selector)}); if (!e) return null; e.scrollIntoView({ block: 'nearest' });
        const r = e.getBoundingClientRect(); return { x: r.left, y: r.top, width: r.width, height: r.height }; })()`);
      if (!box) throw new Error(`no field ${selector}`);
      await page.clickAt(box);
      await page.js(`(() => { const e = document.querySelector(${q(selector)}); e.select?.(); })()`);
      await page.send('Input.insertText', { text: value });
      await t.settle();
    },
    /** Gives a file to an <input type=file> the way a picked file arrives. */
    async file(selector, file) {
      const { root } = await page.send('DOM.getDocument', {});
      const { nodeId } = await page.send('DOM.querySelector', { nodeId: root.nodeId, selector });
      if (!nodeId) throw new Error(`no file input ${selector}`);
      await page.send('DOM.setFileInputFiles', { nodeId, files: [file] });
      await t.settle();
    },
    /** The screen as it is now: DOM checks; a screenshot only when something is flagged, or `keep` (for owner review). */
    /** `before`: page script run after the DOM checks, just before the screenshot (the checks scroll to the primary buttons). */
    async check(step, { keep = false, before = null } = {}) {
      await t.settle();
      const problems = await page.js(CHECK_SOURCE, 20000);
      const errors = page.takeErrors().filter((e) => e.kind === 'exception');
      const id = String(++n).padStart(2, '0') + '-' + step.replace(/[^a-z0-9]+/gi, '-').toLowerCase();
      let shot = null;
      // J7: journeys.yml keep_all=yes keeps every checked screen, for screen-diff.yml to compare two builds.
      if (problems.length || errors.length || keep || process.env.JOURNEY_KEEP_ALL === '1') {
        shot = path.join(outDir, `${size}-${id}.png`);
        if (before) { await page.js(before); await t.settle(); }
        await t.screenshot(shot);
      }
      results.push({ size, step: id, problems, errors, shot });
      console.log(`${problems.length || errors.length ? 'FLAG' : 'ok  '}  ${size}  ${id}${problems.map((p) => `\n      ${p.rule} ${p.el} "${p.text ?? ''}" ${p.detail}`).join('')}${errors.map((e) => `\n      EXCEPTION ${e.text}`).join('')}`);
      return problems;
    },
    /** Proves the checks can fail: a planted box with a cut primary button and cut text must be flagged. */
    async selfTest() {
      const plant = `(() => { const d = document.createElement('div'); d.id = 'journey-control'; d.setAttribute('role', 'dialog');
        d.style.cssText = 'position:fixed;left:10px;top:10px;width:200px;height:120px;overflow:hidden;z-index:99999;background:#000';
        d.innerHTML = '<p style="white-space:nowrap;overflow:hidden;width:60px">a long unbroken name that does not fit</p>'
          + '<button id="journey-covered" class="btn" style="position:absolute;left:4px;top:40px">Covered</button>'
          + '<div style="position:absolute;left:0;top:30px;width:150px;height:40px;background:#300"></div>'
          + '<div style="height:300px"></div><button class="btn btn-primary">Confirm</button>';
        document.body.appendChild(d); })()`;
      await page.js(plant);
      try {
        const got = new Set((await page.js(CHECK_SOURCE, 20000)).map((p) => p.rule));
        const want = ['PRIMARY-CLIPPED', 'CONTENT-CUT', 'TEXT-CLIPPED', 'COVERED'];
        const missing = want.filter((r) => !got.has(r));
        console.log(`${missing.length ? 'FAIL' : 'ok  '}  ${size}  self-test: planted defects ${missing.length ? 'missed ' + missing.join(', ') : 'all flagged'}`);
        if (missing.length) throw new Error('DOM checks missed planted ' + missing.join(', '));
      } finally { await page.js(`document.getElementById('journey-control')?.remove()`); }
    },
  };
  return t;
}

/// <reference lib="dom" />
// ─── ui.inspect: the measurement that runs inside the page ───
// `measurePage` must stay self-contained (no imports, no outside names): it is sent to the renderer as
// source text with `executeJavaScript`, and the unit test runs it in happy-dom on a fixture table.
import type { PageReport } from '../../../shared/inspect';

export function measurePage(): PageReport {
  const SLIDE = '.row-text, .node-name-label, tbody .tbl-line, .tbl-sub';
  const W = window.innerWidth;
  const H = window.innerHeight;
  const r1 = (n: number) => Math.round(n * 10) / 10;
  const box = (el: Element) => {
    const r = el.getBoundingClientRect();
    return { x: r1(r.left), y: r1(r.top), width: r1(r.width), height: r1(r.height) };
  };
  const visible = (el: Element) => {
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) return false;
    const s = getComputedStyle(el);
    return s.visibility !== 'hidden' && s.display !== 'none';
  };
  const ICON = '[class*="material-symbols"], .material-icons';
  /** Visible words only: icon ligature names ("arrow_downward") are not text a user reads. */
  const textNodes = (el: Element): Text[] => {
    const out: Text[] = [];
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const n = walker.currentNode as Text;
      if (n.parentElement?.closest(ICON) || !(n.textContent ?? '').trim()) continue;
      out.push(n);
    }
    return out;
  };
  const text = (el: Element) => textNodes(el).map(n => n.textContent).join(' ').replace(/\s+/g, ' ').trim();

  /** A selector stable enough to find the element in code: id, else tag + classes + nth-of-type chain to a class/id. */
  const selectorOf = (el: Element): string => {
    const parts: string[] = [];
    let cur: Element | null = el;
    for (let depth = 0; cur && cur !== document.body && depth < 6; depth++) {
      if (cur.id) { parts.unshift('#' + cur.id); break; }
      const cls = Array.from(cur.classList).filter(c => !/^is-|^has-|active|hover|focus/.test(c)).slice(0, 2);
      let part = cur.tagName.toLowerCase() + cls.map(c => '.' + c).join('');
      const parent: Element | null = cur.parentElement;
      if (parent) {
        const same = Array.from(parent.children).filter(c => c.tagName === cur!.tagName);
        if (same.length > 1) part += `:nth-of-type(${same.indexOf(cur) + 1})`;
      }
      parts.unshift(part);
      if (cls.length) break;
      cur = parent;
    }
    return parts.join(' > ');
  };

  /** Where the visible text sits (not the cell box). */
  const span = (el: Element) => {
    // Text only: a flag or an icon in front of a name is not where the name starts.
    const rects = textNodes(el).flatMap(n => {
      const range = document.createRange();
      range.selectNodeContents(n);
      return Array.from(range.getClientRects());
    }).filter(r => r.width > 0);
    const elBox = el.getBoundingClientRect();
    if (!rects.length) return null;
    const start = Math.max(elBox.left, Math.min(...rects.map(r => r.left)));
    const end = Math.min(elBox.right, Math.max(...rects.map(r => r.right)));
    return { start: r1(start), centre: r1((start + end) / 2), end: r1(end) };
  };

  const lines = (el: Element) => {
    const s = getComputedStyle(el);
    const lh = parseFloat(s.lineHeight) || parseFloat(s.fontSize) * 1.2 || 16;
    const range = document.createRange();
    range.selectNodeContents(el);
    const tops = new Set(Array.from(range.getClientRects()).filter(r => r.width > 0).map(r => Math.round(r.top / (lh / 2))));
    if (tops.size) return tops.size;
    const h = el.getBoundingClientRect().height - parseFloat(s.paddingTop || '0') - parseFloat(s.paddingBottom || '0');
    return Math.max(1, Math.round(h / lh));
  };

  const cutIn = (el: Element): { cut: boolean; slide: boolean } => {
    const all = [el, ...Array.from(el.querySelectorAll('*'))] as HTMLElement[];
    let cut = false;
    let slide = false;
    for (const e of all) {
      if (e.scrollWidth - e.clientWidth > 1 && e.clientWidth > 0) {
        cut = true;
        if (e.matches(SLIDE) || e.closest(SLIDE)) slide = true;
      }
    }
    return { cut, slide };
  };

  const cell = (el: Element) => {
    const s = getComputedStyle(el);
    const { cut, slide } = cutIn(el);
    const fontOf = (e: Element) => getComputedStyle(e).fontFamily.toLowerCase();
    const mono = [el, ...Array.from(el.querySelectorAll('*'))].some(e => /mono|consolas|courier|menlo/.test(fontOf(e)) && /\d/.test(text(e)));
    return {
      text: text(el).slice(0, 120),
      box: box(el),
      textAlign: s.textAlign,
      lines: lines(el),
      cut,
      slide,
      span: span(el),
      mono,
      flag: !!el.querySelector('.fi, [class*="flag"], img[alt*="flag" i]'),
    };
  };

  // ─── tables ───
  const titleOf = (el: Element): string => {
    const card = el.closest('section, .card, [role=region]');
    const h = card?.querySelector('h1, h2, h3, .card-title');
    return h ? text(h) : (el.getAttribute('aria-label') ?? '');
  };
  const tables = Array.from(document.querySelectorAll('table, [role=table], [role=grid]'))
    .filter(visible)
    .filter(t => !(t.tagName !== 'TABLE' && t.querySelector('table')))
    .map(t => {
      const isTable = t.tagName === 'TABLE';
      const headRow = isTable ? (t as HTMLTableElement).tHead?.rows[0] : t.querySelector('[role=row]');
      const heads = headRow ? Array.from(headRow.children).filter(c => c.matches('th, td, [role=columnheader]')) : [];
      // A column a user cannot see (hidden at this width, screen-reader only) is not measured.
      const seen = (c: Element) => {
        if (!visible(c)) return false;
        const r = c.getBoundingClientRect();
        const s = getComputedStyle(c);
        if (!(r.width > 2 && r.height > 2 && s.clip !== 'rect(0px, 0px, 0px, 0px)' && !c.classList.contains('sr-only'))) return false;
        // A parent can hide it too: a head row clipped to 1 px keeps its cells at full size.
        for (let p = c.parentElement; p && p !== t; p = p.parentElement) {
          const ps = getComputedStyle(p);
          const pr = p.getBoundingClientRect();
          if (p.classList.contains('sr-only') || ps.visibility === 'hidden') return false;
          if (/inset\(\s*50%/.test(ps.clipPath) || ps.clip === 'rect(0px, 0px, 0px, 0px)') return false;
          if ((pr.width <= 2 || pr.height <= 2) && ps.overflow !== 'visible') return false;
        }
        return true;
      };
      const bodyRows = isTable
        ? Array.from((t as HTMLTableElement).tBodies).flatMap(b => Array.from(b.rows))
        : Array.from(t.querySelectorAll('[role=row]')).slice(1);
      const dataRows = bodyRows.filter(r => r.children.length >= Math.max(1, heads.length - 1) && !r.querySelector('td[colspan]'));
      const shown = dataRows.filter(visible);
      const card = t.closest('section, .card') ?? t.parentElement;
      const pager = !!card?.querySelector('[aria-label="Rows per page"], [aria-label="Next page"], .tbl-pager, nav[aria-label*="page" i]');
      const columns = heads.map((h, index) => ({ h, index })).filter(({ h }) => seen(h)).map(({ h, index }) => ({
        index,
        heading: cell(h),
        cells: shown.slice(0, 50).map(r => r.children[index]).filter(c => c && seen(c)).map(cell),
      }));
      return {
        selector: selectorOf(t),
        title: titleOf(t),
        rows: dataRows.length,
        rowsShown: shown.length,
        rowHeights: shown.slice(0, 50).map(r => r1(r.getBoundingClientRect().height)),
        pager,
        box: box(t),
        columns,
      };
    });

  // ─── page ───
  const root = document.scrollingElement ?? document.documentElement;
  const scrollsDown = (e: Element) => /(auto|scroll)/.test(getComputedStyle(e).overflowY) && e.scrollHeight - e.clientHeight > 1;
  /** Bottom of the last thing a person can see in it: text, pictures, controls, table rows, and boxes with a fill or a line. */
  const contentBottom = (host: Element): number => {
    let bottom = host.getBoundingClientRect().top;
    for (const e of Array.from(host.querySelectorAll('*'))) {
      if (!visible(e)) continue;
      const r = e.getBoundingClientRect();
      if (r.height <= 2 || r.width <= 2 || r.bottom <= bottom) continue;
      const s = getComputedStyle(e);
      // A table row counts to its box: its own padding under the text is part of the row a person sees, not empty
      // space (Usage History 1280×720 read 15 px "empty" under the last 44 px row).
      const painted = e.matches('img, svg, canvas, button, input, select, textarea, tr, [role=row]')
        || (s.backgroundColor !== 'rgba(0, 0, 0, 0)' && s.backgroundColor !== 'transparent')
        || (parseFloat(s.borderBottomWidth) > 0 && s.borderBottomStyle !== 'none');
      if (painted) { bottom = r.bottom; continue; }
      // The text itself, not its box: one line in a tall box leaves the rest of that box empty.
      for (const n of Array.from(e.childNodes)) {
        if (n.nodeType !== 3 || !(n.textContent ?? '').trim()) continue;
        const span = document.createRange();
        span.selectNodeContents(n);
        bottom = Math.max(bottom, span.getBoundingClientRect().bottom);
      }
    }
    return bottom;
  };
  const scrollers = Array.from(document.querySelectorAll('body *'))
    .filter(e => scrollsDown(e) && visible(e))
    .slice(0, 20)
    .map(e => {
      const r = e.getBoundingClientRect();
      const s = getComputedStyle(e);
      const end = contentBottom(e) + e.scrollTop - r.top - e.clientTop + (parseFloat(s.paddingBottom) || 0);
      const overflow = e.scrollHeight - e.clientHeight;
      let outer: Element | null = e.parentElement;
      while (outer && !scrollsDown(outer)) outer = outer.parentElement;
      return {
        selector: selectorOf(e), overflow, height: e.clientHeight,
        blank: Math.round(Math.min(overflow, Math.max(0, e.scrollHeight - end))),
        ...(outer ? { inside: selectorOf(outer) } : {}),
      };
    });
  const sideways = [root, ...Array.from(document.querySelectorAll('body *'))]
    .filter(e => (e === root || /(auto|scroll)/.test(getComputedStyle(e).overflowX)) && e.scrollWidth - e.clientWidth > 1 && e.clientWidth > 0 && (e === root || visible(e)))
    .slice(0, 20)
    .map(e => ({ selector: e === root ? 'document' : selectorOf(e), overflow: e.scrollWidth - e.clientWidth, page: e === root || e.tagName === 'MAIN' }));
  const mainEl = document.querySelector('main');
  const scrolls = root.scrollHeight - root.clientHeight > 1 || (!!mainEl && mainEl.scrollHeight - mainEl.clientHeight > 1);

  const controls = Array.from(document.querySelectorAll('button, a[href], [role=button], input, select')).filter(visible);
  /** Off the window and not reachable by scrolling: fixed elements never scroll; others only along an axis a scroll box scrolls. */
  const offWindow = (el: Element) => {
    const r = el.getBoundingClientRect();
    const offX = r.right > W + 1 || r.left < -1;
    const offY = r.bottom > H + 1 || r.top < -1;
    if (!offX && !offY) return false;
    let fixed = false;
    for (let e: Element | null = el; e; e = e.parentElement) if (getComputedStyle(e).position === 'fixed') { fixed = true; break; }
    if (fixed) return true;
    let scrollX = false;
    let scrollY = false;
    for (let p = el.parentElement; p; p = p.parentElement) {
      const s = getComputedStyle(p);
      if (/(auto|scroll)/.test(s.overflowX) && p.scrollWidth > p.clientWidth) scrollX = true;
      if (/(auto|scroll)/.test(s.overflowY) && p.scrollHeight > p.clientHeight) scrollY = true;
    }
    const root = document.scrollingElement ?? document.documentElement;
    if (root.scrollWidth > root.clientWidth) scrollX = true;
    if (root.scrollHeight > root.clientHeight) scrollY = true;
    return (offX && !scrollX) || (offY && !scrollY);
  };
  const outside = controls
    .filter(offWindow)
    .slice(0, 30)
    .map(el => ({ selector: selectorOf(el), text: text(el).slice(0, 60), box: box(el) }));
  const unreachable = controls
    .filter(el => {
      const r = el.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) return false;
      const x = Math.min(W - 1, Math.max(0, r.left + r.width / 2));
      const y = Math.min(H - 1, Math.max(0, r.top + r.height / 2));
      if (r.bottom < 0 || r.top > H || r.right < 0 || r.left > W) return false;
      // Scrolled out of view inside a scroll box: reachable by scrolling, not covered.
      for (let p = el.parentElement; p; p = p.parentElement) {
        const s = getComputedStyle(p);
        if (!/(auto|scroll|hidden)/.test(s.overflowX + s.overflowY)) continue;
        const c = p.getBoundingClientRect();
        if (x < c.left || x > c.right || y < c.top || y > c.bottom) return false;
      }
      const hit = document.elementFromPoint(x, y);
      // Covered by something else (an overlay, a sticky bar): a click there would not reach the control.
      return !!hit && hit !== el && !el.contains(hit) && !hit.contains(el);
    })
    .slice(0, 30)
    .map(el => ({ selector: selectorOf(el), text: text(el).slice(0, 60) }));

  // Cards side by side: same parent, tops within 2 px.
  const cards = Array.from(document.querySelectorAll('main .card, main section.card')).filter(visible);
  const byParent = new Map<Element, Element[]>();
  for (const c of cards) {
    const p = c.parentElement;
    if (!p) continue;
    byParent.set(p, [...(byParent.get(p) ?? []), c]);
  }
  const cardRows: PageReport['cardRows'] = [];
  for (const group of byParent.values()) {
    const rows = new Map<number, Element[]>();
    for (const c of group) {
      const top = Math.round(c.getBoundingClientRect().top / 3);
      rows.set(top, [...(rows.get(top) ?? []), c]);
    }
    for (const row of rows.values()) if (row.length > 1) {
      cardRows.push(row.map(c => ({ selector: selectorOf(c), title: titleOf(c.querySelector('*') ?? c), box: box(c) })));
    }
  }

  // Buttons of one toolbar or page header that wrap onto a second row.
  const wrapped: PageReport['wrapped'] = [];
  for (const bar of Array.from(document.querySelectorAll('main .page-header, main [role=toolbar], main .toolbar, main .card-header')).filter(visible)) {
    const buttons = Array.from(bar.querySelectorAll('button, a.btn')).filter(visible);
    if (buttons.length < 2) continue;
    const firstTop = Math.min(...buttons.map(b => b.getBoundingClientRect().top));
    const low = buttons.filter(b => b.getBoundingClientRect().top - firstTop > b.getBoundingClientRect().height / 2);
    if (low.length) wrapped.push({ selector: selectorOf(bar), buttons: low.map(b => text(b).slice(0, 40)) });
  }

  // A line of text right under a title, tab or tile that reads as a subheading.
  const subheadings: PageReport['subheadings'] = [];
  for (const h of Array.from(document.querySelectorAll('main h1, main h2, main h3, main .card-title, main .page-title')).filter(visible)) {
    const next = h.nextElementSibling;
    if (next && visible(next) && /^(P|DIV|SPAN|SMALL)$/.test(next.tagName) && !next.querySelector('button, input, table, svg, img')) {
      const tx = text(next);
      if (tx && tx.length < 160) subheadings.push({ selector: selectorOf(next), under: text(h).slice(0, 60), text: tx.slice(0, 120) });
    }
  }

  return {
    at: new Date().toISOString(),
    route: location.hash || location.pathname,
    window: { width: W, height: H },
    theme: document.documentElement.getAttribute('data-theme') ?? '',
    language: document.documentElement.lang || '',
    scrolls,
    scrollers,
    sideways,
    outside,
    unreachable,
    cardRows,
    subheadings,
    wrapped,
    tables,
  };
}

/** Source text for `executeJavaScript`. */
export const MEASURE_SOURCE = `(${measurePage.toString()})()`;

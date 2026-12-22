import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { INSPECT_PAGES, problemLine, type PageReport, type TableReport, type CellReport } from '../../src/shared/inspect';
import { checkPage, checkShift } from '../../src/main/services/inspect/rules';
import { measurePage } from '../../src/main/services/inspect/measure';
import { Window } from 'happy-dom';

const cell = (text: string, start: number, end: number, extra: Partial<CellReport> = {}): CellReport => ({
  text, box: { x: start - 8, y: 0, width: end - start + 16, height: 40 }, textAlign: 'center', lines: 1,
  cut: false, slide: false, span: { start, centre: (start + end) / 2, end }, mono: false, flag: false, ...extra,
});

const page = (tables: TableReport[], extra: Partial<PageReport> = {}): PageReport => ({
  at: '', route: '#', window: { width: 1280, height: 720 }, theme: 'dark', language: 'en', scrolls: false, scrollers: [], sideways: [],
  outside: [], unreachable: [], cardRows: [], subheadings: [], wrapped: [], tables, ...extra,
});

const ctx = { where: 'nodes', size: '1280x720', theme: 'dark', data: 'normal' };

describe('screen inspection catalogue', () => {
  it('lists every route of the renderer', () => {
    const source = readFileSync('src/renderer/src/store/app.ts', 'utf8');
    const block = source.slice(source.indexOf('export type Route ='), source.indexOf("| { name: 'help' };") + 20);
    const names = [...block.matchAll(/name: '([a-z-]+)'/g)].map(m => m[1]);
    expect(names.length).toBeGreaterThan(15);
    for (const name of names) expect(INSPECT_PAGES.map(p => p.route.name)).toContain(name);
  });
  it('page ids are unique', () => {
    expect(new Set(INSPECT_PAGES.map(p => p.id)).size).toBe(INSPECT_PAGES.length);
  });
});

describe('design notes (report only)', () => {
  it('flags a heading that is not over its cells', () => {
    const t: TableReport = {
      selector: 'table.x', title: 'Nodes', rows: 2, rowsShown: 2, rowHeights: [44, 44], pager: true,
      box: { x: 0, y: 0, width: 600, height: 200 },
      columns: [{ index: 0, heading: cell('Peers', 100, 140), cells: [cell('12', 130, 146), cell('4', 134, 142)] }],
    };
    const found = checkPage(page([t]), ctx);
    const align = found.find(p => p.rule === 'TA-ALIGN');
    expect(align).toBeDefined();
    expect(problemLine(align!).split('\t')).toHaveLength(9);
  });
  it('passes an aligned table and flags wraps, units, cut text and uneven rows', () => {
    const ok: TableReport = {
      selector: 'table.ok', title: 'Ok', rows: 2, rowsShown: 2, rowHeights: [44, 44], pager: false,
      box: { x: 0, y: 0, width: 600, height: 200 },
      columns: [{ index: 0, heading: cell('Peers', 100, 140), cells: [cell('12', 112, 128), cell('4', 116, 124)] }],
    };
    expect(checkPage(page([ok]), ctx)).toEqual([]);
    const bad: TableReport = {
      ...ok, rowHeights: [44, 56],
      columns: [{ index: 0, heading: cell('Earned (tDVPN)', 100, 140, { lines: 2 }), cells: [cell('a very long name', 100, 140, { cut: true }), cell('x', 118, 122)] }],
    };
    const rules = checkPage(page([bad]), ctx).map(p => p.rule);
    expect(rules).toEqual(expect.arrayContaining(['TH-WRAP', 'TH-UNIT', 'ROW-CUT', 'ROW-HEIGHT']));
  });
  it('flags extra scroll: the page, empty space, stray pixels, a scroll in a scroll, sideways', () => {
    const rules = (extra: Partial<PageReport>) => checkPage(page([], extra), ctx).map(p => p.rule);
    expect(rules({})).toEqual([]);
    // Control: a long list that scrolls on its own, for real content, is right.
    expect(rules({ scrollers: [{ selector: '.list', overflow: 400, height: 300, blank: 0 }] })).toEqual([]);
    expect(rules({ scrolls: true, scrollers: [{ selector: 'main', overflow: 90, height: 600, blank: 0 }] })).toEqual(['PAGE-SCROLL']);
    expect(rules({ scrollers: [{ selector: '.list', overflow: 60, height: 300, blank: 40 }] })).toEqual(['SCROLL-BLANK']);
    expect(rules({ scrollers: [{ selector: '.list', overflow: 9, height: 300, blank: 0 }] })).toEqual(['SCROLL-STRAY']);
    expect(rules({ scrollers: [{ selector: '.list', overflow: 60, height: 300, blank: 0, inside: 'main' }] })).toEqual(['SCROLL-NESTED']);
    // A long list keeps its own scroll; a page that nearly fits must fit.
    expect(rules({ scrollers: [{ selector: '.list', overflow: 800, height: 300, blank: 12, inside: 'main' }] })).toEqual([]);
    expect(rules({ scrollers: [{ selector: 'main.flex-1', overflow: 36, height: 600, blank: 0 }] })).toEqual(['SCROLL-STRAY']);
    expect(rules({ sideways: [{ selector: 'document', overflow: 12, page: true }, { selector: '.strip', overflow: 50, page: false }] })).toEqual(['SCROLL-SIDEWAYS']);
  });
  it('counts a last table row to its box, not its text (no "empty" space from the row padding)', () => {
    // Usage History 1280×720: 6 rows of 44 px in a 138 px scroll box, text ends 15 px above each row's bottom.
    const win = new Window({ width: 1280, height: 720 });
    const doc = win.document;
    // No fill and no line on the rows (happy-dom reports an unset colour as '', which would read as painted).
    const bare = 'style="background-color: transparent"';
    const rows = Array.from({ length: 6 }, (_, i) => `<tr ${bare} data-rect="${100 + i * 44},44"><td ${bare} data-rect="${100 + i * 44},44" data-text="${100 + i * 44 + 29}">row ${i}</td></tr>`).join('');
    doc.body.innerHTML = `<div class="list" style="overflow-y: auto" data-rect="100,138"><table><tbody>${rows}</tbody></table></div>`;
    const host = doc.querySelector('.list')!;
    Object.defineProperty(host, 'scrollHeight', { value: 264 });
    Object.defineProperty(host, 'clientHeight', { value: 138 });
    // An element without data-rect has no box (not shown), as an unmeasured element would.
    const rect = (top: number, height: number) => {
      const width = height ? 600 : 0;
      return { top, bottom: top + height, left: 0, right: width, width, height, x: 0, y: top, toJSON: () => ({}) };
    };
    win.Element.prototype.getBoundingClientRect = function (this: Element) {
      const [top, height] = (this.getAttribute('data-rect') ?? '0,0').split(',').map(Number);
      return rect(top, height) as unknown as DOMRect;
    };
    win.Range.prototype.getBoundingClientRect = function (this: Range) {
      const bottom = Number(this.startContainer.parentElement?.getAttribute('data-text') ?? 0);
      return rect(bottom - 16, 16) as unknown as DOMRect;
    };
    win.Range.prototype.getClientRects = function () { return [] as unknown as DOMRectList; };
    const g = globalThis as Record<string, unknown>;
    const names = ['window', 'document', 'getComputedStyle', 'NodeFilter', 'location'] as const;
    const saved = names.map(n => g[n]);
    Object.assign(g, { window: win, document: doc, getComputedStyle: win.getComputedStyle.bind(win), NodeFilter: win.NodeFilter, location: win.location });
    try {
      const list = measurePage().scrollers.find(s => s.selector.startsWith('div.list'));
      expect(list).toMatchObject({ overflow: 126, height: 138, blank: 0 });
      // Control: the same rows without their row box (text only) leave 15 px under the last text.
      for (const tr of Array.from(doc.querySelectorAll('tr'))) tr.removeAttribute('data-rect');
      expect(measurePage().scrollers.find(s => s.selector.startsWith('div.list'))?.blank).toBe(15);
    } finally {
      names.forEach((n, i) => { g[n] = saved[i]; });
      void win.happyDOM.close();
    }
  });
  it('reports a moved card after a switch', () => {
    const before = [{ selector: 'section.card#1', box: { x: 0, y: 100, width: 300, height: 200 } }];
    const after = [{ selector: 'section.card#1', box: { x: 0, y: 108, width: 300, height: 200 } }];
    expect(checkShift(before, after, ctx, 'button.tab')).toHaveLength(1);
    expect(checkShift(before, before, ctx, 'button.tab')).toHaveLength(0);
  });
});

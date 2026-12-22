// ─── Design Standard checks over a ui.inspect report: REPORT ONLY ───
// Owner, 2026-12-16 (via the Design Standard session): these lines never fail a run and never gate a release;
// design fixes are that session's job. Rule ids, wording and thresholds are theirs.
import { TEXT_COLUMNS, type AlignMode, type CellReport, type PageReport, type Problem, type TableReport } from '../../../shared/inspect';

export interface RuleContext {
  where: string;
  size: string;
  theme: string;
  data: string;
  align?: AlignMode;
}

const FIGURE = /^[<>≈~+\-−]?\s*[\d.,]+(\s*[KMBT])?(\s*%|\s*[A-Za-z]{2,6})?$/;
const WHOLE = /^\d{1,3}(,\d{3})*$|^\d+$/;
const KMB_EXEMPT = /port|slot|year|page|id|height|block|nonce/i;

function columnWants(heading: string, mode: AlignMode, numeric: boolean): 'start' | 'centre' | 'end' {
  const h = heading.toLowerCase();
  const isText = TEXT_COLUMNS.some(name => h === name || h.startsWith(name + ' ') || h.endsWith(' ' + name));
  if (isText) return 'start';
  if (mode === 'numbers-end' && numeric) return 'end';
  return 'centre';
}

const at = (s: CellReport['span'], k: 'start' | 'centre' | 'end') => (s ? s[k] : null);

/** The edge most cells use: computed text-align, start/left = start, center = centre, end/right = end. */
function alignedEdge(cells: CellReport[]): 'start' | 'centre' | 'end' | null {
  const count = { start: 0, centre: 0, end: 0 };
  for (const c of cells) {
    const a = c.textAlign;
    if (a === 'center' || a === '-webkit-center') count.centre++;
    else if (a === 'right' || a === 'end' || a === '-webkit-right') count.end++;
    else if (a === 'left' || a === 'start' || a === '-webkit-left' || a === 'justify') count.start++;
  }
  const best = (Object.entries(count) as Array<['start' | 'centre' | 'end', number]>).sort((x, y) => y[1] - x[1])[0];
  return best[1] > 0 ? best[0] : null;
}

/** More empty scroll than this is a defect; up to here it is the padding of a last table cell. */
const SCROLL_BLANK_PX = 14;
/** Less than one line of text left to scroll: the area should simply fit. */
const SCROLL_STRAY_PX = 16;
/** The page itself: less than one table row or text block past the window, so it should fit as well. */
const PAGE_STRAY_PX = 40;
/** A list inside a page that scrolls may have its own scroll only when it is long. */
const NESTED_SHORT_PX = 64;

export function checkPage(report: PageReport, ctx: RuleContext): Problem[] {
  const out: Problem[] = [];
  const add = (rule: string, severity: Problem['severity'], selector: string, message: string, measured: string, expected: string) =>
    out.push({ rule, severity, where: ctx.where, size: ctx.size, theme: ctx.theme, data: ctx.data, selector, message, measured, expected });

  if (report.scrolls) add('PAGE-SCROLL', 'error', 'main', 'The page scrolls', report.scrollers.map(s => `${s.selector}+${s.overflow}px`).join(' ') || 'document', 'no page scroll');
  // Extra scroll (owner, 2026-12-19): the screen fits the window, and a list or panel scrolls only for real content.
  for (const s of report.scrollers) {
    if (s.blank > SCROLL_BLANK_PX) add('SCROLL-BLANK', 'error', s.selector, 'Scrolling down shows only empty space', `${s.blank}px empty of ${s.overflow}px`, `<=${SCROLL_BLANK_PX}px`);
    else if (s.overflow <= (/^main\b/.test(s.selector) ? PAGE_STRAY_PX : SCROLL_STRAY_PX)) add('SCROLL-STRAY', 'error', s.selector, 'Scrolls although its content almost fits', `${s.overflow}px in ${s.height}px`, 'no scroll');
    if (s.inside && s.overflow <= NESTED_SHORT_PX) add('SCROLL-NESTED', 'error', s.selector, 'A short scroll inside a page that scrolls', `${s.overflow}px inside ${s.inside}`, 'one scroll');
  }
  for (const s of report.sideways) if (s.page) add('SCROLL-SIDEWAYS', 'error', s.selector, 'The page scrolls sideways', `${s.overflow}px`, 'none');
  for (const o of report.outside) add('PAGE-REACH', 'error', o.selector, `"${o.text}" is outside the window`, `box ${o.box.x},${o.box.y} ${o.box.width}x${o.box.height}`, `inside ${report.window.width}x${report.window.height}`);
  for (const u of report.unreachable) add('PAGE-REACH', 'error', u.selector, `"${u.text}" is covered by another element`, 'covered', 'clickable');
  for (const row of report.cardRows) {
    const bottoms = row.map(c => c.box.y + c.box.height);
    const diff = Math.max(...bottoms) - Math.min(...bottoms);
    if (diff > 2) add('CARD-BOTTOM', diff > 6 ? 'error' : 'warn', row.map(c => c.selector).join(' | '), 'Side-by-side cards end at different heights', `${diff.toFixed(1)}px`, '<=2px');
  }
  for (const w of report.wrapped ?? []) add('BAR-WRAP', 'error', w.selector, `Buttons drop to a second row: ${w.buttons.join(', ')}`, `${w.buttons.length} wrapped`, 'one row');
  for (const s of report.subheadings) add('SUBHEAD', 'error', s.selector, `Text under "${s.under}" reads as a subheading: "${s.text}"`, 'present', 'none');
  for (const t of report.tables) checkTable(t, ctx, add);
  return out;
}

function checkTable(t: TableReport, ctx: RuleContext, add: (rule: string, sev: Problem['severity'], sel: string, msg: string, measured: string, expected: string) => void): void {
  const mode = ctx.align ?? 'start-centre';
  const name = t.title || t.selector;
  if (t.rows === 0) {
    if (!t.columns.length) add('TBL-EMPTY', 'error', t.selector, `Empty table "${name}" has no headings`, 'no headings', 'headings kept');
    if (t.box.height < 80) add('TBL-EMPTY', 'error', t.selector, `Empty table "${name}" collapsed`, `${t.box.height}px`, 'height kept');
  }
  if (!t.pager && (t.rows > t.rowsShown || t.rows > 10)) add('TBL-PAGE', 'error', t.selector, `"${name}" has ${t.rows} rows and no pager`, `${t.rows} rows`, 'pager');
  const first = t.rowHeights[0];
  const off = t.rowHeights.findIndex(h => Math.abs(h - first) > 1);
  if (off > 0) add('ROW-HEIGHT', 'error', `${t.selector} tbody tr:nth-child(${off + 1})`, `Rows of "${name}" are not one height`, `${t.rowHeights[off]}px`, `${first}px`);

  for (const col of t.columns) {
    const h = col.heading;
    const sel = `${t.selector} th:nth-child(${col.index + 1})`;
    if (h.lines > 1) add('TH-WRAP', 'error', sel, `Heading "${h.text}" wraps`, `${h.lines} lines`, '1 line');
    if (/\([^)]*\)/.test(h.text)) add('TH-UNIT', 'error', sel, `Unit in brackets in heading "${h.text}"`, h.text, 'unit beside the number');
    if (h.cut && !h.slide) add('ROW-CUT', 'error', sel, `Heading "${h.text}" is cut`, 'cut', 'whole or hover slide');

    const numeric = col.cells.length > 0 && col.cells.every(c => !c.text || FIGURE.test(c.text) || c.text === '—');
    // Which edge to compare comes from how the cells are actually aligned; the column name is only a fallback.
    const want = alignedEdge(col.cells) ?? columnWants(h.text, mode, numeric);
    let worst = 0;
    let worstAt = -1;
    col.cells.forEach((c, i) => {
      const a = at(h.span, want);
      const b = at(c.span, want);
      if (a == null || b == null) return;
      const d = Math.abs(a - b);
      if (d > worst) { worst = d; worstAt = i; }
    });
    if (worst > 2) add('TA-ALIGN', 'error', sel, `"${h.text}" heading not over its cells (${want})`, `heading ${at(h.span, want)}px cell ${at(col.cells[worstAt].span, want)}px (row ${worstAt + 1})`, '<=2px');

    const flags = col.cells.filter(c => c.flag);
    if (flags.length && flags.length < col.cells.length) add('TA-FLAG', 'error', sel, `Flag missing on ${col.cells.length - flags.length} rows of "${h.text}"`, `${flags.length}/${col.cells.length}`, 'every row');

    col.cells.forEach((c, i) => {
      const csel = `${t.selector} tbody tr:nth-child(${i + 1}) td:nth-child(${col.index + 1})`;
      if (c.cut && !c.slide) add('ROW-CUT', 'error', csel, `Cut text without hover slide: "${c.text.slice(0, 40)}"`, 'cut', 'hover slide');
      if (c.mono && FIGURE.test(c.text)) add('NUM-MONO', 'error', csel, `Amount in a code font: "${c.text}"`, 'mono', 'UI font');
      if (!numeric || !c.text || c.text === '—' || /^<\s*0\.01/.test(c.text)) return;
      const num = c.text.replace(/[^\d.,]/g, '');
      const whole = WHOLE.test(num);
      const dec = num.includes('.') ? num.split('.')[1].length : 0;
      if (!whole && dec !== 2 && !/price|per/i.test(h.text)) add('NUM-DEC', 'error', csel, `Figure "${c.text}" in "${h.text}" has ${dec} decimals`, `${dec}`, '2');
      const value = Number(num.replace(/,/g, ''));
      if (!/[KMBT]\b/.test(c.text) && value >= 1000 && !KMB_EXEMPT.test(h.text)) add('NUM-KMB', 'error', csel, `"${c.text}" written in full`, c.text, 'K/M/B/T');
    });
  }
}

/** ui.switch: anything that moved or changed size by more than 1 px. */
export function checkShift(before: Array<{ selector: string; box: { x: number; y: number; width: number; height: number } }>,
  after: typeof before, ctx: RuleContext, control: string): Problem[] {
  const now = new Map(after.map(a => [a.selector, a.box]));
  const out: Problem[] = [];
  for (const b of before) {
    const a = now.get(b.selector);
    if (!a) continue;
    const moved = Math.max(Math.abs(a.x - b.box.x), Math.abs(a.y - b.box.y), Math.abs(a.width - b.box.width), Math.abs(a.height - b.box.height));
    if (moved > 1) out.push({ rule: 'SHIFT', severity: 'error', where: ctx.where, size: ctx.size, theme: ctx.theme, data: ctx.data, selector: b.selector,
      message: `Moved after switching ${control}`, measured: `${b.box.x},${b.box.y} ${b.box.width}x${b.box.height} -> ${a.x},${a.y} ${a.width}x${a.height}`, expected: '<=1px' });
  }
  return out;
}

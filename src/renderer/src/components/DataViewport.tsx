import { useLayoutEffect, useRef, type HTMLAttributes, type MutableRefObject } from 'react';

/** A table this little taller than its viewport gives up row padding instead of scrolling. */
const NEAR_FIT_PX = 24;

/** Keep the native column widths and header height when the table has one status row. */
export function DataViewport({ empty, fullPage, viewportRef, className, ...props }: HTMLAttributes<HTMLDivElement> & {
  empty: boolean;
  fullPage?: boolean;
  viewportRef?: MutableRefObject<HTMLDivElement | null>;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    const viewport = ref.current;
    const table = viewport?.firstElementChild;
    if (!viewport || viewport.childElementCount !== 1 || !(table instanceof HTMLTableElement) || !table.tHead) return;
    const heading = table.tHead;
    // Rows and cells whose height or padding was cut so a near-fitting table fits; restored before every measurement.
    const tightened: Array<[HTMLElement, string]> = [];
    const loosen = () => {
      for (const [element, property] of tightened.splice(0)) element.style.removeProperty(property);
    };
    // A table that misses its viewport by a few pixels scrolled for nothing (Usage History, Wallet history).
    // Take the difference evenly from the rows (their fixed height, `.tbl` --tbl-row) and the cells' padding; keep it
    // only when the table then fits whole, so text is never squeezed.
    const tighten = (rows: HTMLTableRowElement[], over: number, available: number): void => {
      const cut = over / rows.length;
      const plan: Array<[HTMLElement, string, string]> = [];
      for (const row of rows) {
        plan.push([row, 'height', `${row.getBoundingClientRect().height - cut}px`]);
        for (const cell of Array.from(row.cells)) {
          const style = getComputedStyle(cell);
          const top = parseFloat(style.paddingTop || '0');
          const bottom = parseFloat(style.paddingBottom || '0');
          if (top + bottom < cut) return;
          plan.push([cell, 'padding-block', `${Math.max(0, top - cut / 2)}px ${Math.max(0, bottom - cut / 2)}px`]);
        }
      }
      for (const [element, property, value] of plan) {
        element.style.setProperty(property, value);
        tightened.push([element, property]);
      }
      if (table.getBoundingClientRect().height > available + 0.5) loosen();
    };
    const measure = () => {
      loosen();
      if (empty) {
        const height = Math.max(0, Math.floor(viewport.clientHeight - heading.getBoundingClientRect().height - 1));
        viewport.style.setProperty('--empty-table-row-height', height + 'px');
        return;
      }

      // Measure the table at its natural height so resizing can return it to its regular row density.
      // Assign the extra height to data rows only. A stretched table can give some of it to the headers.
      viewport.removeAttribute('data-fill-rows');
      if (viewport.clientHeight <= 0) return;
      const rows = Array.from(table.querySelectorAll<HTMLTableRowElement>(':scope > tbody > tr:not(.tbl-group)'))
        .filter(row => row.getClientRects().length > 0);
      if (!rows.length) return;
      const style = getComputedStyle(viewport);
      const available = viewport.clientHeight - parseFloat(style.paddingTop || '0') - parseFloat(style.paddingBottom || '0');
      const extra = available - table.getBoundingClientRect().height;
      if (extra < -0.5 && extra >= -NEAR_FIT_PX) {
        tighten(rows, Math.ceil(-extra), available);
        return;
      }
      if (!fullPage || extra <= 1) return;

      const added = (extra - 0.5) / rows.length;
      const heights = rows.map(row => row.getBoundingClientRect().height + added);
      rows.forEach((row, index) => row.style.setProperty('--full-table-row-height', heights[index] + 'px'));
      viewport.setAttribute('data-fill-rows', '');
    };
    measure();
    let frame = 0;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(measure);
    });
    observer.observe(viewport);
    observer.observe(heading);
    if (!empty) observer.observe(table);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
      loosen();
      viewport.style.removeProperty('--empty-table-row-height');
      viewport.removeAttribute('data-fill-rows');
    };
  }, [empty, fullPage]);

  return <div {...props} className={`data-viewport${className ? ` ${className}` : ''}`} data-empty={empty || undefined} data-full-page={fullPage && !empty || undefined} ref={(viewport) => {
    ref.current = viewport;
    if (viewportRef) viewportRef.current = viewport;
  }} />;
}

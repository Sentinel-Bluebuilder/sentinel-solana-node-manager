import { useLayoutEffect, useRef, type HTMLAttributes, type MutableRefObject } from 'react';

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
    if ((!empty && !fullPage) || !viewport || viewport.childElementCount !== 1 || !(table instanceof HTMLTableElement) || !table.tHead) return;
    const heading = table.tHead;
    const measure = () => {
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
      if (extra <= 1) return;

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
    if (fullPage && !empty) observer.observe(table);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
      viewport.style.removeProperty('--empty-table-row-height');
      viewport.removeAttribute('data-fill-rows');
    };
  }, [empty, fullPage]);

  return <div {...props} className={`data-viewport${className ? ` ${className}` : ''}`} data-empty={empty || undefined} data-full-page={fullPage && !empty || undefined} ref={(viewport) => {
    ref.current = viewport;
    if (viewportRef) viewportRef.current = viewport;
  }} />;
}

import { useLayoutEffect, useRef, useState } from 'react';
import { MIcon } from './MIcon';
import { numberFormat, t } from '../i18n';

// ─── Table pagination (the My Nodes footer, shared) ───
// "Showing X to Y of Z", rows per page (remembered per table), previous / next.

export const PAGE_SIZES = [10, 25, 50, 100] as const;
const count = numberFormat({ maximumFractionDigits: 0 });

type PageSizes = readonly [number, ...number[]];

export function savedPageSize(storageKey: string, sizes: PageSizes): number {
  try {
    const v = Number(window.localStorage.getItem(storageKey));
    return sizes.includes(v) ? v : sizes[0];
  } catch (err) {
    console.warn(`${storageKey}: saved page size unavailable`, err);
    return sizes[0];
  }
}

export interface Pager {
  page: number;
  pageSize: number;
  pageSizes?: PageSizes;
  pageCount: number;
  fullPage: boolean;
  rowStart: number;
  rowEnd: number;
  total: number;
  setPage: (page: number) => void;
  changePageSize?: (size: number) => void;
}

/** Page state for `total` rows. The page is clamped, so a shrinking list never shows an empty page. */
export function usePager(total: number, preference: string | { pageSize: number } | { storageKey: string; pageSizes: PageSizes }, initialPage = 0): Pager {
  const settings = typeof preference === 'string' ? { storageKey: preference, pageSizes: PAGE_SIZES } : preference;
  const [savedSize, setPageSize] = useState<number>(() => 'storageKey' in settings ? savedPageSize(settings.storageKey, settings.pageSizes) : settings.pageSize);
  const pageSize = 'pageSize' in settings ? settings.pageSize : savedSize;
  const [page, setPage] = useState(initialPage);
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Number.isFinite(page) ? Math.max(0, Math.min(Math.trunc(page), pageCount - 1)) : 0;
  if (page !== safePage) setPage(safePage);
  const rowStart = safePage * pageSize;
  const rowEnd = Math.min(total, rowStart + pageSize);
  const changePageSize = 'storageKey' in settings ? (size: number) => {
    if (!settings.pageSizes.includes(size)) return;
    setPageSize(size);
    setPage(0);
    try {
      window.localStorage.setItem(settings.storageKey, String(size));
    } catch (err) {
      console.warn(`${settings.storageKey}: could not save page size`, err);
    }
  } : undefined;
  return { page: safePage, pageSize, fullPage: rowEnd - rowStart === pageSize, pageSizes: 'pageSizes' in settings ? settings.pageSizes : undefined, pageCount, rowStart, rowEnd, total, setPage, changePageSize };
}

export function useInventoryScroll(pager: Pager, initial?: { scroll: number; pageScroll?: number }) {
  const scroll = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const viewport = scroll.current;
    if (!initial || !viewport) return;
    const main = viewport.closest('main');
    const innerScroll = viewport.scrollHeight > viewport.clientHeight;
    viewport.scrollTop = initial.scroll;
    if (main) main.scrollTop = innerScroll ? initial.pageScroll ?? 0 : initial.pageScroll || initial.scroll;
  }, []);
  const hasRows = pager.total > 0;
  useLayoutEffect(() => {
    const viewport = scroll.current;
    const heading = viewport?.querySelector('thead');
    if (!viewport || !heading) return;
    // A wrapped heading leaves less room for the ten visible rows.
    const measure = () => viewport.style.setProperty('--er-heading-height', `${heading.getBoundingClientRect().height}px`);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(heading);
    return () => observer.disconnect();
  }, [hasRows, pager.page, pager.pageSize]);
  return scroll;
}

export function TablePagerPlaceholder({ storageKey, status }: {
  storageKey: string;
  status: 'loading' | 'unavailable';
}) {
  const pager = usePager(0, storageKey);
  return <TablePager pager={pager} status={status} />;
}

export function TablePager({ pager, compact = false, totalKnown = true, status }: {
  pager: Pager;
  compact?: boolean;
  totalKnown?: boolean;
  status?: 'loading' | 'unavailable';
}) {
  const { page, pageSize, pageSizes = PAGE_SIZES, pageCount, rowStart, rowEnd, total, setPage, changePageSize } = pager;
  const range = { rowStart: count.format(rowStart + 1), rowEnd: count.format(rowEnd), total: totalKnown ? count.format(total) : '—' };
  const pages = totalKnown ? count.format(pageCount) : '—';
  const canNavigate = !status && total > 0;
  const canJump = totalKnown && pageCount > 5;
  const pageInput = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    if (pageInput.current) pageInput.current.value = String(page + 1);
  }, [page, pageSize, canJump]);
  const caption = status === 'loading' ? t('Loading')
    : status === 'unavailable' ? t('Not available')
      : total === 0 ? t('No results')
        : compact ? t('{rowStart}–{rowEnd} of {total}', range) : t('Showing {rowStart} to {rowEnd} of {total}', range);
  return (
    <div
      className="table-pager flex flex-wrap items-center justify-between gap-x-4 gap-y-2"
      style={{ padding: 'var(--table-pager-padding, 10px 16px)', borderTop: '1px solid var(--border)' }}
    >
      <span className="text-[12px]" aria-live="polite" style={{ color: 'var(--text-dim)', fontVariantNumeric: 'tabular-nums' }}>{caption}</span>
      <div className={compact ? 'ms-auto flex flex-wrap items-center gap-2' : 'ms-auto flex flex-wrap items-center gap-x-4 gap-y-2'}>
        {changePageSize && (compact ? (
          <label className="flex items-center gap-1 text-xs">
            {t('Rows')}
            <select aria-label={t('Rows per page')} className="docker-page-size" value={pageSize}
              onChange={(event) => changePageSize(Number(event.target.value))}>
              {pageSizes.map((size) => <option key={size} value={size}>{size}</option>)}
            </select>
          </label>
        ) : <div className="flex items-center gap-2">
          <span className="text-xs" style={{ color: 'var(--text-dim)' }}>{t('Rows per page')}</span>
          <div className="nd-hosting" role="group" aria-label={t('Rows per page')}>
            {pageSizes.map((size) => (
              <button type="button" key={size} aria-pressed={size === pageSize} onClick={() => changePageSize(size)}>
                {size}
              </button>
            ))}
          </div>
        </div>)}
        <div className="flex shrink-0 items-center gap-2">
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => setPage(page - 1)}
            disabled={!canNavigate || page === 0}
            aria-label={t('Previous page')}
            title={t('Previous page')}
          >
            <MIcon name="chevron_left" size={14} />
          </button>
          {canJump ? (
            <div className="flex shrink-0 items-center gap-1.5 whitespace-nowrap text-xs">
              <label className="flex items-center gap-1.5">
                {t('Page')}
                <input ref={pageInput} className="pager-jump" aria-label={t('Go to page')} title={t('Enter a page number and press Enter')}
                  type="number" inputMode="numeric" required min={1} max={pageCount} defaultValue={page + 1} readOnly={!canNavigate}
                  onKeyDown={(event) => {
                    if (event.key !== 'Enter') return;
                    event.preventDefault();
                    if (!canNavigate) return;
                    const input = event.currentTarget;
                    const value = input.valueAsNumber;
                    if (Number.isInteger(value) && value >= 1 && value <= pageCount) {
                      setPage(value - 1);
                      input.value = String(value);
                    } else {
                      input.reportValidity();
                    }
                  }}
                  onBlur={(event) => { event.currentTarget.value = String(page + 1); }}
                  style={{ inlineSize: `max(2rem, ${String(pageCount).length + 2}ch)` }} />
              </label>
              <span className="pager-total">{t('of {pageCount}', { pageCount: pages })}</span>
            </div>
          ) : <span
            className="text-[12px]"
            style={{ color: 'var(--text)', fontVariantNumeric: 'tabular-nums', minWidth: 76, textAlign: 'center' }}
          >
            {canNavigate ? t('Page {page} of {pageCount}', { page: count.format(page + 1), pageCount: pages }) : '—'}
          </span>}
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => setPage(page + 1)}
            disabled={!canNavigate || page >= pageCount - 1}
            aria-label={t('Next page')}
            title={t('Next page')}
          >
            <MIcon name="chevron_right" size={14} />
          </button>
        </div>
      </div>
    </div>
  );
}

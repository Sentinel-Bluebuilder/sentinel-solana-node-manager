import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ReportHistory } from '../../src/renderer/src/components/ReportHistory';
import { historyColumns, type HistoryQuery, type HistoryTable } from '../../src/shared/report-history';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it.each(['usage', 'earnings'] as const)('%s history keeps its columns for signed-out and filtered results', async (report) => {
  const columns = historyColumns(report, 'day');
  const row = columns.map((_, index) => index === 0 ? '2026-12-01' : 0);
  const history = vi.fn<() => Promise<HistoryTable>>().mockResolvedValueOnce({ columns: [], rows: [] })
    .mockResolvedValue({ columns, rows: [row] });
  vi.stubGlobal('api', { history });
  const props = { report, range: '7d', onChange: vi.fn() } as const;
  const view = { interval: 'day' } as const;
  const panel = render(<ReportHistory {...props} view={view} refresh={0} />);
  const emptyMessage = 'No records for these dates and filters.';
  await screen.findByText(emptyMessage);
  const headers = () => within(screen.getByRole('table')).getAllByRole('columnheader').map(th => th.textContent);
  const initial = headers();
  expect(initial).toContain(report === 'usage' ? 'Data served' : 'Opening balance');
  panel.rerender(<ReportHistory {...props} view={view} refresh={1} />);
  await screen.findByText('2026-12-01');
  expect(headers()).toEqual(initial);
  panel.rerender(<ReportHistory {...props} view={{ ...view, search: 'no-date-matches' }} refresh={1} />);
  await screen.findByText(emptyMessage);
  expect(headers()).toEqual(initial);
});

it('keeps the schema and offers retry when the first history read fails', async () => {
  vi.stubGlobal('api', { history: vi.fn<(query: HistoryQuery) => Promise<HistoryTable>>().mockRejectedValue(new Error('unavailable')) });
  render(<ReportHistory report="earnings" range="7d" refresh={0} view={{}} onChange={vi.fn()} />);
  await screen.findByRole('button', { name: 'Retry' });
  expect(screen.getByRole('columnheader', { name: 'Opening balance' })).toBeTruthy();
  expect(screen.queryByText('No records for these dates and filters.')).toBeNull();
});

// quick.yml speed, Usage -> History at 1,100 nodes (2,242 ms): the table was read on opening and again when the
// page's own ledger read finished, though that read changes nothing. While the page waits for its first answer
// for this view (refresh null), the table reads nothing; it reads once when the answer is there.
it('reads the history once, after the page answer it waits for', async () => {
  const columns = historyColumns('usage', 'day');
  const history = vi.fn<() => Promise<HistoryTable>>().mockResolvedValue({ columns, rows: [columns.map((_, i) => i === 0 ? '2026-12-02' : 0)] });
  vi.stubGlobal('api', { history });
  const props = { report: 'usage', range: '7d', onChange: vi.fn(), view: { interval: 'day' } } as const;
  const panel = render(<ReportHistory {...props} refresh={null} />);
  await new Promise(r => setTimeout(r, 20));
  expect(history).not.toHaveBeenCalled();
  panel.rerender(<ReportHistory {...props} refresh={1} />);
  await screen.findByText('2026-12-02');
  expect(history).toHaveBeenCalledTimes(1);
  panel.rerender(<ReportHistory {...props} refresh={2} />);
  await vi.waitFor(() => expect(history).toHaveBeenCalledTimes(2));
});

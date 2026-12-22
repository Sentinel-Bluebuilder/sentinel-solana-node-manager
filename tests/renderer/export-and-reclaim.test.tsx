import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useApp } from '../../src/renderer/src/store/app';
import { ReportExport } from '../../src/renderer/src/components/ReportExport';
import { TestEscrowCard } from '../../src/renderer/src/components/TestEscrowCard';

// Coverage-map gaps closed (12-22): exportReportTable and nodes.reclaimTestEscrow had no test at all.
// Each answer the main process can give ends in the toast the user sees, and the button works again after.

const pushToast = vi.fn();
const WALLET = 'Wa11etAddre55Wa11etAddre55Wa11etAddre55Wa1';

beforeEach(() => {
  pushToast.mockReset();
  useApp.setState({ pushToast, wallet: { address: WALLET } as never, walletEpoch: 1 });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const table = () => ({ columns: ['day', 'GB'], rows: [['2026-12-22', '1.5']] }) as never;

it.each([
  ['saved', { ok: true, path: '/tmp/report.csv' }, { tone: 'success', body: '/tmp/report.csv' }],
  ['refused', { ok: false, cancelled: false, error: 'disk full' }, { tone: 'error', body: 'disk full' }],
])('Export CSV %s: one toast with the path or the reason', async (_case, answer, toast) => {
  const exportReportTable = vi.fn().mockResolvedValue(answer);
  vi.stubGlobal('api', { exportReportTable });
  render(<ReportExport name="usage per/node" table={table} disabled={false} />);
  const button = screen.getByRole('button', { name: /Export CSV/ });
  fireEvent.click(button);
  await vi.waitFor(() => expect(pushToast).toHaveBeenCalledTimes(1));
  expect(pushToast).toHaveBeenCalledWith(expect.objectContaining(toast));
  // The file name is made safe, and the export is for the connected wallet.
  expect(exportReportTable).toHaveBeenCalledWith('usage_per_node', expect.anything(), WALLET);
  await vi.waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
});

it('Export CSV cancelled in the save dialog: no toast', async () => {
  vi.stubGlobal('api', { exportReportTable: vi.fn().mockResolvedValue({ ok: false, cancelled: true }) });
  render(<ReportExport name="x" table={table} disabled={false} />);
  fireEvent.click(screen.getByRole('button', { name: /Export CSV/ }));
  await new Promise((r) => setTimeout(r, 20));
  expect(pushToast).not.toHaveBeenCalled();
});

it('Export CSV: an answer for another wallet (switched meanwhile) shows nothing', async () => {
  let answer: (v: unknown) => void = () => undefined;
  vi.stubGlobal('api', { exportReportTable: vi.fn(() => new Promise((r) => { answer = r; })) });
  render(<ReportExport name="x" table={table} disabled={false} />);
  fireEvent.click(screen.getByRole('button', { name: /Export CSV/ }));
  useApp.setState({ walletEpoch: 2 });
  answer({ ok: true, path: '/tmp/x.csv' });
  await new Promise((r) => setTimeout(r, 20));
  expect(pushToast).not.toHaveBeenCalled();
});

const escrow = { channels: 2, refundPending: false, open: true, lastError: null, nextMaturesAt: null };

it.each([
  ['nothing ready', null, { tone: 'info', title: 'Nothing to do yet' }],
  ['partly failed', { startedClose: ['a'], closed: [], withdrawnBase: 0, errors: ['channel b: RPC busy'] }, { tone: 'error', title: 'Reclaim partly failed', body: 'channel b: RPC busy' }],
  ['done', { startedClose: ['a'], closed: ['b'], withdrawnBase: 2_000_000, errors: [] }, { tone: 'success', title: 'Test escrow' }],
])('Reclaim test escrow, %s: the matching toast, then the status is read again', async (_case, answer, toast) => {
  const testEscrow = vi.fn().mockResolvedValue(escrow);
  const reclaimTestEscrow = vi.fn().mockResolvedValue(answer);
  vi.stubGlobal('api', { nodes: { testEscrow, reclaimTestEscrow } });
  render(<TestEscrowCard />);
  const button = await screen.findByRole('button', { name: 'Reclaim test escrow' });
  const reads = testEscrow.mock.calls.length;
  fireEvent.click(button);
  await vi.waitFor(() => expect(pushToast).toHaveBeenCalledWith(expect.objectContaining(toast)));
  expect(reclaimTestEscrow).toHaveBeenCalledTimes(1);
  await vi.waitFor(() => expect(testEscrow.mock.calls.length).toBeGreaterThan(reads));
});

it('Reclaim test escrow that throws says "Reclaim failed" with the reason', async () => {
  vi.stubGlobal('api', { nodes: { testEscrow: vi.fn().mockResolvedValue(escrow), reclaimTestEscrow: vi.fn().mockRejectedValue(new Error('ipc closed')) } });
  render(<TestEscrowCard />);
  fireEvent.click(await screen.findByRole('button', { name: 'Reclaim test escrow' }));
  await vi.waitFor(() => expect(pushToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Reclaim failed', body: 'ipc closed', tone: 'error' })));
});

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeploySshBatch } from '../../src/renderer/src/screens/DeploySshBatch';
import { useApp } from '../../src/renderer/src/store/app';
import { applyBatchProgress, followBatchJob, isBatchJob, newRow, useBatch } from '../../src/renderer/src/store/batch';

// ─── Batch deploy at 1,000 rows: paged table, per-server ports, RPC warning, row cap ───
// (The parallel pool itself, deploys and SSH tests, is covered in tests/unit/batch-pool.test.ts.)

const pushToast = vi.fn();

beforeEach(() => {
  window.localStorage.clear();
  pushToast.mockReset();
  useBatch.getState().reset();
  vi.stubGlobal('api', {
    deploy: { onProgress: () => () => {}, capabilities: async () => ({ multiProtocol: false }), start: vi.fn() },
    ssh: { test: async () => ({ ok: true, latencyMs: 5, osInfo: 'Linux', message: 'ok' }) },
  });
  useApp.setState({
    pushToast,
    navigate: vi.fn(),
    wallet: { address: 'w', balanceDVPN: 2000, balanceSOL: 100, createdAt: null, hasMnemonic: true } as never,
    settings: { rpcUrls: ['https://api.devnet.solana.com'] } as never,
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** 100 servers × 10 nodes, as a pasted CSV with no ports (the screen picks them). */
function importThousand(): void {
  fireEvent.click(screen.getByTitle('Import hosts from CSV'));
  const lines = Array.from({ length: 1000 }, (_, i) => `10.0.${Math.floor(i / 10)}.1, root, 22, n-${i}`);
  fireEvent.change(screen.getByPlaceholderText(/1\.2\.3\.4, root, 22/), { target: { value: lines.join('\n') } });
  fireEvent.click(screen.getByText(/Import & replace rows/));
}

const hostInputs = () => screen.getAllByPlaceholderText('1.2.3.4') as HTMLInputElement[];

describe('batch deploy screen with 1,000 hosts', () => {
  it('loads all 1,000, but renders one page of rows', () => {
    render(<DeploySshBatch />);
    importThousand();
    expect(screen.getByText('Hosts (1000)')).toBeTruthy();
    expect(screen.getByText('Showing 1 to 10 of 1,000')).toBeTruthy();
    expect(screen.getByRole('spinbutton', { name: 'Go to page' })).toHaveProperty('max', '100');
    expect(hostInputs()).toHaveLength(10);
  });

  it('pages through the rows, and rows per page can be raised to 100', () => {
    render(<DeploySshBatch />);
    importThousand();
    fireEvent.click(screen.getByLabelText('Next page'));
    expect(screen.getByText('Showing 11 to 20 of 1,000')).toBeTruthy();
    expect(hostInputs()[0].value).toBe('10.0.1.1');
    fireEvent.click(screen.getByRole('button', { name: '100' }));
    expect(hostInputs()).toHaveLength(100);
    expect(screen.getByRole('spinbutton', { name: 'Go to page' })).toHaveProperty('max', '10');
  });

  it('numbers ports per server: every server starts at 41000', () => {
    render(<DeploySshBatch />);
    importThousand();
    fireEvent.click(screen.getByRole('button', { name: '25' }));
    // Node ports are the table's only aria-invalid number inputs.
    const nums = (Array.from(document.querySelectorAll('input[type="number"][aria-invalid]')) as HTMLInputElement[]).map((el) => Number(el.value)).filter((v) => v >= 1024); // the two price fields come first
    expect(nums.slice(0, 12)).toEqual([41000, 41005, 41010, 41015, 41020, 41025, 41030, 41035, 41040, 41045, 41000, 41005]);
  });

  it('warns that the public RPC will rate-limit a batch this size', () => {
    render(<DeploySshBatch />);
    importThousand();
    expect(screen.getByText(/1000 nodes on the public Solana devnet RPC will hit its rate limit/)).toBeTruthy();
  });

  it('no RPC warning with an own RPC', () => {
    useApp.setState({ settings: { rpcUrls: ['https://devnet.helius-rpc.com/?api-key=x'] } as never });
    render(<DeploySshBatch />);
    importThousand();
    expect(screen.queryByText(/will hit its rate limit/)).toBeNull();
  });

  it('a paste past 1,000 lines keeps the first 1,000 and says so', () => {
    render(<DeploySshBatch />);
    fireEvent.click(screen.getByTitle('Import hosts from CSV'));
    const lines = Array.from({ length: 1005 }, (_, i) => `10.1.${i}.1`);
    fireEvent.change(screen.getByPlaceholderText(/1\.2\.3\.4, root, 22/), { target: { value: lines.join('\n') } });
    fireEvent.click(screen.getByText(/Import & replace rows/));
    expect(screen.getByText('Hosts (1000)')).toBeTruthy();
    expect(pushToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Only the first 1000 lines were loaded' }));
  });

  it('offers 1, 5, 10 or 20 servers at once as buttons, 10 chosen by default, with a ? explainer', () => {
    render(<DeploySshBatch />);
    const group = screen.getByRole('group', { name: 'Servers deployed at the same time' });
    const buttons = Array.from(group.querySelectorAll('button'));
    expect(buttons.map((b) => b.textContent)).toEqual(['1', '5', '10', '20']);
    expect(buttons.filter((b) => b.getAttribute('aria-pressed') === 'true').map((b) => b.textContent)).toEqual(['10']);
    fireEvent.click(buttons[3]);
    expect(buttons[3].getAttribute('aria-pressed')).toBe('true');
    expect(buttons[2].getAttribute('aria-pressed')).toBe('false');
    const help = screen.getByLabelText('About servers at once');
    const description = help.getAttribute('aria-describedby');
    expect(description && document.getElementById(description)?.textContent).toMatch(/Nodes on the same server deploy one at a time/);
  });
});

// Journey 04 (run 50805025185): with rows lacking a key the button was greyed out with no reason, and the
// "Credentials missing" toast inside testAll could never be reached.
it('Test all SSH with rows lacking a key says which rows need one, and tests nothing', async () => {
  const test = vi.fn(async () => ({ ok: true, latencyMs: 5, osInfo: 'Linux', message: 'ok' }));
  (window as unknown as { api: { ssh: Record<string, unknown> } }).api.ssh.test = test;
  useBatch.getState().setRows([newRow({ host: '10.0.0.1', moniker: 'aaa' }), newRow({ host: '10.0.0.2', moniker: 'bbb' })]);
  render(<DeploySshBatch />);
  const button = screen.getByRole('button', { name: /Test all SSH/ }) as HTMLButtonElement;
  expect(button.disabled).toBe(false);
  fireEvent.click(button);
  await waitFor(() => expect(pushToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Credentials missing', body: expect.stringMatching(/^2 hosts need a key or password/) })));
  expect(test).not.toHaveBeenCalled();
  expect(useBatch.getState().rows.every((r) => r.status === 'idle')).toBe(true);
});

it('a failed row names the reason, not only that it failed (W27)', async () => {
  const row = newRow({ host: '10.0.0.1', moniker: 'a', jobId: 'w27', status: 'deploying' });
  useBatch.getState().setRows([row]);
  (window as unknown as { api: { deploy: Record<string, unknown> } }).api.deploy.status = async () => null;
  const ended = followBatchJob(row.id, 'w27');
  applyBatchProgress({ jobId: 'w27', nodeId: 'n', phase: 'error', percent: 0, message: 'Deployment failed', log: '[03:08:44.767] Port 24910 is already in use.' } as never);
  await ended;
  expect(useBatch.getState().rows[0].message).toBe('Port 24910 is already in use.');
});

describe('a running batch', () => {
  const ready = (n: number) =>
    Array.from({ length: n }, (_, i) => newRow({ host: `10.0.${i}.1`, moniker: `node-${i}`, privateKeyOverride: 'k', status: 'test-ok' }));
  const frame = (jobId: string, phase: string) => applyBatchProgress({ jobId, nodeId: 'n', phase, percent: 100, message: phase } as never);

  /** Deploys get ids j0, j1, … in start order; `early` ids have already failed when their id arrives. */
  function stubDeploys(early: string[] = []) {
    let n = 0;
    const start = vi.fn(async (_req: unknown) => ({ jobId: `j${n++}`, nodeId: 'n' }));
    const api = (window as unknown as { api: { deploy: Record<string, unknown> } }).api;
    Object.assign(api.deploy, {
      start,
      status: async (id: string) => (early.includes(id) ? { jobId: id, nodeId: 'n', phase: 'error', percent: 0, message: 'no disk' } : null),
    });
    return start;
  }
  const begin = (rows: number, label = `Deploy all (${rows})`) => {
    useBatch.getState().setRows(ready(rows));
    const view = render(<DeploySshBatch />);
    fireEvent.click(screen.getByRole('button', { name: '1' }));
    fireEvent.click(screen.getByText(label));
    return view;
  };

  it('keeps starting servers after the user leaves the page', async () => {
    const start = stubDeploys();
    const view = begin(3);
    await waitFor(() => expect(isBatchJob('j0')).toBe(true));
    view.unmount();
    frame('j0', 'done');
    await waitFor(() => expect(start).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(isBatchJob('j1')).toBe(true));
    frame('j1', 'done');
    await waitFor(() => expect(isBatchJob('j2')).toBe(true));
    frame('j2', 'done');
    await waitFor(() => expect(useBatch.getState().running).toBe(false));
    expect(pushToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Batch finished: 3 of 3 nodes deployed' }));
  });

  it('moves on when a deploy failed before its id arrived, and never redeploys a finished row', async () => {
    const start = stubDeploys(['j3']);
    const rows = ready(2);
    rows[0].status = 'done';
    useBatch.getState().setRows(rows);
    start.mockImplementationOnce(async () => ({ jobId: 'j3', nodeId: 'n' }));
    render(<DeploySshBatch />);
    fireEvent.click(screen.getByText('Deploy the rest (1)'));
    await waitFor(() => expect(useBatch.getState().running).toBe(false));
    expect(start).toHaveBeenCalledTimes(1);
    expect(useBatch.getState().rows.map((r) => r.status)).toEqual(['done', 'error']);
  });

  it('Stop lets the running deploy finish and starts nothing new', async () => {
    const start = stubDeploys();
    start.mockImplementationOnce(async () => ({ jobId: 'j9', nodeId: 'n' }));
    begin(3);
    await waitFor(() => expect(isBatchJob('j9')).toBe(true));
    fireEvent.click(screen.getByText('Stop'));
    act(() => frame('j9', 'done'));
    await waitFor(() => expect(useBatch.getState().running).toBe(false));
    expect(start).toHaveBeenCalledTimes(1);
    expect(useBatch.getState().rows.map((r) => r.status)).toEqual(['done', 'test-ok', 'test-ok']);
  });
});

describe('batch with a server whose ports are closed', () => {
  const rows = () => ['10.9.0.1', '10.9.0.2', '10.9.0.3'].map((host, i) => newRow({ host, moniker: `node-${i}`, authOverride: 'password', passwordOverride: 'x' }));
  const setup = () => {
    let blocked = true;
    const start = vi.fn(async () => { throw new Error('stop here'); });
    const test = vi.fn(async (c: { host: string }) => ({
      ok: true, latencyMs: 5, osInfo: 'Linux', message: 'ok',
      reach: c.host === '10.9.0.2' && blocked ? { ok: false, busy: [], message: 'Users cannot get in. Open TCP and UDP 41000-41004.' } : { ok: true, busy: [] },
    }));
    Object.assign((window as unknown as { api: object }).api, { ssh: { test }, deploy: { onProgress: () => () => {}, capabilities: async () => ({ multiProtocol: false }), start } });
    useBatch.setState({ rows: rows() });
    render(<DeploySshBatch />);
    return { start, test, open: () => { blocked = false; } };
  };
  const click = async (name: RegExp) => { await act(async () => { fireEvent.click(screen.getByRole('button', { name })); await new Promise((r) => setTimeout(r, 20)); }); };
  const hosts = (start: ReturnType<typeof vi.fn>) => start.mock.calls.map((c) => c[0].ssh.host).sort();

  it('deploys the others and leaves that one out, unpaid', async () => {
    const { start, test } = setup();
    await click(/Test all SSH/);
    expect((test.mock.calls[0] as unknown[])[2]).toMatchObject({ first: 41000, count: 5, batch: true });
    expect(screen.getByText(/1 left out, ports closed/)).toBeTruthy();
    expect(screen.getByText('Ports closed')).toBeTruthy();
    expect(screen.getByText(/Open TCP and UDP 41000-41004\./)).toBeTruthy();
    await click(/Deploy all \(2\)/);
    await waitFor(() => expect(hosts(start)).toEqual(['10.9.0.1', '10.9.0.3']));
    expect(useBatch.getState().rows[1]).toMatchObject({ status: 'test-fail', portsClosed: true });
  });

  it('takes it in after the ports were opened and tested again', async () => {
    const { start, open } = setup();
    await click(/Test all SSH/);
    open();
    await click(/Test all SSH/);
    await click(/Deploy all \(3\)/);
    await waitFor(() => expect(start).toHaveBeenCalledTimes(3));
  });

  it('"Deploy anyway" takes it in as it is', async () => {
    const { start } = setup();
    await click(/Test all SSH/);
    await click(/^Deploy anyway$/);
    await click(/Deploy all \(3\)/);
    await waitFor(() => expect(start).toHaveBeenCalledTimes(3));
    expect((start.mock.calls as unknown as [{ ssh: { host: string }; skipPortCheck?: boolean }][]).find((c) => c[0].ssh.host === '10.9.0.2')![0].skipPortCheck).toBe(true);
  });
});

describe('leaving the batch page before deploying', () => {
  it('keeps the typed rows, their keys and their verdicts for when the user comes back', () => {
    const view = render(<DeploySshBatch />);
    importThousand();
    useBatch.getState().updateRow(useBatch.getState().rows[0].id, { status: 'test-ok', privateKeyOverride: 'KEY', authOverride: 'key' });
    const before = useBatch.getState().rows;
    view.unmount();
    expect(useBatch.getState().rows).toBe(before);
    render(<DeploySshBatch />);
    expect(screen.getByText('Hosts (1000)')).toBeTruthy();
    expect(hostInputs()[0].value).toBe('10.0.0.1');
    expect(useBatch.getState().rows[0]).toMatchObject({ status: 'test-ok', privateKeyOverride: 'KEY' });
  });
});

import { create } from 'zustand';
import { FIRST_NODE_PORT } from '../lib/batch-pool';
import type { DeployPhase, DeployProgress } from '../../../shared/types';

// ─── Batch deploy run ───
// Lives outside the screen on purpose: a batch keeps starting servers while the user is on another page.

export type RowStatus = 'idle' | 'testing' | 'test-ok' | 'test-fail' | 'queued' | 'deploying' | 'done' | 'error';

export interface Row {
  id: string;
  host: string;
  port: number;
  username: string;
  moniker: string;
  nodePort: number;
  remoteUrlOverride: string;
  status: RowStatus;
  testMessage?: string;
  /** The login works and the ports are closed; `skipPortCheck`: the user deploys there all the same. */
  portsClosed?: boolean;
  skipPortCheck?: boolean;
  jobId?: string;
  phase?: DeployPhase;
  percent?: number;
  message?: string;
  authOverride?: 'key' | 'password';
  privateKeyOverride?: string;
  passphraseOverride?: string;
  passwordOverride?: string;
}

const TERMINAL_PHASES = new Set<DeployPhase>(['done', 'error', 'cancelled']);

export function newRow(seed?: Partial<Row>): Row {
  return {
    id: Math.random().toString(36).slice(2, 10),
    host: '',
    port: 22,
    username: 'root',
    moniker: `dvpn-${Math.random().toString(36).slice(2, 6)}`,
    nodePort: FIRST_NODE_PORT,
    remoteUrlOverride: '',
    status: 'idle',
    ...seed,
  };
}

interface BatchState {
  rows: Row[];
  running: boolean;
  run: symbol | null;
  /** Stop was pressed: deploys already started finish, nothing new starts. */
  stopping: boolean;
  setRows: (next: Row[] | ((prev: Row[]) => Row[])) => void;
  updateRow: (id: string, patch: Partial<Row>) => void;
  reset: () => void;
}

const blank = () => ({ rows: [newRow(), newRow({ nodePort: FIRST_NODE_PORT + 5 })], running: false, run: null, stopping: false });

export const useBatch = create<BatchState>((set) => ({
  ...blank(),
  setRows: (next) => set((s) => ({ rows: typeof next === 'function' ? next(s.rows) : next })),
  updateRow: (id, patch) => set((s) => ({ rows: s.rows.map((r) => (r.id === id ? { ...r, ...patch } : r)) })),
  reset: () => {
    for (const release of waiting.values()) release();
    waiting.clear();
    batchJobs.clear();
    set(blank());
  },
}));

/** Deploys the batch is waiting on, by job id. */
const waiting = new Map<string, () => void>();
const batchJobs = new Set<string>();

/** True when this deploy belongs to a batch, so it must not take over the screen. */
export function isBatchJob(jobId: string): boolean {
  return batchJobs.has(jobId);
}

/** Merge a deploy frame into its row; releases the row's slot when the deploy ends. */
export function applyBatchProgress(p: DeployProgress): void {
  if (!batchJobs.has(p.jobId)) return;
  const ended = TERMINAL_PHASES.has(p.phase);
  useBatch.getState().setRows((prev) =>
    prev.map((r) => {
      if (r.jobId !== p.jobId) return r;
      // A failure's reason is in its last log line; the message only says that it failed.
      const next: Row = { ...r, phase: p.phase, percent: p.percent, message: p.phase === 'error' ? p.log?.replace(/^\[[\d:.]+\]\s*/, '') || p.message : p.message };
      next.status = p.phase === 'done' ? 'done' : ended ? 'error' : 'deploying';
      return next;
    }),
  );
  if (ended) {
    waiting.get(p.jobId)?.();
    waiting.delete(p.jobId);
  }
}

/** Tie a started deploy to its row and wait for it to finish. */
export async function followBatchJob(rowId: string, jobId: string): Promise<void> {
  batchJobs.add(jobId);
  useBatch.getState().updateRow(rowId, { jobId, status: 'deploying' });
  const ended = new Promise<void>((resolve) => waiting.set(jobId, resolve));
  // The deploy may have sent frames, even its last one, before its id reached this window.
  const current = await window.api.deploy.status(jobId).catch((err: unknown) => {
    console.warn('[batch] could not read the first status', jobId, err);
    return null;
  });
  if (current && !Array.isArray(current)) applyBatchProgress(current);
  await ended;
}

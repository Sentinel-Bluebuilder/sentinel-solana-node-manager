import { describe, expect, it } from 'vitest';
import { IPC } from '../../src/shared/types';
import { SampleReadQueue } from '../../src/main/services/simulation-queue';

/** A worker that answers only when told, and records what it was sent. */
function fakeWorker() {
  const sent: string[] = [];
  const answers = new Map<string, () => void>();
  const send = (channel: string) => {
    sent.push(channel);
    return new Promise<unknown>((resolve) => answers.set(channel, () => resolve(channel)));
  };
  const answer = async (channel: string) => {
    answers.get(channel)?.();
    for (let i = 0; i < 5; i++) await Promise.resolve();
  };
  return { sent, send, answer };
}

describe('Simulation read queue', () => {
  it('sends start-up reads at once while a report read is in the worker', async () => {
    const w = fakeWorker();
    const q = new SampleReadQueue(w.send);
    void q.read(IPC.EARNINGS_SUMMARY, []);
    void q.read(IPC.USAGE_SUMMARY, []);
    const lock = q.read(IPC.SECURITY_STATUS, []);
    expect(w.sent).toEqual([IPC.EARNINGS_SUMMARY, IPC.SECURITY_STATUS]);
    await w.answer(IPC.SECURITY_STATUS);
    await expect(lock).resolves.toBe(IPC.SECURITY_STATUS);
    // The second report read goes once the first one answered.
    await w.answer(IPC.EARNINGS_SUMMARY);
    expect(w.sent).toEqual([IPC.EARNINGS_SUMMARY, IPC.SECURITY_STATUS, IPC.USAGE_SUMMARY]);
  });

  it('drops the waiting reads of a reloaded page and keeps going', async () => {
    const w = fakeWorker();
    const q = new SampleReadQueue(w.send);
    void q.read(IPC.EARNINGS_SUMMARY, []);
    const old = q.read(IPC.USAGE_SUMMARY, []);
    expect(q.dropWaiting()).toBe(1);
    await expect(old).rejects.toThrow('reloaded');
    const next = q.read(IPC.REPORT_HISTORY, []);
    await w.answer(IPC.EARNINGS_SUMMARY);
    expect(w.sent).toEqual([IPC.EARNINGS_SUMMARY, IPC.REPORT_HISTORY]);
    await w.answer(IPC.REPORT_HISTORY);
    await expect(next).resolves.toBe(IPC.REPORT_HISTORY);
    expect(q.pending).toBe(0);
  });

  it('a node status read asked again while one waits shares that answer', async () => {
    const w = fakeWorker();
    const q = new SampleReadQueue(w.send);
    void q.read(IPC.USAGE_SUMMARY, []);
    const first = q.read(IPC.NODES_STATUS, []);
    const again = q.read(IPC.NODES_STATUS, []);
    const other = q.read(IPC.NODES_STATUS, ['n1']);
    expect(q.pending).toBe(2);
    await w.answer(IPC.USAGE_SUMMARY);
    await w.answer(IPC.NODES_STATUS);
    await expect(first).resolves.toBe(IPC.NODES_STATUS);
    await expect(again).resolves.toBe(IPC.NODES_STATUS);
    expect(w.sent).toEqual([IPC.USAGE_SUMMARY, IPC.NODES_STATUS, IPC.NODES_STATUS]);
    void other;
  });

  it('a failed read frees the worker for the next one', async () => {
    const sent: string[] = [];
    const q = new SampleReadQueue((channel) => {
      sent.push(channel);
      return channel === IPC.EARNINGS_SUMMARY ? Promise.reject(new Error('no ledger')) : Promise.resolve(channel);
    });
    const failed = q.read(IPC.EARNINGS_SUMMARY, []);
    const next = q.read(IPC.USAGE_SUMMARY, []);
    await expect(failed).rejects.toThrow('no ledger');
    await expect(next).resolves.toBe(IPC.USAGE_SUMMARY);
    expect(sent).toEqual([IPC.EARNINGS_SUMMARY, IPC.USAGE_SUMMARY]);
  });
});

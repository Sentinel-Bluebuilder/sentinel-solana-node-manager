// ─── Simulation reads: order and drop ───
// The Simulation worker is one process that answers reads in the order they arrive, and its report reads are
// synchronous SQLite. After a reload the new page's start-up reads (lock state, wallet, settings) waited behind
// the previous page's report reads: the start-up spinner stayed up to 1.8 s (UI audit, run 22). Here, in the app's
// main process, start-up reads skip the line, only one other read is in the worker at a time, and a reload drops
// the reads the old page still had waiting (nobody is left to receive them).
import { IPC } from '../../shared/types';

/** Answered at once or by waiting on I/O, never on SQLite: sent straight to the worker. */
export const SAMPLE_READS_FIRST = new Set<string>([
  IPC.SECURITY_STATUS, IPC.WALLET_GET, IPC.WALLET_REFRESH_BALANCE, IPC.SETTINGS_GET, IPC.CHAIN_HEALTH,
  IPC.SYSTEM_SET_LANGUAGE, IPC.NODES_LIST, IPC.VERIFY_STATUS, IPC.VERIFY_RUN, IPC.SIMULATION_CONNECT_SERVER,
]);

/** Plain reads asked again and again (every screen polls node status): a second ask while the same read still
 * waits gets that read's answer instead of a place at the back of the line (run 23: 4,534 status reads kept
 * one-line reads such as the updater state waiting 600 ms). */
export const SAMPLE_READS_SHARED = new Set<string>([
  IPC.NODES_STATUS, IPC.NODES_DISCOVERED, IPC.NODES_RECOVERY_SERVERS, IPC.EARNINGS_SUMMARY,
]);

interface Waiting {
  channel: string;
  args: unknown[];
  key?: string;
  resolve(value: unknown): void;
  reject(error: Error): void;
  also?: Array<Pick<Waiting, 'resolve' | 'reject'>>;
}

export class SampleReadQueue {
  private readonly waiting: Waiting[] = [];
  private busy = 0;

  /** `send` hands one read to the worker and settles when the worker answered. */
  constructor(private readonly send: (channel: string, args: unknown[]) => Promise<unknown>, private readonly limit = 1) {}

  read(channel: string, args: unknown[]): Promise<unknown> {
    if (SAMPLE_READS_FIRST.has(channel)) return this.send(channel, args);
    const key = SAMPLE_READS_SHARED.has(channel) ? `${channel} ${JSON.stringify(args)}` : undefined;
    return new Promise((resolve, reject) => {
      const same = key ? this.waiting.find((item) => item.key === key) : undefined;
      if (same) {
        (same.also ??= []).push({ resolve, reject });
        return;
      }
      this.waiting.push({ channel, args, key, resolve, reject });
      this.pump();
    });
  }

  /** The page was reloaded or left: its waiting reads are not sent. Reads already in the worker finish. */
  dropWaiting(reason = 'The page was reloaded'): number {
    const dropped = this.waiting.splice(0);
    for (const item of dropped) for (const one of [item, ...(item.also ?? [])]) one.reject(new Error(reason));
    return dropped.length;
  }

  get pending(): number {
    return this.waiting.length;
  }

  private pump(): void {
    while (this.busy < this.limit && this.waiting.length) {
      const item = this.waiting.shift()!;
      this.busy += 1;
      const all = [item, ...(item.also ?? [])];
      this.send(item.channel, item.args).then(
        (value) => { for (const one of all) one.resolve(value); },
        (error: Error) => { for (const one of all) one.reject(error); },
      ).finally(() => {
        this.busy -= 1;
        this.pump();
      });
    }
  }
}

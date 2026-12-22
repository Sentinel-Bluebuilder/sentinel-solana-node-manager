import { app } from 'electron';
import fs from 'node:fs/promises';
import path from 'node:path';
import { clearAccounts } from './account-cache';
import { log } from './logger';
import { writeWholeFile } from './atomic-file';
import { startPoller, stopPoller } from './node-manager';
import { readPastWithdrawals } from './past-withdrawals';
import { restoreUsage, rpcUsage, setMaxPerSecond, usageSnapshot, type RpcDay, type RpcUsage } from './rpc-gateway';
import { registerJob, setPaces, startScheduler } from './scheduler';
import { getSettings, onSettingsChanged } from './settings';
import { invalidateHealthCache } from './solana-client';
import { refreshWalletBalance } from './wallet';
import type { AppSettings } from '../../shared/types';

/** Starts everything that reads the chain by itself, and passes changed settings on to it at once. */

const USAGE_EVERY_MS = 60_000;
const usageFile = (): string => path.join(app.getPath('userData'), 'rpc-usage.json');
let last: AppSettings | undefined;
let stopListening: (() => void) | undefined;
let usageTimer: NodeJS.Timeout | undefined;
let saved = '';
/** Saves one after another, so an older count never lands after a newer one (the minute timer and the quit). */
let saving: Promise<void> = Promise.resolve();
/** Once: a second start would count today's calls twice. Stopped is for good: it is the quit. */
let stage: 'idle' | 'starting' | 'stopped' = 'idle';
/** Read through a call: stopBackground can change `stage` while startBackground waits, which narrowing cannot see. */
const quitting = (): boolean => stage === 'stopped';

function apply(next: AppSettings): void {
  setPaces(next);
  setMaxPerSecond(next.rpcMaxPerSecond);
  if (last && JSON.stringify(last.rpcUrls) !== JSON.stringify(next.rpcUrls)) {
    invalidateHealthCache();
    clearAccounts();
  }
  last = next;
}

async function loadUsage(urls: readonly string[]): Promise<void> {
  try {
    restoreUsage(JSON.parse(await fs.readFile(usageFile(), 'utf8')) as Record<string, RpcDay>, urls);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') log.debug('RPC counts of earlier today not read', { err: (err as Error).message });
  }
}

export function saveUsage(): Promise<void> {
  // The counts are read when this save's turn comes, not when it was asked for.
  saving = saving.then(async () => {
    const text = JSON.stringify(usageSnapshot());
    if (text === saved) return;
    await writeWholeFile(usageFile(), text);
    saved = text;
  }).catch((err: unknown) => {
    log.debug('RPC counts not saved', { err: (err as Error).message });
  });
  return saving;
}

export async function startBackground(opts: { online?: () => boolean; idleSec?: () => number } = {}): Promise<void> {
  if (stage !== 'idle') return;
  stage = 'starting';
  const settings = await getSettings();
  // The app began to quit meanwhile: nothing may start now (stopBackground has already run).
  if (quitting()) return;
  apply(settings);
  stopListening ??= onSettingsChanged(apply);
  await loadUsage(settings.rpcUrls);
  if (quitting()) {
    stopListening?.();
    stopListening = undefined;
    return;
  }
  registerJob('wallet', async () => {
    // Earnings a recovered node withdrew before this computer knew it: read once per node, in the background.
    void readPastWithdrawals();
    return refreshWalletBalance();
  });
  startPoller();
  startScheduler(opts);
  usageTimer ??= setInterval(() => void saveUsage(), USAGE_EVERY_MS);
}

export function stopBackground(): void {
  stage = 'stopped';
  stopPoller();
  clearInterval(usageTimer);
  usageTimer = undefined;
  stopListening?.();
  stopListening = undefined;
}

/** What each RPC server was asked today, in the order of Settings. Hosts only. */
export async function rpcUsageToday(): Promise<RpcUsage> {
  return rpcUsage((await getSettings()).rpcUrls);
}

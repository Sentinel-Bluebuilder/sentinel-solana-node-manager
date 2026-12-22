import os from 'node:os';
import { BrowserWindow } from 'electron';
import { freeMemoryBytes } from './free-memory';
import { IPC, type LiveSystemStats } from '../../shared/types';
import { isHidden } from './scheduler';

const SAMPLE_INTERVAL_MS = 1000;
/** First reading of a fresh start: a real 250 ms window, so the System page does not show "—" for a whole second. */
const FIRST_SAMPLE_MS = 250;

let timer: NodeJS.Timeout | null = null;
/**
 * Who wants samples: one entry per window (its webContents id), not a count. Every page load asks to start, but
 * only the Live switch asks to stop: with a count, one reload left the 1 s sampler running for the rest of the run.
 */
const subscribers = new Set<number>();
let prevCpuTimes: ReturnType<typeof readCpuTimes> | null = null;
let firstTimer: NodeJS.Timeout | null = null;
let lastSample: LiveSystemStats | null = null;

interface CoreTimes {
  idle: number;
  total: number;
}

function readCpuTimes(): CoreTimes[] {
  return os.cpus().map((c) => {
    const t = c.times;
    const total = t.user + t.nice + t.sys + t.idle + t.irq;
    return { idle: t.idle, total };
  });
}

function broadcast(channel: string, payload: unknown): void {
  for (const win of BrowserWindow.getAllWindows()) {
    win.webContents.send(channel, payload);
  }
}

function sampleAndBroadcast(): void {
  // Nobody there (window hidden, or no input for 5 minutes): no reading and nothing sent. The page stops the sampler
  // when hidden; away with the window left open it read and sent one a second (Mac eff5: 1,497 in 25 minutes). The
  // CPU baseline starts again, so the first reading back covers one second, not the whole time away.
  if (isHidden()) {
    prevCpuTimes = null;
    return;
  }
  if (!prevCpuTimes) {
    prevCpuTimes = readCpuTimes(); // back: one second to measure, never a made-up 0%
    return;
  }
  const now = readCpuTimes();
  const totalMb = Math.round(os.totalmem() / (1024 * 1024));
  const freeMb = Math.round(freeMemoryBytes() / (1024 * 1024));

  let perCore: number[];
  if (prevCpuTimes && prevCpuTimes.length === now.length) {
    perCore = now.map((cur, i) => {
      const prev = prevCpuTimes![i]!;
      const idleDiff = cur.idle - prev.idle;
      const totalDiff = cur.total - prev.total;
      if (totalDiff <= 0) return 0;
      return Math.max(0, Math.min(100, ((totalDiff - idleDiff) / totalDiff) * 100));
    });
  } else {
    // First sample: no previous baseline, report 0 rather than a misleading
    // since-boot average.
    perCore = now.map(() => 0);
  }
  prevCpuTimes = now;

  const avg =
    perCore.length > 0
      ? perCore.reduce((a, b) => a + b, 0) / perCore.length
      : 0;

  const sample: LiveSystemStats = {
    ts: Date.now(),
    freeMemoryMb: freeMb,
    usedMemoryMb: Math.max(0, totalMb - freeMb),
    totalMemoryMb: totalMb,
    cpuLoadPct: avg,
    cpuPerCorePct: perCore,
  };
  lastSample = sample;
  broadcast(IPC.SYSTEM_LIVE_STATS, sample);
}

export function startLiveStats(subscriber = 0): void {
  subscribers.add(subscriber);
  if (timer) {
    // Already running (a reloaded window asks again): send the last reading now instead of after the next tick
    // (screen audit 2026-12-16: the CPU ring read "—" for ~1 s after every refresh).
    if (lastSample) broadcast(IPC.SYSTEM_LIVE_STATS, lastSample);
    return;
  }
  // Prime the baseline so the first user-visible sample is real, not 0.
  prevCpuTimes = readCpuTimes();
  firstTimer = setTimeout(() => {
    firstTimer = null;
    sampleAndBroadcast();
  }, FIRST_SAMPLE_MS);
  timer = setInterval(sampleAndBroadcast, SAMPLE_INTERVAL_MS);
}

function clearFirst(): void {
  if (firstTimer) clearTimeout(firstTimer);
  firstTimer = null;
}

export function stopLiveStats(subscriber = 0): void {
  subscribers.delete(subscriber);
  if (subscribers.size > 0 || !timer) return;
  clearInterval(timer);
  clearFirst();
  timer = null;
  prevCpuTimes = null;
  lastSample = null;
}

export function stopAllLiveStats(): void {
  subscribers.clear();
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
  clearFirst();
  prevCpuTimes = null;
  lastSample = null;
}

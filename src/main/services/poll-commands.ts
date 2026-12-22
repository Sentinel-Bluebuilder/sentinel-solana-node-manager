import { POLL_DEFAULTS, POLL_JOBS, POLL_JOB_NAMES, TIMER_JOBS, awayPaces, callsPerDay, validPoll, type PollJob } from '../../shared/poll';
import type { AppSettings } from '../../shared/types';
import { checkPaces, isHidden, onJobRun, pinHidden, runJob, timerJobs, type JobRun, type PaceResult } from './scheduler';
import { getSettings, updateSettings } from './settings';
import { listNodes } from './node-manager';

/** `poll.*`: the same paces as Settings → Background refresh, and the proof that they are kept. */

function jobNamed(s: string): PollJob {
  if (!(POLL_JOB_NAMES as string[]).includes(s)) throw new Error(`Unknown job "${s}". Jobs: ${POLL_JOB_NAMES.join(', ')}.`);
  return s as PollJob;
}

export interface PollView {
  jobs: Array<{ job: PollJob; seconds: number; default: number; min: number; max: number; kind: string }>;
  callsPerDay: number;
  callsPerDayAway: number;
}

async function view(s: AppSettings): Promise<PollView> {
  const count = (await listNodes()).filter((n) => n.registeredOnChain).length;
  return {
    jobs: POLL_JOB_NAMES.map((job) => {
      const { key, def, min, max, kind } = POLL_JOBS[job];
      return { job, seconds: s[key], default: def, min, max, kind };
    }),
    callsPerDay: callsPerDay(s, count),
    callsPerDayAway: callsPerDay(awayPaces(s), count),
  };
}

export const pollShow = async (): Promise<PollView> => view(await getSettings());

/** Pairs such as `wallet=60 nodes=120`. Nothing is saved unless every one of them is right. */
export async function pollSet(pairs: readonly string[]): Promise<PollView> {
  if (!pairs.length) throw new Error('Give at least one job=seconds, for example: poll.set wallet=60');
  const patch: Partial<AppSettings> = {};
  for (const pair of pairs) {
    const [name, value = ''] = pair.split('=');
    const job = jobNamed(name);
    const n = validPoll(job, value);
    if (n === null) throw new Error(`${job} must be a whole number of seconds from ${POLL_JOBS[job].min} to ${POLL_JOBS[job].max} (got "${value}").`);
    patch[POLL_JOBS[job].key] = n;
  }
  return view(await updateSettings(patch));
}

export async function pollReset(names: readonly string[]): Promise<PollView> {
  const jobs = names.length ? names.map(jobNamed) : POLL_JOB_NAMES;
  return view(await updateSettings(Object.fromEntries(jobs.map((j) => [POLL_JOBS[j].key, POLL_DEFAULTS[POLL_JOBS[j].key]]))));
}

export async function pollRun(names: readonly string[]): Promise<JobRun[]> {
  const runs: JobRun[] = [];
  for (const j of names.length ? names.map(jobNamed) : TIMER_JOBS) runs.push(await runJob(j));
  const bad = runs.filter((r) => !r.ok);
  if (bad.length) throw new Error(bad.map((r) => `${r.name}: ${r.error}`).join('; '));
  return runs;
}

/** Watch the timers for a while and fail when one breaks its pace. */
export async function pollWatch(seconds: number, hidden: boolean): Promise<{ seconds: number; hidden: boolean; jobs: PaceResult[]; runs: JobRun[] }> {
  if (!Number.isInteger(seconds) || seconds < 10 || seconds > 3600) throw new Error('--seconds must be a whole number from 10 to 3600.');
  const quiet = hidden || isHidden();
  pinHidden(quiet); // a person who leaves or comes back must not change the pace under watch
  const due = timerJobs();
  const runs: JobRun[] = [];
  const off = onJobRun((r) => runs.push(r));
  const started = Date.now();
  try {
    await new Promise((r) => setTimeout(r, seconds * 1000));
  } finally {
    off();
    pinHidden(undefined);
  }
  const jobs = checkPaces(due, runs, Date.now() - started);
  const bad = jobs.filter((j) => !j.ok);
  if (bad.length) throw new Error(`A job broke its pace: ${bad.map((j) => `${j.name} (${j.why})`).join(', ')}.`);
  return { seconds, hidden: quiet, jobs, runs };
}

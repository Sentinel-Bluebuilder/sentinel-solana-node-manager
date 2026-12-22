import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// ─── No timer of its own that reads data (owner 2026-12-21, data efficiency pass 2) ───
// Pages repeat their reads through src/renderer/src/lib/every.ts, which slows down while nobody looks; the main
// process through src/main/services/scheduler.ts. A new setInterval anywhere else fails here, with its line.

const list = (dir: string): string[] =>
  (fs.readdirSync(dir, { recursive: true }) as string[])
    .filter((f) => /\.(ts|tsx)$/.test(f) && !/\.test\./.test(f))
    .map((f) => path.join(dir, f).replace(/\\/g, '/'));

/** `file:snippet` of every setInterval, with what it runs. */
function intervals(dir: string): string[] {
  const out: string[] = [];
  for (const f of list(dir)) {
    const src = fs.readFileSync(f, 'utf8');
    for (const m of src.matchAll(/setInterval\(([^\n]{0,80})/g)) out.push(`${f}: ${m[1]}`);
  }
  return out;
}

/** Re-renders only (a clock moving on screen): they read nothing. */
const CLOCK = /^\(\) => (setNow\(Date\.now\(\)\)|setTick\(\(n\) => n \+ 1\)|setNowTick\(\(t\) => t \+ 1\))/;

const ALLOWED_RENDERER: Record<string, string> = {
  'src/renderer/src/lib/every.ts': 'the one repeat read of pages',
  'src/renderer/src/components/GetStarted.tsx': 'asks isAway() before each read, only while the list waits for the first money',
};
const ALLOWED_MAIN: Record<string, string> = {
  'src/main/services/scheduler.ts': 'the one tick of background jobs',
  'src/main/services/background.ts': 'saves the RPC count to disk, no read',
  'src/main/services/live-stats.ts': 'this computer\'s CPU and memory, only while the System page asks (start/stop)',
  'src/main/index.ts': 'test escrow sweep: money path, returns at once when no channel is due',
};

describe('timers', () => {
  it('pages repeat their reads only through lib/every.ts', () => {
    const bad = intervals('src/renderer/src').filter((line) => {
      const [file, code] = line.split(': ');
      return !ALLOWED_RENDERER[file] && !CLOCK.test(code.trim());
    });
    expect(bad).toEqual([]);
  });

  it('the main process has no timer outside the scheduler but the named ones', () => {
    const bad = intervals('src/main').filter((line) => !ALLOWED_MAIN[line.split(': ')[0]]);
    expect(bad).toEqual([]);
  });

  it('the allow lists name files that still have a timer', () => {
    const all = [...intervals('src/renderer/src'), ...intervals('src/main')].map((l) => l.split(': ')[0]);
    for (const f of [...Object.keys(ALLOWED_RENDERER), ...Object.keys(ALLOWED_MAIN)]) expect(all, f).toContain(f);
  });
});

#!/usr/bin/env node
// Runs journeys on the packaged app at each window size, each on a fresh profile under RUNNER_TEMP.
//   CI=true node tests/e2e/journeys/run.mjs --app <executable> [--journeys a,b] [--sizes 1024x640,1280x720] [--scale 1.5] [--out dir]
// Exit 1 when a step fails or a screen is flagged. Writes <out>/results.json; screenshots only of flagged screens.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { launch, journey } from './journey.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const arg = (k, d) => { const i = process.argv.indexOf('--' + k); return i > 0 ? process.argv[i + 1] : d; };
const exe = arg('app');
if (!exe || !fs.existsSync(exe)) { console.error('--app <packaged executable> is required'); process.exit(2); }
const all = fs.readdirSync(path.join(HERE, 'steps')).filter((f) => f.endsWith('.mjs')).map((f) => f.replace(/\.mjs$/, '')).sort();
const names = arg('journeys') ? arg('journeys').split(',') : all;
const sizes = arg('sizes', '1024x640,1280x720').split(',');
const outDir = path.resolve(arg('out', path.join(process.env.RUNNER_TEMP ?? '.', 'journeys-out')));
fs.mkdirSync(outDir, { recursive: true });
// Phase 4b-F: the same journeys in the light theme and in a right-to-left layout. The text stays English (steps click
// by their English labels); dir=rtl mirrors the layout, which is where overlap and clipping hide.
const THEME = arg('theme', 'dark');
// J4: --lang <code> runs the journeys in that language. Steps click by their English labels; each label is looked
// up in the locale file (the English strings are its keys). Text the steps assert in English is not translated yet:
// a journey that stops on one is reported with the step it reached.
const LANG = arg('lang', 'en');
const WORDS = LANG === 'en' ? null : JSON.parse(fs.readFileSync(path.join(HERE, '../../../src/renderer/src/i18n/locales', `${LANG}.json`), 'utf8'));
const DIR = arg('dir', 'ltr');
if (!['dark', 'light'].includes(THEME) || !['ltr', 'rtl'].includes(DIR)) { console.error('--theme dark|light, --dir ltr|rtl'); process.exit(2); }
async function look(page) {
  const dpr = await page.js('window.devicePixelRatio');
  if (Math.abs(dpr - SCALE) > 0.01) throw new Error(`display scale not applied: devicePixelRatio ${dpr}, wanted ${SCALE}`);
  if (THEME !== 'dark') await page.js(`window.__nmInspect.theme(${JSON.stringify(THEME)})`);
  if (LANG !== 'en') await page.js(`window.__nmInspect.language(${JSON.stringify(LANG)})`);
  if (DIR !== 'ltr') await page.js(`(document.documentElement.dir = ${JSON.stringify(DIR)}, true)`);
}

// C10: one display scale per run (1, 1.25, 1.5 or 2); the size label carries it, e.g. 1024x640@1.5.
const SCALE = Number(arg('scale', '1'));
if (![1, 1.25, 1.5, 2].includes(SCALE)) { console.error('--scale 1|1.25|1.5|2'); process.exit(2); }

const report = [];
let port = 24900;
for (const name of names) {
  const { run } = await import(pathToFileURL(path.join(HERE, 'steps', name + '.mjs')).href);
  for (const wh of sizes) {
    const [width, height] = wh.split('x').map(Number);
    const size = SCALE === 1 ? wh : `${wh}@${SCALE}`;
    const profile = path.join(process.env.RUNNER_TEMP ?? '', 'journeys', `${name}-${size}`);
    fs.rmSync(profile, { recursive: true, force: true });
    const entry = { journey: name, size, ok: false, error: null, steps: [] };
    report.push(entry);
    console.log(`\n=== ${name} at ${size}`);
    let app;
    try {
      app = await launch({ exe, profile, port: port++, width, height, scale: SCALE, log: path.join(outDir, `app-${name}-${size}.log`) });
      await look(app.page);
      const t = journey({ page: app.page, outDir, size: `${name}-${size}`, words: WORDS });
      entry.steps = t.results;
      try {
        await t.selfTest();
        const ctx = {
          profile, width, height, port: app.port, exe,
          /** The running app: its child process (journey 11 watches it quit). */
          app: () => app,
          /** Closes the app, runs `between` (e.g. damage a file in the profile), starts it again on the same profile. */
          async relaunch(between) {
            await app.close();
            await between?.();
            app = await launch({ exe, profile, port: port++, width, height, scale: SCALE, log: path.join(outDir, `app-${name}-${size}.log`) });
            ctx.port = app.port;
            await look(app.page);
            t.attach(app.page);
          },
        };
        await run(t, ctx);
        entry.ok = true;
      } catch (err) {
        entry.error = err.message;
        const shot = path.join(outDir, `${name}-${size}-FAILED.png`);
        await t.screenshot(shot).catch((e) => console.log(`no failure screenshot: ${e.message}`));
        console.log(`FAIL  ${name} ${size}: ${err.message}`);
      }
    } catch (err) {
      entry.error = err.message;
      console.log(`FAIL  ${name} ${size}: ${err.message}`);
    } finally {
      await app?.close();
    }
  }
}

fs.writeFileSync(path.join(outDir, 'results.json'), JSON.stringify(report, null, 2));
const flagged = report.flatMap((r) => r.steps.filter((s) => s.problems.length || s.errors.length).map((s) => `${s.size} ${s.step}`));
const failed = report.filter((r) => !r.ok).map((r) => `${r.journey} ${r.size}: ${r.error}`);
const lines = [
  `## Journeys: ${report.length - failed.length}/${report.length} passed, ${report.reduce((a, r) => a + r.steps.length, 0)} screens checked, ${flagged.length} flagged`,
  ...failed.map((f) => `- FAIL ${f}`), ...flagged.map((f) => `- FLAG ${f}`),
];
console.log('\n' + lines.join('\n'));
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.join('\n') + '\n');
process.exit(failed.length || flagged.length ? 1 : 0);

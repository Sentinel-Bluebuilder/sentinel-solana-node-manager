// ─── ui.inspect measurement on a fixture page, in a real hidden Electron window ───
// Run: npx electron tests/e2e/inspect/measure-fixture.cjs   (exit 0 = pass)
const { app, BrowserWindow } = require('electron');
const path = require('node:path');
const { buildSync } = require('esbuild');

const root = path.resolve(__dirname, '../../..');
const out = buildSync({ entryPoints: [path.join(root, 'src/main/services/inspect/measure.ts')], bundle: true, write: false, format: 'cjs', platform: 'node' });
const mod = { exports: {} };
new Function('module', 'exports', 'require', out.outputFiles[0].text)(mod, mod.exports, require);

const same = (a, b) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());

app.whenReady().then(async () => {
  let code = 1;
  try {
    const win = new BrowserWindow({ show: false, width: 800, height: 600, paintWhenInitiallyHidden: true, webPreferences: { backgroundThrottling: false } });
    await win.loadFile(path.join(__dirname, 'fixture.html'));
    const r = await win.webContents.executeJavaScript(mod.exports.MEASURE_SOURCE, true);
    const outside = r.outside.map(o => o.text);
    const unreachable = r.unreachable.map(o => o.text);
    console.log(JSON.stringify({ outside, unreachable }));
    // Off the window by position:fixed or above the top = outside; scrolled away in a strip = fine; under a lid = covered.
    if (!same(outside, ['SWEEP CONTROL', 'Above the window'])) throw new Error('outside is wrong');
    if (!same(unreachable, ['Covered'])) throw new Error('unreachable is wrong');
    console.log('PASS measure fixture');
    code = 0;
  } catch (err) {
    console.error('FAIL', err.message);
  }
  app.exit(code);
});

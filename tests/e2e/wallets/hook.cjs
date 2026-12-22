// Loaded before the test copy of the app: its own command pipe and window place, and never the real data folder.
const os = require('os');
const path = require('path');
const { app } = require('electron');
const RIG = path.resolve(__dirname);
const real = os.userInfo;
os.userInfo = (...a) => ({ ...real(...a), username: 'wallet-test-' + (process.env.RIG_PROFILE || 'p1') });
const data = path.resolve(app.getPath('userData'));
if (!data.toLowerCase().startsWith(RIG.toLowerCase() + path.sep)) {
  console.error('REFUSED: not a test data folder: ' + data);
  process.exit(9);
}
app.on('browser-window-created', (_e, w) => {
  w.setSkipTaskbar(true);
  w.setPosition(-4000, 50);
  w.on('show', () => w.setPosition(-4000, 50));
});

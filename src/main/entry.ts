import path from 'node:path';
import { app } from 'electron';

// Screen inspection with no window (docs/SCREEN-INSPECTION.md): its own data folder, so it runs beside the
// owner's open app and never touches the live wallet, ledgers or settings. `--user-data-dir=<path>` wins.
const headless = process.argv.includes('--inspect-headless') || process.env.SNM_HEADLESS === '1';
if (headless) {
  const given = process.argv.find(a => a.startsWith('--user-data-dir='))?.slice('--user-data-dir='.length);
  app.setPath('userData', given || path.join(app.getPath('appData'), 'sentinel-node-manager-inspect'));
  app.commandLine.appendSwitch('force-device-scale-factor', '1');
  // A window Chromium thinks nobody sees stops making frames, and every capture returns the last one.
  app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
  app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
  app.commandLine.appendSwitch('disable-renderer-backgrounding');
}

// Choose the profile before importing any wallet, database or background service.
const entry = process.argv.includes('--node-manager-simulation') ? 'simulation.cjs' : 'live.cjs';
require(path.join(__dirname, entry));

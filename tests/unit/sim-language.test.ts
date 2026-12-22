// ─── The Simulation view opens in the chosen language ───
// Journeys in de, ar, ja, ru (safelife 51024224064, 51030401260, 51030426787, 51030454847): the view lives in its own
// partition with its own storage, so it opened in the system language. Main hands the choice over at start.
import fs from 'node:fs';
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp/snm-test', isPackaged: false, getAppPath: () => '/tmp' } }));

import { mainLanguage, setMainLanguage } from '../../src/main/services/main-text';
import { LOCALE_STORAGE_KEY } from '../../src/renderer/src/i18n/config';

describe('Simulation view language', () => {
  it('main keeps the code the window chose, and ignores unknown ones', () => {
    expect(mainLanguage()).toBe('en');
    expect(setMainLanguage('de')).toBe(true);
    expect(mainLanguage()).toBe('de');
    expect(setMainLanguage('xx')).toBe(false);
    expect(mainLanguage()).toBe('de');
  });

  it('the view is started with it, and the preload saves it under the key i18n reads', () => {
    const open = fs.readFileSync('src/main/services/open-simulation.ts', 'utf8');
    expect(open).toMatch(/additionalArguments: \['--sample-node-data', `--ui-language=\$\{mainLanguage\(\)\}`\]/);
    const preload = fs.readFileSync('src/preload/index.ts', 'utf8');
    expect(preload).toContain(`window.localStorage.setItem('${LOCALE_STORAGE_KEY}', chosen)`);
  });
});

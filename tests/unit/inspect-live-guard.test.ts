// ─── Screen inspection never drives or captures secrets of the live wallet window (audit 2026-12-16) ───
import { beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ pageText: '', simulation: undefined as unknown, js: [] as string[], input: [] as unknown[] }));

const contents = {
  executeJavaScript: async (code: string) => {
    h.js.push(code);
    if (code.includes('innerText')) return h.pageText;
    if (code.includes('requestAnimationFrame')) return true;
    if (code.includes('rect(')) return { x: 10, y: 10, width: 10, height: 10 };
    if (code.includes('layout()')) return [];
    if (code.includes('state()')) return { theme: 'dark', language: 'en' };
    if (code.includes('settle()')) return { settled: true, ms: 1 };
    return true;
  },
  sendInputEvent: (e: unknown) => h.input.push(e),
  capturePage: async () => ({ isEmpty: () => false, toBitmap: () => Buffer.from('same'), toPNG: () => Buffer.from('png'), getSize: () => ({ width: 1, height: 1 }) }),
};
const win = { isDestroyed: () => false, webContents: contents, getContentSize: () => [1280, 720] };

vi.mock('electron', () => ({ BrowserWindow: {} }));
vi.mock('../../src/main/services/open-simulation', () => ({
  closeSimulation: vi.fn(), openSimulation: vi.fn(),
  simulationContents: () => h.simulation, simulationDataset: () => (h.simulation ? 'normal' : undefined),
}));
vi.mock('../../src/main/services/app-password', () => ({ isLocked: () => false }));

const { runCommand } = await import('../../src/main/services/inspect/commands');
const PHRASE = 'abandon ability able about above absent absorb abstract absurd abuse access accident';
const live = { window: () => win as never, runDir: 'unused', headless: false };

beforeEach(() => {
  h.pageText = 'Overview 12.5 tDVPN';
  h.simulation = undefined;
  h.js = [];
  h.input = [];
});

it('never clicks or types in the live wallet window', async () => {
  await expect(runCommand(live, 'ui.switch', { selector: 'button.send' })).rejects.toThrow(/simulation only/);
  await expect(runCommand(live, 'ui.focus', { selector: 'input' })).rejects.toThrow(/simulation only/);
  await expect(runCommand(live, 'ui.hover', { selector: 'button.send' })).rejects.toThrow(/simulation only/);
  expect(h.input).toEqual([]);
});

it('clicks inside the simulation and in a headless run', async () => {
  h.simulation = contents;
  await runCommand(live, 'ui.switch', { selector: 'button.tab' });
  expect(h.input.length).toBeGreaterThan(0);
  h.simulation = undefined;
  h.input = [];
  await runCommand({ ...live, headless: true }, 'ui.switch', { selector: 'button.tab' });
  expect(h.input.length).toBeGreaterThan(0);
});

it('captures nothing while a recovery phrase is shown or typed', async () => {
  h.pageText = `Write these words down\n${PHRASE.split(' ').join('\n')}`;
  await expect(runCommand(live, 'ui.screenshot', { inline: true })).rejects.toThrow(/recovery phrase/);
  await expect(runCommand(live, 'ui.inspect', {})).rejects.toThrow(/recovery phrase/);
  h.pageText = 'Overview';
  await expect(runCommand(live, 'ui.screenshot', { inline: true })).resolves.toMatchObject({ png: Buffer.from('png').toString('base64') });
});

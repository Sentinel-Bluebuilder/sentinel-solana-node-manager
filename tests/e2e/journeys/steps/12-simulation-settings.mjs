// Journey 12 (FINAL-TEST-PLAN phase 4): simulation mode in and out; Settings saved, left unsaved, damaged.
// Settings (priority fee field): a change shows "Not saved yet" and survives a visit to another page; Discard puts
// the saved value back; an out-of-range fee holds Save back; Save writes it ("Settings saved", settings.get agrees).
// Simulation: the top bar's Simulation opens the sample view (its own page target, attached here) over the window;
// a fee saved there stays in the sample workspace: after Exit simulation the live app still has its own fee.
// Damaged: the app is closed, settings.json is overwritten with half a JSON object, the app starts again: the last
// save comes back (settings.json.bak), the damaged file is kept aside as settings.json.damaged-*, no onboarding.
// No money: journey 0's throwaway key file is never funded.
import fs from 'node:fs';
import path from 'node:path';
import { attachWhere, pages, sleep } from '../journey.mjs';
import { run as firstStart } from './00-key-file-local-deploy.mjs';

const FEE = 'input[aria-label="Priority fee in micro-lamports per compute unit"]';
const fee = (t) => t.page.js('window.api.settings.get().then((s) => s.priorityFeeMicroLamports)', 15000);
const field = (t) => t.page.js(`document.querySelector(${JSON.stringify(FEE)})?.value ?? null`);
// textContent, not innerText: the tags are upper-cased by CSS (run 50785375276 showed NOT SAVED YET and failed).
const header = (t) => t.page.js(`document.querySelector('.settings-page')?.textContent ?? ''`);
const saveDisabled = (t) => t.page.js(`[...document.querySelectorAll('.settings-page button.btn-primary')].find((b) => b.textContent.includes('Save changes'))?.disabled ?? null`);

async function openSettings(t) {
  await t.click('Settings', { sel: '.nav-item' });
  await t.until(`!!document.querySelector(${JSON.stringify(FEE)})`, 'Settings with the priority fee field', 20000);
}

export async function run(t, ctx) {
  await firstStart(t, ctx);
  await openSettings(t);
  const saved = await fee(t);
  if (String(saved) !== (await field(t))) throw new Error(`Settings shows fee ${await field(t)}, saved is ${saved}`);
  await t.check('settings', { keep: true });

  // Left unsaved: kept across another page, then Discard.
  await t.type(FEE, '1234');
  if (!(await header(t)).includes('Not saved yet')) throw new Error('a changed fee must show "Not saved yet"');
  if ((await saveDisabled(t)) !== false) throw new Error('"Save changes" must be enabled for a valid change');
  await t.check('settings unsaved');
  await t.click('Overview', { sel: '.nav-item' });
  await openSettings(t);
  if ((await field(t)) !== '1234' || !(await header(t)).includes('Not saved yet')) {
    throw new Error(`an unsaved change must survive a visit to Overview: field ${await field(t)}`);
  }
  if ((await fee(t)) !== saved) throw new Error('leaving the page must not save the change');
  await t.check('settings unsaved kept');
  await t.click('Discard', { within: '.settings-page', exact: true });
  if ((await field(t)) !== String(saved) || (await header(t)).includes('Not saved yet')) throw new Error(`Discard must put back ${saved}, field shows ${await field(t)}`);

  // Out of range: Save held back with the reason on the page.
  await t.type(FEE, '99999999');
  const bad = await t.page.js(`document.querySelector(${JSON.stringify(FEE)}).getAttribute('aria-invalid')`);
  if (bad !== 'true' || (await saveDisabled(t)) !== true) throw new Error(`fee 99999999 must be refused before Save: aria-invalid ${bad}, Save disabled ${await saveDisabled(t)}`);
  await t.check('settings fee out of range', { keep: true });
  await t.click('Discard', { within: '.settings-page', exact: true });

  // Saved.
  await t.type(FEE, '4321');
  await t.click('Save changes', { within: '.settings-page' });
  await t.until(`document.querySelector('.settings-page')?.textContent.includes('Settings saved')`, '"Settings saved"', 15000);
  if ((await fee(t)) !== 4321) throw new Error(`after Save the app has fee ${await fee(t)}, want 4321`);
  await t.check('settings saved');

  // Simulation in: the sample view is its own page; a fee saved there stays there.
  const live = t.page;
  if (await live.js('window.api.simulation.active')) throw new Error('the live window says it is the simulation');
  await t.click('Simulation', { sel: 'button[aria-pressed]' });
  const sim = await attachWhere(ctx.port, 'window.api?.simulation?.active === true && !!window.__nmInspect',
    { width: ctx.width, height: ctx.height, what: 'the simulation is active' });
  t.attach(sim);
  await t.until(`[...document.querySelectorAll('button[aria-pressed=true]')].some((b) => b.textContent.includes('Exit simulation'))`, 'Exit simulation in the sample view', 30000);
  await t.check('simulation overview', { keep: true });
  await t.click('My Nodes', { sel: '.nav-item' });
  await t.check('simulation my nodes');
  await openSettings(t);
  await t.check('simulation settings');
  await t.type(FEE, '777');
  await t.click('Save changes', { within: '.settings-page' });
  await t.until(`document.querySelector('.settings-page')?.textContent.includes('Settings saved')`, '"Settings saved" in the simulation', 15000);
  if ((await fee(t)) !== 777) throw new Error(`simulation fee after Save: ${await fee(t)}, want 777`);

  // Simulation out: the live window again, with its own fee.
  await t.click('Exit simulation', { sel: 'button[aria-pressed]', closesPage: true });
  t.attach(live);
  const gone = Date.now() + 30000;
  while ((await pages(ctx.port, 'window.api?.simulation?.active === true')).some((p) => p.value)) {
    if (Date.now() > gone) throw new Error('the simulation view is still open 30 s after Exit simulation');
    await sleep(500);
  }
  await openSettings(t);
  if ((await fee(t)) !== 4321 || (await field(t)) !== '4321') throw new Error(`live fee after the simulation: app ${await fee(t)}, field ${await field(t)}; want 4321 (the simulation's 777 must not leak)`);
  await t.check('live settings after simulation');

  // Damaged settings.json: the last save comes back, the damaged file is kept aside.
  const file = path.join(ctx.profile, 'settings.json');
  if (!fs.existsSync(file + '.bak')) throw new Error('Save left no settings.json.bak to recover from');
  await ctx.relaunch(() => fs.writeFileSync(file, '{"priorityFeeMicroLamports": 43'));
  if (await t.page.js(`!!document.querySelector('[data-onboarding], [role=dialog][aria-modal=true]')`)) throw new Error('a damaged settings.json brought onboarding back');
  await openSettings(t);
  if ((await fee(t)) !== 4321) throw new Error(`after a damaged settings.json the app has fee ${await fee(t)}, want the last save 4321`);
  const kept = fs.readdirSync(ctx.profile).filter((f) => f.startsWith('settings.json.damaged-'));
  if (!kept.length) throw new Error('the damaged settings.json was not kept aside');
  JSON.parse(fs.readFileSync(file, 'utf8'));
  await t.check('settings after damaged file', { keep: true });
}

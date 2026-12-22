// Journey 8 (FINAL-TEST-PLAN phase 4): the app password, by real clicks in the packaged window. Set it (short and
// differing passwords held back), lock, five wrong guesses, the sixth refused even when right until a minute has
// passed, unlock; change it (a wrong present password refused); remove it; set it again, lock, "Forgot password?"
// → Start again → signed out. No money: the wallet is journey 0's unfunded throwaway key file.
// Not here yet: revealing the wallet and node phrases (a key-file wallet has no phrase; needs the create-wallet steps).
import { sleep } from '../journey.mjs';
import { run as firstStart } from './00-key-file-local-deploy.mjs';

const PW = 'journey eight horse battery';
const PW2 = 'journey eight second staple';
const SWITCH = 'Ask for a password at start';

/** Types into the n-th visible input of the topmost `scope` (real click + key input via t.type). */
async function fill(t, scope, n, value) {
  const ok = await t.page.js(`(() => { document.querySelectorAll('[data-j]').forEach((e) => e.removeAttribute('data-j'));
    const s = [...document.querySelectorAll(${JSON.stringify(scope)})].filter((e) => e.getClientRects().length).pop();
    const i = s && [...s.querySelectorAll('input')].filter((e) => e.getClientRects().length)[${n}];
    if (!i) return false; i.setAttribute('data-j', 'x'); return true; })()`);
  if (!ok) throw new Error(`no input #${n} in ${scope}`);
  await t.type('[data-j="x"]', value);
}

const alertText = (t, scope) => t.page.js(`document.querySelector(${JSON.stringify(scope + ' [role=alert]')})?.textContent.trim() ?? ''`);
const switchOn = (t) => t.page.js(`document.querySelector('#settings-app [role=switch][aria-label=${JSON.stringify(SWITCH)}]')?.getAttribute('aria-checked') === 'true'`);

async function openAppSettings(t) {
  await t.click('Settings', { sel: '.nav-item' });
  await t.click('App preferences', { within: 'main', sel: 'button[aria-controls]' });
  await t.until(`!document.querySelector('#settings-app').hidden`, 'App preferences section', 10000);
}

async function setPassword(t, { probe }) {
  await t.click(SWITCH, { within: '#settings-app', sel: '[role=switch]' });
  await t.until(`!!document.querySelector('.ap-dialog')`, 'Set an app password dialog', 10000);
  if (probe) {
    await t.check('set password dialog', { keep: true });
    await fill(t, '.ap-dialog', 0, 'short');
    const s = await t.page.js(`({ bad: !!document.querySelector('.ap-dialog .ap-hint[data-bad]'), save: document.querySelector('.ap-dialog [type=submit]').disabled })`);
    if (!s.bad || !s.save) throw new Error('a 5-character password must be marked short with Save held back: ' + JSON.stringify(s));
    await fill(t, '.ap-dialog', 0, PW);
    await fill(t, '.ap-dialog', 1, PW + 'x');
    const d = { text: await alertText(t, '.ap-dialog'), save: await t.page.js(`document.querySelector('.ap-dialog [type=submit]').disabled`) };
    if (!/differ/.test(d.text) || !d.save) throw new Error('differing passwords must be said with Save held back: ' + JSON.stringify(d));
    await t.check('set password differing');
  } else {
    await fill(t, '.ap-dialog', 0, PW);
  }
  await fill(t, '.ap-dialog', 1, PW);
  await t.click('Save', { within: '.ap-dialog', exact: true });
  await t.until(`!document.querySelector('.ap-dialog')`, 'password saved (dialog closed)', 60000);
  if (!(await switchOn(t))) throw new Error('password saved but the switch is not on');
}

async function lockNow(t) {
  await t.click('Lock now', { within: '#settings-app' });
  await t.until(`!!document.querySelector('main.ap-lock')`, 'lock screen', 20000);
  await t.settle();
}

/** One guess on the lock screen; returns the refusal text, '' when the app opened. */
async function guess(t, password) {
  await fill(t, 'main.ap-lock', 0, password);
  await t.click('Unlock', { within: 'main.ap-lock', exact: true });
  await t.until(`!document.querySelector('main.ap-lock') || (document.querySelector('main.ap-lock input')?.value === '' && !!document.querySelector('main.ap-lock [role=alert]')?.textContent.trim())`,
    'unlock answer', 60000);
  return t.page.js(`document.querySelector('main.ap-lock') ? document.querySelector('main.ap-lock [role=alert]').textContent.trim() : ''`);
}

export async function run(t, ctx) {
  await firstStart(t, ctx);
  await openAppSettings(t);
  if (await switchOn(t)) throw new Error('a fresh profile must start without an app password');
  await t.check('app preferences, no password');

  // Set, lock.
  await setPassword(t, { probe: true });
  await t.check('password on', { keep: true });
  await lockNow(t);
  await t.check('lock screen', { keep: true });

  // Five wrong guesses, then even the right one waits a minute.
  for (let i = 1; i <= 5; i++) {
    const said = await guess(t, 'not the password ' + i);
    if (said !== 'Wrong password.') throw new Error(`wrong guess ${i}: want "Wrong password.", got "${said}"`);
  }
  await t.check('lock screen after wrong guesses');
  const held = await guess(t, PW);
  if (!/Too many wrong passwords/.test(held)) throw new Error(`sixth guess (right) must wait: got "${held || 'unlocked'}"`);
  await t.check('too many guesses', { keep: true });
  await sleep(61_000);
  const opened = await guess(t, PW);
  if (opened) throw new Error(`right password after the wait refused: "${opened}"`);
  await t.until(`!!document.querySelector('.nav-item')`, 'app after unlock', 30000);
  await t.check('unlocked');

  // Change: a wrong present password is refused, then the right one changes it.
  await openAppSettings(t);
  await t.click('Change password', { within: '#settings-app' });
  await t.until(`!!document.querySelector('.ap-dialog')`, 'change dialog', 10000);
  await fill(t, '.ap-dialog', 0, 'not the present one');
  await fill(t, '.ap-dialog', 1, PW2);
  await fill(t, '.ap-dialog', 2, PW2);
  await t.click('Save', { within: '.ap-dialog', exact: true });
  await t.until(`/Wrong password/.test(document.querySelector('.ap-dialog [role=alert]')?.textContent ?? '')`, 'wrong present password refused', 60000);
  await t.check('change refused', { keep: true });
  await fill(t, '.ap-dialog', 0, PW);
  await t.click('Save', { within: '.ap-dialog', exact: true });
  await t.until(`!document.querySelector('.ap-dialog')`, 'password changed', 60000);

  // Remove with the new password.
  await t.click(SWITCH, { within: '#settings-app', sel: '[role=switch]' });
  await t.until(`!!document.querySelector('.ap-dialog')`, 'remove dialog', 10000);
  await t.check('remove dialog');
  await fill(t, '.ap-dialog', 0, PW2);
  await t.click('Remove', { within: '.ap-dialog', exact: true });
  await t.until(`!document.querySelector('.ap-dialog')`, 'password removed', 60000);
  if (await switchOn(t)) throw new Error('password removed but the switch is still on');

  // Set again, lock, forget: the app starts again signed out.
  await setPassword(t, { probe: false });
  await lockNow(t);
  await t.click('Forgot password?', { within: 'main.ap-lock' });
  await t.check('forgot password', { keep: true });
  await t.click('Start again', { within: 'main.ap-lock', exact: true });
  await t.until(`!document.querySelector('main.ap-lock')`, 'app after Start again', 30000);
  await t.until(`document.body.innerText.includes('Use a key file') || !!document.querySelector('[role=dialog][aria-modal=true]')`, 'signed-out wallet setup', 30000);
  const signedOut = await t.page.js(`document.body.innerText.includes('Use a key file')`);
  if (!signedOut) throw new Error('after Start again the wallet setup must show (signed out); visible: ' + (await t.visible()).join(' | '));
  await t.check('signed out after forget', { keep: true });
}

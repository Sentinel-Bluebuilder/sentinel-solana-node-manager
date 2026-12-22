// Journey 18, part 3a (FINAL-TEST-PLAN phase 4, "alerts of docs/ALERTS.md"): the confirm dialogs and toasts a user
// meets without money, checked against the ALERTS.md rules in the real window.
// Confirm dialogs (ConfirmModal): a destructive one (Log out, danger) is an alertdialog that starts on its typed field,
//   and Escape, a click beside it and Cancel each leave the wallet in place. A harmless one (Manage Docker, Clean up,
//   info) starts on its confirm button; Escape answers no (nothing runs, no toast), Enter on it answers yes.
// Advice works (rule 3): Stop all is held back with the reason when no node runs.
// Toasts (Toast.tsx, ALERTS "Toasts"): a success toast leaves after about 5 s; a pointer resting on the stack stops its
//   clock, and it leaves a few seconds after the pointer goes.
// Not here: deploy cancelled / app closed before payment (chaos-lane.mjs rounds cancelDeploy, cutDeploy: they need a
// funded wallet), removal cut at each stage (lanes).
import { sleep } from '../journey.mjs';
import { run as firstStart } from './00-key-file-local-deploy.mjs';

const address = (t) => t.page.js('window.api.wallet.get().then((w) => w?.address ?? null)', 15000);
const dialog = (t) => t.page.js(`(() => { const d = document.querySelector('.confirm[role=alertdialog]'); if (!d) return null;
  const a = document.activeElement; return { tone: d.dataset.tone, label: d.getAttribute('aria-label'), modal: d.getAttribute('aria-modal'),
  focus: a ? (a.tagName === 'INPUT' ? 'input' : (a.textContent || '').trim()) : null, inside: !!a && d.contains(a) }; })()`);
const PRUNE_TOAST = `[...document.querySelectorAll('.toast')].find((e) => /Nothing to prune|Prune complete/.test(e.textContent))`;

// A real Enter key carries the character "\r": without it CDP sends no keypress, so a focused button is never
// activated (ConfirmModal leaves Enter on a button to the button's own native click).
async function key(t, name, code, vk) {
  const text = name === 'Enter' ? { text: '\r', unmodifiedText: '\r' } : {};
  for (const type of ['keyDown', 'keyUp']) await t.page.send('Input.dispatchKeyEvent', { type, key: name, code, windowsVirtualKeyCode: vk, ...(type === 'keyDown' ? text : {}) });
  await t.settle();
}
const pointerAway = async (t) => t.page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 2, y: await t.page.js('window.innerHeight - 2') });

async function closed(t, how) {
  await t.until(`!document.querySelector('.confirm[role=alertdialog]')`, `confirm dialog closed by ${how}`, 5000);
}

/** Opens Clean up's question and checks its shape. */
async function askPrune(t) {
  await t.click('Clean up', { within: '.docker-console' });
  await t.until(`!!document.querySelector('.confirm[role=alertdialog]')`, 'Clean up question', 10000);
  const d = await dialog(t);
  if (d.tone !== 'info' || d.label !== 'Prune dangling images?' || d.focus !== 'Prune now') {
    throw new Error(`Clean up must ask an info question that starts on "Prune now": ${JSON.stringify(d)}`);
  }
}

/** Waits for the prune toast; returns when it appeared (ms). */
async function pruneToast(t) {
  await t.until(`!!${PRUNE_TOAST}`, 'prune result toast', 120000);
  const at = Date.now();
  const tone = await t.page.js(`${PRUNE_TOAST}.dataset.tone`);
  if (tone !== 'success') throw new Error(`the prune result toast has tone ${tone}, want success`);
  return at;
}

export async function run(t, ctx) {
  await firstStart(t, ctx);
  const me = await address(t);
  if (!me) throw new Error('no wallet after the key file import');

  // ─── A destructive question: Log out ───
  const askLogout = async () => {
    await t.click('Log out', { sel: '.nav-item' });
    await t.until(`!!document.querySelector('.confirm[role=alertdialog]')`, 'Log out question', 10000);
  };
  await askLogout();
  const d = await dialog(t);
  if (d.tone !== 'danger' || d.modal !== 'true' || d.focus !== 'input' || !d.inside) {
    throw new Error(`Log out must be a modal danger question starting on its LOGOUT field: ${JSON.stringify(d)}`);
  }
  const held = await t.page.js(`[...document.querySelectorAll('.confirm-actions button')].find((b) => b.textContent.trim() === 'Log out')?.disabled === true`);
  if (!held) throw new Error('"Log out" must be held back until LOGOUT is typed');
  await t.check('alert log out question', { keep: true });
  await key(t, 'Escape', 'Escape', 27);
  await closed(t, 'Escape');
  if ((await address(t)) !== me) throw new Error('Escape on the Log out question changed the wallet');

  await askLogout();
  await t.page.clickAt({ x: (await t.page.js('window.innerWidth')) / 2 - 2, y: (await t.page.js('window.innerHeight')) - 8, width: 4, height: 4 });
  await closed(t, 'a click beside it');
  if ((await address(t)) !== me) throw new Error('a click beside the Log out question changed the wallet');

  await askLogout();
  await t.click('Cancel', { within: '.confirm-actions', exact: true });
  await closed(t, 'Cancel');
  if ((await address(t)) !== me) throw new Error('Cancel on the Log out question changed the wallet');
  await t.check('alert log out cancelled');

  // ─── Manage Docker: advice that works, a harmless question, toasts ───
  await t.click('Manage Docker', { sel: '.nav-item' });
  await t.until(`!!document.querySelector('.docker-console') || !!document.querySelector('.docker-page')`, 'Manage Docker page', 60000);
  const consoleShown = await t.page.js(`!!document.querySelector('.docker-console')`);
  // The macOS journeys runner has no Docker (journeys.yml sets JOURNEY_NO_DOCKER=1 there): check the Docker-off page
  // instead. Clean up and its toasts are shared renderer code, covered by the Linux and Windows rows.
  if (process.env.JOURNEY_NO_DOCKER === '1') {
    if (consoleShown) throw new Error('JOURNEY_NO_DOCKER=1 but Manage Docker shows Docker running');
    await t.check('docker off page', { keep: true });
    console.log('skip  Clean up question and toasts: no Docker on this runner (JOURNEY_NO_DOCKER=1)');
    return;
  }
  // A hosted Windows runner's Docker runs Windows containers only (or there is no Docker Desktop at all). Since 928e0c6 the
  // app refuses such an engine and names why (journeys run 50893173074): accept that page when it names the reason.
  if (!consoleShown && process.platform === 'win32') {
    const page = await t.page.js(`document.querySelector('.docker-page')?.textContent ?? ''`);
    if (!/Docker is running Windows containers|Docker Desktop is needed|Docker Desktop isn.t ready/.test(page)) {
      throw new Error(`Manage Docker is off on Windows without naming why: ${page.slice(0, 200)}`);
    }
    await t.check('docker off page', { keep: true });
    console.log('skip  Clean up question and toasts: no Linux Docker on this Windows runner (page names why)');
    return;
  }
  if (!consoleShown) throw new Error('Manage Docker says Docker is off, but this runner has Docker running');
  await t.until(`[...document.querySelectorAll('.docker-console button')].some((b) => b.textContent.includes('Stop all'))`, 'Stop all button', 20000);
  const stopAll = await t.page.js(`(() => { const b = [...document.querySelectorAll('.docker-console button')].find((e) => e.textContent.includes('Stop all')); return { disabled: b.disabled, title: b.title }; })()`);
  if (!stopAll.disabled || stopAll.title !== 'No node is running.') throw new Error(`with no node running, Stop all must be held back and say why: ${JSON.stringify(stopAll)}`);

  await askPrune(t);
  await t.check('alert clean up question', { keep: true });
  await key(t, 'Escape', 'Escape', 27);
  await closed(t, 'Escape');
  await sleep(2500);
  if (await t.page.js(`!!${PRUNE_TOAST}`)) throw new Error('Escape on Clean up still ran the prune');

  // Yes by click; the toast leaves by itself after about 5 s (pointer away from the stack).
  await askPrune(t);
  await t.click('Prune now', { within: '.confirm-actions', exact: true });
  await pointerAway(t);
  const shown = await pruneToast(t);
  await t.check('alert prune toast');
  await t.until(`!${PRUNE_TOAST}`, 'prune toast gone by itself', 15000);
  const life = Date.now() - shown;
  if (life < 3500 || life > 8000) throw new Error(`a success toast must stay about 5 s, this one stayed ${life} ms`);

  // Yes by Enter on the focused confirm button; a pointer on the toast holds it.
  await askPrune(t);
  await key(t, 'Enter', 'Enter', 13);
  await closed(t, 'Enter');
  await pruneToast(t);
  const box = await t.page.js(`(() => { const r = ${PRUNE_TOAST}.querySelector('.toast-main').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  await t.page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x, y: box.y });
  await sleep(9000);
  if (!(await t.page.js(`!!${PRUNE_TOAST}`))) throw new Error('a toast under the pointer left after 9 s: its clock must stand still while it is pointed at');
  await t.check('alert toast held by the pointer', { keep: true });
  await pointerAway(t);
  const off = Date.now();
  await t.until(`!${PRUNE_TOAST}`, 'held toast gone after the pointer left', 15000);
  if (Date.now() - off > 8000) throw new Error(`the held toast stayed ${Date.now() - off} ms after the pointer left`);
}

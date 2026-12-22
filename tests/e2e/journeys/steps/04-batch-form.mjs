// Journey 4, part 1 (FINAL-TEST-PLAN phase 4, "Batch deploy of 10 rows (ports on the runner) with one failing; Stop;
// leave the page and return"): everything up to the money, driven by real clicks in Deploy via SSH -> Batch.
// The runner is every server (sshd on 22 takes the runner's key, ssh-self.sh).
//   a CSV with a bad node port           -> "Nothing was imported", the text stays open for correction
//   10 lines (9 good, 1 on closed port)  -> "10 hosts loaded", Hosts (10), one page
//   Test all with no credentials         -> "Credentials missing", nothing tested
//   key set on each row (its own dialog) -> every row shows Key
//   Test all                             -> 9 rows log in (127.0.0.1 is then held back as not public: Ports closed,
//                                           with Deploy anyway), row 10 fails with "does not answer over SSH";
//                                           Deploy all cannot be pressed while a row has failed
//   remove the failed row, Deploy anyway on the 9 -> Deploy all (9) is enabled
//   Deploy all on the unfunded journey wallet -> refused with "Not enough in the wallet", nothing queued, no Stop
//   leave for My Nodes and come back      -> the 9 rows, their keys and their verdicts are still there
// and no login is saved. Stop during a running batch and a deploy that fails half-way need money: part 2, lanes.
import fs from 'node:fs';
import { run as firstStart } from './00-key-file-local-deploy.mjs';

const q = JSON.stringify;
const PAGE = '.batch-page';
const PASTE = `${PAGE} textarea[placeholder^="1.2.3.4"]`;
const CREDS = '[role=dialog][aria-label="Per-host credentials"]';
const ROWS = `[...document.querySelectorAll('${PAGE} .list-scroll > .grid')].filter((r) => !r.classList.contains('list-sticky-header'))`;

export async function run(t, ctx) {
  const user = process.env.JOURNEY_SSH_USER, keyFile = process.env.JOURNEY_SSH_KEY;
  await firstStart(t, ctx);
  if (!user || !keyFile) {
    console.log('skip  journey 04 batch form: JOURNEY_SSH_USER / JOURNEY_SSH_KEY not set (ssh-self.sh runs on the Linux runner only)');
    return;
  }
  const key = fs.readFileSync(keyFile, 'utf8');

  /** Every row as the user sees it: host, the credentials button, the status column and the full reason line. */
  const rows = () => t.page.js(`${ROWS}.map((r) => ({ host: r.children[0].value, sshPort: r.children[1].value, moniker: r.children[3].value,
    creds: r.children[6].textContent.replace(/check_circle|add/g, '').trim(), status: r.children[7].querySelector('span')?.textContent.trim() ?? '',
    detail: r.children[9]?.textContent.trim() ?? '' }))`);
  /** Where the element sits and what a pointer at its centre would hit: itself, a toast, or something else. */
  const aim = (expr) => t.page.js(`(() => { const e = ${expr}; if (!e || e.disabled) return null; e.scrollIntoView({ block: 'nearest' });
      const r = e.getBoundingClientRect(); const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      const hit = !top || e.contains(top) ? 'self' : top.closest('.toast') ? 'toast'
        : (top.closest('[role=dialog]')?.getAttribute('aria-label') ?? top.className ?? top.tagName);
      return { x: r.left, y: r.top, width: r.width, height: r.height, hit: String(hit) }; })()`);
  /** Real pointer click on the element an expression returns. Toasts over it are closed first with their
   *  Dismiss button, as a user would; anything else on top fails with its name instead of a silent miss. */
  const clickEl = async (expr, what) => {
    let box = await aim(expr);
    for (let i = 0; box?.hit === 'toast' && i < 10; i++) {
      await t.page.js(`document.querySelector('.toast .toast-x')?.click()`);
      await t.settle();
      box = await aim(expr);
    }
    if (!box) throw new Error(`nothing to click for ${what}; visible: ${(await t.visible()).join(' | ')}`);
    if (box.hit !== 'self') throw new Error(`${what} is covered by ${q(box.hit)}; visible: ${(await t.visible()).join(' | ')}`);
    await t.page.clickAt(box);
    await t.settle();
  };
  /** Types into a field the way a user does: focus, select all, type. */
  const typeInto = async (sel, value) => {
    const ok = await t.page.js(`(() => { const e = [...document.querySelectorAll(${q(sel)})].pop(); if (!e) return false;
      e.scrollIntoView({ block: 'nearest' }); e.focus(); document.execCommand('selectAll'); return true; })()`);
    if (!ok) throw new Error(`no field ${sel}; visible: ${(await t.visible()).join(' | ')}`);
    await t.page.send('Input.insertText', { text: value });
    await t.settle();
  };
  const toasts = () => t.page.js(`[...document.querySelectorAll('.toast')].map((e) => e.textContent.replace(/\\s+/g, ' ').trim())`);
  const waitToast = async (words, what, ms = 15000) => {
    await t.until(`[...document.querySelectorAll('.toast')].some((e) => e.textContent.replace(/\\s+/g, ' ').includes(${q(words)}))`, `${what} (toast "${words}")`, ms)
      .catch(async (err) => { throw new Error(`${err.message}; toasts: ${q(await toasts())}`); });
  };
  const deployButton = () => t.page.js(`(() => { const b = [...document.querySelectorAll('${PAGE} button.btn-primary')].find((e) => /Deploy/.test(e.textContent) && !e.style.pointerEvents);
    return b ? { text: b.textContent.replace(/arrow_forward/g, '').trim(), disabled: b.disabled } : null; })()`);
  const stopShown = () => t.page.js(`[...document.querySelectorAll('${PAGE} button')].some((b) => /^stop\\s*(Stop|Stopping)/.test(b.textContent.trim()))`);

  await t.click('Deploy via SSH', { sel: '.nav-item' });
  await t.click('Batch', { sel: 'button', exact: false });
  await t.until(`!!document.querySelector('${PAGE}')`, 'Batch page', 15000);
  await t.check('batch opened', { keep: true });

  // ─── Import: a bad line refuses the whole paste and keeps it for correction ───
  await t.click('Import CSV', { within: PAGE });
  const bad = `127.0.0.1, ${user}, 22, jb-bad1, 41000\n127.0.0.1, ${user}, 22, jb-bad2, 70000`;
  await typeInto(PASTE, bad);
  await t.click('Import & replace rows', { within: PAGE });
  await waitToast('Nothing was imported', 'bad node port refused');
  const badText = (await toasts()).find((s) => s.includes('Nothing was imported'));
  if (!/Line 2/.test(badText) || !badText.includes('70000')) throw new Error(`the refusal must name line 2 and 70000, got ${q(badText)}`);
  if ((await t.page.js(`document.querySelector(${q(PASTE)})?.value`)) !== bad) throw new Error('the refused text must stay open for correction');
  await t.check('batch csv refused', { keep: true });

  // ─── Import 10 hosts: 9 on the runner's sshd, the 10th on a port nobody listens on ───
  const lines = Array.from({ length: 10 }, (_, i) => `127.0.0.1, ${user}, ${i === 9 ? 2223 : 22}, jb-${String(i + 1).padStart(2, '0')}, ${41000 + i * 10}`);
  await typeInto(PASTE, lines.join('\n'));
  await t.click('Import & replace rows', { within: PAGE });
  await waitToast('10 hosts loaded', 'ten hosts imported');
  let now = await rows();
  if (now.length !== 10 || now[9].sshPort !== '2223' || now[0].moniker !== 'jb-01') throw new Error(`the 10 imported rows must all show on one page in order, got ${q(now)}`);
  if (!(await t.page.js(`document.querySelector('${PAGE}').textContent.includes('Hosts (10)')`))) throw new Error('the list title must say Hosts (10)');
  await t.check('batch 10 rows', { keep: true });

  // ─── Test all with no credentials: refused, nothing starts ───
  await t.click('Test all SSH', { within: PAGE });
  await waitToast('10 hosts need a key or password', 'credentials missing');
  now = await rows();
  if (now.some((r) => r.status !== 'Idle')) throw new Error(`Test all without credentials must test nothing, rows: ${q(now.map((r) => r.status))}`);

  // ─── A key on each row, each through its own credentials dialog ───
  for (let i = 0; i < 10; i++) {
    await clickEl(`${ROWS}[${i}].children[6]`, `credentials of row ${i + 1}`);
    await t.until(`!!document.querySelector(${q(CREDS)})`, `credentials dialog of row ${i + 1}`, 10000);
    if (i === 0) await t.check('batch credentials dialog', { keep: true });
    await typeInto(`${CREDS} textarea`, key);
    await t.click('Done', { within: CREDS, exact: true });
    await t.until(`!document.querySelector(${q(CREDS)})`, `credentials dialog of row ${i + 1} closed`, 10000);
  }
  now = await rows();
  if (now.some((r) => r.creds !== 'Key')) throw new Error(`every row must show its key as set, got ${q(now.map((r) => r.creds))}`);

  // ─── Test all: nine logins pass, the closed port fails, and the batch cannot deploy around a failure ───
  await t.click('Test all SSH', { within: PAGE });
  await t.until(`${ROWS}.every((r) => !/Testing/.test(r.children[7].textContent))`, 'every row tested', 300000);
  now = await rows();
  for (const r of now.slice(0, 9)) {
    const held = r.status === 'Ports closed' && r.detail.includes('127.0.0.1 is not a public address') && r.detail.includes('Deploy anyway');
    if (r.status !== 'SSH OK' && !held) throw new Error(`${r.moniker} (runner key, port 22) must log in, got ${q(r)}`);
  }
  if (now[9].status !== 'Test failed' || !now[9].detail.includes('does not answer over SSH')) throw new Error(`jb-10 on closed port 2223 must fail with "does not answer over SSH", got ${q(now[9])}`);
  console.log(`info  tested: ${now.map((r) => `${r.moniker} ${r.status}`).join(', ')}`);
  let deploy = await deployButton();
  if (!deploy?.disabled) throw new Error(`Deploy all must be held back while a row has failed, got ${q(deploy)}`);
  await t.check('batch tested one failed', { keep: true });

  // ─── Leave the failed row out, accept the closed ports, then Deploy all on an unfunded wallet ───
  await clickEl(`${ROWS}[9].children[8]`, 'remove jb-10');
  now = await rows();
  if (now.length !== 9 || now.some((r) => r.moniker === 'jb-10')) throw new Error(`removing jb-10 must leave the other 9, got ${q(now.map((r) => r.moniker))}`);
  for (let i = 0; i < 9; i++) {
    const more = await t.page.js(`[...document.querySelectorAll('${PAGE} .dl-text-action')].some((b) => b.textContent.trim() === 'Deploy anyway')`);
    if (!more) break;
    await t.click('Deploy anyway', { within: PAGE, sel: '.dl-text-action', exact: true });
  }
  now = await rows();
  if (now.some((r) => r.status !== 'SSH OK')) throw new Error(`after Deploy anyway every row must be ready, got ${q(now.map((r) => r.status))}`);
  deploy = await deployButton();
  if (!deploy || deploy.disabled || !deploy.text.includes('Deploy all (9)')) throw new Error(`Deploy all (9) must be enabled now, got ${q(deploy)}`);
  await t.check('batch ready 9', { keep: true });
  await t.click('Deploy all (9)', { within: PAGE, sel: 'button.btn-primary' });
  await waitToast('Not enough in the wallet', 'unfunded batch refused');
  const funds = (await toasts()).find((s) => s.includes('Not enough in the wallet'));
  if (!funds.includes('9 nodes need')) throw new Error(`the refusal must count the 9 nodes, got ${q(funds)}`);
  now = await rows();
  if (now.some((r) => r.status !== 'SSH OK')) throw new Error(`a refused batch must queue nothing, rows: ${q(now.map((r) => r.status))}`);
  if (await stopShown()) throw new Error('a refused batch must not show Stop');
  await t.check('batch refused unfunded', { keep: true });

  // ─── Leave the page and come back: the list, keys and verdicts stay ───
  await t.click('My Nodes', { sel: '.nav-item' });
  await t.until(`!document.querySelector('${PAGE}')`, 'left the batch page', 10000);
  await t.click('Deploy via SSH', { sel: '.nav-item' });
  if (!(await t.page.js(`!!document.querySelector('${PAGE}')`))) await t.click('Batch', { sel: 'button', exact: false });
  await t.until(`!!document.querySelector('${PAGE}')`, 'Batch page again', 15000);
  const back = await rows();
  if (q(back) !== q(now)) throw new Error(`leaving and returning must keep the rows as they were:\n before ${q(now)}\n after  ${q(back)}`);
  deploy = await deployButton();
  if (!deploy || deploy.disabled || !deploy.text.includes('Deploy all (9)')) throw new Error(`Deploy all (9) must still be ready after returning, got ${q(deploy)}`);
  await t.check('batch after return', { keep: true });

  // Testing and a refused deploy are not deploys: nothing may be remembered from them.
  const saved = await t.page.js('window.api.nodes.savedLogins()');
  if (saved.length) throw new Error(`the batch saved a login without a deploy: ${q(saved.map((s) => `${s.username}@${s.host}:${s.port}`))}`);
}

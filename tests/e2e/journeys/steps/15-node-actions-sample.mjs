// Journey 15, part 1 (FINAL-TEST-PLAN phase 4, "Node page actions one by one"): the recovery actions of a node page,
// clicked in the window on the simulation's sample nodes (no money: journey 0's throwaway key is never funded).
// A node's state is set the way the inspect boot route sets it (window.api.simulation.setNodeState), then the user
// path: My Nodes, Refresh, click the node's name.
// - Remote node, removal stuck at close: "Retry now" and "Continue without the server" both shown. The confirm
//   question opens; Cancel leaves the node as it was (no toast). Retry now -> "Removal step completed", the page
//   then waits for the bond: Withdraw bond shown but held back while the bond is locked.
// - Another remote node, same state: Continue without the server -> confirm -> "Continuing removal without the
//   server"; the button leaves and the page waits for the bond.
// - Local node, same state: no "Continue without the server"; Retry now -> "Could not continue removal" with the
//   reason, and the node stays stuck.
// - Bond unlocked: Withdraw bond enabled (not clicked: the sample has no bond to withdraw; part 2 on lanes does it).
// - Healthy node: Inspect answers "Users can find it" / "Reachable" on the page.
// Part 2 (money, lanes): redeem, re-list, publish specs, close a session, paid self-test, test escrow reclaim, sweep
// test channels, a real Withdraw bond, watched nodes.
import { attachWhere } from '../journey.mjs';
import { run as firstStart } from './00-key-file-local-deploy.mjs';

// Every toast since the recorder started: a success toast leaves after 5 s, a click's settle can outlast it (journey 17).
const RECORD = `(() => {
  if (window.__j15Toasts) return;
  window.__j15Toasts = [];
  const seen = new WeakSet();
  const scan = () => document.querySelectorAll('.toast-title').forEach((e) => {
    if (seen.has(e)) return;
    seen.add(e);
    window.__j15Toasts.push(e.textContent.trim() + ' | ' + (e.nextElementSibling?.textContent.trim() ?? ''));
  });
  scan();
  new MutationObserver(scan).observe(document.body, { childList: true, subtree: true, characterData: true });
})()`;
const toasts = (t) => t.page.js(`(window.__j15Toasts ?? []).slice()`);
async function toastAfter(t, before, title, what, ms = 30000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const hit = (await toasts(t)).slice(before).find((s) => s.startsWith(title + ' |'));
    if (hit) return hit;
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`timed out (${ms / 1000} s) waiting for ${what}; toasts since the click: ${JSON.stringify((await toasts(t)).slice(before))}`);
}

const q = JSON.stringify;
// The name inside the row's open button: the button's own text starts with its icon ligature ("dns").
const NAME = '.nd-node-open .node-name-label';
const button = (t, label) => t.page.js(`(() => { const b = [...document.querySelectorAll('main button')]
  .filter((e) => e.getClientRects().length).find((e) => e.textContent.replace(/\\s+/g, ' ').trim().endsWith(${q(label)}));
  return b ? { disabled: b.disabled } : null; })()`);
const dialogOpen = (t) => t.page.js(`!!document.querySelector('.confirm[role=alertdialog]')`);

async function openNode(t, node) {
  await t.click('My Nodes', { sel: '.nav-item' });
  // The button's text is its icon ligature then the label ("refreshRefresh"): match the end, click the shortest.
  await t.until(`[...document.querySelectorAll('main button')].some((b) => b.textContent.trim().endsWith('Refresh') && !b.disabled)`, 'My Nodes Refresh', 30000);
  await t.click('Refresh', { within: 'main' });
  await t.until(`[...document.querySelectorAll(${q(NAME)})].some((b) => b.textContent.trim() === ${q(node.moniker)})`, `${node.moniker} on My Nodes`, 30000);
  await t.click(node.moniker, { sel: NAME, exact: true });
  await t.until(`!!document.querySelector('.workspace-head')`, `the node page of ${node.moniker}`, 20000);
  // Inspect and the removal recovery (Retry now, Continue without the server, Withdraw bond) live in the full
  // panel under the node's Settings > General; Overview shows only the compact one.
  await t.click('Settings', { sel: '.workspace-nav button' });
  await t.click('General', { sel: '.workspace-settings-nav button', exact: true });
  await t.until(`!!document.querySelector('.workspace-general')`, `Settings > General of ${node.moniker}`, 20000);
}

async function setState(t, node, state) {
  await t.page.js(`window.api.simulation.setNodeState(${q(node.id)}, ${q(state)}).then(() => true)`, 15000);
  await openNode(t, node);
}

export async function run(t, ctx) {
  await firstStart(t, ctx);
  const live = t.page;
  await t.click('Simulation', { sel: 'button[aria-pressed]' });
  const sim = await attachWhere(ctx.port, 'window.api?.simulation?.active === true && !!window.__nmInspect',
    { width: ctx.width, height: ctx.height, what: 'the simulation is active' });
  t.attach(sim);
  await t.until(`[...document.querySelectorAll('button[aria-pressed=true]')].some((b) => b.textContent.includes('Exit simulation'))`, 'Exit simulation in the sample view', 30000);
  await t.page.js(RECORD);

  // Sample nodes the user can see on My Nodes page 1, by unique name, none being removed.
  await t.click('My Nodes', { sel: '.nav-item' });
  await t.until(`document.querySelectorAll('.nd-node-open').length > 0`, 'sample nodes on My Nodes', 30000);
  const shown = await t.page.js(`[...document.querySelectorAll(${q(NAME)})].map((b) => b.textContent.trim())`);
  const all = await t.page.js('window.api.nodes.list()', 15000);
  const unique = all.filter((n) => !n.removalStage && shown.includes(n.moniker) && all.filter((m) => m.moniker === n.moniker).length === 1);
  const remote = unique.filter((n) => n.target === 'remote' && n.host);
  const local = unique.filter((n) => n.target === 'local');
  if (remote.length < 3 || local.length < 1) throw new Error(`need 3 remote and 1 local sample node on page 1; have ${remote.length} remote, ${local.length} local (${shown.length} shown)`);
  const [r1, r2, r3] = remote;
  const l1 = local[0];
  console.log(`info  sample nodes: remote ${r1.moniker}, ${r2.moniker}, ${r3.moniker}; local ${l1.moniker}`);

  // Healthy node: Inspect.
  await openNode(t, r3);
  // The button's text is its icon ligature then the label ("fact_checkInspect").
  await t.click('Inspect', { sel: '.workspace-general button' });
  await t.until(`document.querySelector('main')?.textContent.includes('Users can find it')`, 'the Inspect answer on the node page', 20000);
  await t.check('inspect answer', { keep: true });

  // Remote, stuck at close: Cancel, then Retry now.
  await setState(t, r1, 'retry');
  await t.until(`[...document.querySelectorAll('main button')].some((b) => b.textContent.includes('Retry now'))`, 'Retry now on a stuck removal', 20000);
  if (!(await button(t, 'Continue without the server'))) throw new Error('a stuck remote removal must offer "Continue without the server"');
  await t.check('remote removal stuck', { keep: true });
  let before = (await toasts(t)).length;
  await t.click('Continue without the server', { within: 'main' });
  await t.until(`!!document.querySelector('.confirm[role=alertdialog]')`, 'the "Continue removal without the server?" question', 10000);
  const question = await t.page.js(`document.querySelector('.confirm[role=alertdialog]').textContent`);
  if (!question.includes('Continue removal without the server?') || !question.includes('Uncollected payments are lost')) {
    throw new Error(`the question must say what is lost: ${question.slice(0, 300)}`);
  }
  await t.check('continue without server question', { keep: true });
  await t.click('Cancel', { within: '.confirm-actions', exact: true });
  await t.until(`!document.querySelector('.confirm[role=alertdialog]')`, 'the question closed by Cancel', 5000);
  if ((await toasts(t)).length !== before) throw new Error(`Cancel must do nothing; toasts: ${JSON.stringify((await toasts(t)).slice(before))}`);
  const still = await t.page.js(`window.api.nodes.get(${q(r1.id)})`, 15000);
  if (still?.serverGone || still?.removalStage !== 'close') throw new Error(`Cancel changed the node: stage ${still?.removalStage}, serverGone ${still?.serverGone}`);

  before = (await toasts(t)).length;
  await t.click('Retry now', { within: 'main' });
  await toastAfter(t, before, 'Removal step completed', '"Removal step completed" after Retry now');
  await t.until(`[...document.querySelectorAll('main button')].some((b) => b.textContent.includes('Withdraw bond'))`, 'Withdraw bond after the retry', 20000);
  const locked = await button(t, 'Withdraw bond');
  if (locked?.disabled !== true) throw new Error('Withdraw bond must wait while the bond is still locked');
  if (await button(t, 'Retry now')) throw new Error('Retry now is still shown after a successful retry');
  await t.check('waiting for bond after retry', { keep: true });

  // Another remote: Continue without the server, confirmed.
  await setState(t, r2, 'retry');
  await t.until(`[...document.querySelectorAll('main button')].some((b) => b.textContent.includes('Continue without the server'))`, 'Continue without the server', 20000);
  before = (await toasts(t)).length;
  await t.click('Continue without the server', { within: 'main' });
  await t.until(`!!document.querySelector('.confirm[role=alertdialog]')`, 'the question', 10000);
  await t.click('Continue without the server', { within: '.confirm-actions', exact: true });
  await toastAfter(t, before, 'Continuing removal without the server', '"Continuing removal without the server"');
  await t.until(`![...document.querySelectorAll('main button')].some((b) => b.textContent.includes('Continue without the server'))`, 'the button gone after confirming', 20000);
  const gone = await t.page.js(`window.api.nodes.get(${q(r2.id)})`, 15000);
  if (!gone?.serverGone || gone?.removalStage !== 'unbonding') throw new Error(`after confirming: stage ${gone?.removalStage}, serverGone ${gone?.serverGone}; want unbonding without the server`);
  await t.check('removal continues without server', { keep: true });

  // Local, same state: no server to give up; the retry is refused with its reason.
  await setState(t, l1, 'retry');
  await t.until(`[...document.querySelectorAll('main button')].some((b) => b.textContent.includes('Retry now'))`, 'Retry now on a stuck local removal', 20000);
  if (await button(t, 'Continue without the server')) throw new Error('a local node must not offer "Continue without the server"');
  before = (await toasts(t)).length;
  await t.click('Retry now', { within: 'main' });
  const refused = await toastAfter(t, before, 'Could not continue removal', '"Could not continue removal" on the local node');
  if (!refused.includes('Could not be read just now')) throw new Error(`the refusal must give its reason: ${refused}`);
  if (!(await button(t, 'Retry now'))) throw new Error('Retry now must stay after a refused retry');
  await t.check('local retry refused', { keep: true });

  // Bond unlocked: Withdraw bond enabled.
  await setState(t, r3, 'bondReady');
  await t.until(`[...document.querySelectorAll('main button')].some((b) => b.textContent.includes('Withdraw bond'))`, 'Withdraw bond on an unlocked bond', 20000);
  if ((await button(t, 'Withdraw bond'))?.disabled !== false) throw new Error('Withdraw bond must be enabled once the bond is unlocked');
  if (await dialogOpen(t)) throw new Error('a dialog is open on the bond page');
  await t.check('bond ready', { keep: true });

  // Back to the live window.
  await t.click('Exit simulation', { sel: 'button[aria-pressed]', closesPage: true });
  t.attach(live);
  await t.until(`!window.api.simulation.active && !!document.querySelector('.nav-item')`, 'the live window after Exit simulation', 30000);
}

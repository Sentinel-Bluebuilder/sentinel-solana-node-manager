// Journey 06, part 1 (FINAL-TEST-PLAN phase 4, "Remove: running node, stopped node, dead server, Docker off, no SOL"):
// what the window shows around a removal, on the simulation's sample nodes (no money: journey 0's key is never funded).
// A node's state is set the way the inspect boot route sets it (window.api.simulation.setNodeState), then the user
// path: My Nodes, Refresh, click the node's name.
// - Running, stopped, server off (remote) and Docker off (local): "Remove node" is offered and enabled on each.
// - Remove node asks first, saying the bond follows after 1 hour; Cancel does nothing (no toast, node unchanged).
// - Confirmed in the simulation: "Removal failed" with "This action is unavailable in simulation." (nothing faked).
// - Each removal stage: the "Removing node" card names the stage ("Step n of 3" while working), and Remove, Stop,
//   Start and Restart are gone; "Removed" says the node no longer earns.
// Part 2 (money, lanes): real removals of a running node, a stopped node, a dead server (SSH stopped), Docker off
// and a wallet with no SOL.
import { attachWhere } from '../journey.mjs';
import { run as firstStart } from './00-key-file-local-deploy.mjs';

const RECORD = `(() => {
  if (window.__j06Toasts) return;
  window.__j06Toasts = [];
  const seen = new WeakSet();
  const scan = () => document.querySelectorAll('.toast-title').forEach((e) => {
    if (seen.has(e)) return;
    seen.add(e);
    window.__j06Toasts.push(e.textContent.trim() + ' | ' + (e.nextElementSibling?.textContent.trim() ?? ''));
  });
  scan();
  new MutationObserver(scan).observe(document.body, { childList: true, subtree: true, characterData: true });
})()`;
const toasts = (t) => t.page.js(`(window.__j06Toasts ?? []).slice()`);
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
const NAME = '.nd-node-open .node-name-label';
// Buttons end with their label (the icon ligature comes first).
const button = (t, label) => t.page.js(`(() => { const b = [...document.querySelectorAll('main button')]
  .filter((e) => e.getClientRects().length).find((e) => e.textContent.replace(/\\s+/g, ' ').trim().endsWith(${q(label)}));
  return b ? { disabled: b.disabled } : null; })()`);

async function openNode(t, node) {
  await t.click('My Nodes', { sel: '.nav-item' });
  await t.until(`[...document.querySelectorAll('main button')].some((b) => b.textContent.trim().endsWith('Refresh') && !b.disabled)`, 'My Nodes Refresh', 30000);
  await t.click('Refresh', { within: 'main' });
  await t.until(`[...document.querySelectorAll(${q(NAME)})].some((b) => b.textContent.trim() === ${q(node.moniker)})`, `${node.moniker} on My Nodes`, 30000);
  await t.click(node.moniker, { sel: NAME, exact: true });
  await t.until(`!!document.querySelector('.workspace-head')`, `the node page of ${node.moniker}`, 20000);
}

async function setState(t, node, state) {
  await t.page.js(`window.api.simulation.setNodeState(${q(node.id)}, ${q(state)}).then(() => true)`, 15000);
  await openNode(t, node);
}

const STAGES = [
  ['redeem', 'Collecting pending payments', 'Step 1 of 3'],
  ['stop', 'Stopping the node', 'Step 2 of 3'],
  ['delist', 'Delisting', 'Step 3 of 3'],
  ['close', 'Closing the node', 'Step 3 of 3'],
  ['unbonding', 'Bond unlocking', null],
  ['withdraw-bond', 'Withdrawing the bond', null],
  ['sweep', 'Returning funds to your wallet', null],
];

export async function run(t, ctx) {
  await firstStart(t, ctx);
  const live = t.page;
  await t.click('Simulation', { sel: 'button[aria-pressed]' });
  const sim = await attachWhere(ctx.port, 'window.api?.simulation?.active === true && !!window.__nmInspect',
    { width: ctx.width, height: ctx.height, what: 'the simulation is active' });
  t.attach(sim);
  await t.until(`[...document.querySelectorAll('button[aria-pressed=true]')].some((b) => b.textContent.includes('Exit simulation'))`, 'Exit simulation in the sample view', 30000);
  await t.page.js(RECORD);

  await t.click('My Nodes', { sel: '.nav-item' });
  await t.until(`document.querySelectorAll('.nd-node-open').length > 0`, 'sample nodes on My Nodes', 30000);
  const shown = await t.page.js(`[...document.querySelectorAll(${q(NAME)})].map((b) => b.textContent.trim())`);
  const all = await t.page.js('window.api.nodes.list()', 15000);
  const unique = all.filter((n) => !n.removalStage && shown.includes(n.moniker) && all.filter((m) => m.moniker === n.moniker).length === 1);
  const remote = unique.filter((n) => n.target === 'remote' && n.host);
  const local = unique.filter((n) => n.target === 'local');
  if (remote.length < 2 || local.length < 1) throw new Error(`need 2 remote and 1 local sample node on page 1; have ${remote.length} remote, ${local.length} local (${shown.length} shown)`);
  const [r1, r2] = remote;
  const l1 = local[0];
  console.log(`info  sample nodes: remote ${r1.moniker}, ${r2.moniker}; local ${l1.moniker}`);

  // Remove offered on running, stopped, server off and Docker off.
  for (const [node, state, label] of [[r1, 'online', 'running'], [r1, 'stopped', 'stopped'], [r2, 'serverDown', 'server off'], [l1, 'dockerOff', 'Docker off']]) {
    await setState(t, node, state);
    await t.until(`[...document.querySelectorAll('main button')].some((b) => b.textContent.trim().endsWith('Remove node'))`, `Remove node on a ${label} node`, 20000);
    if ((await button(t, 'Remove node'))?.disabled !== false) throw new Error(`Remove node must be enabled on a ${label} node`);
    if (state === 'stopped' && (await button(t, 'Stop'))?.disabled !== true) throw new Error('Stop must be held back on a stopped node');
    await t.check(`remove offered (${label})`, { keep: true });
  }

  // The question, Cancel, then confirmed: the simulation says it cannot.
  await setState(t, r1, 'online');
  let before = (await toasts(t)).length;
  await t.click('Remove node', { within: 'main' });
  await t.until(`!!document.querySelector('.confirm[role=alertdialog]')`, 'the "Remove ...?" question', 10000);
  const question = await t.page.js(`document.querySelector('.confirm[role=alertdialog]').textContent`);
  if (!question.includes(`Remove ${r1.moniker}?`) || !question.includes('the 1 tDVPN bond follows after 1 hour')) {
    throw new Error(`the question must name the node and the bond wait: ${question.slice(0, 300)}`);
  }
  await t.check('remove question', { keep: true });
  await t.click('Cancel', { within: '.confirm-actions', exact: true });
  await t.until(`!document.querySelector('.confirm[role=alertdialog]')`, 'the question closed by Cancel', 5000);
  await new Promise((r) => setTimeout(r, 1000));
  if ((await toasts(t)).length !== before) throw new Error(`Cancel must do nothing; toasts: ${JSON.stringify((await toasts(t)).slice(before))}`);
  const kept = await t.page.js(`window.api.nodes.get(${q(r1.id)})`, 15000);
  if (kept?.removalStage) throw new Error(`Cancel started a removal: stage ${kept.removalStage}`);

  before = (await toasts(t)).length;
  await t.click('Remove node', { within: 'main' });
  await t.until(`!!document.querySelector('.confirm[role=alertdialog]')`, 'the question again', 10000);
  await t.click('Remove node', { within: '.confirm-actions', exact: true });
  const refused = await toastAfter(t, before, 'Removal failed', '"Removal failed" in the simulation');
  if (!refused.includes('This action is unavailable in simulation.')) throw new Error(`the simulation must say it cannot remove: ${refused}`);
  if ((await button(t, 'Remove node'))?.disabled !== false) throw new Error('Remove node must be offered again after the refusal');
  await t.check('remove refused in simulation', { keep: true });

  // Every removal stage on the node page.
  for (const [state, label, step] of STAGES) {
    await setState(t, r1, state);
    await t.until(`document.querySelector('.node-removal-stage strong')?.textContent.trim() === ${q(label)} ||
      (${q(state)} === 'unbonding' && document.querySelector('.node-removal-stage strong')?.textContent.trim() === 'Bond unlocked')`,
    `"${label}" on the removal card`, 20000);
    const card = await t.page.js(`document.querySelector('.node-removal-progress')?.textContent ?? ''`);
    if (!card.includes('Removing node')) throw new Error(`stage ${state}: no "Removing node" card`);
    if (step && !card.includes(step)) throw new Error(`stage ${state}: the card must say "${step}": ${card.slice(0, 200)}`);
    for (const gone of ['Remove node', 'Stop', 'Start', 'Restart']) {
      if (await button(t, gone)) throw new Error(`stage ${state}: "${gone}" is still offered during a removal`);
    }
    await t.check(`removal ${state}`, { keep: true });
  }
  await setState(t, r1, 'done');
  await t.until(`document.querySelector('.node-removed-summary h3')?.textContent.trim() === 'Removed'`, '"Removed" on the node page', 20000);
  const summary = await t.page.js(`document.querySelector('.node-removed-summary').textContent`);
  if (!summary.includes('no longer earns fees')) throw new Error(`"Removed" must say the node no longer earns: ${summary}`);
  if (await button(t, 'Remove node')) throw new Error('a removed node still offers Remove node');
  await t.check('removed', { keep: true });

  await t.click('Exit simulation', { sel: 'button[aria-pressed]', closesPage: true });
  t.attach(live);
  await t.until(`!window.api.simulation.active && !!document.querySelector('.nav-item')`, 'the live window after Exit simulation', 30000);
}

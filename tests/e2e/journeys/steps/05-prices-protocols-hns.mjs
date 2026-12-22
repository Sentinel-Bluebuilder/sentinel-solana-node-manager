// Journey 05, part 1 (FINAL-TEST-PLAN phase 4, "Prices, protocols and HNS changed during a live session"): what the
// window shows around each change, on a running simulation sample node with users on it (no money: journey 0's key is
// never funded). A node's state is set the way the inspect boot route sets it (window.api.simulation.setNodeState),
// then the user path: My Nodes, Refresh, click the node's name.
// - Pricing (Overview): Edit pricing opens "Update node pricing" with the node's three prices; a price of 0 holds
//   Update prices back and says why; Cancel closes with no toast and the prices unchanged. Confirmed in the
//   simulation: "Pricing update failed" with "This action is unavailable in simulation.", prices unchanged.
// - Protocols (Overview): Apply protocols held back until the selection differs (one added, or one taken off a node
//   serving all six); Cancel puts the saved selection
//   back. Apply asks "Change VPN protocols?" (the node restarts, sessions drop); Cancel does nothing. Confirmed in the
//   simulation: "Action failed" with the simulation text, saved protocols unchanged.
// - HNS resolver (Settings > General): the switch asks first (restart, sessions drop); Cancel leaves it as it was.
//   Confirmed in the simulation: "HNS resolver change failed" with the simulation text, switch unchanged.
// Part 2 (money, lanes): the same three changes on a real node with a paid session open; the session reconnects and
// the chain shows the new prices, protocols and resolver.
import { attachWhere } from '../journey.mjs';
import { run as firstStart } from './00-key-file-local-deploy.mjs';

const RECORD = `(() => {
  if (window.__j05Toasts) return;
  window.__j05Toasts = [];
  const seen = new WeakSet();
  const scan = () => document.querySelectorAll('.toast-title').forEach((e) => {
    if (seen.has(e)) return;
    seen.add(e);
    window.__j05Toasts.push(e.textContent.trim() + ' | ' + (e.nextElementSibling?.textContent.trim() ?? ''));
  });
  scan();
  new MutationObserver(scan).observe(document.body, { childList: true, subtree: true, characterData: true });
})()`;
const toasts = (t) => t.page.js(`(window.__j05Toasts ?? []).slice()`);
async function toastAfter(t, before, title, what, ms = 30000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const hit = (await toasts(t)).slice(before).find((s) => s.startsWith(title + ' |'));
    if (hit) return hit;
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`timed out (${ms / 1000} s) waiting for ${what}; toasts since the click: ${JSON.stringify((await toasts(t)).slice(before))}`);
}
async function noToastSince(t, before, what) {
  await new Promise((r) => setTimeout(r, 1000));
  const extra = (await toasts(t)).slice(before);
  if (extra.length) throw new Error(`${what} must do nothing; toasts: ${JSON.stringify(extra)}`);
}

const q = JSON.stringify;
const SIM = 'This action is unavailable in simulation.';
const NAME = '.nd-node-open .node-name-label';
// Buttons end with their label (the icon ligature comes first).
const button = (t, label, within = 'main') => t.page.js(`(() => { const b = [...document.querySelectorAll(${q(within + ' button')})]
  .filter((e) => e.getClientRects().length).find((e) => e.textContent.replace(/\\s+/g, ' ').trim().endsWith(${q(label)}));
  return b ? { disabled: b.disabled } : null; })()`);
const dialogTitle = (t) => t.page.js(`[...document.querySelectorAll('.confirm .confirm-title')].pop()?.textContent.trim() ?? ''`);
const prices = (t) => t.page.js(`[...document.querySelectorAll('.workspace-rates dd bdi')].map((e) => e.textContent.trim()).join(' / ')`);
const chosen = (t) => t.page.js(`[...document.querySelectorAll('.workspace-protocols .dl-choice input')].filter((e) => e.checked).map((e) => e.value).join(',')`);
const SWITCH = '.node-connection-resolver button[role=switch]';
const hnsOn = (t) => t.page.js(`document.querySelector(${q(SWITCH)})?.getAttribute('aria-checked')`);

async function openNode(t, node) {
  await t.click('My Nodes', { sel: '.nav-item' });
  await t.until(`[...document.querySelectorAll('main button')].some((b) => b.textContent.trim().endsWith('Refresh') && !b.disabled)`, 'My Nodes Refresh', 30000);
  await t.click('Refresh', { within: 'main' });
  await t.until(`[...document.querySelectorAll(${q(NAME)})].some((b) => b.textContent.trim() === ${q(node.moniker)})`, `${node.moniker} on My Nodes`, 30000);
  await t.click(node.moniker, { sel: NAME, exact: true });
  await t.until(`!!document.querySelector('.workspace-head')`, `the node page of ${node.moniker}`, 20000);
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

  await t.click('My Nodes', { sel: '.nav-item' });
  await t.until(`document.querySelectorAll('.nd-node-open').length > 0`, 'sample nodes on My Nodes', 30000);
  const shown = await t.page.js(`[...document.querySelectorAll(${q(NAME)})].map((b) => b.textContent.trim())`);
  const all = await t.page.js('window.api.nodes.list()', 15000);
  const node = all.find((n) => !n.removalStage && n.target === 'remote' && shown.includes(n.moniker) && all.filter((m) => m.moniker === n.moniker).length === 1);
  if (!node) throw new Error(`need a remote sample node with a unique name on page 1 (${shown.length} shown)`);
  console.log(`info  sample node: ${node.moniker}`);
  await t.page.js(`window.api.simulation.setNodeState(${q(node.id)}, 'online').then(() => true)`, 15000);
  await openNode(t, node);
  await t.until(`!!document.querySelector('.workspace-pricing') && !!document.querySelector('.workspace-protocols')`, 'Pricing and protocols on Overview', 30000);

  // Pricing.
  const pricesBefore = await prices(t);
  await t.until(`[...document.querySelectorAll('.workspace-pricing button')].some((b) => b.textContent.trim().endsWith('Edit pricing') && !b.disabled)`, 'Edit pricing enabled', 30000);
  await t.click('Edit pricing', { within: '.workspace-pricing' });
  await t.until(`[...document.querySelectorAll('.confirm .confirm-title')].some((e) => e.textContent.trim() === 'Update node pricing')`, '"Update node pricing"', 10000);
  const fields = await t.page.js(`[...document.querySelectorAll('.confirm .dl-prices input')].map((e) => e.value)`);
  if (fields.length !== 3 || fields.some((v) => !(Number(v) > 0))) throw new Error(`the editor must show the node's three prices: ${q(fields)}`);
  await t.type('.confirm .dl-prices input', '0');
  await t.until(`!!document.querySelector('.confirm .confirm-error')`, 'the error for a price of 0', 5000);
  const why = await t.page.js(`document.querySelector('.confirm .confirm-error').textContent`);
  if (!why.includes('greater than 0')) throw new Error(`a price of 0 must say why: ${why}`);
  if ((await button(t, 'Update prices', '.confirm-actions'))?.disabled !== true) throw new Error('Update prices must be held back for a price of 0');
  await t.check('price of 0 held back', { keep: true });
  let before = (await toasts(t)).length;
  await t.click('Cancel', { within: '.confirm-actions', exact: true });
  await t.until(`!document.querySelector('.confirm')`, 'the pricing editor closed by Cancel', 5000);
  await noToastSince(t, before, 'Cancel on the pricing editor');
  if ((await prices(t)) !== pricesBefore) throw new Error(`Cancel changed the prices: ${pricesBefore} -> ${await prices(t)}`);

  await t.click('Edit pricing', { within: '.workspace-pricing' });
  await t.until(`!!document.querySelector('.confirm .dl-prices input')`, 'the pricing editor again', 10000);
  const raised = String(Math.round((Number(fields[0]) + 0.5) * 1e6) / 1e6);
  await t.type('.confirm .dl-prices input', raised);
  if ((await button(t, 'Update prices', '.confirm-actions'))?.disabled !== false) throw new Error(`Update prices must be offered for ${raised}`);
  before = (await toasts(t)).length;
  await t.click('Update prices', { within: '.confirm-actions' });
  const priceRefused = await toastAfter(t, before, 'Pricing update failed', '"Pricing update failed" in the simulation');
  if (!priceRefused.includes(SIM)) throw new Error(`the simulation must say it cannot change prices: ${priceRefused}`);
  await t.check('pricing refused in simulation', { keep: true });
  if (await dialogTitle(t)) await t.click('Cancel', { within: '.confirm-actions', exact: true });
  await t.until(`!document.querySelector('.confirm')`, 'the pricing editor closed', 5000);
  if ((await prices(t)) !== pricesBefore) throw new Error(`a refused update changed the prices: ${pricesBefore} -> ${await prices(t)}`);

  // Protocols.
  const saved = await chosen(t);
  if (!saved) throw new Error('no protocol is selected on Overview');
  if ((await button(t, 'Apply protocols', '.workspace-protocols'))?.disabled !== true) throw new Error('Apply protocols must be held back while nothing changed');
  // Add a protocol the node does not serve; a node that serves all six gets one taken off (not the main one).
  const other = await t.page.js(`(() => { const ls = [...document.querySelectorAll('.workspace-protocols .dl-choice')];
    const free = (l) => !l.querySelector('input').disabled;
    return (ls.find((l) => free(l) && !l.querySelector('input').checked) ?? ls.find((l) => free(l) && !l.dataset.primary))?.querySelector('input').value ?? ''; })()`);
  if (!other) throw new Error(`no protocol to add or take off on Overview (saved: ${saved})`);
  const pick = async () => {
    await t.page.js(`(() => { const l = [...document.querySelectorAll('.workspace-protocols .dl-choice')].find((e) => e.querySelector('input').value === ${q(other)});
      l.scrollIntoView({ block: 'nearest' }); return true; })()`);
    const box = await t.page.js(`(() => { const r = [...document.querySelectorAll('.workspace-protocols .dl-choice')].find((e) => e.querySelector('input').value === ${q(other)}).getBoundingClientRect();
      return { x: r.left, y: r.top, width: r.width, height: r.height }; })()`);
    await t.page.clickAt(box);
    await t.settle();
    await t.until(`[...document.querySelectorAll('.workspace-protocols button')].some((b) => b.textContent.trim().endsWith('Apply protocols') && !b.disabled)`, `Apply protocols after choosing ${other}`, 5000);
  };
  await pick();
  await t.click('Cancel', { within: '.workspace-protocol-actions', exact: true });
  await t.until(`[...document.querySelectorAll('.workspace-protocols .dl-choice input')].filter((e) => e.checked).map((e) => e.value).join(',') === ${q(saved)}`, 'the saved protocols back after Cancel', 5000);
  await pick();
  await t.check('protocol chosen', { keep: true });
  before = (await toasts(t)).length;
  await t.click('Apply protocols', { within: '.workspace-protocols' });
  await t.until(`[...document.querySelectorAll('.confirm .confirm-title')].some((e) => e.textContent.trim() === 'Change VPN protocols?')`, '"Change VPN protocols?"', 10000);
  const ask = await t.page.js(`[...document.querySelectorAll('.confirm')].pop().textContent`);
  if (!ask.includes('The node will restart and disconnect active sessions.')) throw new Error(`the question must say sessions drop: ${ask.slice(0, 300)}`);
  await t.check('protocol question', { keep: true });
  await t.click('Cancel', { within: '.confirm-actions', exact: true });
  await t.until(`!document.querySelector('.confirm')`, 'the protocol question closed by Cancel', 5000);
  await noToastSince(t, before, 'Cancel on the protocol question');
  await t.click('Apply protocols', { within: '.workspace-protocols' });
  await t.until(`!!document.querySelector('.confirm')`, 'the protocol question again', 10000);
  await t.click('Apply and restart', { within: '.confirm-actions', exact: true });
  const protoRefused = await toastAfter(t, before, 'Action failed', '"Action failed" for the protocol change in the simulation');
  if (!protoRefused.includes(SIM)) throw new Error(`the simulation must say it cannot change protocols: ${protoRefused}`);
  const kept = await t.page.js(`window.api.nodes.get(${q(node.id)})`, 15000);
  const keptSet = (kept.serviceTypes?.length ? kept.serviceTypes : [kept.serviceType]).join(',');
  if (keptSet !== (node.serviceTypes?.length ? node.serviceTypes : [node.serviceType]).join(',')) throw new Error(`a refused change saved protocols: ${keptSet}`);
  await t.check('protocols refused in simulation', { keep: true });

  // HNS resolver.
  await t.click('Settings', { sel: '.workspace-nav button' });
  await t.click('General', { sel: '.workspace-settings-nav button', exact: true });
  await t.until(`!!document.querySelector(${q(SWITCH)}) && !document.querySelector(${q(SWITCH)}).disabled`, 'the HNS resolver switch enabled', 30000);
  const was = await hnsOn(t);
  const verb = was === 'true' ? 'off' : 'on';
  before = (await toasts(t)).length;
  await t.click('', { sel: SWITCH });
  await t.until(`[...document.querySelectorAll('.confirm .confirm-title')].some((e) => e.textContent.trim() === ${q(`Turn ${verb} the HNS resolver?`)})`, `"Turn ${verb} the HNS resolver?"`, 10000);
  const hnsAsk = await t.page.js(`[...document.querySelectorAll('.confirm')].pop().textContent`);
  if (!hnsAsk.includes('The node restarts. Open sessions drop for a few seconds and reconnect.')) throw new Error(`the question must say sessions drop: ${hnsAsk.slice(0, 300)}`);
  await t.check('hns question', { keep: true });
  await t.click('Cancel', { within: '.confirm-actions', exact: true });
  await t.until(`!document.querySelector('.confirm')`, 'the HNS question closed by Cancel', 5000);
  await noToastSince(t, before, 'Cancel on the HNS question');
  if ((await hnsOn(t)) !== was) throw new Error('Cancel moved the HNS switch');
  await t.click('', { sel: SWITCH });
  await t.until(`!!document.querySelector('.confirm')`, 'the HNS question again', 10000);
  await t.click(`Turn ${verb}`, { within: '.confirm-actions', exact: true });
  const hnsRefused = await toastAfter(t, before, 'HNS resolver change failed', '"HNS resolver change failed" in the simulation');
  if (!hnsRefused.includes(SIM)) throw new Error(`the simulation must say it cannot switch the resolver: ${hnsRefused}`);
  await t.until(`document.querySelector(${q(SWITCH)})?.getAttribute('aria-checked') === ${q(was)} && !document.querySelector(${q(SWITCH)}).disabled`, 'the HNS switch back as it was', 15000);
  await t.check('hns refused in simulation', { keep: true });

  await t.click('Exit simulation', { sel: 'button[aria-pressed]', closesPage: true });
  t.attach(live);
  await t.until(`!window.api.simulation.active && !!document.querySelector('.nav-item')`, 'the live window after Exit simulation', 30000);
}

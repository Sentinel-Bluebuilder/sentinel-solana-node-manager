// Journey 13, part 1 (FINAL-TEST-PLAN phase 4): Earnings and Usage, every view, on a wallet with no nodes yet.
// Earnings: every tab (Overview, Nodes, Direct payments, Subscriptions, Fees, Withdrawals, History), every time
// range, every "Group earnings by" choice; on Fees the receipt check opens as a modal, Start check answers "No nodes to
// check" with no nodes, Escape and the close button each shut it. Usage: every tab, every range, Show Data / Connected time,
// every "Split the chart by" choice, Filter panel open/closed, the Export CSV menu lists its four files and Escape
// closes it. Each screen gets the DOM checks at both sizes; the pressed control must follow each click.
// Not here (part 2, needs a funded wallet + paid sessions, i.e. the lanes): figures against the money check and
// scripts/verify-numbers.mjs, filter chips, users table rows, payouts, and the files themselves (a native save
// dialog CDP cannot fill).
// Export CSV on Linux (earnings.exportCsv, usage.exportCsv): the click must open the native save dialog (seen as an X11
// window titled "Export earnings" / "Export usage"); closing it like its X answers "cancelled", so the window stays
// quiet (no "Could not export" toast) and the button works again.
// No money: journey 0's throwaway key file is never funded.
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sleep } from '../journey.mjs';
import { run as firstStart } from './00-key-file-local-deploy.mjs';

const HERE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
/** Sends WM_DELETE_WINDOW to every X11 window titled `title`: true = one was there. */
function closeX11(title) {
  try {
    execFileSync('python3', ['-I', path.join(HERE, 'x11-close-window.py'), title], { stdio: 'pipe', timeout: 15000 });
    return true;
  } catch (err) {
    if (err.status === 2) return false;
    throw err;
  }
}
/** Linux only: after an Export click, the save dialog must open; it is closed like its X, then must be gone and
 *  no export error toast may show (a cancel is silent: Earnings.tsx / Usage.tsx exportCsv). */
async function saveDialogCancelled(t, title, step) {
  let end = Date.now() + 20000;
  while (!closeX11(title)) {
    if (Date.now() > end) throw new Error(`${step}: no native save dialog "${title}" opened within 20 s`);
    await sleep(250);
  }
  end = Date.now() + 15000;
  while (closeX11(title)) {
    if (Date.now() > end) throw new Error(`${step}: save dialog "${title}" still open 15 s after its close request`);
    await sleep(500);
  }
  await sleep(1500);
  await t.settle();
  const toast = await t.page.js(`[...document.querySelectorAll('.toast')].map((e) => e.textContent.replace(/\\s+/g, ' ').trim()).find((x) => /export/i.test(x)) ?? ''`);
  if (toast) throw new Error(`${step}: a cancelled save showed a toast: ${toast}`);
  await t.check(`${step} after cancelled save`);
}

const q = JSON.stringify;
const RANGES = ['24 hours', '7 days', '30 days', '90 days', 'All time'];
const EARNINGS_TABS = ['Overview', 'Nodes', 'Direct payments', 'Subscriptions', 'Fees', 'Withdrawals', 'History'];
const USAGE_TABS = ['Overview', 'Nodes', 'Users', 'Sessions', 'History'];
const group = (label) => `main [role=group][aria-label=${q(label)}]`;
const pressedIn = (t, label) => t.page.js(`[...document.querySelectorAll(${q(group(label))} + ' button[aria-pressed=true]')].map((b) => b.textContent.replace(/\\s+/g, ' ').trim())`);
const optionsIn = (t, label) => t.page.js(`(() => { const g = document.querySelector(${q(group(label))});
  return g && g.getClientRects().length ? [...g.querySelectorAll('button')].map((b) => b.firstChild?.textContent?.trim() || b.textContent.trim()) : null; })()`);

async function key(t, name, code, vk) {
  for (const type of ['keyDown', 'keyUp']) await t.page.send('Input.dispatchKeyEvent', { type, key: name, code, windowsVirtualKeyCode: vk });
  await t.settle();
}

async function openPage(t, label) {
  await t.click(label, { sel: '.nav-item' });
  await t.until(`document.querySelector('.nav-item.active')?.textContent.includes(${q(label)})
    && !!document.querySelector('nav.report-nav[aria-label=${label}]')`, `${label} page with its tabs`, 20000);
  // The figures come from the local ledgers: the summary strip (or the read error) must arrive.
  await t.until(`!!document.querySelector('main .report-summary, main .empty-state[role=alert]')`, `${label} summary`, 60000);
  const failed = await t.page.js(`document.querySelector('main .empty-state[role=alert]')?.textContent.trim() ?? ''`);
  if (failed) throw new Error(`${label} could not be read on a fresh wallet: ${failed}`);
}

async function tab(t, page, name) {
  await t.click(name, { within: `nav.report-nav[aria-label=${page}]`, exact: true });
  await t.until(`[...document.querySelectorAll('nav.report-nav[aria-label=${page}] button')].find((b) => b.getAttribute('aria-current') === 'page')?.textContent.trim() === ${q(name)}`,
    `${page} tab ${name} current`, 15000);
}

/** Clicks each option of a segmented group; the pressed one must follow; checks the screen after each. */
async function every(t, label, step, want) {
  const opts = await optionsIn(t, label);
  if (!opts) throw new Error(`no "${label}" control on ${step}; visible: ${(await t.visible()).join(' | ')}`);
  if (want && want.some((w) => !opts.includes(w))) throw new Error(`"${label}" offers ${q(opts)}, want ${q(want)}`);
  for (const o of opts) {
    await t.click(o, { within: group(label) });
    const pressed = await pressedIn(t, label);
    if (pressed.length !== 1 || !pressed[0].startsWith(o)) throw new Error(`${step}: "${label}" ${o} clicked, pressed is ${q(pressed)}`);
    await t.check(`${step} ${label} ${o}`);
  }
  return opts;
}

/** Below 1120 px the Earnings header swaps the range buttons for a native select (earnings.css). A native popup
 *  cannot be clicked over CDP, so each option is chosen the way the popup does it: value set, change fired. */
async function everyRangeOption(t, step) {
  const sel = 'main .er-earnings-period > select';
  const opts = await t.page.js(`[...document.querySelector(${q(sel)})?.options ?? []].filter((o) => !o.disabled).map((o) => [o.value, o.textContent.trim()])`);
  if (q(opts.map((o) => o[1])) !== q(RANGES)) throw new Error(`${step}: Time range select offers ${q(opts)}, want ${q(RANGES)}`);
  for (const [value, text] of opts) {
    await t.page.js(`(() => { const s = document.querySelector(${q(sel)}); s.focus();
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(s, ${q(value)});
      s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await t.until(`document.querySelector(${q(sel)}).selectedOptions[0]?.textContent.trim() === ${q(text)}`, `${step} range ${text} selected`, 10000);
    await t.check(`${step} Time range ${text}`);
  }
  await t.page.js(`(() => { const s = document.querySelector(${q(sel)});
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(s, '30d');
    s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
}

async function earnings(t) {
  await openPage(t, 'Earnings');
  await t.check('earnings overview', { keep: true });
  if (await optionsIn(t, 'Time range')) {
    await every(t, 'Time range', 'earnings overview', RANGES);
    await t.click('30 days', { within: group('Time range') });
  } else await everyRangeOption(t, 'earnings overview');
  if ((await optionsIn(t, 'Group earnings by'))) await every(t, 'Group earnings by', 'earnings overview', ['Payment', 'Hosting', 'Country', 'Server']);
  for (const name of EARNINGS_TABS.slice(1)) {
    await tab(t, 'Earnings', name);
    await t.check(`earnings tab ${name}`, { keep: name === 'Fees' });
  }

  // Receipt check on Fees: a modal; with no nodes Start check answers "No nodes to check"; Escape and the close button shut it.
  await tab(t, 'Earnings', 'Fees');
  for (const how of ['Escape', 'close button']) {
    await t.click('Check records against Solana', { sel: 'button' });
    await t.until(`!!document.querySelector('dialog.er-receipt-check[open]')`, 'receipt check dialog open', 15000);
    const start = await t.page.js(`[...document.querySelectorAll('dialog.er-receipt-check[open] footer button')].map((b) => ({ text: b.textContent.trim(), disabled: b.disabled }))`);
    if (!start.some((b) => b.text === 'Start check' && !b.disabled)) throw new Error(`receipt check must offer Start check, footer: ${q(start)}`);
    if (how === 'Escape') {
      // With no nodes the check ends at once with its own answer (ReceiptHistoryCheck: "No nodes to check").
      await t.click('Start check', { within: 'dialog.er-receipt-check[open] footer', sel: 'button', exact: true });
      await t.until(`[...document.querySelectorAll('dialog.er-receipt-check[open] [role=status]')].some((e) => e.textContent.includes('No nodes to check'))`, 'receipt check answer "No nodes to check"', 30000);
      await t.check('earnings receipt check', { keep: true }); await key(t, 'Escape', 'Escape', 27);
    }
    else await t.click('Close dialog', { within: 'dialog.er-receipt-check[open]' });
    await t.until(`!document.querySelector('dialog.er-receipt-check[open]')`, `receipt check closed by ${how}`, 10000);
  }
  await tab(t, 'Earnings', 'Overview');
  if (process.platform === 'linux') {
    for (const round of [1, 2]) {
      // Not exact: the button's text starts with its icon ligature ("downloadExport CSV").
      await t.click('Export CSV', { within: 'main', sel: 'button' });
      await saveDialogCancelled(t, 'Export earnings', `earnings export ${round}`);
    }
  }
}

async function usage(t) {
  await openPage(t, 'Usage');
  await t.check('usage overview', { keep: true });
  await every(t, 'Time range', 'usage overview', RANGES);
  await t.click('30 days', { within: group('Time range') });
  for (const name of USAGE_TABS) {
    await tab(t, 'Usage', name);
    await t.check(`usage tab ${name}`);
    if (await optionsIn(t, 'Show')) await every(t, 'Show', `usage ${name}`, ['Data', 'Connected time']);
    if (await optionsIn(t, 'Split the chart by')) await every(t, 'Split the chart by', `usage ${name}`);
  }
  await tab(t, 'Usage', 'Overview');
  // Connected time drops the "direction" split (Usage.tsx setView): every split again on Data.
  await t.click('Data', { within: group('Show') });
  if (await optionsIn(t, 'Split the chart by')) await every(t, 'Split the chart by', 'usage overview data');

  // Filter panel opens and closes from its button.
  await t.click('Filter', { within: 'main', sel: 'button.us-filter-toggle' });
  await t.until(`document.querySelector('button.us-filter-toggle')?.getAttribute('aria-expanded') === 'true' && !!document.querySelector('section.us-filters')`, 'filter panel open', 10000);
  await t.check('usage filter panel', { keep: true });
  await t.click('Filter', { within: 'main', sel: 'button.us-filter-toggle' });
  await t.until(`!document.querySelector('section.us-filters')`, 'filter panel closed', 10000);

  // Export menu: four files; Escape closes it and gives the focus back.
  await t.click('Export CSV', { within: '.us-menu', sel: 'button' });
  const items = await t.page.js(`[...document.querySelectorAll('.us-menu-list button')].map((b) => b.textContent.trim())`);
  const want = ['Usage per node and day', 'Users', 'Sessions', 'Months'];
  if (q(items) !== q(want)) throw new Error(`Usage export menu lists ${q(items)}, want ${q(want)}`);
  await t.check('usage export menu');
  await key(t, 'Escape', 'Escape', 27);
  await t.until(`!document.querySelector('.us-menu-list') && document.activeElement?.closest('.us-menu') !== null`, 'export menu closed, focus on its button', 10000);
  if (process.platform === 'linux') {
    for (const item of want) {
      await t.click('Export CSV', { within: '.us-menu', sel: 'button' });
      await t.click(item, { within: '.us-menu-list', sel: 'button', exact: true });
      await saveDialogCancelled(t, 'Export usage', `usage export ${item}`);
    }
  }
}

export async function run(t, ctx) {
  await firstStart(t, ctx);
  await earnings(t);
  await usage(t);
}

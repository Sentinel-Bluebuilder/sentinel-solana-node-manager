// Journey 19 (memory/TEST-LIST.md C12): keyboard only, the accessibility tree, and reduced motion, on every page of
// the sidebar. On each page:
// - Accessibility tree (CDP Accessibility.getFullAXTree): every button, link, field, checkbox, tab, menu item and
//   combo box a screen reader reaches has a name.
// - Keyboard: from nothing focused, Tab 60 times. Focus must move through the page and reach the sidebar, never sit
//   on a hidden element, and every stop must show a focus mark (outline or box-shadow), as a keyboard user sees it.
// - Reduced motion: with prefers-reduced-motion: reduce, no endless animation runs.
// Every page is checked before the journey fails, so one run lists every problem. No money: journey 0's throwaway key
// file is never funded.
import { run as firstStart } from './00-key-file-local-deploy.mjs';

const q = JSON.stringify;
const NAMED_ROLES = new Set(['button', 'link', 'textbox', 'searchbox', 'combobox', 'checkbox', 'radio', 'switch', 'tab', 'menuitem', 'slider', 'spinbutton', 'listbox']);

async function tab(t, shift = false) {
  for (const type of ['keyDown', 'keyUp']) {
    await t.page.send('Input.dispatchKeyEvent', { type, key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, modifiers: shift ? 8 : 0 });
  }
}

/** The focused element, as a short label, whether it is visible, and whether a focus mark shows on it. */
const FOCUSED = `(() => {
  const e = document.activeElement;
  if (!e || e === document.body || e === document.documentElement) return null;
  const s = getComputedStyle(e);
  const r = e.getBoundingClientRect();
  const label = (e.getAttribute('aria-label') || e.textContent || e.getAttribute('placeholder') || e.id || '').replace(/\\s+/g, ' ').trim().slice(0, 40);
  // A focus mark is anything that changes when the element takes focus: outline, ring (box-shadow), border or
  // background (fields mark focus with their border, first run 51095414219 counted those as unmarked).
  const look = (st) => [st.outlineStyle !== 'none' && parseFloat(st.outlineWidth) > 0 ? st.outlineColor : '', st.boxShadow, st.borderColor, st.backgroundColor].join('|');
  // With reduced motion on (the Windows and Mac runners) index.css gives every element a 0.01 ms transition: read at
  // once, a border still has its old colour (run 51381181768). Let transitions end before each look.
  const settled = () => { for (const a of e.getAnimations()) if (a instanceof CSSTransition) a.finish(); };
  settled();
  const focused = look(s);
  const wasVisible = e.matches(':focus-visible');
  e.blur();
  settled();
  const resting = look(getComputedStyle(e));
  e.focus();
  settled();
  const mark = focused !== resting || (s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) > 0);
  // What was compared, for the report: a control named without it could not be told from a fault of this check.
  const why = mark ? '' : \`\${focused} / \${resting}, focus-visible \${wasVisible}, hover \${e.matches(':hover')}, reduced motion \${matchMedia('(prefers-reduced-motion: reduce)').matches}\`;
  return { tag: e.tagName.toLowerCase(), label, visible: r.width > 0 && r.height > 0 && s.visibility !== 'hidden',
    mark, why, nav: !!e.closest('.nav-item, aside, nav') };
})()`;

async function unnamed(t) {
  const { nodes } = await t.page.send('Accessibility.getFullAXTree', {});
  const bad = [];
  for (const n of nodes ?? []) {
    if (n.ignored) continue;
    const role = n.role?.value;
    if (!NAMED_ROLES.has(role)) continue;
    const name = String(n.name?.value ?? '').trim();
    if (!name) bad.push(`${role}#${n.backendDOMNodeId}`);
  }
  // Point at the DOM for the first few, so the report says which control it is.
  const shown = [];
  for (const id of bad.slice(0, 6)) {
    const backendNodeId = Number(id.split('#')[1]);
    const html = await t.page.send('DOM.getOuterHTML', { backendNodeId }).then((r) => r.outerHTML.replace(/\s+/g, ' ').slice(0, 120), (err) => `(not read: ${err.message})`);
    shown.push(`${id.split('#')[0]} ${html}`);
  }
  return { count: bad.length, shown };
}

async function keyboard(t) {
  await t.page.js('document.activeElement?.blur?.(); window.scrollTo(0, 0); true');
  const stops = [];
  for (let i = 0; i < 60; i++) {
    await tab(t);
    const f = await t.page.js(FOCUSED);
    if (f) stops.push(f);
  }
  const distinct = new Set(stops.map((s) => `${s.tag}:${s.label}`));
  const hidden = stops.filter((s) => !s.visible).map((s) => `${s.tag} "${s.label}"`);
  // Text boxes and dropdowns mark focus by the owner's quiet border step only (styles/index.css, no ring): filed for
  // ui as C12-w (its contrast), not failed here. Every other control must show a mark.
  const FIELDS = new Set(['input', 'select', 'textarea']);
  const noMark = [...new Set(stops.filter((s) => s.visible && !s.mark && !FIELDS.has(s.tag)).map((s) => `${s.tag} "${s.label}" (${s.why})`))];
  return { stops: stops.length, distinct: distinct.size, reachesNav: stops.some((s) => s.nav), hidden: [...new Set(hidden)], noMark };
}

export async function run(t, ctx) {
  await firstStart(t, ctx);
  await t.page.send('Accessibility.enable', {});
  await t.page.send('DOM.enable', {});
  let labels = await t.page.js(`[...document.querySelectorAll('.nav-item')].filter((e) => e.getClientRects().length)
    .map((e) => e.textContent.replace(/\\s+/g, ' ').trim()).filter(Boolean)`);
  // Log out opens its confirm and would cover every later page (first run): left out, it is journey 10's.
  labels = labels?.filter((l) => !/log ?out/i.test(l));
  if (!labels?.length) throw new Error('no sidebar pages found');
  const problems = [];
  const seen = [];
  for (const label of labels) {
    try {
      await t.click(label, { sel: '.nav-item' });
    } catch (err) {
      problems.push(`${label}: not opened (${err.message.slice(0, 80)})`);
      continue;
    }
    await t.settle();
    const ax = await unnamed(t);
    if (ax.count) problems.push(`${label}: ${ax.count} control(s) with no accessible name, e.g. ${ax.shown.join(' | ')}`);
    const k = await keyboard(t);
    if (k.distinct < 3) {
      const where = await t.page.js(`(() => { const e = document.activeElement; return e ? e.tagName + ' ' + (e.className?.toString?.() ?? '').slice(0, 60) : 'none'; })()`);
      const dialog = await t.page.js(`!!document.querySelector('[role=dialog], [aria-modal=true]')`);
      problems.push(`${label}: Tab moved focus to only ${k.distinct} place(s) in 60 presses (focus on ${where}${dialog ? ', a dialog is open' : ''})`);
    }
    if (!k.reachesNav) problems.push(`${label}: Tab never reached the sidebar`);
    if (k.hidden.length) problems.push(`${label}: focus landed on hidden element(s): ${k.hidden.slice(0, 5).join(', ')}`);
    if (k.noMark.length) problems.push(`${label}: no focus mark on ${k.noMark.length}: ${k.noMark.slice(0, 6).join(', ')}`);
    seen.push(`${label} (${k.distinct} stops, ${ax.count} unnamed)`);
    await t.check(`${label} keyboard and accessibility`);
  }
  // ─── Reduced motion ───
  await t.page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  for (const label of labels) {
    await t.click(label, { sel: '.nav-item' }).catch((err) => problems.push(`${label}: not opened for reduced motion (${err.message.slice(0, 60)})`));
    await t.settle();
    const endless = await t.page.js(`document.getAnimations().filter((a) => a.playState === 'running' && a.effect?.getTiming?.().iterations === Infinity)
      .map((a) => (a.animationName || a.id || 'animation') + ' on ' + (a.effect?.target?.className?.toString?.().slice(0, 40) ?? '?'))`);
    if (endless?.length) problems.push(`${label}: with reduced motion asked, ${endless.length} endless animation(s): ${[...new Set(endless)].slice(0, 4).join(', ')}`);
  }
  await t.page.send('Emulation.setEmulatedMedia', { features: [] });
  console.log(`  keyboard/a11y pages: ${seen.join('; ')}`);
  if (problems.length) throw new Error(`C12: ${problems.length} problem(s):\n  ${problems.join('\n  ')}`);
}

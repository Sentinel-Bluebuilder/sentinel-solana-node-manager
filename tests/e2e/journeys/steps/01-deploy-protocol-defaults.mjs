// Journey 1: the protocol picker on every deploy screen (owner 12-21). Every protocol starts ticked with WireGuard
// the main one, so the "Main protocol" list shows at once; the six tiles are one line each and line up. Then the
// main-protocol logic is driven by real clicks: unticking the main hands it to the next, the list picks another,
// down to one protocol the list stays, greyed out, and the last box cannot be unticked. Nothing is deployed.
import { run as firstStart } from './00-key-file-local-deploy.mjs';

const ALL = ['wireguard', 'amneziawg', 'v2ray', 'xray', 'openvpn', 'hysteria2'];

// The visible picker as the user sees it.
const READ = `(() => {
  const fs = [...document.querySelectorAll('fieldset.dl-protocols')].filter((e) => e.getClientRects().length).pop();
  if (!fs) return null;
  const tiles = [...fs.querySelectorAll('.dl-choice')].filter((e) => e.getClientRects().length);
  const boxes = tiles.map((e) => e.querySelector('input'));
  const rects = tiles.map((e) => e.getBoundingClientRect());
  const rows = {};
  rects.forEach((r) => { const k = Math.round(r.top); (rows[k] ??= []).push(r); });
  const sel = fs.querySelector('.dl-main-pick select');
  return {
    type: boxes[0]?.type,
    tiles: tiles.length,
    checked: boxes.filter((b) => b.checked).map((b) => b.value),
    disabled: boxes.filter((b) => b.disabled).map((b) => b.value),
    heights: [...new Set(rects.map((r) => Math.round(r.height)))],
    rowTops: Object.keys(rows).length,
    // Tiles in one row share their top and bottom edge.
    ragged: Object.values(rows).some((row) => new Set(row.map((r) => Math.round(r.bottom))).size > 1),
    descriptions: fs.querySelectorAll('.dl-choice small').length,
    primary: fs.querySelector('.dl-choice[data-primary] input')?.value ?? null,
    list: sel && sel.getClientRects().length ? { value: sel.value, options: [...sel.options].map((o) => o.value), disabled: sel.disabled } : null,
  };
})()`;

async function picker(t, where) {
  const p = await t.page.js(READ);
  if (!p) throw new Error(`${where}: no protocol picker on screen`);
  return p;
}

function expectDefaults(p, where) {
  const bad = [];
  if (p.type !== 'checkbox') bad.push(`tiles are ${p.type} (single protocol): the app says this build cannot serve several`);
  if (p.tiles !== 6) bad.push(`${p.tiles} tiles, want 6`);
  if (p.checked.join() !== ALL.join()) bad.push(`ticked ${p.checked.join() || 'none'}, want all six`);
  if (p.primary !== 'wireguard') bad.push(`main tile ${p.primary}, want wireguard`);
  if (!p.list || p.list.value !== 'wireguard' || p.list.options.length !== 6) bad.push(`Main protocol list ${JSON.stringify(p.list)}, want shown with wireguard of 6`);
  if (p.descriptions) bad.push(`${p.descriptions} description lines under the tiles, want none`);
  if (p.heights.length !== 1 || p.ragged) bad.push(`tiles not aligned: heights ${p.heights.join('/')} px${p.ragged ? ', ragged rows' : ''}`);
  if (bad.length) throw new Error(`${where}: ${bad.join('; ')}`);
}

// A native <select> cannot be driven by pointer in a headless window: set it the way React hears a user's pick.
async function pickMain(t, id) {
  await t.page.js(`(() => { const s = [...document.querySelectorAll('.dl-main-pick select')].filter((e) => e.getClientRects().length).pop();
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(s, ${JSON.stringify(id)});
    s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await t.settle();
}

// Not exact: the main tile also holds its screen-reader label "Main protocol".
const tile = (t, label) => t.click(label, { sel: '.dl-protocols .dl-choice' });

export async function run(t, ctx) {
  await firstStart(t, ctx); // ends on Deploy locally

  // Deploy locally: defaults, then the main-protocol logic.
  expectDefaults(await picker(t, 'Deploy locally'), 'Deploy locally');
  await t.check('local protocols default', { keep: true });
  // Owner 12-21: no line of text beside the list, a "?" next to "Main protocol" explains it on hover.
  if (await t.page.js(`(() => { const f = [...document.querySelectorAll('fieldset.dl-protocols')].filter((e) => e.getClientRects().length).pop();
    return !!f && !f.querySelector('.dl-main-pick small') && !!f.querySelector('.dl-main-title .info-tip-badge'); })()`) !== true) {
    throw new Error('Main protocol must carry a ? help tip and no line of text beside the list');
  }
  await t.check('local main protocol help', {
    keep: true,
    before: `(() => { const f = [...document.querySelectorAll('fieldset.dl-protocols')].filter((e) => e.getClientRects().length).pop();
      f.querySelector('.dl-main-title .info-tip-badge').focus(); return true; })()`,
  });
  if (await t.page.js(`getComputedStyle(document.querySelector('.dl-main-title .info-tip-bubble')).textTransform`) !== 'none') {
    throw new Error('the Main protocol tip must read as a sentence, not upper case');
  }

  await tile(t, 'WireGuard'); // untick the main one: the next ticked one takes over
  let p = await picker(t, 'local');
  if (p.checked.includes('wireguard') || p.primary !== 'amneziawg' || p.list?.value !== 'amneziawg') {
    throw new Error('unticking the main protocol must hand it to the next: ' + JSON.stringify(p));
  }
  await pickMain(t, 'xray');
  p = await picker(t, 'local');
  // Tiles keep their places; the chosen order (main first) is the list's order.
  if (p.primary !== 'xray' || p.list?.value !== 'xray' || p.list?.options[0] !== 'xray') throw new Error('the list must set the main protocol: ' + JSON.stringify(p));
  await tile(t, 'WireGuard'); // ticked again: joins at the end, main unchanged
  p = await picker(t, 'local');
  if (p.primary !== 'xray' || p.list?.options.at(-1) !== 'wireguard' || p.list?.options.length !== 6) throw new Error('ticking again must not move the main: ' + JSON.stringify(p));
  for (const name of ['AmneziaWG', 'V2Ray', 'OpenVPN', 'Hysteria2', 'WireGuard']) await tile(t, name);
  p = await picker(t, 'local');
  // Owner 12-21: the list stays, greyed out and unselectable, showing the one protocol left.
  if (p.checked.join() !== 'xray' || p.list?.value !== 'xray' || p.list?.disabled !== true || p.disabled.join() !== 'xray') {
    throw new Error('down to one protocol: the list stays greyed out on it and the last box is locked: ' + JSON.stringify(p));
  }
  await t.check('local one protocol left', { keep: true });

  // Deploy via SSH, single server.
  await t.click('Deploy via SSH', { sel: '.nav-item' });
  await t.until(`!!document.querySelector('.dl-ssh-workspace fieldset.dl-protocols')`, 'Deploy via SSH form', 15000);
  expectDefaults(await picker(t, 'Deploy via SSH'), 'Deploy via SSH');
  await t.check('ssh protocols default', { keep: true });

  await t.click('Batch', { sel: 'button' });
  if (await t.page.js(`document.querySelector('.batch-settings-toggle')?.getAttribute('aria-expanded') === 'false'`)) {
    await t.click('Shared settings', { sel: '.batch-settings-toggle' });
  }
  await t.until(`!!document.querySelector('#batch-shared-settings fieldset.dl-protocols')`, 'batch settings', 15000);
  expectDefaults(await picker(t, 'Batch'), 'Batch');
  await t.check('batch protocols default', { keep: true });
  // The top of the shared settings card in frame: the owner reviews the "Protocol" label above "VPN protocols".
  await t.check('batch settings top', {
    keep: true,
    before: `(() => { for (let e = document.querySelector('#batch-shared-settings'); e; e = e.parentElement) if (e.scrollHeight > e.clientHeight) e.scrollTop = 0; return true; })()`,
  });
  // Batch keeps the server logins by default too (a restart lost them before).
  const remember = await t.page.js(`[...document.querySelectorAll('#batch-shared-settings label')].find((l) => l.textContent.includes('Remember login on this computer'))?.querySelector('input')?.checked ?? null`);
  if (remember !== true) throw new Error('batch: "Remember login on this computer" must be there and ticked, got ' + remember);
  if (await t.page.js(`!!document.querySelector('.batch-shared-dialog')`)) {
    await t.click('Close', { within: '.batch-shared-dialog', sel: 'button' });
  }
  // All six take 11 ports: two rows on one server must not overlap.
  await t.page.js(`(() => { const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    for (const i of [...document.querySelectorAll('input[placeholder="1.2.3.4"]')].slice(0, 2)) {
      set.call(i, '203.0.113.7'); i.dispatchEvent(new Event('input', { bubbles: true })); } })()`);
  await t.settle();
  const ports = await t.page.js(`[...document.querySelectorAll('input[placeholder="1.2.3.4"]')].slice(0, 2)
    .map((i) => Number(i.closest('.grid').querySelectorAll('input[type=number]')[1].value))`);
  if (Math.abs(ports[1] - ports[0]) < 11) throw new Error(`two batch rows on one server overlap: first ports ${ports.join(', ')} with 11-port blocks`);
  await t.check('batch two rows one server', { keep: true });
}

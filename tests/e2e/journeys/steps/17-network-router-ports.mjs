// Journey 17, part 1 (FINAL-TEST-PLAN phase 4): the Network page against a home router that speaks UPnP.
// The router is a stand-in: the real miniupnpd on the Linux runner (.github/live/router-standin.sh, started by
// journeys.yml, which exports JOURNEY_ROUTER_CTL), reporting the runner's public address as its WAN address.
// - The page reads the network: verdict "can host a node once its ports are open", the primary "Open ports on the router".
// - Router gone (miniupnpd stopped): Open ports answers "The router did not open the ports" with the reason; nothing
//   is written down as opened.
// - Router back: Open ports answers "Ports opened on the router"; the router holds 20000-20004 TCP and UDP for this
//   computer, named "Sentinel node"; the app wrote the range down (router-ports.json) so a node's removal closes it.
// - A second Open over our own entries is not refused as "already leads to" another computer.
// - Cleanup closes the range (no button: the app closes it at a node's removal) and the router holds nothing.
// Without JOURNEY_ROUTER_CTL (a local run, Windows) the router part is skipped and says so.
// Not here (part 2): port check before payment and --skip-port-check (needs a funded deploy: the lanes), the node's
// network tab, GitHub Verify, Manage Docker quit / force quit.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { run as firstStart } from './00-key-file-local-deploy.mjs';

const RANGE = { first: 20000, last: 20004 };
const ctl = process.env.JOURNEY_ROUTER_CTL;
const router = (cmd) => execFileSync('bash', [ctl, cmd], { encoding: 'utf8', timeout: 60000 });
/** The router's own list of forwards that lead into our range: "20000/TCP 'Sentinel node'". */
const forwards = () => router('list').split('\n')
  .map((l) => l.match(/^\s*\d+\s+(TCP|UDP)\s+(\d+)->[\d.]+:\d+\s+'([^']*)'/))
  .filter((m) => m && +m[2] >= RANGE.first && +m[2] <= RANGE.last)
  .map((m) => `${m[2]}/${m[1]} '${m[3]}'`).sort();
// Every toast shown since the page loaded, not only the ones still up: a success toast leaves after 5 s, and the
// click's settle (up to 8 s, the port test runs right after the open) can outlast it.
const RECORD = `(() => {
  if (window.__j17Toasts) return;
  window.__j17Toasts = [];
  const seen = new WeakSet();
  const scan = () => document.querySelectorAll('.toast-title').forEach((e) => {
    if (seen.has(e)) return;
    seen.add(e);
    window.__j17Toasts.push(e.textContent.trim() + ' | ' + (e.nextElementSibling?.textContent.trim() ?? ''));
  });
  scan();
  new MutationObserver(scan).observe(document.body, { childList: true, subtree: true, characterData: true });
})()`;
const toasts = (t) => t.page.js(`(window.__j17Toasts ?? []).slice()`);
const opened = (ctx) => {
  const file = path.join(ctx.profile, 'router-ports.json');
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
};

async function toast(t, title, what, ms = 90000) {
  const prefix = JSON.stringify(title + ' |');
  await t.until(`(window.__j17Toasts ?? []).some((s) => s.startsWith(${prefix}))`, what, ms)
    .catch(async (err) => { throw new Error(`${err.message}; toasts seen: ${JSON.stringify(await toasts(t))}`); });
  return (await toasts(t)).findLast((s) => s.startsWith(title + ' |'));
}

export async function run(t, ctx) {
  await firstStart(t, ctx);
  if (!ctl) {
    console.log('skip  journey 17 router part: JOURNEY_ROUTER_CTL not set (no stand-in router here)');
    return;
  }
  router('start');
  // The other window size may have left entries if it failed half way: start from an empty router.
  await t.page.js(`window.api.network.closePorts(${JSON.stringify(RANGE)})`, 60000);

  await t.click('Network', { sel: '.nav-item' });
  await t.page.js(RECORD);
  await t.until(`!!document.querySelector('.nw-page .nw-verdict h2') && !document.querySelector('.nw-page .nw-verdict[role=status]')`, 'the network read', 120000);
  const verdict = await t.page.js(`document.querySelector('.nw-page .nw-verdict h2').textContent.trim()`);
  if (verdict !== 'This network can host a node once its ports are open') {
    const details = await t.page.js(`document.querySelector('.nw-page')?.innerText.slice(0, 600)`);
    throw new Error(`with a UPnP router that holds the public address, the verdict is "${verdict}". Page: ${details}`);
  }
  const primary = await t.page.js(`[...document.querySelectorAll('.nw-verdict .btn-primary')].map((b) => b.textContent.trim())`);
  if (!primary.includes('Open ports on the router')) throw new Error(`the router verdict must offer "Open ports on the router" as its primary action, has ${JSON.stringify(primary)}`);
  await t.check('network router found', { keep: true });

  // ─── The router stops answering between the read and the click ───
  router('stop');
  try {
    await t.click('Open ports on the router', { within: '.nw-verdict' });
    const said = await toast(t, 'The router did not open the ports', 'the refusal when the router is gone');
    if (!/does not answer|Turn on UPnP/.test(said ?? '')) throw new Error(`a router that does not answer must be named as the reason, toast says: ${said}`);
    if (opened(ctx).length) throw new Error(`a failed open was written down as opened: ${JSON.stringify(opened(ctx))}`);
    await t.check('network router gone', { keep: true });
  } finally {
    router('start');
  }

  // ─── Router back: open the next node's ports ───
  await t.until(`!document.querySelector('.nw-verdict .btn-primary')?.disabled`, 'the Open button free again', 60000);
  await t.click('Open ports on the router', { within: '.nw-verdict' });
  await toast(t, 'Ports opened on the router', 'ports opened', 120000);
  const want = [];
  for (let p = RANGE.first; p <= RANGE.last; p++) want.push(`${p}/TCP 'Sentinel node'`, `${p}/UDP 'Sentinel node'`);
  want.sort();
  const got = forwards();
  if (JSON.stringify(got) !== JSON.stringify(want)) throw new Error(`the router holds ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
  if (!opened(ctx).some((r) => r.first === RANGE.first && r.last === RANGE.last)) throw new Error(`the opened range is not written down for the node's removal: ${JSON.stringify(opened(ctx))}`);
  await t.check('network ports opened', { keep: true });

  // Again, over our own entries: must not be refused as another computer's.
  await t.until(`!document.querySelector('.nw-verdict .btn-primary')?.disabled`, 'the Open button free again', 120000);
  const before = (await toasts(t)).length;
  await t.click('Open ports on the router', { within: '.nw-verdict' });
  await t.until(`[...document.querySelectorAll('.nw-verdict .btn-primary')].some((b) => b.textContent.trim() === 'Open ports on the router' && !b.disabled)`, 'the second open answered', 120000);
  const refusal = (await toasts(t)).slice(before).find((s) => s.startsWith('The router did not open the ports'));
  if (refusal) throw new Error(`opening our own ports a second time was refused: ${refusal}`);
  if (JSON.stringify(forwards()) !== JSON.stringify(want)) throw new Error(`after the second open the router holds ${JSON.stringify(forwards())}`);

  // ─── Cleanup: what a node's removal does ───
  const closed = await t.page.js(`window.api.network.closePorts(${JSON.stringify(RANGE)})`, 60000);
  if (!closed.ok || closed.closed !== want.length) throw new Error(`closing the range answered ${JSON.stringify(closed)}, want ${want.length} closed`);
  if (forwards().length) throw new Error(`after closing, the router still holds ${JSON.stringify(forwards())}`);
  if (opened(ctx).length) throw new Error(`after closing, the range is still written down: ${JSON.stringify(opened(ctx))}`);
}

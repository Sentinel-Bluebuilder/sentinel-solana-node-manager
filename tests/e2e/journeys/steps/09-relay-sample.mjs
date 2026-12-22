// Journey 09, part 1 (FINAL-TEST-PLAN phase 4, "Relay set up against the runner, node reachable through it, relay
// removed"): what the window shows around a relay, in the simulation (no money, no server: journey 0's key is never
// funded). The sample data set has a working relay (198.51.100.44) that its relayed local nodes use.
// - Network page, Relay card: "Working", the relay's address, the count of nodes using it and its port ranges, all
//   equal to relay.status; Check answers "The relay works".
// - Docker off (docker.forceQuit, the sample's Manage Docker > Force quit): Check again shows "Docker is off" and Check
//   answers "The relay does not work"; Docker back (docker.start) shows "Working" again.
// - Repair opens "Repair the relay" at the Login step with the server's address filled in; Check the server with a
//   password says in the window that the simulation cannot do it; Close leaves the relay as it was.
// - Remove asks "Remove the relay?" (the tunnel leaves the server and this computer; nodes on it restart); Cancel does
//   nothing. Confirmed: "The relay was not removed" with the simulation text; the relay is still shown.
// Part 2 (money, lanes): relay.setup against the runner (sshd + WireGuard), a node moved onto it and reached through
// it from outside, then relay.remove; tests/e2e/relay-e2e.mjs is the CLI half of it.
import { attachWhere } from '../journey.mjs';
import { run as firstStart } from './00-key-file-local-deploy.mjs';

const RECORD = `(() => {
  if (window.__j09Toasts) return;
  window.__j09Toasts = [];
  const seen = new WeakSet();
  const scan = () => document.querySelectorAll('.toast-title').forEach((e) => {
    if (seen.has(e)) return;
    seen.add(e);
    window.__j09Toasts.push(e.textContent.trim() + ' | ' + (e.nextElementSibling?.textContent.trim() ?? ''));
  });
  scan();
  new MutationObserver(scan).observe(document.body, { childList: true, subtree: true, characterData: true });
})()`;
const toasts = (t) => t.page.js(`(window.__j09Toasts ?? []).slice()`);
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
const CARD = '.nw-relay-card';
const tag = (t) => t.page.js(`document.querySelector(${q(CARD + ' .sy-tag')})?.textContent.trim() ?? ''`);
const fact = (t, label) => t.page.js(`[...document.querySelectorAll(${q(CARD + ' .nw-relay-metrics > div')})]
  .find((d) => d.querySelector('dt')?.textContent.trim() === ${q(label)})?.querySelector('dd')?.textContent.trim() ?? null`);
const tagIs = (t, text, what, ms = 30000) => t.until(`document.querySelector(${q(CARD + ' .sy-tag')})?.textContent.trim() === ${q(text)}`, what, ms);

export async function run(t, ctx) {
  await firstStart(t, ctx);
  const live = t.page;
  await t.click('Simulation', { sel: 'button[aria-pressed]' });
  const sim = await attachWhere(ctx.port, 'window.api?.simulation?.active === true && !!window.__nmInspect',
    { width: ctx.width, height: ctx.height, what: 'the simulation is active' });
  t.attach(sim);
  await t.until(`[...document.querySelectorAll('button[aria-pressed=true]')].some((b) => b.textContent.includes('Exit simulation'))`, 'Exit simulation in the sample view', 30000);
  await t.page.js(RECORD);

  // The relay as the sample reports it, then as the Network page shows it.
  const status = await t.page.js('window.api.relay.status()', 15000);
  if (status?.state !== 'working' || !status.relay?.publicIp) throw new Error(`the sample must have a working relay: ${q(status).slice(0, 300)}`);
  await t.click('Network', { sel: '.nav-item' });
  await tagIs(t, 'Working', '"Working" on the Relay card');
  const address = await fact(t, 'Address');
  if (address !== status.relay.publicIp) throw new Error(`Address on the Relay card: ${address}, relay.status: ${status.relay.publicIp}`);
  const using = await fact(t, 'Nodes using it');
  if (using !== String(status.nodeIds.length)) throw new Error(`Nodes using it: ${using}, relay.status lists ${status.nodeIds.length}`);
  const shownRanges = await t.page.js(`document.querySelectorAll(${q(CARD + ' .nw-forwarded-ports li')}).length`);
  if (shownRanges !== status.relay.ranges.length) throw new Error(`the card lists ${shownRanges} port ranges, relay.status ${status.relay.ranges.length}`);
  await t.check('relay card working', { keep: true });

  let before = (await toasts(t)).length;
  await t.click('Check', { within: '.nw-relay-actions' });
  const works = await toastAfter(t, before, 'The relay works', '"The relay works" after Check');
  if (!works.includes('The tunnel is up and every node port is open.')) throw new Error(`"The relay works" must say what was checked: ${works}`);

  // Docker off: the relay helper runs in Docker, so the relay cannot work.
  await t.page.js('window.api.docker.forceQuit().then(() => true)', 15000);
  await t.click('Check again', { within: 'main' });
  await tagIs(t, 'Docker is off', '"Docker is off" on the Relay card after Docker quit');
  before = (await toasts(t)).length;
  await t.click('Check', { within: '.nw-relay-actions' });
  await toastAfter(t, before, 'The relay does not work', '"The relay does not work" with Docker off');
  await t.check('relay docker off', { keep: true });
  await t.page.js('window.api.docker.start().then(() => true)', 15000);
  await t.click('Check again', { within: 'main' });
  await tagIs(t, 'Working', '"Working" again with Docker back');

  // Repair: starts at the login, the server known.
  await t.click('Repair', { within: '.nw-relay-actions' });
  await t.until(`document.querySelector('.nw-modal .card-title')?.textContent.trim() === 'Repair the relay'`, '"Repair the relay"', 10000);
  const now = await t.page.js(`document.querySelector('.nw-steps [aria-current=step]')?.textContent.trim() ?? ''`);
  if (!now.endsWith('Login')) throw new Error(`Repair must start at the Login step, not "${now}"`);
  const usesSaved = await t.page.js(`[...document.querySelectorAll('.nw-modal .sy-caption')].some((e) => e.textContent.includes('The saved login of'))`);
  if (!usesSaved) {
    const host = await t.page.js(`document.querySelector('.nw-modal .nw-form input.mono-inline')?.value ?? ''`);
    if (host !== status.relay.host) throw new Error(`Repair must fill in the relay's server ${status.relay.host}, not "${host}"`);
    if ((await t.page.js(`[...document.querySelectorAll('.nw-modal-foot button')].find((b) => b.textContent.includes('Check the server'))?.disabled`)) !== true) {
      throw new Error('Check the server must be held back until a password or key is entered');
    }
    await t.type('.nw-modal input[type=password]', 'journey-09-not-a-real-password');
  }
  await t.check('repair login', { keep: true });
  before = (await toasts(t)).length;
  await t.click('Check the server', { within: '.nw-modal-foot' });
  await t.until(`[...document.querySelectorAll('.nw-modal [role=alert]')].some((e) => e.textContent.includes(${q(SIM)}))`,
    'the simulation text in the Repair window', 20000);
  await t.check('repair refused in simulation', { keep: true });
  await t.click('Close', { within: '.nw-modal-head' });
  await t.until(`!document.querySelector('.nw-modal')`, 'the Repair window closed', 5000);
  await tagIs(t, 'Working', '"Working" after the refused repair', 15000);

  // Remove: asks, Cancel does nothing, confirmed it is refused and the relay stays.
  before = (await toasts(t)).length;
  await t.click('Remove', { within: '.nw-relay-actions', exact: true });
  await t.until(`[...document.querySelectorAll('.confirm .confirm-title')].some((e) => e.textContent.trim() === 'Remove the relay?')`, '"Remove the relay?"', 10000);
  const ask = await t.page.js(`[...document.querySelectorAll('.confirm')].pop().textContent`);
  if (!ask.includes('The tunnel is taken off the server and this computer.')) throw new Error(`the question must say what goes: ${ask.slice(0, 300)}`);
  if (status.nodeIds.length && !ask.includes('Your nodes on it get the public address of this connection back and restart.')) {
    throw new Error(`with nodes on the relay the question must say they restart: ${ask.slice(0, 400)}`);
  }
  await t.check('remove relay question', { keep: true });
  await t.click('Cancel', { within: '.confirm-actions', exact: true });
  await t.until(`!document.querySelector('.confirm')`, 'the remove question closed by Cancel', 5000);
  await noToastSince(t, before, 'Cancel on the remove question');
  await t.click('Remove', { within: '.nw-relay-actions', exact: true });
  await t.until(`!!document.querySelector('.confirm')`, 'the remove question again', 10000);
  await t.click('Remove relay', { within: '.confirm-actions', exact: true });
  const refused = await toastAfter(t, before, 'The relay was not removed', '"The relay was not removed" in the simulation');
  if (!refused.includes(SIM)) throw new Error(`the simulation must say it cannot remove the relay: ${refused}`);
  await tagIs(t, 'Working', '"Working" after the refused removal', 15000);
  if ((await fact(t, 'Address')) !== status.relay.publicIp) throw new Error('the relay address left the card after a refused removal');
  await t.check('remove refused in simulation', { keep: true });

  await t.click('Exit simulation', { sel: 'button[aria-pressed]', closesPage: true });
  t.attach(live);
  await t.until(`!window.api.simulation.active && !!document.querySelector('.nav-item')`, 'the live window after Exit simulation', 30000);
}

// Journey 18, part 2 (FINAL-TEST-PLAN phase 4): the Settings a user changes once and forgets.
// Timers: a too-short and a too-long pace are pulled to the limits when the field is left, saved, the day's call
//   estimate follows, Reset to defaults saves the defaults back.
// Priority fee: letters are dropped, over 10,000,000 is refused before Save, a real value is saved, then 0 again.
// Image source: Build from source with a folder that is not a source tree is refused by the app (nothing stored),
//   Download shows the pinned published image.
// Docker off: the Docker socket is pointed at a socket nobody answers on (a stopped daemon, as the app sees it); the
//   system report must say Docker is not reachable. Then the chain-call server: a wrong login is refused with the
//   reason, the runner itself over SSH (JOURNEY_SSH_USER / JOURNEY_SSH_KEY, set by journeys.yml) connects, Forget
//   clears it. Without those variables that part is skipped and says so (a local run).
// Saved logins: the card says there are none (a login is only saved by a deploy, which costs money: the lanes do it).
// Not here: image build itself, alerts, deploy/removal cut at each stage (part 3). No money: the wallet is unfunded.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { run as firstStart } from './00-key-file-local-deploy.mjs';

const q = JSON.stringify;
const settings = (t) => t.page.js('window.api.settings.get()', 15000);
const saveDisabled = (t) => t.page.js(`[...document.querySelectorAll('.settings-page button.btn-primary')].find((b) => b.textContent.includes('Save changes'))?.disabled ?? null`);
const field = (label) => `input[aria-label=${q(label)}]`;
const value = (t, sel) => t.page.js(`document.querySelector(${q(sel)})?.value ?? null`);

async function section(t, label) {
  await t.click(label, { within: '.settings-nav', exact: true });
  await t.until(`[...document.querySelectorAll('.settings-nav button[aria-pressed=true]')].some((b) => b.textContent.trim() === ${q(label)})`, `Settings section ${label}`, 10000);
}

/** Leaves the focused field the way a person does: Tab. */
async function tab(t) {
  for (const type of ['keyDown', 'keyUp']) await t.page.send('Input.dispatchKeyEvent', { type, key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
  await t.settle();
}

/** Save, then wait until the stored settings match `want` (the badge text stays from an earlier save). */
async function save(t, want, what) {
  await t.click('Save changes', { within: '.settings-page' });
  const end = Date.now() + 20000;
  let got;
  while (Date.now() < end) {
    got = await settings(t);
    if (Object.entries(want).every(([k, v]) => q(got[k]) === q(v))) return got;
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`after Save (${what}) the stored settings are ${q(Object.fromEntries(Object.keys(want).map((k) => [k, got?.[k]])))}, want ${q(want)}`);
}

export async function run(t, ctx) {
  await firstStart(t, ctx);
  await t.click('Settings', { sel: '.nav-item' });
  await t.until(`!!document.querySelector('.settings-page')`, 'Settings page', 20000);

  // ─── Timers ───
  await section(t, 'App preferences');
  const WALLET = field('Wallet balance, seconds'), NODES = field('Node status, seconds');
  const estimate = () => t.page.js(`document.querySelector('.settings-refresh-estimate')?.textContent.trim() ?? ''`);
  const before = await estimate();
  if (!/\d/.test(before)) throw new Error(`the call estimate shows no number: "${before}"`);
  await t.type(WALLET, '5');
  await tab(t);
  await t.type(NODES, '99999');
  await tab(t);
  const shown = { wallet: await value(t, WALLET), nodes: await value(t, NODES) };
  if (shown.wallet !== '10' || shown.nodes !== '600') throw new Error(`paces out of range must be pulled to the limits when the field is left: wallet "${shown.wallet}" (want 10), nodes "${shown.nodes}" (want 600)`);
  const after = await estimate();
  if (after === before) throw new Error(`the call estimate did not follow the new paces: "${after}"`);
  await t.check('settings timers at the limits', { keep: true });
  await save(t, { walletRefreshIntervalSec: 10, nodeRefreshIntervalSec: 600 }, 'timers at the limits');
  await t.click('Reset to defaults', { within: '.settings-page' });
  const back = await save(t, { walletRefreshIntervalSec: 60, nodeRefreshIntervalSec: 60 }, 'timers reset');
  if (back.hiddenRefreshIntervalSec !== 300 || back.rpcCheckIntervalSec !== 60) throw new Error(`Reset to defaults left other paces changed: ${q(back)}`);
  if ((await estimate()) !== before) throw new Error(`after Reset the estimate is "${await estimate()}", it was "${before}"`);
  await t.check('settings timers reset');

  // ─── Priority fee ───
  await section(t, 'Network');
  const FEE = field('Priority fee in micro-lamports per compute unit');
  await t.type(FEE, 'abc5000');
  if ((await value(t, FEE)) !== '5000') throw new Error(`letters must be dropped from the priority fee, field shows "${await value(t, FEE)}"`);
  await t.type(FEE, '99999999');
  const bad = await t.page.js(`document.querySelector(${q(FEE)}).getAttribute('aria-invalid')`);
  if (bad !== 'true' || (await saveDisabled(t)) !== true) throw new Error(`a priority fee over 10,000,000 must be refused before Save: aria-invalid ${bad}, Save disabled ${await saveDisabled(t)}`);
  await t.check('settings priority fee too high');
  await t.type(FEE, '5000');
  await save(t, { priorityFeeMicroLamports: 5000 }, 'priority fee 5000');
  await t.type(FEE, '0');
  await save(t, { priorityFeeMicroLamports: 0 }, 'priority fee 0');

  // ─── Image source ───
  await section(t, 'Node runtime');
  await t.click('Build from source', { within: '.settings-page' });
  await t.until(`document.querySelector('#settings-runtime')?.textContent.includes('10 to 20 minutes') && !!document.querySelector(${q(field('Source folder'))})`, 'build-from-source caption and folder field', 10000);
  const notSource = path.join(path.dirname(ctx.profile), 'not-a-source-tree');
  fs.mkdirSync(notSource, { recursive: true });
  await t.type(field('Source folder'), notSource);
  await t.click('Save changes', { within: '.settings-page' });
  await t.until(`document.querySelector('.settings-page')?.textContent.includes('is not a node source folder')`, 'a folder without the source tree refused with the reason', 20000);
  if ((await settings(t)).nodeImageSource !== 'prebuilt') throw new Error('a refused source folder must leave the image source on Download');
  await t.check('settings source folder refused', { keep: true });
  await t.click('Discard', { within: '.settings-page', exact: true });
  await t.until(`document.querySelector('#settings-runtime')?.textContent.includes('prebuilt-')`, 'Download shows the published image tag', 10000);
  await t.check('settings image download');

  // ─── Docker off: a socket nobody answers on ───
  // Windows has no socket files (listen on one is EACCES) and the app accepts only a named pipe there.
  const sock = process.platform === 'win32'
    ? `\\\\.\\pipe\\dead-docker-${process.pid}-${ctx.width}`
    : path.join(path.dirname(ctx.profile), `dead-docker-${process.pid}-${ctx.width}.sock`);
  if (process.platform !== 'win32') fs.rmSync(sock, { force: true });
  const dead = net.createServer((c) => c.destroy());
  await new Promise((ok, no) => { dead.once('error', no); dead.listen(sock, ok); });
  try {
    await t.type(field('Docker socket path'), sock);
    await save(t, { dockerSocket: sock }, 'dead Docker socket');
    const report = await t.page.js('window.api.system.report()', 60000);
    if (report.dockerReachable) throw new Error(`with the Docker socket nobody answers on, the app still reports Docker reachable (${q(report.dockerVersion)})`);
    await t.check('settings docker socket dead');

    // ─── Chain-call server ───
    await section(t, 'Servers');
    const card = '#chain-call-server';
    const tag = () => t.page.js(`document.querySelector('${card} .sy-tag')?.textContent.trim() ?? ''`);
    if (!/not set/i.test(await tag())) throw new Error(`chain-call server must start "Not set", shows "${await tag()}"`);
    const logins = await t.page.js(`document.querySelector('.saved-logins-card')?.textContent ?? ''`);
    if (!logins.includes('No saved logins.')) throw new Error(`a new wallet must have no saved logins, card shows: ${logins.slice(0, 200)}`);
    await t.check('settings servers', { keep: true });

    const user = process.env.JOURNEY_SSH_USER, keyFile = process.env.JOURNEY_SSH_KEY;
    if (!user || !keyFile) {
      console.log('skip  chain-call server over SSH: JOURNEY_SSH_USER / JOURNEY_SSH_KEY not set');
    } else {
      // Wrong login: refused, the reason on the card, nothing connected.
      await t.type(`${card} input[placeholder="Host or IP address"]`, '127.0.0.1');
      await t.type(`${card} input[placeholder="root"]`, user);
      await t.click('Password', { within: `${card} .sy-seg` });
      await t.type(`${card} input[type=password]`, 'not-the-password');
      await t.click('Connect', { within: card });
      await t.until(`!!document.querySelector('${card} [role=alert]')?.textContent.trim()`, 'wrong SSH login refused with a reason', 90000);
      if (!/not set/i.test(await tag()) || (await t.page.js('window.api.nodes.chainHost()'))) throw new Error('a refused login must leave the chain-call server Not set');
      await t.check('chain-call server wrong login', { keep: true });

      // The runner itself: SSH, Docker, the published image (downloaded once, checked).
      await t.click('Key', { within: `${card} .sy-seg` });
      await t.type(`${card} textarea`, fs.readFileSync(keyFile, 'utf8'));
      await t.click('Connect', { within: card });
      await t.until(`document.querySelector('${card} .sy-tag')?.textContent.trim() === 'Connected' || !!document.querySelector('${card} [role=alert]')?.textContent.trim()`, 'chain-call server connected', 15 * 60000);
      const err = await t.page.js(`document.querySelector('${card} [role=alert]')?.textContent.trim() ?? ''`);
      if (err) throw new Error(`the runner over SSH was refused as chain-call server: ${err}`);
      const label = await t.page.js('window.api.nodes.chainHost()');
      if (label !== `${user}@127.0.0.1:22`) throw new Error(`chain-call server label "${label}", want ${user}@127.0.0.1:22`);
      await t.check('chain-call server connected', { keep: true });
      await t.click('Forget', { within: card, exact: true });
      await t.until(`/not set/i.test(document.querySelector('${card} .sy-tag')?.textContent ?? '')`, 'chain-call server forgotten', 10000);
      if (await t.page.js('window.api.nodes.chainHost()')) throw new Error('Forget left the chain-call server set');
      await t.check('chain-call server forgotten');
    }

    // Docker back to automatic.
    await section(t, 'Node runtime');
    await t.type(field('Docker socket path'), ' ');
    for (const type of ['keyDown', 'keyUp']) await t.page.send('Input.dispatchKeyEvent', { type, key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
    await t.settle();
    await save(t, { dockerSocket: '' }, 'Docker socket automatic');
  } finally {
    dead.close();
    if (process.platform !== 'win32') fs.rmSync(sock, { force: true });
  }
}

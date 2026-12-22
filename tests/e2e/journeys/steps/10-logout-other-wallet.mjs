// Journey 10 (FINAL-TEST-PLAN phase 4): log out, log into another wallet, and no data of the first one shows on any
// page. Wallet A (journey 0's throwaway key file) leaves marks: its address, a node name typed on Deploy locally and a
// host typed on Deploy via SSH. Sidebar → Log out (LOGOUT typed; a near miss holds the button back) → same page
// signed out → Create / Restore wallet → wallet B by a second key file. Then every sidebar page: neither A's address (whole or the first 8
// characters, which every shortened form starts with) nor a mark may be in the text, an input's value, a title or an
// aria-label. Activity must hold B's own "wallet restored" and none of A's. No money: both wallets are never funded.
// Not here: nodes, earnings and usage of a funded wallet A (the chaos and cli-rest lanes check wallet scoping with money).
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { run as firstStart } from './00-key-file-local-deploy.mjs';

const { Keypair } = createRequire(import.meta.url)('@solana/web3.js');
const PAGES = ['Overview', 'My Nodes', 'Activity', 'Deploy locally', 'Deploy via SSH', 'Manage Docker', 'Network', 'Usage',
  'Earnings', 'Wallet', 'CLI', 'System', 'On-Chain Specs', 'GitHub Verify', 'Settings', 'Help'];

const address = (t) => t.page.js('window.api.wallet.get().then((w) => w?.address ?? null)', 15000);

/** Every place the page can show a value: text, input values, titles, aria-labels, open dialogs. */
const seen = (t) => t.page.js(`(() => {
  const parts = [document.body.innerText];
  for (const e of document.querySelectorAll('input, textarea, select')) parts.push(e.value || '');
  for (const e of document.querySelectorAll('[title], [aria-label], [placeholder]')) parts.push(e.getAttribute('title') || '', e.getAttribute('aria-label') || '', e.getAttribute('placeholder') || '');
  return parts.join('\\n');
})()`);

export async function run(t, ctx) {
  // Wallet A, with its marks.
  await firstStart(t, ctx);
  const a = await address(t);
  if (!a) throw new Error('wallet A has no address');
  const tag = Date.now().toString(36);
  const markName = 'j10-a-node-' + tag;
  const markHost = 'j10-a-host-' + tag + '.example';
  await t.type('input[placeholder="my-dvpn-node"]', markName);
  await t.click('Deploy via SSH', { sel: '.nav-item' });
  await t.type('input[placeholder="IP address or hostname"]', markHost);
  await t.check('wallet A marks typed');

  // Log out from the sidebar.
  await t.click('Log out', { sel: '.nav-item' });
  await t.until(`!!document.querySelector('.confirm [aria-labelledby=confirm-type-label]')`, 'LOGOUT prompt', 10000);
  await t.check('logout prompt', { keep: true });
  await t.type('.confirm [aria-labelledby=confirm-type-label]', 'LOGOU');
  const held = await t.page.js(`[...document.querySelectorAll('.confirm-actions button')].find((b) => b.textContent.trim() === 'Log out')?.disabled === true`);
  if (!held) throw new Error('"Log out" must stay disabled until LOGOUT is typed in full');
  await t.type('.confirm [aria-labelledby=confirm-type-label]', 'LOGOUT');
  await t.click('Log out', { within: '.confirm-actions', sel: 'button', exact: true });
  // The app stays on the page it was on, signed out (run 50783799496: Deploy via SSH with the host field emptied);
  // the sidebar offers "Create / Restore wallet" in place of Log out.
  await t.until(`document.body.innerText.includes('Create / Restore wallet')`, 'signed-out sidebar', 30000);
  if (await address(t)) throw new Error('after Log out the app still has a wallet: ' + (await address(t)));
  let out = await seen(t);
  for (const m of [a.slice(0, 8), markName, markHost]) if (out.includes(m)) throw new Error(`signed-out page still shows wallet A's "${m}"`);
  await t.check('signed out', { keep: true });
  await t.click('Create / Restore wallet');
  await t.until(`document.body.innerText.includes('Use a key file')`, 'wallet setup', 30000);
  out = await seen(t);
  for (const m of [a.slice(0, 8), markName, markHost]) if (out.includes(m)) throw new Error(`wallet setup still shows wallet A's "${m}"`);
  await t.check('wallet setup after logout');

  // Wallet B by a second key file.
  await t.click('Use a key file');
  const kb = Keypair.generate();
  const keyFile = path.join(path.dirname(ctx.profile), 'throwaway-10b-' + path.basename(ctx.profile) + '.json');
  fs.writeFileSync(keyFile, JSON.stringify(Array.from(kb.secretKey)), { mode: 0o600 });
  await t.file('.ws-key-import input[type=file]', keyFile);
  await t.until(`!!document.querySelector('.ws-key-import [role=alert]') || !document.querySelector('.ws-key-import')`, 'key file B import', 30000);
  const refused = await t.page.js(`document.querySelector('.ws-key-import [role=alert]')?.textContent ?? ''`);
  if (refused) throw new Error('key file B refused: ' + refused);
  const b = kb.publicKey.toBase58();
  if ((await address(t)) !== b) throw new Error(`wallet B: want ${b}, got ${await address(t)}`);
  await t.click('Proceed to dashboard');

  // Every page: nothing of A.
  const leaks = [];
  for (const name of PAGES) {
    await t.click(name, { sel: '.nav-item' });
    await t.settle();
    if (name === 'Activity') {
      await t.until(`!!document.querySelector('.ac-card') && !document.querySelector('.ac-card[aria-busy]')`, 'activity read', 20000);
    }
    const text = await seen(t);
    for (const m of [a, a.slice(0, 8), markName, markHost]) if (text.includes(m)) leaks.push(`${name}: "${m}"`);
    if (name === 'Activity') {
      // B's own entry can land after the first read (run 50784739888, 1024x640 only): the page must show it within
      // 20 s while it stays open (live update), else the card text goes in the failure. A key file logs "Wallet imported
      // from key file" (wallet.ts), a phrase "Wallet restored" (run 50785666744 showed the key-file one).
      await t.until(`/Wallet (restored|imported from key file)/i.test(document.querySelector('.ac-card')?.innerText ?? '')`, 'B entry', 20000).catch(() => null);
      const log = await t.page.js(`document.querySelector('.ac-card').innerText`);
      if (!/Wallet (restored|imported from key file)/i.test(log)) leaks.push(`Activity: wallet B's own restore/import entry is missing after 20 s; card: ${log.replace(/\s+/g, ' ').slice(0, 400)}`);
      if (/logged out|Wallet logout/i.test(log)) leaks.push('Activity: wallet A\'s logout shows');
    }
    await t.check('wallet B ' + name);
  }
  if (leaks.length) throw new Error('wallet A shows after logging into wallet B: ' + [...new Set(leaks)].join('; '));
}

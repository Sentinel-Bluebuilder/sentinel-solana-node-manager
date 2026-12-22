// Journey 0 (first unit of phase 4): first start → onboarding → Wallet: import a key file → Deploy locally form.
// The key is a fresh throwaway made here, never funded: the deploy stops at the app's own money check, so nothing
// is spent. Journeys 1-18 build on these steps.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

export async function run(t, { profile }) {
  // Onboarding: every slide, then Get started.
  for (let i = 1; i <= 8 && (await t.page.js(`!!document.querySelector('[data-onboarding]')`)); i++) {
    await t.check('onboarding slide ' + i);
    const last = await t.page.js(`[...document.querySelectorAll('[data-onboarding] .btn-primary')].some((b) => b.textContent.includes('Get started'))`);
    await t.click(last ? 'Get started' : 'Next', { within: '[data-onboarding]' });
  }
  await t.until(`!document.querySelector('[data-onboarding]')`, 'onboarding closed', 5000);
  await t.check('wallet setup');

  // Wallet: Use a key file → Choose key file.
  await t.click('Use a key file');
  await t.check('key file panel');
  const { Keypair } = createRequire(import.meta.url)('@solana/web3.js');
  const keyFile = path.join(path.dirname(profile), 'throwaway-' + path.basename(profile) + '.json');
  fs.writeFileSync(keyFile, JSON.stringify(Array.from(Keypair.generate().secretKey)), { mode: 0o600 });
  await t.file('.ws-key-import input[type=file]', keyFile);
  await t.until(`!!document.querySelector('.ws-key-import [role=alert]') || !document.querySelector('.ws-key-import')`, 'key file import', 30000);
  const refused = await t.page.js(`document.querySelector('.ws-key-import [role=alert]')?.textContent ?? ''`);
  if (refused) throw new Error('key file refused: ' + refused);
  await t.check('wallet imported');
  await t.click('Proceed to dashboard');
  await t.check('overview');

  // Deploy locally: the form, then Deploy. An unfunded wallet must be stopped before anything is sent.
  await t.click('Deploy locally', { sel: '.nav-item' });
  await t.check('deploy locally form');
  await t.type('input[placeholder="my-dvpn-node"]', 'journey-' + Date.now().toString(36));
  // The computer check ends, then the app holds the deploy back: an unfunded wallet cannot press Deploy.
  await t.until(`!document.querySelector('main')?.innerText.includes('Checking this computer')`, 'computer check', 60000);
  await t.check('deploy form filled');
  const state = await t.page.js(`(() => { const b = document.querySelector('.dl-submit');
    return { disabled: !!b?.disabled, why: document.querySelector('main').innerText.includes('Check wallet funding') }; })()`);
  if (!state.disabled || !state.why) throw new Error('unfunded wallet: Deploy must be disabled with "Check wallet funding", got ' + JSON.stringify(state));
  await t.click('Checks', { sel: '[role=tab], button' });
  await t.check('deploy checks tab');
  await t.click('Guide', { sel: '[role=tab], button' });
  await t.check('deploy guide tab');
}

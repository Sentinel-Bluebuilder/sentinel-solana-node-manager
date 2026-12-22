// Journey 2 (FINAL-TEST-PLAN phase 4): restore by key file and by recovery phrase, then Recover nodes, by real clicks.
// Key file first (a throwaway made here), then "Back to selection" → Enter phrase: a wrong word count is held back;
// a 24-word phrase with a bad checksum asks for REPLACE, is refused and leaves the key-file wallet signed in; a valid
// phrase replaces it. My Nodes → Recover nodes on the new wallet answers "No missing nodes found"; Node actions: None.
// No money: both wallets are made here and never funded.
// Not here: Reconnect servers. Its buttons show only for a wallet with nodes on servers (Nodes.tsx showBatchConnect,
// discovered.length), which needs the funded lanes; the modal's flows run in the chaos/cli-rest lanes.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { Keypair } = require('@solana/web3.js');
const bip39 = require('@scure/bip39');
const { wordlist } = require('@scure/bip39/wordlists/english');

const address = (t) => t.page.js('window.api.wallet.get().then((w) => w.address ?? null)', 15000);
const restoreAlert = (t) => t.page.js(`document.querySelector('[aria-labelledby=ws-restore-title] [role=alert]')?.textContent.trim() ?? ''`);

async function dismissToasts(t) {
  for (let i = 0; i < 10 && (await t.page.js(`!!document.querySelector('.toast button[aria-label="Dismiss"]')`)); i++) {
    await t.click('Dismiss', { within: '.toast', sel: 'button' });
  }
}

const typePhrase = (t, words) => t.type('#ws-restore-phrase', words);

/** Restore wallet → the REPLACE prompt (a near miss keeps it held back) → Replace wallet. */
async function restoreOverCurrent(t, { probe }) {
  await t.click('Restore wallet', { within: '[aria-labelledby=ws-restore-title]' });
  await t.until(`!!document.querySelector('.confirm [aria-labelledby=confirm-type-label]')`, 'REPLACE prompt', 10000);
  if (probe) {
    await t.check('replace prompt', { keep: true });
    await t.type('.confirm [aria-labelledby=confirm-type-label]', 'REPLAC');
    const held = await t.page.js(`[...document.querySelectorAll('.confirm-actions button')].find((b) => b.textContent.includes('Replace wallet'))?.disabled === true`);
    if (!held) throw new Error('"Replace wallet" must stay disabled until REPLACE is typed in full');
  }
  await t.type('.confirm [aria-labelledby=confirm-type-label]', 'REPLACE');
  await t.click('Replace wallet', { within: '.confirm-actions', sel: 'button' });
}

export async function run(t, { profile }) {
  // Onboarding, then the key file.
  for (let i = 1; i <= 8 && (await t.page.js(`!!document.querySelector('[data-onboarding]')`)); i++) {
    const last = await t.page.js(`[...document.querySelectorAll('[data-onboarding] .btn-primary')].some((b) => b.textContent.includes('Get started'))`);
    await t.click(last ? 'Get started' : 'Next', { within: '[data-onboarding]' });
  }
  await t.until(`!document.querySelector('[data-onboarding]') && document.body.innerText.includes('Use a key file')`, 'wallet setup', 10000);
  await t.click('Use a key file');
  const key = Keypair.generate();
  const keyFile = path.join(path.dirname(profile), 'throwaway-02-' + path.basename(profile) + '.json');
  fs.writeFileSync(keyFile, JSON.stringify(Array.from(key.secretKey)), { mode: 0o600 });
  await t.file('.ws-key-import input[type=file]', keyFile);
  await t.until(`!!document.querySelector('.ws-key-import [role=alert]') || !document.querySelector('.ws-key-import')`, 'key file import', 30000);
  const refused = await t.page.js(`document.querySelector('.ws-key-import [role=alert]')?.textContent ?? ''`);
  if (refused) throw new Error('key file refused: ' + refused);
  const keyAddr = key.publicKey.toBase58();
  if ((await address(t)) !== keyAddr) throw new Error(`key file wallet: want ${keyAddr}, got ${await address(t)}`);
  await t.check('key file wallet');

  // Enter a phrase over it.
  await t.click('Back to selection');
  await t.click('Enter phrase');
  await t.until(`!!document.querySelector('#ws-restore-phrase')`, 'phrase form', 10000);
  await t.check('phrase form empty');
  const phrase = bip39.generateMnemonic(wordlist, 256);
  const words = phrase.split(' ');
  await typePhrase(t, words.slice(0, 11).join(' '));
  const short = await t.page.js(`({ held: document.querySelector('[aria-labelledby=ws-restore-title] .btn-primary').disabled,
    said: document.querySelector('#ws-restore-count').textContent })`);
  if (!short.held || !/11 words/.test(short.said)) throw new Error('11 words must hold Restore back and say so: ' + JSON.stringify(short));
  await t.check('phrase 11 words held back');

  // A valid length with a bad checksum: refused, and the key-file wallet stays.
  const bad = words.slice();
  for (const w of wordlist) { bad[23] = w; if (!bip39.validateMnemonic(bad.join(' '), wordlist)) break; }
  await typePhrase(t, bad.join(' '));
  await restoreOverCurrent(t, { probe: true });
  await t.until(`!!document.querySelector('[aria-labelledby=ws-restore-title] [role=alert]')`, 'bad phrase refused', 30000);
  const said = await restoreAlert(t);
  // wallet.ts turns a failed checksum into the plain-language hint (keys.ts's raw "not a valid" is never shown).
  if (!/recovery phrase doesn't look right/.test(said)) throw new Error('bad checksum: want "recovery phrase doesn\'t look right", got: ' + said);
  if ((await address(t)) !== keyAddr) throw new Error('a refused phrase must leave the key-file wallet signed in, got ' + (await address(t)));
  await t.check('bad phrase refused', { keep: true });

  // The valid phrase replaces the key-file wallet.
  await typePhrase(t, phrase);
  await restoreOverCurrent(t, { probe: false });
  await t.until(`!document.querySelector('#ws-restore-phrase') || !!document.querySelector('[aria-labelledby=ws-restore-title] [role=alert]')`, 'phrase restore', 60000);
  if (await t.page.js(`!!document.querySelector('[aria-labelledby=ws-pick-title]')`)) {
    // The balances could not be read (RPC): the person chooses; the standard address is the one this phrase was made for.
    await t.check('choose wallet', { keep: true });
    await t.click('Standard (Phantom, Solflare)', { within: '[aria-labelledby=ws-pick-title]', sel: 'button' });
    await t.until(`!document.querySelector('[aria-labelledby=ws-pick-title]')`, 'wallet chosen', 60000);
  }
  const failed = await restoreAlert(t);
  if (failed) throw new Error('valid phrase refused: ' + failed);
  const phraseAddr = await address(t);
  if (!phraseAddr || phraseAddr === keyAddr) throw new Error('the phrase must replace the key-file wallet, still ' + phraseAddr);
  if (await t.page.js(`document.querySelector('#ws-restore-phrase')?.value || ''`)) throw new Error('the phrase must be cleared from the form');
  await t.check('phrase wallet', { keep: true });
  await t.click('Proceed to dashboard');
  await t.check('overview after restore');

  // My Nodes → Recover nodes: an unfunded wallet has none.
  await t.click('My Nodes', { sel: '.nav-item' });
  await t.check('my nodes empty');
  await dismissToasts(t);
  await t.click('Recover nodes', { within: 'main', sel: 'button' });
  await t.until(`[...document.querySelectorAll('.toast-title')].some((e) => /No missing nodes found|did not finish|Could not search/.test(e.textContent))`, 'Recover nodes answer', 120000);
  const answer = await t.page.js(`[...document.querySelectorAll('.toast')].map((e) => e.innerText.replace(/\\s+/g, ' ')).join(' | ')`);
  if (!/No missing nodes found/.test(answer)) throw new Error('Recover nodes on an unfunded wallet: want "No missing nodes found", got: ' + answer);
  await t.check('recover nodes answered', { keep: true });
  await dismissToasts(t);
  await t.click('Node actions (0)', { within: 'main', sel: 'button.nd-actions-trigger' });
  await t.until(`!!document.querySelector('dialog.nd-actions-dialog[open]')`, 'Node actions dialog', 10000);
  const none = await t.page.js(`!!document.querySelector('dialog.nd-actions-dialog[open] .nd-actions-empty')`);
  if (!none) throw new Error('Node actions for a wallet with no nodes must say None');
  await t.check('node actions none');
  await t.click('Close', { within: 'dialog.nd-actions-dialog[open]', sel: 'button' });
}

// Journey 14, part 1 (FINAL-TEST-PLAN phase 4, "Node keys from the wallet phrase vs a separate key"), by real clicks.
// No money: both wallets are made here and never funded.
// - Key-file wallet (journey 0): on Deploy locally and Deploy via SSH "Create a new key" is chosen and "Use my wallet
//   phrase" is held back ("No phrase to derive from", warning mark); the Wallet page offers no "Show recovery phrase".
// - Log out, restore a 24-word phrase made here: both deploy forms offer "Use my wallet phrase" ("Derived from your
//   phrase"), "Create a new key" stays the default, a click chooses the phrase.
// - Wallet → Show recovery phrase → the same 24 words, in order, ending with Done (a restored phrase counts as a
//   checked copy). The word check of a new wallet is journey 1.
// Part 2 (money, lanes): deploy with each choice, node phrase reveal and key file export on the node page, restore
// the wallet on another profile and get the node back.
import { createRequire } from 'node:module';
import { run as firstStart } from './00-key-file-local-deploy.mjs';

const require = createRequire(import.meta.url);
const bip39 = require('@scure/bip39');
const { wordlist } = require('@scure/bip39/wordlists/english');

const q = JSON.stringify;
const address = (t) => t.page.js('window.api.wallet.get().then((w) => w?.address ?? null)', 15000);

/** The node key choice on the visible deploy form, as the user sees it. */
const choice = (t) => t.page.js(`(() => {
  const fs = [...document.querySelectorAll('fieldset.dl-node-key')].filter((e) => e.getClientRects().length).pop();
  if (!fs) return null;
  return [...fs.querySelectorAll('.dl-choice')].map((c) => ({
    title: c.querySelector('.dl-choice-copy > span')?.textContent.trim(),
    line: c.querySelector('.dl-choice-copy small')?.textContent.trim(),
    checked: c.querySelector('input').checked,
    disabled: c.querySelector('input').disabled,
    warned: !!c.querySelector('.dl-choice-warning'),
  }));
})()`);

async function keyChoice(t, page, want) {
  await t.click(page, { sel: '.nav-item' });
  await t.until(`[...document.querySelectorAll('fieldset.dl-node-key')].some((e) => e.getClientRects().length)`, `the node key choice on ${page}`, 30000);
  const c = await choice(t);
  const [own, phrase] = c;
  if (own?.title !== 'Create a new key' || phrase?.title !== 'Use my wallet phrase') throw new Error(`${page}: unexpected options ${q(c)}`);
  if (!own.checked || own.disabled) throw new Error(`${page}: "Create a new key" must be the default: ${q(c)}`);
  if (want === 'keyfile') {
    if (!phrase.disabled || phrase.checked || !phrase.warned || phrase.line !== 'No phrase to derive from') {
      throw new Error(`${page}: a key-file wallet must hold "Use my wallet phrase" back with its reason: ${q(c)}`);
    }
    return c;
  }
  if (phrase.disabled || phrase.warned || phrase.line !== 'Derived from your phrase') throw new Error(`${page}: a phrase wallet must offer "Use my wallet phrase": ${q(c)}`);
  await t.click('Use my wallet phrase', { within: 'fieldset.dl-node-key', sel: 'label' });
  const after = await choice(t);
  if (!after[1].checked || after[0].checked) throw new Error(`${page}: clicking "Use my wallet phrase" must choose it: ${q(after)}`);
  return after;
}

const phraseButton = (t) => t.page.js(`[...document.querySelectorAll('main button')].some((b) => b.getClientRects().length && b.textContent.trim().endsWith('Show recovery phrase'))`);

export async function run(t, ctx) {
  // Key-file wallet: the phrase choice is held back.
  await firstStart(t, ctx);
  await keyChoice(t, 'Deploy locally', 'keyfile');
  await t.check('local key choice, key file', { keep: true });
  await keyChoice(t, 'Deploy via SSH', 'keyfile');
  await t.check('ssh key choice, key file');
  await t.click('Wallet', { sel: '.nav-item' });
  await t.settle();
  if (await phraseButton(t)) throw new Error('a key-file wallet has no phrase: the Wallet page must not offer "Show recovery phrase"');

  // Log out, restore a phrase made here.
  await t.click('Log out', { sel: '.nav-item' });
  await t.until(`!!document.querySelector('.confirm [aria-labelledby=confirm-type-label]')`, 'LOGOUT prompt', 10000);
  await t.type('.confirm [aria-labelledby=confirm-type-label]', 'LOGOUT');
  await t.click('Log out', { within: '.confirm-actions', sel: 'button', exact: true });
  await t.until(`document.body.innerText.includes('Create / Restore wallet')`, 'signed-out sidebar', 30000);
  await t.click('Create / Restore wallet');
  await t.until(`document.body.innerText.includes('Enter phrase')`, 'wallet setup', 30000);
  await t.click('Enter phrase');
  await t.until(`!!document.querySelector('#ws-restore-phrase')`, 'phrase form', 10000);
  const phrase = bip39.generateMnemonic(wordlist, 256);
  await t.type('#ws-restore-phrase', phrase);
  await t.click('Restore wallet', { within: '[aria-labelledby=ws-restore-title]' });
  if (await t.page.js(`!!document.querySelector('.confirm [aria-labelledby=confirm-type-label]')`)) {
    throw new Error('a signed-out restore must not ask to REPLACE a wallet');
  }
  await t.until(`!document.querySelector('#ws-restore-phrase') || !!document.querySelector('[aria-labelledby=ws-pick-title]') || !!document.querySelector('[aria-labelledby=ws-restore-title] [role=alert]')`, 'phrase restore', 60000);
  if (await t.page.js(`!!document.querySelector('[aria-labelledby=ws-pick-title]')`)) {
    await t.click('Standard (Phantom, Solflare)', { within: '[aria-labelledby=ws-pick-title]', sel: 'button' });
    await t.until(`!document.querySelector('[aria-labelledby=ws-pick-title]')`, 'wallet chosen', 60000);
  }
  const failed = await t.page.js(`document.querySelector('[aria-labelledby=ws-restore-title] [role=alert]')?.textContent.trim() ?? ''`);
  if (failed) throw new Error('valid phrase refused: ' + failed);
  if (!(await address(t))) throw new Error('no wallet after the phrase restore');
  await t.click('Proceed to dashboard');

  // Phrase wallet: the phrase choice is offered, and chosen by a click.
  await keyChoice(t, 'Deploy locally', 'phrase');
  await t.check('local key choice, phrase', { keep: true });
  await keyChoice(t, 'Deploy via SSH', 'phrase');
  await t.check('ssh key choice, phrase');

  // Wallet → Show recovery phrase: the same words.
  await t.click('Wallet', { sel: '.nav-item' });
  await t.until(`[...document.querySelectorAll('main button')].some((b) => b.textContent.trim().endsWith('Show recovery phrase'))`, '"Show recovery phrase" on the Wallet page', 20000);
  // The Wallet page shows no reminder to check the phrase (removed, owner 2026-12-23).
  if (await t.page.js(`[...document.querySelectorAll('main')].some((m) => m.textContent.includes('Check that you saved your recovery phrase'))`)) throw new Error('the Wallet page must not show the recovery phrase reminder');
  await t.click('Show recovery phrase', { within: 'main', sel: 'button' });
  await t.until(`!!document.querySelector('.ws-phrase-body')`, 'the recovery phrase dialog', 10000);
  await t.check('wallet phrase warning', { keep: true });
  await t.click('Show recovery phrase', { within: '.ws-phrase-body', sel: 'button[type=submit]' });
  await t.until(`document.querySelectorAll('[data-phrase-word]').length > 0`, 'the words', 20000);
  const shown = await t.page.js(`[...document.querySelectorAll('[data-phrase-word]')].map((e) => e.querySelector('bdi').textContent.trim()).join(' ')`);
  if (shown !== phrase) throw new Error(`the shown phrase must be the restored one (${shown.split(' ').length} words shown, they differ)`);
  await t.check('wallet phrase shown');
  if (await t.page.js(`[...document.querySelectorAll('.ws-phrase-body button')].some((b) => b.textContent.includes('Check my copy'))`)) {
    throw new Error('a restored phrase must end with Done, not "Check my copy"');
  }
  await t.click('Done', { within: '.ws-phrase-body', sel: 'button', exact: true });
  await t.until(`!document.querySelector('.ws-phrase-body')`, 'the dialog closed by Done', 10000);
}

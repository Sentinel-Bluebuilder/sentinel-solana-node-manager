// Journey 7, part 1 (FINAL-TEST-PLAN phase 4, "Wallet send"): the Send funds dialog of an unfunded wallet, in the
// real window. Every wrong input is refused in place with its reason, Review transfer stays held back, and nothing
// can be sent: a Cosmos address, a malformed one, the wallet's own address, too many decimals, more tDVPN or SOL than
// the wallet holds, Max on an empty wallet (0, so still held back). A long memo and a long address keep the dialog's
// buttons in view. Escape and the close button leave without sending; the history stays empty of sends.
// Not here (needs money, lanes / part 2): a real send of tDVPN and SOL with memo and Max, double click on Confirm,
// network cut after Send.
import { createRequire } from 'node:module';
import { sleep } from '../journey.mjs';
import { run as firstStart } from './00-key-file-local-deploy.mjs';

const DIALOG = 'dialog.wl-dialog[open]';
const address = (t) => t.page.js('window.api.wallet.get().then((w) => w?.address ?? null)', 15000);
const errors = (t) => t.page.js(`[...document.querySelectorAll('${DIALOG} .wl-error')].map((e) => e.textContent.trim())`);
const reviewHeld = (t) => t.page.js(`document.querySelector('${DIALOG} button[type=submit]')?.disabled === true`);
const field = (t, sel) => t.page.js(`document.querySelector('${DIALOG} ${sel}')?.value ?? null`);

/** Empties a field by real keys: select all, Backspace (React sees it as typing). */
async function clear(t, sel) {
  await t.type(`${DIALOG} ${sel}`, 'x');
  await t.page.js(`document.querySelector('${DIALOG} ${sel}').select()`);
  for (const type of ['keyDown', 'keyUp']) await t.page.send('Input.dispatchKeyEvent', { type, key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
  await t.settle();
  if (await field(t, sel)) throw new Error(`could not empty ${sel}`);
}

/** Types `value` into `sel`; the dialog must show `want` (a piece of the error text, or '' for none) and hold Review back. */
async function refuse(t, sel, value, want, step) {
  await clear(t, sel);
  await t.type(`${DIALOG} ${sel}`, value);
  const shown = await errors(t);
  if (want && !shown.some((e) => e.includes(want))) throw new Error(`${step}: want an error with "${want}", shown ${JSON.stringify(shown)}`);
  if (!want && shown.length) throw new Error(`${step}: want no error, shown ${JSON.stringify(shown)}`);
  if (!(await reviewHeld(t))) throw new Error(`${step}: Review transfer must stay held back`);
  await t.check('send ' + step);
}

export async function run(t, ctx) {
  await firstStart(t, ctx);
  const me = await address(t);
  if (!me) throw new Error('no wallet after the key file import');
  const { Keypair } = createRequire(import.meta.url)('@solana/web3.js');
  const other = Keypair.generate().publicKey.toBase58();

  await t.click('Wallet', { sel: '.nav-item' });
  await t.until(`!!document.querySelector('.wl-actions')`, 'Wallet page', 20000);
  await t.click('Send', { within: '.wl-actions', sel: 'button' });
  await t.until(`!!document.querySelector('${DIALOG}')`, 'Send funds dialog', 10000);
  const title = await t.page.js(`document.querySelector('${DIALOG} h2')?.textContent.trim()`);
  if (title !== 'Send funds') throw new Error(`the dialog is titled "${title}", want "Send funds"`);
  // The balance read lands (an unfunded wallet reads 0, not "—").
  await t.until(`[...document.querySelectorAll('${DIALOG} .wl-amount-card small')].every((e) => !e.textContent.includes('—'))`, 'balances read in the dialog', 30000);
  if (!(await reviewHeld(t))) throw new Error('an empty form must hold Review transfer back');
  await t.check('send empty', { keep: true });

  // ─── Recipient ───
  await refuse(t, 'input[placeholder="Solana wallet address"]', 'sent1qypqxpq9qcrsszg2pvxq6rs0zqg3yyc5lzv7xu', 'Cosmos address', 'cosmos address');
  await refuse(t, 'input[placeholder="Solana wallet address"]', 'not-an-address-0OIl', 'valid Solana address', 'malformed address');
  await refuse(t, 'input[placeholder="Solana wallet address"]', me, 'different receiving address', 'own address');
  await refuse(t, 'input[placeholder="Solana wallet address"]', other, '', 'valid address, no amount');

  // ─── Amounts on an empty wallet ───
  await refuse(t, '#wl-token', '1.1234567', '6 decimal places', 'tDVPN 7 decimals');
  await refuse(t, '#wl-token', '-1', '6 decimal places', 'tDVPN negative');
  await refuse(t, '#wl-token', '1', 'exceeds your tDVPN balance', 'tDVPN over balance');
  await clear(t, '#wl-token');
  await refuse(t, '#wl-sol', '0.0000000001', '9 decimal places', 'SOL 10 decimals');
  await refuse(t, '#wl-sol', '0.1', 'Available after fees and rent', 'SOL over balance');
  await clear(t, '#wl-sol');

  // Max on an empty wallet fills 0: nothing to send, still held back, no error.
  await t.click('Max', { within: `${DIALOG} .wl-amount-card:nth-child(1)`, sel: 'button' });
  await t.click('Max', { within: `${DIALOG} .wl-amount-card:nth-child(2)`, sel: 'button' });
  const maxes = [await field(t, '#wl-token'), await field(t, '#wl-sol')];
  if (maxes.some((v) => Number(v) !== 0)) throw new Error(`Max on an empty wallet must fill 0, got ${JSON.stringify(maxes)}`);
  if (!(await reviewHeld(t))) throw new Error('Max on an empty wallet must leave Review transfer held back');
  if ((await errors(t)).length) throw new Error(`Max on an empty wallet must show no error, shown ${JSON.stringify(await errors(t))}`);

  // A long memo and amounts that fail: the buttons stay in view at both sizes.
  await t.type(`${DIALOG} input[placeholder="Add a memo"]`, 'journey seven memo '.repeat(40));
  await refuse(t, '#wl-token', '5', 'exceeds your tDVPN balance', 'long memo, tDVPN over balance');
  await t.check('send long memo', { keep: true });

  // Enter in a field submits the form only when valid: nothing opens.
  for (const type of ['keyDown', 'keyUp']) await t.page.send('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, ...(type === 'keyDown' ? { text: '\r', unmodifiedText: '\r' } : {}) });
  await t.settle();
  const after = await t.page.js(`document.querySelector('${DIALOG} h2')?.textContent.trim()`);
  if (after !== 'Send funds') throw new Error(`Enter on a refused form opened "${after}"`);

  // ─── Leaving: Escape, then the close button ───
  for (const type of ['keyDown', 'keyUp']) await t.page.send('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await t.until(`!document.querySelector('${DIALOG}')`, 'dialog closed by Escape', 5000);
  await t.click('Send', { within: '.wl-actions', sel: 'button' });
  await t.until(`!!document.querySelector('${DIALOG}')`, 'Send funds dialog again', 10000);
  if (await field(t, 'input[placeholder="Solana wallet address"]')) throw new Error('a reopened Send dialog must start empty');
  await t.click('Close dialog', { within: DIALOG, sel: 'button' });
  await t.until(`!document.querySelector('${DIALOG}')`, 'dialog closed by its close button', 5000);
  await sleep(500);

  // Nothing was sent: the wallet is the same, and its history holds no send.
  if ((await address(t)) !== me) throw new Error('the wallet changed during the Send refusals');
  const sends = await t.page.js(`window.api.events.list(200).then((l) => l.filter((e) => /^withdraw-/.test(e.kind)).length)`, 15000);
  if (sends !== 0) throw new Error(`${sends} send entries in the history after refused sends`);
  await t.check('wallet after refusals');
}

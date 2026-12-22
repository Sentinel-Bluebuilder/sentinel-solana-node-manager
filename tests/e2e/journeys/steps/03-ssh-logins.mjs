// Journey 3, part 1 (FINAL-TEST-PLAN phase 4, "SSH deploy: password, key, key with passphrase, non-root sudo user,
// custom port"): every way to log in, typed into Deploy via SSH and proved with a real click on Test connection.
// The runner is the server: sshd on 22 takes the runner's plain key (ssh-self.sh); a second sshd on 2222 takes passwords
// (ssh-variants.sh): snmsudo has passwordless sudo, snmplain has none; the runner user also has a key with a passphrase.
// Each login must end in the footer status with the app's own words:
//   plain key, port 22                    -> Connected
//   snmsudo, wrong password, port 2222    -> did not accept this login
//   snmsudo, password, port 2222          -> Connected (non-root sudo user, custom port)
//   snmplain, password                    -> Passwordless sudo is required (a new node needs it)
//   passphrase key without / wrong / right passphrase -> asks for it / says it is wrong / verified
//   a closed port (2223)                  -> does not answer over SSH
//   port 70000                            -> field marked invalid, Test connection cannot be pressed
// and no test saves a login. The deploy itself (money moves) is part 2, in the lanes: an unfunded wallet is refused
// before anything is sent (journey 00 / 18).
import fs from 'node:fs';
import { run as firstStart } from './00-key-file-local-deploy.mjs';

const q = JSON.stringify;
const FORM = '.dl-ssh-workspace';
const HOST = `${FORM} input[placeholder="IP address or hostname"]`;
const PORT = `${FORM} .dl-ssh-fields label:nth-of-type(2) input`;
const USER = `${FORM} .dl-ssh-fields label:nth-of-type(3) input`;
const PASSWORD = `${FORM} input[aria-label="SSH Password"]`;
const KEY = `${FORM} textarea[aria-label="SSH private key"]`;
const PASSPHRASE = `${FORM} input[aria-label="Key passphrase (optional)"]`;

export async function run(t, ctx) {
  const user = process.env.JOURNEY_SSH_USER, keyFile = process.env.JOURNEY_SSH_KEY;
  const alt = process.env.JOURNEY_SSH_ALT_PORT, pw = process.env.JOURNEY_SSH_PW;
  const ppKeyFile = process.env.JOURNEY_SSH_PP_KEY, pp = process.env.JOURNEY_SSH_PP;
  await firstStart(t, ctx);
  if (!user || !keyFile || !alt || !pw || !ppKeyFile || !pp) {
    console.log('skip  journey 03 SSH logins: JOURNEY_SSH_* not set (ssh-self.sh + ssh-variants.sh run on the Linux runner only)');
    return;
  }

  /** Replaces a field's text the way a user does: focus, select all, type (an empty value deletes). */
  const fill = async (sel, value) => {
    const ok = await t.page.js(`(() => { const e = document.querySelector(${q(sel)}); if (!e || e.disabled) return false;
      e.scrollIntoView({ block: 'nearest' }); e.focus(); document.execCommand('selectAll'); if (!${q(value)}) document.execCommand('delete'); return true; })()`);
    if (!ok) throw new Error(`no enabled field ${sel}; visible: ${(await t.visible()).join(' | ')}`);
    if (value) await t.page.send('Input.insertText', { text: value });
    await t.settle();
    const now = await t.page.js(`document.querySelector(${q(sel)}).value`);
    if (now !== value) throw new Error(`field ${sel} reads ${q(now)} after typing ${q(value)}`);
  };
  const mode = (label) => t.click(label, { within: `${FORM} [aria-label="Authentication method"]`, sel: 'button' }); // text has the icon glyph first
  const login = async ({ port, username, password, key, passphrase = '' }) => {
    await fill(HOST, '127.0.0.1');
    await fill(PORT, String(port));
    await fill(USER, username);
    if (key !== undefined) {
      await mode('SSH Key');
      await fill(KEY, key);
      await fill(PASSPHRASE, passphrase);
    } else {
      await mode('SSH Password');
      await fill(PASSWORD, password);
    }
  };
  // The footer status line is always on screen (the Server connection panel can sit behind a tab at narrow widths):
  // "Connected, <os>, <n> ms" or the app's reason, in place of "Connection tested on deploy" / "Testing SSH and the ports…".
  const status = `document.querySelector('${FORM} .dl-runtime')?.textContent.trim() ?? ''`;
  /** Clicks Test connection and returns the footer status once it has an answer. */
  const test = async (what) => {
    await t.click(await t.page.js(`[...document.querySelectorAll('.dl-launch button')].some((b) => b.textContent.trim() === 'Check again') ? 'Check again' : 'Test connection'`), { within: '.dl-launch', sel: 'button', exact: true });
    await t.until(`(() => { const s = ${status}; return s && s !== 'Connection tested on deploy' && !s.startsWith('Testing'); })()`, `Test connection answer (${what})`, 150000);
    const text = await t.page.js(status);
    // A login that works on 127.0.0.1 is then held back by the port check: the status gives that reason, the test
    // button turns into Check again and Deploy anyway appears. That is a passed login with a refused address.
    const buttons = await t.page.js(`[...document.querySelectorAll('.dl-launch button')].map((b) => b.textContent.replace(/arrow_forward/g, '').trim())`);
    const heldBack = buttons.includes('Check again') && buttons.includes('Deploy anyway');
    if (heldBack && !text.includes('127.0.0.1 is not a public address')) throw new Error(`${what}: the port check held a 127.0.0.1 node back for another reason: ${q(text)}`);
    const r = { passed: text.startsWith('Connected') || heldBack, text };
    console.log(`info  ${what}: ${r.passed ? 'passed' : 'refused'}: ${r.text}`);
    return r;
  };
  const expectOk = async (what) => {
    const r = await test(what);
    if (!r.passed) throw new Error(`${what}: must verify, Connection test says ${q(r)}`);
  };
  const expectRefused = async (what, words) => {
    const r = await test(what);
    if (r.passed || !r.text.includes(words)) throw new Error(`${what}: must be refused with "${words}", Connection test says ${q(r)}`);
  };

  await t.click('Deploy via SSH', { sel: '.nav-item' });
  await t.until(`!!document.querySelector(${q(HOST)})`, 'Deploy via SSH form', 15000);

  // ─── Key, port 22 ───
  await login({ port: 22, username: user, key: fs.readFileSync(keyFile, 'utf8') });
  await expectOk('runner key, port 22');
  await t.check('ssh key verified', { keep: true });

  // ─── Password, non-root user, custom port ───
  await login({ port: alt, username: 'snmsudo', password: `${pw}-wrong` });
  await expectRefused('snmsudo wrong password', 'did not accept this login');
  await t.check('ssh wrong password', { keep: true });
  await login({ port: alt, username: 'snmsudo', password: pw });
  await expectOk(`snmsudo password, port ${alt}`);
  await login({ port: alt, username: 'snmplain', password: pw });
  await expectRefused('snmplain (no sudo)', 'Passwordless sudo is required');
  await t.check('ssh no sudo refused', { keep: true });

  // ─── Key with a passphrase ───
  const ppKey = fs.readFileSync(ppKeyFile, 'utf8');
  await login({ port: alt, username: user, key: ppKey });
  await expectRefused('passphrase key, no passphrase', 'This key file has a passphrase');
  await login({ port: alt, username: user, key: ppKey, passphrase: `${pp}-wrong` });
  await expectRefused('passphrase key, wrong passphrase', 'The passphrase for this key file is wrong');
  await login({ port: alt, username: user, key: ppKey, passphrase: pp });
  await expectOk('passphrase key, right passphrase');
  await t.check('ssh passphrase key verified');

  // ─── Ports nobody listens on, and ports that cannot exist ───
  await login({ port: 2223, username: user, key: fs.readFileSync(keyFile, 'utf8') });
  await expectRefused('closed port 2223', 'does not answer over SSH');
  await fill(PORT, '70000');
  const bad = await t.page.js(`({ invalid: document.querySelector(${q(PORT)}).getAttribute('aria-invalid'),
    disabled: [...document.querySelectorAll('.dl-launch button')].find((b) => b.textContent.trim() === 'Test connection')?.disabled ?? null })`);
  if (bad.invalid !== 'true' || bad.disabled !== true) throw new Error(`port 70000 must mark the field invalid and hold Test connection back, got ${q(bad)}`);
  await t.check('ssh port out of range');

  // A test is not a deploy: nothing may be remembered from it.
  const saved = await t.page.js('window.api.nodes.savedLogins()');
  if (saved.length) throw new Error(`Test connection saved a login: ${q(saved.map((s) => `${s.username}@${s.host}:${s.port}`))}`);
}

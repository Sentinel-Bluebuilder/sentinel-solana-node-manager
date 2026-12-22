// Journey 16, part 1 (FINAL-TEST-PLAN phase 4, "Recovery"): adopt a server that holds only leftovers, then forget it.
// The runner is the server (JOURNEY_SSH_USER / JOURNEY_SSH_KEY, set by journeys.yml through ssh-self.sh). Planted in
// its ~/.dvpnd-nodes: a node folder with no key, a node folder whose key this wallet never paid for, and a folder whose
// name is not a node id. Adopting the server must:
//   - refuse a wrong password with outcome wrong-login, nothing saved, nothing listed;
//   - with the key: answer no-node-found, adopt nothing, list nothing, and leave every planted folder in place
//     (leftovers of someone else are never taken or deleted); "Remember login" keeps the login;
// then Settings → Servers shows that saved login and Forget (a real click) clears it.
// Why adoptHost is called through window.api: an unfunded wallet has no node, so the app offers no window that opens
// the Reconnect panel (Nodes.tsx shows it only for discovered nodes, login-needing nodes or several waiting servers).
// The call is the one that panel makes (ReconnectServersModal.tsx). Recover nodes and the empty Node actions dialog are
// journey 02. Clear stuck nodes and Find my nodes with a real node need a paid deploy: left to the lanes.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { run as firstStart } from './00-key-file-local-deploy.mjs';

const q = JSON.stringify;

/** A Solana key file (64 numbers: seed then public key) for a fresh key nobody funded. */
function strangerKey() {
  const jwk = crypto.generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' });
  return JSON.stringify([...Buffer.from(jwk.d, 'base64url'), ...Buffer.from(jwk.x, 'base64url')]);
}

export async function run(t, ctx) {
  const user = process.env.JOURNEY_SSH_USER, keyFile = process.env.JOURNEY_SSH_KEY;
  await firstStart(t, ctx);
  if (!user || !keyFile) {
    console.log('skip  journey 16 adopt/forget: JOURNEY_SSH_USER / JOURNEY_SSH_KEY not set (a local run)');
    return;
  }
  const ssh = (cmd, input) => execFileSync('ssh', ['-i', keyFile, '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=no', '-o', 'UserKnownHostsFile=/dev/null', '-o', 'LogLevel=ERROR', `${user}@127.0.0.1`, cmd], { input, encoding: 'utf8' });

  // ─── Leftovers on the server ───
  const noKey = crypto.randomUUID(), stranger = crypto.randomUUID(), notANode = `not-a-node-${ctx.width}`;
  ssh(`set -e; b="$HOME/.dvpnd-nodes"; mkdir -p "$b/${noKey}/data" "$b/${stranger}/keys" "$b/${notANode}/keys"; cat > "$b/${stranger}/keys/operator.json"; cp "$b/${stranger}/keys/operator.json" "$b/${notANode}/keys/operator.json"`, strangerKey());
  const planted = [noKey, stranger, notANode];
  const there = () => ssh('ls -1A "$HOME/.dvpnd-nodes"').split('\n').map((l) => l.trim()).filter(Boolean);
  const nodes = () => t.page.js('window.api.nodes.list()', 15000);

  try {
    // ─── Wrong login ───
    const wrong = await t.page.js(`window.api.nodes.adoptHost(${q({ host: '127.0.0.1', port: 22, username: user, password: 'not-the-password' })}, { remember: true })`, 120000);
    if (wrong.outcome !== 'wrong-login') throw new Error(`a wrong SSH password must answer wrong-login, got ${q({ outcome: wrong.outcome, message: wrong.message })}`);
    if (wrong.adopted.length || wrong.saved) throw new Error(`a refused login adopted or saved something: ${q(wrong)}`);
    if ((await t.page.js('window.api.nodes.savedLogins()')).length) throw new Error('a refused login was saved');

    // ─── The right key: leftovers only ───
    const creds = { host: '127.0.0.1', port: 22, username: user, privateKey: fs.readFileSync(keyFile, 'utf8') };
    const r = await t.page.js(`window.api.nodes.adoptHost(${q(creds)}, { remember: true })`, 10 * 60000);
    console.log(`info  adopt runner: ${q({ outcome: r.outcome, message: r.message, adopted: r.adopted, skipped: r.skipped, saved: r.saved, saveError: r.saveError })}`);
    if (r.outcome !== 'no-node-found') throw new Error(`a server with leftovers only must answer no-node-found, got ${q({ outcome: r.outcome, message: r.message })}`);
    if (r.adopted.length || r.alreadyListed.length) throw new Error(`leftovers of another key were adopted: ${q(r)}`);
    if ((await nodes()).length) throw new Error(`the node list is not empty after adopting leftovers: ${q((await nodes()).map((n) => n.moniker))}`);
    const missing = planted.filter((p) => !there().includes(p));
    if (missing.length) throw new Error(`adopting the server deleted leftover folders it does not own: ${missing.join(', ')}`);
    if (r.saved !== true) throw new Error(`Remember login was asked and the login worked, but it was not saved: ${q({ saved: r.saved, saveError: r.saveError })}`);

    // ─── Settings → Servers: the saved login, then Forget ───
    await t.click('Settings', { sel: '.nav-item' });
    await t.until(`!!document.querySelector('.settings-page')`, 'Settings page', 20000);
    await t.click('Servers', { within: '.settings-nav', exact: true });
    const address = `${user}@127.0.0.1`;
    await t.until(`[...document.querySelectorAll('.saved-logins-card .saved-login-address')].some((e) => e.textContent.trim() === ${q(address)})`, `saved login ${address} listed`, 15000);
    const method = await t.page.js(`document.querySelector('.saved-logins-card li .sy-caption')?.textContent.trim()`);
    if (method !== 'SSH key') throw new Error(`the saved login must say SSH key, says "${method}"`);
    await t.check('recovery saved login', { keep: true });
    await t.click('Forget', { within: '.saved-logins-card', sel: 'button.saved-login-forget', exact: true });
    await t.until(`[...document.querySelectorAll('.toast-title')].some((e) => e.textContent.includes('Login for 127.0.0.1 forgotten'))`, 'forgotten toast', 15000);
    await t.until(`document.querySelector('.saved-logins-card')?.textContent.includes('No saved logins.')`, 'saved logins empty after Forget', 15000);
    if ((await t.page.js('window.api.nodes.savedLogins()')).length) throw new Error('Forget left the login saved');
    await t.check('recovery login forgotten');
  } finally {
    ssh(`cd "$HOME/.dvpnd-nodes" && rm -rf -- ${planted.map((p) => `'${p}'`).join(' ')}`);
  }
}

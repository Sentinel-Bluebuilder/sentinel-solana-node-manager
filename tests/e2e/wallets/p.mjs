// The optional app password in the real app: clicked and typed in the window, real keychain, app killed and started again.
import fs from 'node:fs'; import path from 'node:path';
import { start, stop, cli, ui, sleep, RIG, web3, dataDir } from './lib.mjs';
const P = 'p8'; const PASS = 'correct horse battery'; const SECOND = 'a second long one';
const dir = path.join(RIG, 'look'); fs.mkdirSync(dir, { recursive: true });
let bad = 0; const ok = (name, good, more = '') => { if (!good) bad++; console.log(good ? 'PASS ' : 'FAIL ', name, good ? '' : more); };
await stop(P); fs.rmSync(dataDir(P), { recursive: true, force: true });
const key = web3.Keypair.generate(); const address = key.publicKey.toBase58();
const keyFile = path.join(RIG, 'p-key.json'); fs.writeFileSync(keyFile, JSON.stringify([...key.secretKey]));
const refused = async (line) => { try { await cli(line, 60000, P); return ''; } catch (e) { return String(e.message); } };

let u;
const text = () => u.js('document.body.innerText');
const until = async (what, expr, ms = 30000) => { for (let t = 0; t < ms; t += 250) { if (await u.js(expr).catch(() => false)) return true; await sleep(250); } console.log('   waited for', what, '|', (await text()).slice(0, 300)); return false; };
const box = (expr) => u.js(`(()=>{const e=${expr};if(!e)return null;e.scrollIntoView({block:'center'});const b=e.getBoundingClientRect();return {x:b.x+b.width/2,y:b.y+b.height/2,in:b.top>=0&&b.bottom<=innerHeight&&b.left>=0&&b.right<=innerWidth}})()`);
const button = (name) => `[...document.querySelectorAll('button')].filter(b=>b.offsetParent&&!b.disabled&&b.innerText.trim().split('\\n').at(-1)===${JSON.stringify(name)}).at(-1)`;
const click = async (expr) => { const b = await box(expr); if (!b) throw new Error('nothing to click: ' + expr); if (!b.in) ok('reachable: ' + expr.slice(-40), false);
  for (const type of ['mousePressed', 'mouseReleased']) await u.send('Input.dispatchMouseEvent', { type, x: b.x, y: b.y, button: 'left', clickCount: 1 }); await sleep(300); };
const field = (label) => `document.getElementById([...document.querySelectorAll('label')].find(l=>l.innerText.trim().toLowerCase()===${JSON.stringify(label.toLowerCase())})?.htmlFor)`;
const type = async (label, value) => { await click(field(label)); await u.js(`${field(label)}.select()`); await u.send('Input.insertText', { text: value }); await sleep(150); };
const enter = async () => { for (const t of ['rawKeyDown', 'char', 'keyUp']) await u.send('Input.dispatchKeyEvent', { type: t, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: t === 'char' ? '\r' : undefined }); };
const size = (w, h) => u.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false });
const theme = (t) => u.js(`document.documentElement.setAttribute('data-theme','${t}')`);
const shot = async (name) => { await sleep(350); await u.shot(path.join(dir, 'pw-' + name + '.png')); };
const toSettings = async () => { await click(`[...document.querySelectorAll('aside button, aside a, nav button, nav a')].find(b=>b.innerText.trim().split('\\n').at(-1)==='Settings')`); await sleep(800);
  await click(`document.querySelector('[aria-controls="settings-app"]')`); await click(`[...document.querySelectorAll('h2')].find(h=>h.innerText.trim().toLowerCase()==='app password')`); };
const tall = (sel) => u.js(`document.querySelector('${sel}').offsetHeight`);
const sw = `document.querySelector('[role=switch][title="Ask for a password at start"]')`;
const locked = `!!document.querySelector('.ap-lock')`;

try {
  await start(P); await cli(`wallet.importKey --file "${keyFile}"`, 200000, P); u = await ui(P); await size(1280, 720); await sleep(2500);
  if (await box(button('Skip'))) await click(button('Skip'));
  await toSettings(); await shot('1-off');
  await click(sw); const h0 = await tall('.ap-dialog'); await type('New password', 'short'); await type('Repeat the new password', 'other'); ok('the box keeps its size when the passwords differ', (await text()).includes('passwords differ') && (await tall('.ap-dialog')) === h0); await shot('2-refused');
  ok('a short or different password cannot be saved', !(await box(button('Save'))));
  await type('New password', PASS); await type('Repeat the new password', PASS); await size(1024, 640); await shot('3-set-small');
  await click(button('Save')); ok('the password is set from the window', await until('On', `!document.querySelector('.ap-dialog')`)); await size(1280, 720); await theme('light'); await shot('4-on-light'); await theme('dark'); await shot('4-on');
  ok('the command line agrees', JSON.stringify(await cli('security.status', 20000, P)) === '{"on":true,"locked":false}');

  await click(button('Lock now')); ok('Lock now shows the lock screen', await until('lock', locked)); await shot('5-locked');
  ok('a locked page shows no address', !(await u.js('document.documentElement.outerHTML')).includes(address));
  ok('the window cannot ask for data', (await u.js(`window.api.wallet.get().then(()=>'answered',e=>e.message)`)).includes('locked'));
  ok('the command line is refused', /locked/.test(await refused('wallet.get')));
  const h1 = await tall('.ap-lock-card'); await type('App password', 'wrong password'); await enter(); ok('a wrong password is refused', await until('Wrong', `document.body.innerText.includes('Wrong password')`)); ok('the lock box keeps its size', (await tall('.ap-lock-card')) === h1); await size(1024, 640); await theme('light'); await shot('6-wrong-light');
  await type('App password', PASS); await enter(); ok('the right one opens the app', await until('open', `!document.querySelector('.ap-lock') && document.body.innerText.includes('Settings')`));
  ok('the wallet is there', (await cli('wallet.get', 30000, P)).address === address);

  await stop(P); // killed, not closed
  const onDisk = fs.readFileSync(path.join(dataDir(P), 'store.json'), 'utf8'); ok('the wallet stays known while locked', onDisk.includes(address));
  await start(P); u = await ui(P); await size(1280, 720); ok('a new start is locked', await until('lock', locked)); await sleep(3000);
  ok('still signed in on disk after a locked start', fs.readFileSync(path.join(dataDir(P), 'store.json'), 'utf8').includes(address));
  await cli(`security.unlock --password "${PASS}"`, 60000, P); ok('the command line unlocks the window too', await until('open', `!document.querySelector('.ap-lock') && document.body.innerText.includes('Settings')`));
  ok('a payment is no longer refused as locked', (await cli(`wallet.send --to ${address} --amount 1`, 60000, P)).errorCode === 'insufficient-funds');

  await toSettings(); await click(button('Change password')); await type('Present password', PASS); await type('New password', SECOND); await type('Repeat the new password', SECOND); await size(1024, 640); await shot('7-change-small');
  await click(button('Save')); ok('changed', await until('closed', `!document.querySelector('.ap-dialog')`)); await size(1280, 720);
  await cli('security.lock', 30000, P); await until('lock', locked); ok('the old password is refused', /Wrong/.test(await refused(`security.unlock --password "${PASS}"`)));

  await click(button('Forgot password?')); await size(1024, 640); await shot('8-forgot-small'); await click(button('Start again'));
  ok('forgotten: the app opens signed out', await until('open', `!document.querySelector('.ap-lock')`)); await sleep(1500); await shot('9-after');
  ok('no wallet any more', !(await cli('wallet.get', 30000, P)).address);
  const aside = fs.readdirSync(dataDir(P)).find((n) => n.startsWith('locked-')); ok('the locked data was kept', !!aside && fs.existsSync(path.join(dataDir(P), aside, 'wallet.secret')));
  await cli(`wallet.importKey --file "${keyFile}"`, 60000, P); ok('the key file brings the wallet back', (await cli('wallet.get', 30000, P)).address === address);
  await cli(`security.setPassword --password "${PASS}"`, 60000, P); await sleep(1500); await size(1280, 720); await toSettings(); await click(sw); await type('Present password', PASS); await shot('10-remove'); await click(button('Remove')); ok('taken off with the switch', await until('off', `!document.querySelector('.ap-dialog') && ${sw}?.getAttribute('aria-checked')==='false'`));
  await stop(P); await start(P); ok('taken off: starts open', (await cli('wallet.get', 30000, P)).address === address);
  const log = fs.readdirSync(path.join(dataDir(P), 'logs')).map((f) => fs.readFileSync(path.join(dataDir(P), 'logs', f), 'utf8')).join('');
  ok('no password in the logs', ![PASS, SECOND, 'wrong password'].some((x) => log.includes(x)));
} catch (e) { bad++; console.log('STOPPED', e.message); if (u) await shot('error').catch((x) => console.log('no picture', x.message)); } finally { await stop(P); }
console.log(bad ? `${bad} problem(s)` : 'all passed'); process.exit(bad ? 1 : 0);

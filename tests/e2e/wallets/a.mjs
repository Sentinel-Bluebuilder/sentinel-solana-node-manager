// A: wallets without nodes.
import { pathToFileURL } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';
import { start, cli, raw, refuse, ok, note, part, done, keep, wallets, signIn, web3, RIG } from './lib.mjs';
const M = pathToFileURL(process.env.SNM_PROJECT + 'node_modules/').href;
const { HDKey } = await import(M + 'micro-key-producer/slip10.js');
const bip39 = await import(M + '@scure/bip39/index.js');
/** The key of a phrase by another library than the app's own code. */
const key = (phrase) => web3.Keypair.fromSeed(HDKey.fromMasterSeed(bip39.mnemonicToSeedSync(phrase)).derive("m/44'/501'/0'/0'", true).privateKey);
const addr = (phrase) => key(phrase).publicKey.toBase58();

await start();
part('A wallets');
if ((await cli('wallet.get')).address) await cli('wallet.logout');

// 1. ten wallets
const names = [...'ABDEFGHIJK'];
for (const n of names) {
  if (wallets()[n]) continue;
  const r = await cli('wallet.create');
  keep(n, { address: r.wallet.address, phrase: r.mnemonic });
  await cli('wallet.logout');
}
const W = wallets();
ok(new Set(names.map((n) => W[n].address)).size === 10, 'A1 ten different wallets');
ok(names.every((n) => addr(W[n].phrase) === W[n].address), 'A1 another library gives the same ten addresses');
for (const n of names) {
  const r = await cli(`wallet.restore --mnemonic "${W[n].phrase}"`);
  ok(r.address === W[n].address, 'A1 restored ' + n, r.address);
  await cli('wallet.logout');
}

// 2. forms of a phrase
const w = W.A.phrase.split(' ');
for (const [what, line] of [['extra spaces', `  ${w.join('   ')} `], ['capitals', W.A.phrase.toUpperCase()]]) {
  const r = await raw(`wallet.restore --mnemonic "${line}"`);
  const now = (await cli('wallet.get')).address;
  ok(r.ok && now === W.A.address, `A2 ${what}: same wallet`, r.error ?? now);
  if (now) await cli('wallet.logout');
}
const W12 = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
ok((await cli(`wallet.restore --mnemonic "${W12}"`)).address === addr(W12), 'A2 twelve words');
await cli('wallet.logout');
for (const [what, line] of [['wrong word', [...w.slice(0, 23), 'sentinelx'].join(' ')], ['wrong checksum', 'abandon '.repeat(12).trim()], ['23 words', w.slice(1).join(' ')], ['empty', ''], ['spaces only', '   ']]) {
  const e = await refuse(`wallet.restore --mnemonic "${line}"`);
  ok(e && !(await cli('wallet.get')).address && !e.includes(w.slice(1, 4).join(' ')), `A2 ${what} refused: ${String(e).slice(0, 70)}`, e);
}
const kp = web3.Keypair.generate();
const file = (n, b) => { const x = path.join(RIG, n); fs.writeFileSync(x, b); return x; };
const bytes = JSON.stringify([...kp.secretKey]);
if (!W.C) keep('C', { address: kp.publicKey.toBase58(), file: file('key-C.json', bytes) });
const a0 = key(W.A.phrase);
keep('Afile', { address: a0.publicKey.toBase58(), file: file('key-A.json', JSON.stringify([...a0.secretKey])) });
await signIn('C');
let g = await cli('wallet.get');
ok(g.address === wallets().C.address && g.secretKind === 'keyfile', 'A2 key file', g);
await cli('wallet.logout');
const wrongPub = [...kp.secretKey]; wrongPub[40] ^= 1;
for (const [n, b] of [['cut', bytes.slice(0, 80)], ['32 numbers', JSON.stringify([...kp.secretKey.slice(0, 32)])], ['text', 'hello'], ['empty', ''], ['object', '{"a":1}'], ['number 300', JSON.stringify([300, ...kp.secretKey.slice(1)])], ['public half does not fit', JSON.stringify(wrongPub)]]) {
  const e = await refuse(`wallet.importKey --file "${file('bad.json', b)}"`);
  ok(e && !(await cli('wallet.get')).address, `A2 key file, ${n}: refused: ${String(e).slice(0, 80)}`, e);
  if (!e) await cli('wallet.logout');
}
ok(await refuse(`wallet.importKey --file "${path.join(RIG, 'none.json')}"`), 'A2 missing key file refused');

// 3. the same wallet by phrase and by key file
await signIn('A'); g = await cli('wallet.get'); await cli('wallet.logout');
await signIn('Afile'); const g2 = await cli('wallet.get');
ok(g.address === g2.address && g.secretKind === 'mnemonic' && g2.secretKind === 'keyfile', 'A3 phrase and key file open the same wallet', [g, g2]);

// 4. while signed in
for (const line of ['wallet.create', `wallet.restore --mnemonic "${W.B.phrase}"`, `wallet.importKey --file "${wallets().C.file}"`]) {
  const r = await raw(line); const now = (await cli('wallet.get')).address;
  ok(!r.ok && now === g2.address, `A4 ${line.split(' ')[0]} while signed in is refused and the wallet stays: ${r.error ?? 'REPLACED'}`, now);
  if (now !== g2.address) { await cli('wallet.logout'); await signIn('Afile'); }
}
await cli('wallet.logout');
note('second log-out: ' + JSON.stringify(await raw('wallet.logout')));
ok(!(await cli('wallet.get')).address, 'A4 log out twice');
let bad = 0;
for (let i = 0; i < 50; i++) {
  const n = names[i % 10];
  await cli(`wallet.restore --mnemonic "${W[n].phrase}"`);
  const a = await cli('wallet.get'); const ev = await cli('events.list');
  const seen = JSON.stringify([a, ev]);
  if (a.address !== W[n].address || !ev.length || names.some((x) => x !== n && (seen.includes(W[x].address) || seen.includes(W[x].address.slice(0, 6))))) bad++;
  await cli('wallet.logout');
}
ok(bad === 0, 'A4 50 fast switches: right wallet each time and only its own activity', bad);

// 5. signed out
ok((await cli('events.list')).length === 0 && (await cli('nodes.list')).length === 0, 'A5 signed out: no activity, no nodes');

const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
const heads = names.map((n) => W[n].phrase.split(' ').slice(0, 4).join(' '));
const leaks = [];
for (const x of [...walk(path.join(RIG, 'data-p1')), path.join(RIG, 'app-p1.log')]) {
  let b;
  try { b = fs.readFileSync(x, 'latin1'); } catch (e) { note(`not read (${e.code}): ${path.relative(RIG, x)}`); continue; }
  if (heads.some((s) => b.includes(s))) leaks.push(path.relative(RIG, x));
}
ok(!leaks.length, 'A  no phrase in any file of the app or its log', leaks);
done();

// D: crash, damage and old data, in profiles of their own (p2: copies of the test data, p3: copy of the owner's records).
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { start, stop, cli, raw, ok, note, part, done, wallets, signIn, sleep, RIG, dataDir, until, readStoreFile } from './lib.mjs';
const W = wallets(); const S = JSON.parse(fs.readFileSync(path.join(RIG, 'state.json'), 'utf8'));
const only = process.argv[2];
part('D crash, damage, old data ' + (only ?? ''));
const A = W.A.address; const aMarks = [A, A.slice(0, 6), 'wt-phr', S.A.phr.id, S.A.sep.id];
const fresh = async (p, edit) => { await stop(p); fs.rmSync(dataDir(p), { recursive: true, force: true }); fs.mkdirSync(path.join(dataDir(p), 'metrics'), { recursive: true }); edit(dataDir(p)); };
/** The records of the running test app without its wallet secret and without its nodes being touched: poller kept off. */
const base = (d) => {
  for (const f of ['store.json', 'wallet.secret', 'Local State']) if (fs.existsSync(path.join(dataDir(), f))) fs.copyFileSync(path.join(dataDir(), f), path.join(d, f));
  for (const f of fs.readdirSync(path.join(dataDir(), 'metrics'))) fs.copyFileSync(path.join(dataDir(), 'metrics', f), path.join(d, 'metrics', f));
};
const seen = async (p) => { let t = ''; for (const l of ['nodes.list', 'events.list', 'earnings.nodes --range all', 'earnings.payouts --range all', 'usage.sessions --range all', 'docker.overview', 'deploy.status']) { const r = await raw(l, 60000, p); t += (r.text ?? '') + (r.error ?? ''); } return aMarks.filter((m) => t.includes(m)); };

if (!only || only === 'crash') {
  // D1. hard kill right after a switch, a payment, a log-out (no nodes are started by this profile: B and K have none here)
  await fresh('p2', () => undefined);
  for (const ms of [0, 5, 20, 60, 150]) {
    await start('p2'); if ((await cli('wallet.get', 30000, 'p2')).address) await cli('wallet.logout', 30000, 'p2');
    await cli(`wallet.restore --mnemonic "${W.D.phrase}"`, 30000, 'p2'); await cli('wallet.logout', 30000, 'p2');
    const r = await raw(`wallet.restore --mnemonic "${W.E.phrase}"`, 30000, 'p2'); await sleep(ms); await stop('p2'); await start('p2');
    const g = await cli('wallet.get', 30000, 'p2'); ok(r.ok && g.address === W.E.address, `D1 killed ${ms} ms after a switch: still the new wallet`, g.address);
    const ev = JSON.stringify(await cli('events.list', 30000, 'p2')); ok(!ev.includes(W.D.address.slice(0, 6)), `D1 ${ms} ms: no activity of the wallet before`, ev.slice(0, 200));
    await cli('wallet.logout', 30000, 'p2'); await sleep(ms); await stop('p2'); await start('p2');
    ok(!(await cli('wallet.get', 30000, 'p2')).address, `D1 killed ${ms} ms after a log-out: still signed out`);
  }
  await stop('p2');
}
if (!only || only === 'damage') {
  // D2. damaged files, wallet B on a computer with the nodes of A
  for (const [what, hurt] of [
    ['store.json cut in half', (d) => { const f = path.join(d, 'store.json'); const b = fs.readFileSync(f); fs.writeFileSync(f, b.subarray(0, b.length >> 1)); }],
    ['store.json missing', (d) => fs.unlinkSync(path.join(d, 'store.json'))],
    ['store.json empty', (d) => fs.writeFileSync(path.join(d, 'store.json'), '')],
    ['owners missing', (d) => { const f = path.join(d, 'store.json'); const s = JSON.parse(fs.readFileSync(f)); delete s.nodeWallets; s.events = []; fs.writeFileSync(f, JSON.stringify(s)); }],
    ['owners damaged', (d) => { const f = path.join(d, 'store.json'); const s = JSON.parse(fs.readFileSync(f)); s.nodeWallets = 'x'; fs.writeFileSync(f, JSON.stringify(s)); }],
    ['earnings file damaged', (d) => { for (const x of fs.readdirSync(path.join(d, 'metrics'))) fs.writeFileSync(path.join(d, 'metrics', x), 'no database '.repeat(500)); }],
    ['wallet file damaged', (d) => fs.writeFileSync(path.join(d, 'wallet.secret'), 'x')],
  ]) {
    await fresh('p2', (d) => { base(d); hurt(d); });
    await start('p2', { HTTPS_PROXY: '', SNM_TEST: '1' });
    const g = await cli('wallet.get', 30000, 'p2'); note(`${what}: signed in as ${g.address?.slice(0, 6) ?? 'nobody'}`);
    if (g.address !== W.B.address) { if (g.address) await cli('wallet.logout', 30000, 'p2'); const r = await raw(`wallet.restore --mnemonic "${W.B.phrase}"`, 30000, 'p2'); if (!r.ok) { note('sign-in: ' + r.error); await cli('wallet.logout', 30000, 'p2'); await cli(`wallet.restore --mnemonic "${W.B.phrase}"`, 30000, 'p2'); } }
    const h = await seen('p2'); ok(!h.length, `D2 ${what}: B sees nothing of A`, h);
    const e = await raw('earnings.summary --range all', 60000, 'p2'); note(`${what}: earnings: ${(e.error ?? `lifetime ${JSON.parse(e.text).lifetime}`).slice(0, 120)}`);
    await cli('wallet.logout', 30000, 'p2'); ok(!(await seen('p2')).length, `D2 ${what}: signed out shows nothing of A`);
    await stop('p2');
  }
}
if (only === 'own') {
  // D3. a copy of the owner's real records; no wallet, no key and no server login is copied.
  const R = path.join(os.homedir(), 'AppData/Roaming/sentinel-node-manager-solana'); let before;
  await fresh('p3', (d) => {
    const s = JSON.parse(fs.readFileSync(path.join(R, 'store.json'), 'utf8')); before = s;
    const c = { events: s.events, nodeWallets: s.nodeWallets, retiredNodeOwners: s.retiredNodeOwners, nodes: [], wallet: null, settings: s.settings };
    fs.writeFileSync(path.join(d, 'store.json'), JSON.stringify(c));
    for (const f of fs.readdirSync(path.join(R, 'metrics'))) fs.copyFileSync(path.join(R, 'metrics', f), path.join(d, 'metrics', f));
  });
  await start('p3');
  await cli(`wallet.importKey --file "${process.env.SNM_FUND_KEY}"`, 30000, 'p3');
  const was = (await cli('earnings.summary --range all', 60000, 'p3'));
  await sleep(40000);
  const m = readStoreFile('p3').nodeWallets; const g = await cli('wallet.get', 30000, 'p3');
  const now = await cli('earnings.summary --range all', 60000, 'p3');
  note(`owners before: ${JSON.stringify(count(before.nodeWallets))}; after: ${JSON.stringify(count(m))}`);
  note(`lifetime earnings at start ${was.lifetime}, after naming ${now.lifetime}; nodes with earnings ${(await cli('earnings.nodes --range all', 60000, 'p3')).length}; payouts ${(await cli('earnings.payouts --range all', 60000, 'p3')).length}; sessions ${(await cli('usage.sessions --range all', 60000, 'p3')).total}; activity ${(await cli('events.list --limit 1000', 60000, 'p3')).length} of ${before.events.length}`);
  ok(Object.values(m).every((x) => x === g.address), 'D3 every removed node of the old records is with its wallet again', count(m));
  await cli('wallet.logout', 30000, 'p3'); await cli(`wallet.restore --mnemonic "${W.K.phrase}"`, 30000, 'p3');
  const o = await cli('earnings.summary --range all', 60000, 'p3'); ok(!o.lifetime && !JSON.stringify(await cli('events.list --limit 1000', 60000, 'p3')).includes('9enW4x'), 'D3 another wallet sees none of it', o.lifetime);
  await stop('p3'); fs.rmSync(dataDir('p3'), { recursive: true, force: true });
}
function count(m) { const o = {}; for (const x of Object.values(m ?? {})) o[x] = (o[x] ?? 0) + 1; return o; }
done();

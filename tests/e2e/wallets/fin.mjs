// Remove the test nodes, wait for the bonds and test deposits, send everything back.
import fs from 'node:fs';
import path from 'node:path';
import { start, cli, raw, ok, note, part, done, wallets, signIn, bal, sleep, RIG, readStoreFile, dataDir } from './lib.mjs';
const W = wallets(); const S = JSON.parse(fs.readFileSync(path.join(RIG, 'state.json'), 'utf8'));
const HOME = '9enW4xCJrmytnEC6VsJYPbcT2ng3QTUwUkAHSrKR9Xrj';
const JOBS = [['A', S.A.sep.id], ['A', S.A.phr.id], ['B', S.B.fund]];
const rec = (id) => readStoreFile().nodes.find((n) => n.id === id);
await start();
part('End: removal, bonds, money back');
const c0 = await bal(W.C.address); const got = {};
for (const [who, id] of JOBS) {
  if (!rec(id) || rec(id).removalStage) continue;
  await signIn(who); const r = await raw('nodes.remove ' + id, 400000); note(`${who} remove ${id.slice(0, 8)}: ${(r.error ?? r.text).replace(/\s+/g, ' ').slice(0, 160)}`); await sleep(7000);
}
// Each wallet in turn until nothing is left; the app continues a removal only for the wallet that paid.
const end = Date.now() + 110 * 60000;
while (JOBS.some(([, id]) => rec(id)) && Date.now() < end) {
  for (const who of ['A', 'B']) {
    const mine = JOBS.filter(([w, id]) => w === who && rec(id)); if (!mine.length) continue;
    await signIn(who); const b0 = await bal(W[who].address);
    for (const [, id] of mine) await raw('nodes.remove ' + id, 300000);
    await sleep(45000);
    const b1 = await bal(W[who].address); got[who] = (got[who] ?? 0) + (b1.dvpn - b0.dvpn);
    note(`${new Date().toISOString().slice(11, 19)} ${who}: ${mine.map(([, id]) => rec(id)?.removalStage ?? 'gone').join(', ')}; ${b0.dvpn} -> ${b1.dvpn} tDVPN`);
  }
  await sleep(120000);
}
ok(JOBS.every(([, id]) => !rec(id)), 'C3 all three test nodes are gone, also the one whose key had no SOL');
for (const [w, id] of JOBS) { const o = id === S.A.sep.id ? S.A.sep.owner : id === S.A.phr.id ? S.A.phr.owner : null; if (o) { const k = await bal(o); ok(k.dvpn === 0 && k.sol < 0.01, `C3 nothing stays on the node key of ${w}`, k); } }
ok(JSON.stringify(c0) === JSON.stringify(await bal(W.C.address)), 'C3 no bond went to C');
const left = JOBS.map(([, id]) => path.join(dataDir(), 'nodes', id)).filter((d) => fs.existsSync(d)); ok(!left.length, 'G the plain key files of removed nodes are gone from the disk', left);
await signIn('A');
for (let i = 0; i < 12; i++) { const t = await raw('nodes.sweepTestChannels', 300000); note('deposits: ' + (t.error ?? t.text).replace(/\s+/g, ' ').slice(0, 260)); if (t.ok && !JSON.parse(t.text).pending.length) break; await sleep(300000); }
for (const who of Object.keys(W).filter((k) => W[k].address && k !== 'Afile')) {
  const b = await bal(W[who].address); if (b.dvpn < 0.000001 && b.sol < 0.004) continue;
  try { await signIn(who); const sol = Math.floor((b.sol - 0.004) * 1e6) / 1e6; const r = await raw(`wallet.send --to ${HOME} --amount ${b.dvpn}${sol > 0 ? ` --sol ${sol}` : ''}`, 120000); note(`${who} returned ${b.dvpn} tDVPN, ${sol} SOL: ${(r.error ?? r.text).replace(/\s+/g, ' ').slice(0, 120)}`); } catch (e) { note(`${who}: ${e.message}`); }
  await sleep(7000);
}
let rest = 0; for (const who of Object.keys(W)) if (W[who].address) rest += (await bal(W[who].address)).dvpn; ok(rest < 1e-6, 'all tDVPN is back in the owner\'s test wallet', rest);
done();

// C3 (first half), B5 and C1: A removes a node whose key is almost out of SOL, then B works on the same computer.
import { pathToFileURL } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';
import { start, cli, raw, ok, note, part, done, wallets, signIn, bal, sleep, RIG, until, web3, chain, readStoreFile, sigs } from './lib.mjs';
const M = pathToFileURL(process.env.SNM_PROJECT + 'node_modules/').href;
const { HDKey } = await import(M + 'micro-key-producer/slip10.js');
const bip39 = await import(M + '@scure/bip39/index.js');
const W = wallets(); const f = path.join(RIG, 'state.json'); const S = JSON.parse(fs.readFileSync(f, 'utf8'));
const save = () => fs.writeFileSync(f, JSON.stringify(S, null, 1));
await start();
part('C1, B5, first half of C3');
await signIn('A');
if (!S.removedAt) {
  // Leave the node key too little SOL for its next signature, as after months of running.
  const phrase = JSON.stringify(await cli('nodes.revealMnemonic ' + S.A.sep.id)).match(/([a-z]+ ){23}[a-z]+/)[0];
  const kp = web3.Keypair.fromSeed(HDKey.fromMasterSeed(bip39.mnemonicToSeedSync(phrase)).derive("m/44'/501'/0'/0'", true).privateKey);
  ok(kp.publicKey.toBase58() === S.A.sep.owner, 'the revealed words give the key of the node on Solana');
  const lam = Math.round((await bal(S.A.sep.owner)).sol * 1e9);
  const tx = new web3.Transaction().add(web3.SystemProgram.transfer({ fromPubkey: kp.publicKey, toPubkey: new web3.PublicKey(W.A.address), lamports: lam - 900_000 - 5000 }));
  note('drained: ' + await chain((c) => web3.sendAndConfirmTransaction(c, tx, [kp])));
  await sleep(7000);
  const r = await raw('nodes.remove ' + S.A.sep.id, 400000); note('remove: ' + (r.error ?? r.text).replace(/\s+/g, ' ').slice(0, 300));
  S.removedAt = Date.now(); save();
}
const bA = await bal(W.A.address);
await signIn('B');
const bSigs = (await sigs(W.B.address, 50)).length; const bB = await bal(W.B.address);
await sleep(90000);
const stage = () => readStoreFile().nodes.find((n) => n.id === S.A.sep.id);
note('A\'s node while B is signed in: ' + JSON.stringify({ stage: stage()?.removalStage, error: stage()?.lastError ?? stage()?.error }));
ok((await sigs(W.B.address, 50)).length === bSigs && JSON.stringify(await bal(W.B.address)) === JSON.stringify(bB), 'C3 the removal of A\'s node takes nothing from B');

// B deploys, and the wallet goes at different moments.
const record = (m) => readStoreFile().nodes.find((n) => n.moniker === m);
async function leave(tag, port, when) {
  await signIn('B');
  const b0 = await bal(W.B.address); const n0 = (await sigs(W.B.address, 100)).length;
  const r = await raw(`deploy.start --target local --moniker ${tag} --gb 0.5 --hr 0.2 --service wireguard --port ${port} --node-key wallet`, 120000);
  if (!r.ok) { note(`${tag}: not started: ${r.error}`); return { r }; }
  const job = JSON.parse(r.text).jobId; let last;
  await until(tag, 400000, async () => { const x = await raw('deploy.status ' + job, 30000); if (!x.ok) return null; const s = JSON.parse(x.text); last = Array.isArray(s) ? s[0] : s; return when(last) || ['done', 'error', 'cancelled'].includes(last?.phase) ? last : null; }, 150);
  note(`${tag}: log-out at ${last.phase} ${last.percent}%`);
  await cli('wallet.logout'); await signIn('C');
  const peek = await raw('deploy.status ' + job); const list = await cli('nodes.list');
  ok(!(peek.text ?? '').includes(tag) && !list.length, `C1 ${tag}: the next wallet sees neither the deploy nor the node`, [peek, list.length]);
  // Let it end by itself.
  let same = ''; let since = Date.now();
  await until(tag + ' settles', 600000, () => { const n = record(tag); const k = JSON.stringify([n?.status, n?.removalStage, n?.registeredOnChain, n?.deployStage]); if (k !== same) { same = k; since = Date.now(); } return Date.now() - since > 60000; }, 3000);
  const n = record(tag); await signIn('B'); await sleep(20000);
  const j = await raw('deploy.status ' + job); const b1 = await bal(W.B.address); const key = n ? await bal(n.operatorAddress) : undefined;
  const bond = n?.registeredOnChain ? 1 : 0;
  note(`${tag}: ended ${same}; B ${b0.dvpn} -> ${b1.dvpn} tDVPN, ${b0.sol.toFixed(6)} -> ${b1.sol.toFixed(6)} SOL, node key ${JSON.stringify(key)}, transactions ${(await sigs(W.B.address, 100)).length - n0}`);
  note(`${tag}: B is told: ${(j.error ?? j.text).replace(/\s+/g, ' ').slice(0, 400)}`);
  const total = b1.dvpn + (key?.dvpn ?? 0) + bond;
  ok(Math.abs(total - b0.dvpn) < 1e-6, `C1 ${tag}: no tDVPN is missing`, { b0, b1, key, bond });
  const mine = await cli('nodes.list');
  if (n) ok(readStoreFile().nodeWallets[n.id] === W.B.address && mine.some((x) => x.id === n.id), `C1 ${tag}: the node belongs to B, who paid`, readStoreFile().nodeWallets[n.id]);
  return { n, b0, b1 };
}
const r1 = await leave('wt-b-early', 21020, (s) => s.percent >= 1);
const r2 = await leave('wt-b-fund', 21030, (s) => s.percent >= 34);
S.B = { early: r1.n?.id, fund: r2.n?.id }; save();
done();

// B1: wallet A deploys two nodes, one per kind of key, and each gets a paid session.
import { pathToFileURL } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';
import { start, cli, raw, ok, note, part, done, wallets, signIn, web3, bal, until, sleep, RIG, readStoreFile } from './lib.mjs';
const M = pathToFileURL(process.env.SNM_PROJECT + 'node_modules/').href;
const { HDKey } = await import(M + 'micro-key-producer/slip10.js');
const bip39 = await import(M + '@scure/bip39/index.js');
const W = wallets();
await start();
part('B1 two nodes of wallet A');
await signIn('A');
const before = await bal(W.A.address); note('A holds ' + JSON.stringify(before));
const S = { A: {} };
for (const [k, port, flag] of [['sep', 21000, 'separate'], ['phr', 21010, 'wallet']]) {
  const j = await cli(`deploy.start --target local --moniker wt-${k} --gb 0.5 --hr 0.2 --service wireguard --port ${port} --node-key ${flag}`, 300000);
  const end = await until('deploy ' + k, 900000, async () => {
    const s = await cli('deploy.status ' + j.jobId, 60000); const p = Array.isArray(s) ? s[0] : s;
    return p && ['done', 'error', 'cancelled'].includes(p.phase) ? p : null;
  });
  ok(end.phase === 'done', `B1 ${flag} key: deployed`, end);
  const n = (await cli('nodes.list')).find((x) => x.moniker === 'wt-' + k);
  S.A[k] = { id: n.id, owner: n.operatorAddress, pda: n.nodePda, port };
  ok(readStoreFile().nodeWallets[n.id] === W.A.address, `B1 ${flag} key: recorded as paid by A`);
  await sleep(7000);
}
const want = web3.Keypair.fromSeed(HDKey.fromMasterSeed(bip39.mnemonicToSeedSync(W.A.phrase)).derive("m/44'/501'/7368'/0'", true).privateKey).publicKey.toBase58();
ok(S.A.phr.owner === want, 'B1 wallet key: the owner on Solana is the address another library derives', [S.A.phr.owner, want]);
ok(S.A.sep.owner !== want, 'B1 new key: not from the phrase');
fs.writeFileSync(path.join(RIG, 'state.json'), JSON.stringify(S, null, 1));
for (const k of ['sep', 'phr']) {
  const r = await raw(`nodes.test ${S.A[k].id} --client host`, 600000);
  ok(r.ok && !/"ok":\s*false/.test(r.text.slice(0, 300)), `B1 paid session on ${k}`, (r.error ?? r.text).slice(0, 500));
  await sleep(7000);
}
note('A now ' + JSON.stringify(await bal(W.A.address)));
done();

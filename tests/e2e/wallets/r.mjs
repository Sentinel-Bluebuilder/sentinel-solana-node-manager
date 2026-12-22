// R: a node with a key from the wallet words on a real server, then a new computer with only those words.
// node r.mjs <server ip> <user> <ssh key file> [port]; wallet R needs 3 tDVPN and 0.3 SOL (the script prints its address).
import { pathToFileURL } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { start, stop, cli, raw, ok, note, part, done, wallets, keep, signIn, bal, sleep, RIG, until, web3, dataDir, readStoreFile, sigs } from './lib.mjs';
const M = pathToFileURL(process.env.SNM_PROJECT + 'node_modules/').href;
const { HDKey } = await import(M + 'micro-key-producer/slip10.js');
const bip39 = await import(M + '@scure/bip39/index.js');
const [host, user, key, port = '21050'] = process.argv.slice(2);
const login = `--ssh-host ${host} --ssh-user ${user} --ssh-key-file "${key}"`;
const server = (cmd) => execFileSync('ssh', ['-q', '-i', key, '-o', 'StrictHostKeyChecking=no', '-o', `UserKnownHostsFile=${path.join(RIG, 'kh')}`, `${user}@${host}`, cmd], { encoding: 'utf8', timeout: 120000 });
const flat = (r) => (r.error ?? r.text).replace(/\s+/g, ' ');
const good = (r) => r.ok && !/^\s*\{\s*"ok":\s*false/.test(r.text);
const name = `wt-r-${port}`;
await start();
part(`R a server node with a key from the wallet words (${process.platform}, server ${host})`);
for (const n of ['R', 'Q']) {
  if (wallets()[n]) continue;
  if ((await cli('wallet.get')).address) await cli('wallet.logout');
  const w = await cli('wallet.create'); keep(n, { address: w.wallet?.address ?? w.address, phrase: w.mnemonic });
}
const W = wallets(); console.log('wallet R ' + W.R.address);
await until('money for R', 1800000, async () => (await bal(W.R.address)).dvpn >= 2 || null, 10000);
await signIn('R'); const b0 = await bal(W.R.address);
let pda;
if (!readStoreFile().nodes.some((n) => n.moniker === name)) {
  const j = await raw(`deploy.start --target remote ${login} --moniker ${name} --gb 0.5 --hr 0.2 --service wireguard --port ${port} --node-key wallet`, 300000);
  if (!good(j)) throw new Error('deploy: ' + flat(j));
  const job = JSON.parse(j.text).jobId;
  const end = await until('deploy', 1500000, async () => { const s = await cli('deploy.status ' + job, 60000); const p = Array.isArray(s) ? s[0] : s; return p && ['done', 'error', 'cancelled'].includes(p.phase) ? p : null; });
  ok(end.phase === 'done', 'R deployed over SSH', end);
}
const n = (await cli('nodes.list')).find((x) => x.moniker === name); pda = n.nodePda;
const seed = bip39.mnemonicToSeedSync(W.R.phrase); const derived = [0, 1, 2, 3].map((i) => web3.Keypair.fromSeed(HDKey.fromMasterSeed(seed).derive(`m/44'/501'/7368'/${i}'`, true).privateKey).publicKey.toBase58());
ok(derived.includes(n.operatorAddress), `R the owner on Solana is number ${derived.indexOf(n.operatorAddress)} of the words, by another library`, n.operatorAddress);
// Only the key of this node may be on the server: no words, no wallet key.
const walletKey = web3.Keypair.fromSeed(HDKey.fromMasterSeed(seed).derive("m/44'/501'/0'/0'", true).privateKey);
const three = W.R.phrase.split(' ').slice(0, 4).join(' '); const wk = JSON.stringify([...walletKey.secretKey].slice(0, 12)).slice(1, -1);
const hit = server(`sudo grep -rlF -e '${three}' -e '${wk}' /root /home /opt /var/lib/docker/volumes /etc /tmp 2>/dev/null | head; echo END`).trim();
ok(hit === 'END', 'R neither the words nor the wallet key are anywhere on the server', hit);
const modes = server(`sudo find / -xdev \\( -name owner.json -o -name operator.json \\) -not -path '/proc/*' -printf '%m %p\\n' 2>/dev/null`).trim();
ok(modes && modes.split('\n').every((l) => l.startsWith('600 ')), 'R the node key on the server is readable by its owner only', modes);
const t = await raw(`nodes.test ${n.id}`, 600000); ok(good(t), 'R paid session on the server node', flat(t).slice(0, 400)); await sleep(7000);
const earned = await cli('earnings.summary --range all');

// Another wallet with the login of the same server must not get the node.
await signIn('Q');
ok(!(await cli('nodes.list')).length && !(await cli('logins.list')).length, 'R another wallet: no node, no saved login');
const steal = await raw(`nodes.adopt ${login}`, 300000); note('another wallet adopts: ' + flat(steal).slice(0, 300));
ok(!(await cli('nodes.list')).some((x) => x.operatorAddress === n.operatorAddress), 'R another wallet cannot take the node over, even with the server login');
ok(!good(await raw(`nodes.reconnect ${login}`, 300000)) || !(await cli('nodes.list')).length, 'R nor by reconnecting');
await stop();

// A new computer: nothing but the words and the server login.
fs.rmSync(dataDir('p2'), { recursive: true, force: true }); await start('p2'); await signIn('R', 'p2');
await raw('nodes.discover --from-start', 300000, 'p2');
const seen = await until('found', 300000, async () => { const l = await cli('nodes.list', 60000, 'p2'); const d = await raw('nodes.discovered', 60000, 'p2'); return l.some((x) => x.operatorAddress === n.operatorAddress) || (d.text ?? '').includes(pda) ? l : null; }, 5000).catch(() => null);
ok(!!seen, 'R2 new computer: the node is found from the words alone');
const re = await raw(`nodes.reconnect ${login} --remember`, 600000, 'p2'); note('reconnect: ' + flat(re).slice(0, 400));
const live = await until('online', 300000, async () => { const x = (await cli('nodes.list', 60000, 'p2')).find((y) => y.operatorAddress === n.operatorAddress); return x?.status === 'online' ? x : null; }, 5000).catch(() => null);
ok(!!live, 'R2 after giving the server login the node is online again', (await cli('nodes.list', 60000, 'p2')).map((x) => [x.moniker, x.status, x.target]));
const id = live?.id ?? (await cli('nodes.list', 60000, 'p2'))[0]?.id;
const e2 = await cli('earnings.summary --range all', 60000, 'p2'); note(`R2 earnings: old computer ${earned.lifetime}, new computer ${e2.lifetime}`);
for (const [what, line] of [['logs', `nodes.logs ${id}`], ['restart', `nodes.restart ${id}`], ['price change', `nodes.updatePricing --nodeId ${id} --gb 0.6 --hr 0.2`]]) { const r = await raw(line, 400000, 'p2'); ok(good(r), `R2 ${what} works on the new computer`, flat(r).slice(0, 300)); await sleep(20000); }
const t2 = await raw(`nodes.test ${id}`, 600000, 'p2'); ok(good(t2), 'R2 paid session after recovery', flat(t2).slice(0, 400)); await sleep(7000);
const w0 = await bal(W.R.address); const wd = await raw(`nodes.withdraw --nodeId ${id}`, 300000, 'p2'); await sleep(12000); const w1 = await bal(W.R.address);
ok(good(wd) && w1.dvpn > w0.dvpn, `R2 earnings withdrawn to the wallet: +${(w1.dvpn - w0.dvpn).toFixed(6)}`, flat(wd).slice(0, 300));
const rm = await raw(`nodes.remove ${id}`, 600000, 'p2'); note('remove: ' + flat(rm).slice(0, 200));
const removing = await until('removal', 600000, async () => { const x = readStoreFile('p2').nodes.find((y) => y.id === id); return !x || ['unbond', 'unbonding', 'wait', 'bond'].some((s) => String(x.removalStage).includes(s)) ? (x ?? true) : null; }, 10000).catch(() => null);
ok(!!removing, 'R2 removal from the new computer: closed on Solana, bond waits its hour', readStoreFile('p2').nodes.map((x) => x.removalStage));
const bonded = await bal(W.R.address);
if (process.env.NO_BOND) { note('the bond is left for another computer with the same words'); done(); }
const back = await until('bond', 80 * 60000, async () => { if (readStoreFile('p2').nodes.some((y) => y.id === id)) { await raw(`nodes.remove ${id}`, 300000, 'p2'); return null; } return true; }, 120000).catch(() => false);
const last = await bal(W.R.address); ok(back === true && Math.abs(last.dvpn - bonded.dvpn - 1) < 0.2, `R2 the bond is back in the wallet: ${bonded.dvpn} -> ${last.dvpn}`);
const rest = server(`sudo find / -xdev \\( -name owner.json -o -name operator.json \\) -not -path '/proc/*' 2>/dev/null; sudo docker ps -aq 2>/dev/null; echo END`).trim(); ok(rest === 'END', 'R2 nothing of the node is left on the server', rest);
note(`R money: started ${b0.dvpn}, now ${last.dvpn}; ${(await sigs(W.R.address, 100)).length} transactions`);
done();

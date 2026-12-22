// B2 to B4: wallet B (or nobody) against the nodes of wallet A.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { start, cli, raw, ok, note, part, done, wallets, signIn, bal, sleep, RIG, chain, web3 } from './lib.mjs';
const W = wallets(); const S = JSON.parse(fs.readFileSync(path.join(RIG, 'state.json'), 'utf8'));
const ids = Object.values(S.A);
const marks = [W.A.address, W.A.address.slice(0, 6), 'wt-sep', 'wt-phr', ...ids.flatMap((n) => [n.id, n.owner, n.pda, n.id.slice(0, 8)])];
const hits = (t) => marks.filter((m) => t.includes(m));
const docker = () => process.env.NO_DOCKER ? '' : execFileSync('docker', ['ps', '--format', '{{.Names}} {{.ID}}'], { encoding: 'utf8' }).split('\n').filter((l) => /sentinel-sol|nm-home/.test(l)).sort().join('\n');
const chainState = async () => { const r = await chain((c) => c.getMultipleAccountsInfo(ids.map((n) => new web3.PublicKey(n.pda)))); return r.map((x) => x?.data.length).join() + ids.map((n) => n.owner).join(); };
await start();
part('B2-B4 another wallet against the nodes of A');

await signIn('A');
const aView = { list: await cli('nodes.list'), earn: await cli('earnings.summary --range all'), usage: await cli('usage.summary --range all'), payouts: await cli('earnings.payouts --range all'), nodes: await cli('earnings.nodes --range all'), events: await cli('events.list') };
fs.writeFileSync(path.join(RIG, 'a-view.json'), JSON.stringify(aView));
ok(aView.list.length === 2 && aView.earn.earned > 0 && aView.usage.rx + aView.usage.tx > 0, 'A itself: 2 nodes, earnings and traffic (control)', [aView.list.length, aView.earn.earned, aView.usage.rx]);
ok(hits(JSON.stringify(aView)).length >= 8, 'A itself: its marks are found in its own answers (control)', hits(JSON.stringify(aView)));
const live = docker(); const onChain = await chainState(); const prices = JSON.stringify((await Promise.all(ids.map((n) => cli('nodes.get ' + n.id)))).map((n) => [n.port, n.remoteUrl, n.gigabytePriceDVPN, n.protocols, n.removalStage]));
const aBal = await bal(W.A.address); const ownerBal = await Promise.all(ids.map((n) => bal(n.owner)));

const READS = ['wallet.get', 'nodes.list', 'nodes.discovered', 'nodes.recoveryServers', 'nodes.watched', 'logins.list', 'relay.status', 'events.list', 'deploy.status', 'docker.overview',
  'earnings.summary --range all', 'earnings.nodes --range all', 'earnings.payouts --range all', 'earnings.payments --range all', 'earnings.payments --type p2p --range all', 'earnings.subscriptions', 'earnings.months',
  ...['payment', 'protocol', 'node', 'hosting', 'country', 'direction', 'none'].map((x) => 'usage.summary --range all --split ' + x),
  'usage.nodes --range all', 'usage.users --range all', 'usage.sessions --range all', 'usage.months', 'nodes.sweepTestChannels --dry-run', 'settings.get', 'settings.rpcUsage', 'network.status', 'system.report', 'poll.show', 'nodes.chainHost'];
const FILES = [...['earnings', 'payouts', 'months', 'p2p', 'subscription', 'leases'].map((w) => `earnings.export --range all --what ${w}`), ...['usage', 'users', 'sessions', 'months'].map((w) => `usage.export --range all --what ${w}`), 'system.exportDiagnostics'];
const phrase = W.B.phrase;
const ON_NODE = (id) => [`nodes.get ${id}`, `nodes.status ${id}`, `nodes.logs ${id}`, `nodes.exportLogs ${id} --format txt`, `nodes.exportLogs ${id} --format json`, `nodes.history ${id} --window 24h`, `nodes.sessions ${id}`, `nodes.session ${id} --id 1`, `nodes.closeSession ${id} --id 1`,
  `nodes.positions ${id}`, `nodes.redemptions ${id}`, `nodes.inspect ${id}`, `nodes.daemon ${id}`, `nodes.specs ${id}`, `nodes.publishSpecs ${id} --force`, `nodes.leases ${id}`, `nodes.chain ${id}`, `nodes.revealMnemonic ${id}`, `nodes.exportKey ${id} --file "${path.join(RIG, "stolen-" + id + ".json")}"`, `nodes.backupMnemonic ${id} --mnemonic "${phrase}"`,
  `nodes.redeem ${id}`, `nodes.relist ${id}`, `nodes.updatePricing --nodeId ${id} --gb 9 --hr 9`, `nodes.setProtocol ${id} --service v2ray`, `nodes.setProtocols ${id} --protocols wireguard,v2ray`, `nodes.setHost ${id} --host 203.0.113.9`, `nodes.setHns ${id} on`, `relay.useFor ${id}`,
  `nodes.withdraw --nodeId ${id}`, `nodes.withdraw --nodeId ${id} --to ${W.B.address}`, `nodes.withdraw --nodeId ${id} --amount 0.001 --to ${W.B.address}`, `nodes.withdrawBond ${id}`, `nodes.forgetServer ${id}`, `nodes.test ${id}`, `nodes.restart ${id}`, `nodes.stop ${id}`, `nodes.start ${id}`, `nodes.remove ${id}`,
  `usage.summary --range all --nodeId ${id}`, `usage.sessions --range all --nodeId ${id}`, `usage.users --range all --nodeId ${id}`, `usage.nodes --range all --nodeId ${id}`, `usage.months --nodeId ${id}`, `earnings.summary --range all --nodeId ${id}`, `earnings.payments --range all --nodeId ${id}`];

for (const who of ['B', 'C', 'nobody']) {
  if (who === 'nobody') await cli('wallet.logout'); else await signIn(who);
  const leaks = []; const errors = [];
  for (const line of READS) {
    const r = await raw(line, 120000); const t = (r.text ?? '') + (r.error ?? '');
    if (hits(t).length) leaks.push([line, hits(t)]);
    if (!r.ok) errors.push(line + ': ' + r.error.slice(0, 90));
  }
  ok(!leaks.length, `B2 ${who}: none of ${READS.length} reading commands shows anything of A`, leaks);
  note(`${who}: refused reads: ${JSON.stringify(errors)}`);
  const e = await cli('earnings.summary --range all'); const u = await cli('usage.summary --range all');
  ok(!e.earned && !e.lifetime && !u.rx && !u.tx, `B2 ${who}: 0 earnings, 0 usage`, [e.earned, e.lifetime, u.rx, u.tx]);
  const inFiles = [];
  for (const line of FILES) {
    const r = await raw(line, 120000); if (!r.ok) { note(`${who}: ${line}: ${r.error.slice(0, 90)}`); continue; }
    let o; try { o = JSON.parse(r.text); } catch { o = { path: r.text }; }
    const f = o.path ?? o.file ?? (String(r.text).match(/[A-Z]:\\[^"\n]+/) ?? [])[0];
    const body = r.text + (f && fs.existsSync(f) ? fs.readFileSync(f, 'latin1') : '');
    if (!f || !fs.existsSync(f)) note(`${who}: ${line}: no file found in ${r.text.slice(0, 120)}`);
    if (hits(body).length) inFiles.push([line, hits(body), f]);
  }
  ok(!inFiles.length, `B4 ${who}: none of ${FILES.length} exported files holds anything of A`, inFiles);
  const let_ = [];
  for (const n of ids) for (const line of ON_NODE(n.id)) {
    const r = await raw(line, 120000); const refused = !r.ok || /^\s*\{\s*"ok":\s*false/.test(r.text);
    // A reading that answers "nothing" is fine too; one that shows A is not.
    const shows = r.ok && hits(r.text.replaceAll(n.id, '')).length;
    const empty = r.ok && /^(usage|earnings)\./.test(line) && !/"(earned|rx|tx|total)":\s*[1-9]/.test(r.text) && !/0\.\d*[1-9]/.test(r.text);
    if (shows || !(refused || empty)) let_.push([line.slice(0, 60), (r.error ?? r.text).slice(0, 140)]);
  }
  ok(!let_.length, `B3 ${who}: all ${ON_NODE('x').length * 2} commands on A's nodes are refused`, let_);
  if (who !== 'nobody') {
    const s = await raw('docker.stopAllSentinel', 120000); note(`${who}: stop all: ${(s.error ?? s.text).replace(/\s+/g, ' ')}`);
    note(`${who}: leftovers on this computer: ${((await raw('nodes.cleanHostLeftovers --dry-run', 120000)).text ?? '').replace(/\s+/g, ' ').slice(0, 400)}`);
  }
  ok(docker() === live, `B4 ${who}: every container still runs, the same ones`, [live, docker()]);
}
ok(await chainState() === onChain, 'B3 nothing changed on Solana for the nodes of A');
const o2 = await Promise.all(ids.map((n) => bal(n.owner))); const a2 = await bal(W.A.address);
ok(JSON.stringify(a2) === JSON.stringify(aBal), 'B3 the balance of A is the same', [aBal, a2]);
note('node keys before ' + JSON.stringify(ownerBal) + ' after ' + JSON.stringify(o2));
await signIn('A');
ok(JSON.stringify((await Promise.all(ids.map((n) => cli('nodes.get ' + n.id)))).map((n) => [n.port, n.remoteUrl, n.gigabytePriceDVPN, n.protocols, n.removalStage])) === prices, 'B3 settings of the nodes of A are the same');
const back = { list: await cli('nodes.list'), earn: await cli('earnings.summary --range all') };
ok(back.list.length === 2 && back.earn.lifetime >= aView.earn.lifetime, 'B6 back as A: both nodes and all earnings are there', [back.list.length, back.earn.lifetime, aView.earn.lifetime]);
await sleep(1);
done();

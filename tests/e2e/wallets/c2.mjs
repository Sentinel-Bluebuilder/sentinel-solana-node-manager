// C2: the window logs the wallet out while a command of the command line is still at work.
import fs from 'node:fs';
import path from 'node:path';
import { start, cli, raw, ok, note, part, done, wallets, signIn, bal, sleep, RIG, ui, sigs } from './lib.mjs';
const W = wallets(); const S = JSON.parse(fs.readFileSync(path.join(RIG, 'state.json'), 'utf8'));
await start();
part('C2 wallet changes during a payment');
const u = await ui();
const A = W.A.address;
/** Runs the line as A, logs out after `ms`, and gives the answer. */
async function during(line, ms) {
  await signIn('A');
  const run = raw(line, 400000).catch((e) => ({ ok: false, error: 'connection: ' + e.message }));
  await sleep(ms);
  const out = await u.js(`window.api.wallet.logout().then(() => 'out', (e) => 'ERR ' + e.message)`);
  const r = await run;
  return { r, out };
}
for (const ms of [60, 250, 700, 1500]) {
  const before = await bal(W.K.address); const n0 = (await sigs(A, 50)).length;
  const { r, out } = await during(`wallet.send --to ${W.K.address} --amount 0.01`, ms);
  await sleep(15000);
  const after = await bal(W.K.address); const n1 = (await sigs(A, 50)).length;
  const paid = Math.round((after.dvpn - before.dvpn) * 1e6) / 1e6;
  const said = r.ok && !/"ok":\s*false/.test(r.text);
  ok(out === 'out' && (paid === 0.01) === said && (paid === 0 || paid === 0.01) && n1 - n0 === (paid ? 1 : 0), `C2 send, log-out after ${ms} ms: ${paid ? 'paid once' : 'not paid'}, and the answer says so`, { out, paid, n: n1 - n0, r });
  await signIn('A');
  const ev = (await cli('events.list')).filter((e) => e.kind === 'withdraw-sent' && e.txHash && r.text?.includes(e.txHash));
  if (paid) ok(ev.length === 1, `C2 send, ${ms} ms: the payment is in A's activity`, ev);
}
// A withdrawal of real earnings, to the wallet that paid for the node.
for (const [k, ms] of [['sep', 300], ['phr', 1500]]) {
  await signIn('A');
  const a0 = await bal(A); const st = await cli('nodes.status ' + S.A[k].id, 60000);
  const { r, out } = await during(`nodes.withdraw --nodeId ${S.A[k].id}`, ms);
  await sleep(15000);
  const a1 = await bal(A); const got = Math.round((a1.dvpn - a0.dvpn) * 1e6) / 1e6; const said = r.ok && !/"ok":\s*false/.test(r.text);
  ok(out === 'out' && (got > 0) === said, `C2 withdrawal from ${k}, log-out after ${ms} ms: A got ${got}, and the answer says so`, { out, got, r, revenue: st.revenueDVPN });
  const b = await bal(S.A[k].owner); ok(b.dvpn === 0 || !said, `C2 withdrawal from ${k}: nothing left behind on the node key`, b);
}
// Price change and paid test session.
{
  const { r } = await during(`nodes.updatePricing --nodeId ${S.A.sep.id} --gb 0.6 --hr 0.2`, 500);
  await sleep(40000); await signIn('A');
  const n = await cli('nodes.get ' + S.A.sep.id); const c = await cli('nodes.chain ' + S.A.sep.id, 60000);
  note('price answer: ' + (r.error ?? r.text).replace(/\s+/g, ' ').slice(0, 200));
  const onChain = JSON.stringify(c.prices ?? c); ok(r.ok === /0\.6\b|600000/.test(onChain), 'C2 price change: the answer matches Solana', { r, saved: n.gigabytePriceDVPN, onChain: onChain.slice(0, 300) });
}
{
  const a0 = await bal(A);
  const { r } = await during(`nodes.test ${S.A.phr.id} --client host`, 9000);
  note('session answer: ' + (r.error ?? r.text).replace(/\s+/g, ' ').slice(0, 300));
  await signIn('A'); const t = await cli('nodes.sweepTestChannels --dry-run', 120000);
  const a1 = await bal(A); note(`A before ${a0.dvpn}, after ${a1.dvpn}; open deposits: ${JSON.stringify(t).slice(0, 500)}`);
  const open = JSON.parse(fs.readFileSync(path.join(RIG, 'data-p1', 'store.json'), 'utf8')).testChannels ?? [];
  ok(open.every((c) => c.wallet === A), 'C2 paid session: every open deposit is recorded for A', open);
  await signIn('B'); const tb = await cli('nodes.sweepTestChannels --dry-run', 120000);
  ok(!open.some((c) => JSON.stringify(tb).includes(c.channel)), 'C5 B sees none of the deposits of A', tb);
}
ok(!u.errors.length, 'C2 no error in the window', u.errors);
done();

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
for (const ms of [40, 300, 900, 1800, 6000]) {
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
ok(!u.errors.length, 'C2 no error in the window', u.errors);
done();

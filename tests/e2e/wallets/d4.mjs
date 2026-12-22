// C3 second half, B5 to B7, D4: bond back to A while the node key had no SOL, limits, key-file wallet, restore from words alone.
import fs from 'node:fs';
import path from 'node:path';
import { start, stop, cli, raw, ok, note, part, done, wallets, signIn, bal, sleep, RIG, until, readStoreFile, dataDir } from './lib.mjs';
const W = wallets(); const S = JSON.parse(fs.readFileSync(path.join(RIG, 'state.json'), 'utf8'));
await start();
part('D4 only the words of A, Docker off');
// D4: an empty computer and only the words of A.
await signIn('A'); const before = await cli('earnings.summary --range all'); await stop();
fs.rmSync(dataDir('p2'), { recursive: true, force: true }); await start('p2');
await signIn('A', 'p2');
await cli('nodes.discover --from-start', 300000, 'p2').catch((e) => note('discover: ' + e.message));
const found = await until('D4', 300000, async () => { const l = await raw('nodes.discovered', 30000, 'p2'); const n = await raw('nodes.list', 30000, 'p2'); const t = (l.text ?? '') + (n.text ?? ''); return t.includes(S.A.phr.owner) || t.includes(S.A.phr.pda) ? t : null; }, 5000).catch((e) => e.message);
ok(String(found).includes(S.A.phr.pda) || String(found).includes(S.A.phr.owner), 'D4 from the words alone: the phrase node is found again', String(found).slice(0, 400));
ok(!String(found).includes(S.B.fund) && !String(found).includes('wt-b-fund'), 'D4 and no node of B');
const list = await cli('nodes.list', 30000, 'p2'); note('D4 list: ' + JSON.stringify(list.map((n) => [n.moniker, n.status, n.target, n.operatorAddress])));
const e2 = await cli('earnings.summary --range all', 60000, 'p2'); note(`D4 lifetime earnings: before ${before.lifetime}, from the words alone ${e2.lifetime}`);
await stop('p2'); await start();
done();

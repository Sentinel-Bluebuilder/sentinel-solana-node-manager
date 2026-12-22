// E: every page of the window as A, B, C and signed out; A's and B's marks must never show for another wallet.
// Switching happens without reloading the window, so anything the window remembers is caught too.
import fs from 'node:fs';
import path from 'node:path';
import { start, cli, ok, note, part, done, wallets, signIn, sleep, RIG, ui, readStoreFile } from './lib.mjs';
const W = wallets(); const S = JSON.parse(fs.readFileSync(path.join(RIG, 'state.json'), 'utf8'));
const marks = {
  A: [W.A.address, W.A.address.slice(0, 6), 'wt-sep', 'wt-phr', S.A.sep.id, S.A.phr.id, S.A.sep.owner, S.A.phr.owner, S.A.sep.pda, S.A.phr.pda],
  B: [W.B.address, W.B.address.slice(0, 6), 'wt-b-fund', 'wt-b-early', S.B.fund],
  C: [W.C.address, W.C.address.slice(0, 6)],
};
await start(); const u = await ui(); const shots = path.join(RIG, 'shots'); fs.mkdirSync(shots, { recursive: true });
part('E the window');
await u.js(`(()=>{const root=document.getElementById('root');const k=Object.keys(root).find(x=>x.startsWith('__reactContainer'));
window.__state=()=>{const seen=new Set();const st=[root[k].stateNode?.current??root[k]];while(st.length){const f=st.pop();if(!f||seen.has(f))continue;seen.add(f);let h=f.memoizedState;for(let i=0;h&&typeof h==='object'&&i<80;i++,h=h.next){const s=h.memoizedState;if(s&&typeof s==='object'&&typeof s.navigate==='function'&&'walletEpoch' in s)return s;}st.push(f.child,f.sibling);}return null;};})()`);
ok(await u.js('!!window.__state()'), 'the state of the window is readable (control)');
await u.js(`[...document.querySelectorAll('button')].find(b=>b.innerText.trim()==='Skip')?.click()`);
const own = { A: S.A.phr.id, B: S.B.fund };
const pages = (who) => [{ name: 'overview' }, { name: 'nodes' }, ...[own.A, own.B].map((id) => ({ name: 'node-details', id })), { name: 'activity' }, { name: 'deploy-local' }, { name: 'deploy-ssh' }, { name: 'deploy-ssh-batch' },
  ...['Overview', 'Nodes', 'Users', 'Sessions', 'History'].map((tab) => ({ name: 'usage', tab })), ...['all', 'nodes', 'p2p', 'subscriptions', 'withdrawals', 'history'].map((tab) => ({ name: 'earnings', tab })),
  { name: 'wallet' }, { name: 'wallet-setup' }, { name: 'manage-docker' }, { name: 'network' }, { name: 'cli' }, { name: 'on-chain-specs' }, { name: 'system' }, { name: 'settings' }, ...['network', 'runtime', 'app', 'servers'].map((section) => ({ name: 'settings', section })), { name: 'help' }];
for (const who of ['A', 'B', 'C', 'nobody', 'A']) {
  if (who === 'nobody') await cli('wallet.logout'); else await signIn(who);
  await sleep(2500); await u.js(`[...document.querySelectorAll('button')].find(b=>b.innerText.trim()==='Skip')?.click()`); ok(await u.js('window.__state().history.length') === 0, `E ${who}: the Back list is empty after a switch`);
  const foreign = Object.entries(marks).filter(([k]) => k !== who).flatMap(([, m]) => m); const leaks = []; const ownSeen = new Set(); let empty = []; let cut = [];
  for (const r of pages(who)) {
    const guest = r.name === 'node-details' && r.id !== own[who];
    await u.js(`window.__state().navigate(${JSON.stringify(r)})`); await sleep(r.name === 'node-details' ? 1800 : 900);
    const o = JSON.parse(await u.js(`(()=>{const s=window.__state();const st={};for(const k in s)if(typeof s[k]!=='function'&&k!=='route'&&k!=='history')st[k]=s[k];const html=document.body.innerHTML;let v='';document.querySelectorAll('input,textarea,select').forEach(e=>v+=' '+e.value);
      return JSON.stringify({text:document.body.innerText+v,html,state:JSON.stringify(st),store:JSON.stringify({...localStorage})+JSON.stringify({...sessionStorage}),route:s.route.name,wide:document.documentElement.scrollWidth-innerWidth})})()`));
    const tag = r.name + (r.tab ? '/' + r.tab : r.section ? '/' + r.section : '') + (guest ? '(other)' : '');
    const bad = foreign.filter((m) => [o.text, o.html, o.state, o.store].some((t) => t.includes(m)) && !(guest && m === r.id));
    if (bad.length) leaks.push([tag, bad, bad.map((m) => ['text', 'html', 'state', 'store'].filter((k) => o[k].includes(m)).join('+'))[0]]);
    for (const m of marks[who] ?? []) if (o.text.includes(m)) ownSeen.add(m);
    if (o.text.trim().length < 150) empty.push(tag); if (o.wide > 1) cut.push([tag, o.wide]);
    if (['overview', 'nodes', 'activity', 'wallet', 'manage-docker', 'deploy-local', 'node-details'].includes(r.name) || ['usage/Overview', 'earnings/all'].includes(tag)) await u.shot(path.join(shots, `${who}-${tag.replace(/\W+/g, '-')}${r.id ? '-' + r.id.slice(0, 4) : ''}.png`));
  }
  ok(!leaks.length, `E ${who}: nothing of another wallet on ${pages(who).length} pages, in the window's memory or its storage`, leaks);
  ok(who === 'nobody' || who === 'C' || ownSeen.size >= 2, `E ${who}: its own data does show (control)`, [...ownSeen]);
  ok(!empty.length && !cut.length, `E ${who}: no blank page, nothing wider than the window`, [empty, cut]);
}
const geo = await u.js(`navigator.permissions.query({name:'geolocation'}).then(g=>g.state)`); ok(geo === 'denied', 'G the window may not ask for the location: ' + geo);
ok(await u.js(`(async()=>{await window.api.system.forgetClipboard('x y');return 'ok'})()`) === 'ok', 'G the bridge works for the app page');
const frame = await u.js(`(async()=>{const f=document.createElement('iframe');document.body.append(f);const a=f.contentWindow.api;f.remove();return typeof a})()`); ok(frame === 'undefined', 'G a frame in the page gets no bridge: ' + frame);
ok(!u.errors.length, 'E no error in the window', [...new Set(u.errors)].slice(0, 5));
await signIn('C');
done();

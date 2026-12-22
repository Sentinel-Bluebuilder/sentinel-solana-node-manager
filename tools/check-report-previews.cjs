const {app,BrowserWindow}=require('electron');
const fs=require('node:fs'), os=require('node:os'), path=require('node:path'), assert=require('node:assert/strict');
const dir=process.argv[2]||path.join(os.homedir(),'Desktop','Sentinel Reports');
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'sentinel-report-coverage-'));
app.setPath('userData',tmp);
app.disableHardwareAcceleration();
function parseCsv(line){return [...line.matchAll(/"((?:""|[^"])*)"(?:,|$)/g)].map(m=>m[1].replaceAll('""','"'));}
app.whenReady().then(async()=>{
  const w=new BrowserWindow({width:1024,height:640,show:false,webPreferences:{offscreen:true}}),wc=w.webContents;
  wc.session.webRequest.onBeforeRequest({urls:['http://*/*','https://*/*']},(_,cb)=>cb({cancel:true}));
  const errors=[];wc.on('console-message',event=>{if(event.level==='error')errors.push(event.message)});
  const run=js=>wc.executeJavaScript(js);
  async function page(name,hash){await w.loadFile(path.join(dir,name+'.html'),{hash});}
  async function download(button){
    // Chromium limits bursts of automatic downloads from the same file origin.
    await new Promise(resolve=>setTimeout(resolve,650));
    const done=new Promise((resolve,reject)=>wc.session.once('will-download',(_,item)=>{
      const file=path.join(tmp,item.getFilename());item.setSavePath(file);
      item.once('done',(_,s)=>s==='completed'?resolve(fs.readFileSync(file,'utf8').split(/\r?\n/).map(parseCsv)):reject(Error(s)));
    }));
    await wc.executeJavaScript("document.querySelector("+JSON.stringify(button)+").click()",true);
    let timer;try{return await Promise.race([done,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('Download timed out '+button+' '+wc.getURL())),8000)})]);}finally{clearTimeout(timer)}
  }
  let exports=0, checkedMonths=0;
  try {
    for(const name of ['Usage','Earnings']){
      for(const scope of ['', ...Array.from({length:12},(_,i)=>'n'+(i+1))]){
        const params='node='+scope+'&range=7d';
        await page(name,(scope?params:'range=7d')+'&tab=Monthly');
        const expected=await run(`(()=>{
          const node=${JSON.stringify(scope)}, months={};
          function add(r){const k=new Date(r.at).toISOString().slice(0,7);return months[k]??=( {bytes:0,earned:0,paid:0,sessions:0,nodes:[],withdrawals:0});}
          for(const r of rows)if(!node||r.node===node){const m=add(r);m.earned+=Math.round(r.net*1e6);m.bytes+=Math.round(r.gb*1e9);m.sessions++;if(!m.nodes.includes(r.node))m.nodes.push(r.node);}
          if(REPORT==='Earnings')for(const r of payouts)if(!node||r.node===node){const m=add(r);m.paid+=Math.round(r.amount*1e6);m.withdrawals++;}
          return months;
        })()`);
        const [head,...st]=await download('#csv');exports++;
        assert.equal(st.length,Object.keys(expected).length);let balance=0;
        for(const line of st.reverse()){
          const m=expected[line[0]];assert.ok(m);assert.equal(+line[head.indexOf('data_bytes')],m.bytes);
          if(name==='Earnings'){
            const micro=k=>Math.round(+line[head.indexOf(k)]*1e6);
            assert.equal(micro('unpaid_at_start_tdvpn'),balance);assert.equal(micro('earned_tdvpn'),m.earned);assert.equal(micro('withdrawn_tdvpn'),m.paid);
            balance+=m.earned-m.paid;assert.equal(micro('unpaid_at_end_tdvpn'),balance);assert.equal(+line[head.indexOf('withdrawals')],m.withdrawals);
          }else{
            assert.equal(+line[head.indexOf('sessions_started')],m.sessions);assert.equal(+line[head.indexOf('nodes_used')],m.nodes.length);
            assert.equal(['gb_bytes','hour_bytes','subscription_bytes','unknown_bytes'].reduce((s,k)=>s+Number(line[head.indexOf(k)]),0),m.bytes);
          }
          checkedMonths++;
        }
      }
      for(const scope of ['', 'n1']){
        const base=(scope?'node='+scope+'&':'')+'range=30d';
        await page(name,base+'&tab=Overview');
        const reference=await run(`(()=>{
          const rs=rows.filter(r=>r.at>=END-30*DAY&&(!${JSON.stringify(scope)}||r.node===${JSON.stringify(scope)}));
          const total=(a,k,scale)=>a.reduce((s,r)=>s+Math.round(r[k]*scale),0);
          return {users:new Set(rs.map(r=>r.user).filter(Boolean)).size,unnamed:rs.filter(r=>!r.user).length,count:rs.length,bytes:total(rs,'gb',1e9),net:total(rs,'net',1e6),direct:rs.filter(r=>r.allocation==='P2P').length,subscriptions:rs.filter(r=>r.allocation==='Subscriptions').length,withdrawals:payouts.filter(r=>r.at>=END-30*DAY&&(!${JSON.stringify(scope)}||r.node===${JSON.stringify(scope)})).length,leases:leases.filter(l=>!${JSON.stringify(scope)}||l.node===${JSON.stringify(scope)}).length}
        })()`);
        const [hdr,...daily]=await download('#daily');exports++;
        assert.equal(daily.reduce((s,r)=>s+Number(r[hdr.indexOf('data_bytes')]),0),reference.bytes);
        if(name==='Earnings')assert.equal(daily.reduce((s,r)=>s+Math.round(Number(r[hdr.indexOf('earned_tdvpn')])*1e6),0),reference.net);
        const tabs=name==='Usage'?[['Users',reference.users+Number(reference.unnamed>0)],['Sessions',reference.count]]:[['P2P',reference.direct],['Subscriptions&detail=payments',reference.subscriptions],['Subscriptions',reference.leases],['Withdrawals',reference.withdrawals]];
        for(const [tab,count] of tabs){
          await page(name,base+'&tab='+tab);const [cols,...records]=await download('#csv');exports++;
          assert.equal(records.length,count,tab);assert.ok(records.every(r=>r.length===cols.length));if(scope&&cols.includes('node'))assert.ok(records.every(r=>r[cols.indexOf('node')]==='ddv-us-wireguard'));
          if(tab==='Users')assert.equal(records.reduce((s,r)=>s+Number(r[cols.indexOf('sessions')]),0),reference.count);
        }
      }
    }
    // A partial week and month, including the balance carried into the selected dates.
    for(const name of ['Usage','Earnings']){
      const filter=name==='Usage'?'&protocol=WireGuard':'';
      await page(name,'tab=History&node=n1&range=7d'+filter);
      const act=code=>run("new Promise(resolve=>{addEventListener('hashchange',()=>requestAnimationFrame(()=>resolve(true)),{once:true});"+code+"})");
      await act("document.querySelector('.history-dates summary').click();const form=document.querySelector('#history-dates');form.elements.from.value='2026-11-29';form.elements.from.dispatchEvent(new Event('change',{bubbles:true}));form.elements.through.value='2026-12-03';form.requestSubmit();");
      assert.equal(await run("historyView().custom"),true);
      const lastColumnVisible=()=>run("document.querySelector('thead th:last-child').getBoundingClientRect().width>0");
      assert.equal(await lastColumnVisible(),false);
      const beforeToggle=await run('JSON.stringify([headers,exportRows])');
      await act("document.querySelector('[data-breakdown]').click();");
      assert.equal(await lastColumnVisible(),true);
      await act("document.querySelector('[data-breakdown]').click();");
      assert.equal(await lastColumnVisible(),false);
      assert.equal(await run('JSON.stringify([headers,exportRows])'),beforeToggle);
      for(const group of ['Hour','Week','Month','Day']){
        await act("document.querySelector('[data-interval="+group+"]').click();");
        const key={Hour:'hour',Day:'day',Week:'week_start',Month:'month'}[group];
        const [head,...lines]=await download('#csv');exports++;
        assert.equal(head[0],key);
        const reference=await run(`(()=>{const start=Date.UTC(2026,10,29),end=Date.UTC(2026,11,4);
          const all=rows.filter(r=>r.node==='n1'&&(REPORT==='Earnings'||r.protocol==='WireGuard'));
          const out=payouts.filter(r=>r.node==='n1'), bins={};
          function entry(r){
            const d=new Date(r.at),group=${JSON.stringify(group)};
            if(group==='Week')d.setUTCDate(d.getUTCDate()-(d.getUTCDay()+6)%7);
            const stamp=d.toISOString();const id=group==='Month'?stamp.slice(0,7):group==='Hour'?stamp.slice(0,13)+':00Z':stamp.slice(0,10);
            return bins[id]??={bytes:0,sessions:0,earned:0,paid:0};
          }
          for(const r of all.filter(r=>r.at>=start&&r.at<end)){const b=entry(r);b.bytes+=Math.round(r.gb*1e9);b.sessions++;b.earned+=Math.round(r.net*1e6)}
          if(REPORT==='Earnings')for(const r of out.filter(r=>r.at>=start&&r.at<end))entry(r).paid+=Math.round(r.amount*1e6);
          const opening=all.filter(r=>r.at<start).reduce((a,r)=>a+Math.round(r.net*1e6),0)-out.filter(r=>r.at<start).reduce((a,r)=>a+Math.round(r.amount*1e6),0);
          return {bins,opening}
        })()`);
        assert.deepEqual(lines.map(r=>r[0]),Object.keys(reference.bins).sort().reverse());
        let balance=reference.opening;
        for(const line of lines.reverse()){
          const b=reference.bins[line[0]];assert.equal(+line[head.indexOf('data_bytes')],b.bytes);
          if(name==='Usage'){assert.equal(+line[head.indexOf('sessions_started')],b.sessions);continue;}
          const micro=k=>Math.round(+line[head.indexOf(k)]*1e6);
          assert.equal(micro('unpaid_at_start_tdvpn'),balance);
          assert.equal(micro('earned_tdvpn'),b.earned);assert.equal(micro('withdrawn_tdvpn'),b.paid);
          balance+=b.earned-b.paid;assert.equal(micro('unpaid_at_end_tdvpn'),balance);
        }
      }
      assert.ok(await run("document.querySelector('#cross').href.includes('tab=History')"));
      await act("document.querySelectorAll('[data-range]')[2].click();");
      assert.equal(await run("historyView().custom"),false);
      assert.equal(await run("historyView().start"),Date.UTC(2026,10,14));
      await page(name,'tab=History&node=n12&range=24h');
      assert.equal(await run("document.querySelector('[data-interval][aria-pressed=true]').textContent"),'Hour');
      assert.ok(await run("document.body.textContent.includes('No records for these dates and filters.')"));
    }
    await page('Usage','tab=Monthly&protocol=WireGuard&node=n1&range=24h');
    const [, ...months]=await download('#csv');exports++;
    assert.equal(months.reduce((s,r)=>s+Number(r[1]),0),await run("rows.filter(r=>r.node==='n1'&&r.protocol==='WireGuard').reduce((s,r)=>s+Math.round(r.gb*1e9),0)"));
    for(const id of ['n1','n2','n8']){
      await page('Earnings','node='+id+'&range=7d&tab=Overview');
      const expected=await run(`(()=>{const cutoff=scope.stale?END-2*DAY:END;
        const belongs=r=>r.node===scope.id&&r.at<=cutoff;
        return (rows.filter(belongs).reduce((s,r)=>s+Math.round(r.net*1e6),0)-payouts.filter(belongs).reduce((s,r)=>s+Math.round(r.amount*1e6),0))/1e6;})()`);
      const displayed=await run("document.querySelectorAll('.metrics dd')[2].firstChild.textContent");
      assert.equal(Number(displayed.replaceAll(',','')),expected);
      await wc.loadURL(await run("document.querySelector('.hero a.btn').href"));
      await wc.executeJavaScript("new Promise(resolve=>setTimeout(resolve,100))");
      const workspace=await run("document.querySelector('.node-reading .stat-value span').textContent");
      assert.equal(Number(workspace.replaceAll(',','')),expected);
    }
    await page('Usage','tab=Sessions&range=30d&payment=Data+plan&payment=Hourly+plan&node=n1&size=20&sort=5&order=desc');
    assert.equal(await run("document.querySelectorAll('tbody tr').length"),20);
    assert.ok(await run("data.every(r=>r.payment==='Data plan'||r.payment==='Hourly plan')"));
    for(const [id,label] of [['n11','Archived node'],['missing','Node not found']]){
      await w.loadFile(path.join(dir,'Node workspace.html'),{query:{node:id}});
      assert.equal(await run("document.querySelector('h1').textContent"),label);
      assert.equal(await run("document.querySelector('.workspace-nav')===null"),true);
    }
    assert.deepEqual(errors,[]);console.log('PASS',exports,'CSV downloads;',checkedMonths,'monthly statements; fleet and all twelve nodes, all ten export types, payment and traffic totals, wallet deduplication, pagination and filtered full history.');
  }catch(e){console.error(e, errors);process.exitCode=1;}finally{app.exit(process.exitCode||0);}
});
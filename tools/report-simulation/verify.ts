import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import type Database from 'better-sqlite3';
import type { BrowserWindow } from 'electron';

const evaluate = (win: BrowserWindow, code: string) => win.webContents.executeJavaScript(code, true);
async function wait(win: BrowserWindow, expression: string) {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (await evaluate(win, expression)) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const page = await evaluate(win, 'document.body.innerText.slice(-850)');
  throw new Error('Timed out: ' + expression + '\n' + page);
}
async function click(win: BrowserWindow, selector: string, text?: string) {
  const item = `[...document.querySelectorAll(${JSON.stringify(selector)})].find(e=>e.getBoundingClientRect().width && !e.disabled && ${text ? `e.textContent.trim().endsWith(${JSON.stringify(text)})` : 'true'})`;
  await wait(win, '!!' + item);
  await evaluate(win, item + '.click()');
}
export async function openReport(win: BrowserWindow, name: string) {
  await click(win, '.nav-item', name);
  await wait(win, `!!document.querySelector('nav.report-nav[aria-label="${name}"]')`);
}

async function reconcile(win: BrowserWindow, db: Database.Database) {
  const summary = await evaluate(
    win,
    `(async()=>{
    const q={range:'all',split:'payment',measure:'data',filter:{}};
    const usage=await window.api.usage.summary(q);
    const earn=await window.api.earnings.summary({range:'all',split:'payment'});
    const payments=await window.api.earnings.payments({range:'all',type:'p2p',limit:1});
    const fees=await window.api.earnings.fees({range:'all'},earn.end);
    return {sessions:usage.sessions,users:usage.people.users,earn:earn.earned,receipts:earn.receipts.count,
      fees:fees.receipts.fee,feeReceipts:fees.receipts.count,
      direct:payments.total,directEarned:earn.byType.p2p,subscription:earn.byType.subscription};
  })()`,
  );
  const scalar = (query: string) => db.prepare(query).pluck().get() as number;
  assert.equal(summary.sessions, scalar('SELECT COUNT(*) FROM use_sessions'));
  assert.equal(summary.users, scalar('SELECT COUNT(DISTINCT user) FROM use_sessions'));
  assert.equal(summary.receipts, scalar('SELECT COUNT(*) FROM earn_payments'));
  assert.equal(summary.feeReceipts, scalar('SELECT COUNT(*) FROM earn_payments'));
  assert.equal(Math.round(summary.fees * 1e6), scalar('SELECT SUM(fee) FROM earn_payments'));
  assert.equal(summary.direct, scalar("SELECT COUNT(*) FROM earn_payments WHERE type='p2p'"));
  assert.equal(Math.round(summary.earn * 1e6), scalar('SELECT SUM(net) FROM earn_payments'));
  assert.equal(Math.round(summary.directEarned * 1e6), scalar("SELECT SUM(net) FROM earn_payments WHERE type='p2p'"));
  assert.equal(
    Math.round(summary.subscription * 1e6),
    scalar("SELECT SUM(net) FROM earn_payments WHERE type='subscription'"),
  );
  const recentDurations: number[] = await evaluate(win, `(async()=>{
    const q={range:'30d',split:'payment',measure:'data',filter:{}};
    const {rows}=await window.api.usage.sessions(q,{limit:12,sort:'started'});
    return rows.filter(row=>row.endedAt===undefined).map(row=>row.seconds);
  })()`);
  assert(recentDurations.some(seconds => seconds < 60), 'Newest sessions include seconds');
  assert(recentDurations.some(seconds => seconds >= 60 && seconds < 3600), 'Newest sessions include minutes');
  assert(recentDurations.some(seconds => seconds >= 3600), 'Newest sessions include hours');
  const exports = await evaluate(
    win,
    `(async()=>{
    const q={range:'30d',split:'payment',measure:'data',filter:{}};
    const sessions=await window.api.usage.sessions(q,{limit:1});
    const receipts=await window.api.earnings.payments({range:'30d',type:'p2p',limit:1});
    return [[await window.api.usage.exportCsv(q,'sessions'),sessions.total],
      [await window.api.earnings.exportCsv('30d','p2p'),receipts.total]];
  })()`,
  );
  for (const [result, count] of exports) {
    assert(result.ok && count > 5000);
    const csv = await fs.readFile(result.path, 'utf8');
    assert.equal(csv.trimEnd().split('\n').length - 1, count);
    console.log('PASS export', count, 'rows');
  }
  console.log('PASS all-time reconciliation', summary);
}

export async function checkReports(win: BrowserWindow, db: Database.Database) {
  await reconcile(win, db);
  const tabs = {
    Usage: ['Overview', 'Nodes', 'Users', 'Sessions', 'History'],
    Earnings: ['Overview', 'Nodes', 'Direct payments', 'Subscriptions', 'Withdrawals', 'History', 'Fees'],
  };
  for (const [width, height] of [
    [1280, 720],
    [1024, 640],
  ]) {
    win.setContentSize(width, height);
    for (const name of ['Usage', 'Earnings'] as const) {
      await openReport(win, name);
      for (const scoped of [false, true]) {
        if (scoped) {
          await click(win, '.report-nav button', 'Nodes');
          await click(win, 'tbody .node-report-link');
          await wait(
            win,
            "!!document.querySelector('.report-nav') && ![...document.querySelectorAll('.report-nav button')].some(e=>e.textContent==='Nodes')",
          );
        }
        for (const tab of tabs[name]) {
          if (scoped && tab === 'Nodes') continue;
          await click(win, '.report-nav button', tab);
          const base = "document.querySelector('main')";
          await wait(
            win,
            `${base} && !document.querySelector('.er-skeleton') && !/could not be read|something went wrong/i.test(${base}.innerText) && document.querySelector('.report-nav [aria-current]')?.textContent===${JSON.stringify(tab)}`,
          );
          if (tab === 'Overview')
            await wait(win, "!!document.querySelector('.report-chart-legend dt') && !!document.querySelector('.report-legend-statistics')");
          else await wait(win, "!!document.querySelector('main tbody tr')");
          if (tab === 'History' && !scoped && width === 1280) {
            for (const group of ['Month', 'Week', 'Hour', 'Day']) {
              await click(win, '.report-interval button', group);
              await wait(
                win,
                `document.querySelector('.report-interval [aria-pressed=true]')?.textContent===${JSON.stringify(group)} && !!document.querySelector('.report-history tbody tr')`,
              );
            }
            for (const range of ['24 hours', '7 days', '90 days', 'All time', '30 days']) {
              await click(win, '[aria-label="Time range"] button', range);
              await wait(
                win,
                `document.querySelector('[aria-label="Time range"] [aria-pressed=true]')?.textContent===${JSON.stringify(range)} && !!document.querySelector('.report-history tbody tr')`,
              );
            }
          }
          if (tab === 'Users') {
            await click(win, '.us-users tbody .er-name-open');
            await wait(win, "!!document.querySelector('.us-detail .us-sessions tbody time')");
          }
          if (tab === 'Sessions') {
            await wait(win, "!!document.querySelector('.us-sessions tbody time')");
            assert.equal(await evaluate(win, "document.querySelectorAll('.us-sessions tbody details').length"), 0);
            if (!scoped) {
              await click(win, 'main button[aria-label="Next page"]');
              await wait(win, '!!document.querySelector(\'main button[aria-label="Previous page"]:not(:disabled)\')');
            }
          }
          if (tab === 'Nodes' && !scoped) {
            for (const size of [25, 100, 10]) {
              await evaluate(
                win,
                `(()=>{const p=document.querySelector('[aria-label="Rows per page"]');if(p.tagName==='SELECT'){p.value='${size}';p.dispatchEvent(new Event('change',{bubbles:true}));}else{[...p.querySelectorAll('button')].find(b=>b.textContent.trim()==='${size}').click();}})()`,
              );
              await wait(win, `document.querySelectorAll('tbody .node-report-link').length===${size}`);
            }
          }
          if (tab === 'Subscriptions') {
            await click(win, '[aria-label="Group plans by"] button', 'By node');
            await click(win, '[aria-label="Group plans by"] button', 'Provider');
            await click(win, 'main button', 'Subscription payments');
            await wait(win, "!!document.querySelector('main tbody tr')");
            await click(win, 'main button', 'Provider leases');
          }
          const overflow = await evaluate(win, base + '.scrollWidth-' + base + '.clientWidth');
          assert(overflow < 2, `${width} ${name} ${tab} has horizontal overflow ${overflow}`);
          console.log('PASS', width, name, scoped ? 'node' : 'fleet', tab);
        }
      }
      await openReport(win, name);
      await click(win, '.report-nav button', 'Nodes');
      await evaluate(
        win,
        "[...document.querySelectorAll('[aria-label=\"Filter by hosting\"] button')].find(b=>b.textContent.startsWith('Removed')).click()",
      );
      await wait(win, "document.querySelectorAll('tbody .node-report-link').length===8");
      await click(win, 'tbody .node-report-link');
      await wait(
        win,
        "!!document.querySelector('.report-nav') && !!document.querySelector('.report-legend-statistics') && ![...document.querySelectorAll('.report-nav button')].some(b=>b.textContent==='Nodes')",
      );
      console.log('PASS', width, name, 'archived report');
    }
  }
}

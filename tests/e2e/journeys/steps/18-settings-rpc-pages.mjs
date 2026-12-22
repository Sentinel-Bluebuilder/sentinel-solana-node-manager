// Journey 18, part 1 (FINAL-TEST-PLAN phase 4): Settings RPC list and the pages nobody else visits.
// RPC: a plain-http public address is refused before Save (aria-invalid, Save held back, reason on the page).
// Failover: the list is saved as [a dead server, mainnet, the devnet one it had]; Check now shows the first Down,
// mainnet Down with "not devnet", devnet Reachable; a wallet balance read still lands (it went to the third), and
// mainnet was only asked who it is (genesis / slot), never for an account. The original list is saved back.
// Pages: Activity, On-Chain Specs, System, Help, CLI, each checked at both sizes. System: Live off stops the readings, on restarts them.
// Not here yet (part 2): timers, chain-call server with Docker off, saved logins forgotten, image download vs build,
// Help diagnostics export (a native save dialog CDP cannot fill), alerts, deploy/removal cut at each stage.
// No money: journey 0's throwaway key file is never funded.
import { run as firstStart } from './00-key-file-local-deploy.mjs';

const DEAD = 'https://127.0.0.1:9';
const MAINNET = 'https://api.mainnet-beta.solana.com';
const row = (i) => `input[aria-label="RPC endpoint ${i}"]`;
const rows = (t) => t.page.js(`[...document.querySelectorAll('.settings-rpc-list tbody tr')].map((r) => ({
  url: r.querySelector('input')?.value ?? '', state: r.querySelector('.settings-rpc-state')?.textContent.trim() ?? '',
  note: r.querySelector('.settings-rpc-address small')?.textContent.trim() ?? '' }))`);
const saveDisabled = (t) => t.page.js(`[...document.querySelectorAll('.settings-page button.btn-primary')].find((b) => b.textContent.includes('Save changes'))?.disabled ?? null`);
const savedUrls = (t) => t.page.js('window.api.settings.get().then((s) => s.rpcUrls)', 15000);

async function openSettings(t) {
  await t.click('Settings', { sel: '.nav-item' });
  await t.until(`!!document.querySelector(${JSON.stringify(row(1))})`, 'Settings with the RPC list', 20000);
}

async function save(t, what) {
  await t.click('Save changes', { within: '.settings-page' });
  await t.until(`document.querySelector('.settings-page')?.textContent.includes('Settings saved')`, `"Settings saved" (${what})`, 20000);
}

// System page "Live" switch: off must stop the main process's 1 s readings (stopLiveStats, not just a hidden
// value), on must start them again. Readings are counted from the page's own subscription.
const liveCount = (t) => t.page.js('window.__j18live?.n ?? -1');
async function systemLiveSwitch(t) {
  const live = `document.querySelector('main button[role="switch"]')?.getAttribute('aria-checked')`;
  await t.page.js(`(() => { if (window.__j18live) return; const c = { n: 0 }; window.__j18live = c;
    c.off = window.api.system.onLiveStats(() => { c.n += 1; }); })()`);
  if ((await t.page.js(live)) !== 'true') throw new Error(`System Live must start on, aria-checked ${await t.page.js(live)}`);
  const start = await liveCount(t);
  await t.until(`window.__j18live.n >= ${start + 2}`, 'live readings arriving with Live on', 10000);
  await t.click('Live', { within: 'main', sel: 'button[role="switch"]' });
  await t.until(`${live} === 'false'`, 'Live switch off', 5000);
  await new Promise((r) => setTimeout(r, 1500)); // a reading already in flight may still land
  const offAt = await liveCount(t);
  await new Promise((r) => setTimeout(r, 4000));
  const offEnd = await liveCount(t);
  if (offEnd !== offAt) throw new Error(`Live off: the main process kept reading, ${offEnd - offAt} readings in 4 s`);
  await t.check('system live off', { keep: true });
  await t.click('Live', { within: 'main', sel: 'button[role="switch"]' });
  await t.until(`${live} === 'true' && window.__j18live.n >= ${offEnd + 2}`, 'live readings again after Live on', 10000);
  await t.check('system live on again');
  await t.page.js('window.__j18live.off?.(); delete window.__j18live; true');
}

export async function run(t, ctx) {
  await firstStart(t, ctx);
  await openSettings(t);
  const original = await savedUrls(t);
  const shown = (await rows(t)).map((r) => r.url);
  if (JSON.stringify(shown) !== JSON.stringify(original)) throw new Error(`RPC list shows ${JSON.stringify(shown)}, saved is ${JSON.stringify(original)}`);
  await t.check('settings rpc list', { keep: true });

  // Plain http to a public host: refused before Save, with the reason.
  await t.type(row(1), 'http://rpc.example.com');
  const invalid = await t.page.js(`document.querySelector(${JSON.stringify(row(1))}).getAttribute('aria-invalid')`);
  if (invalid !== 'true' || (await saveDisabled(t)) !== true) throw new Error(`a plain-http public RPC must be refused before Save: aria-invalid ${invalid}, Save disabled ${await saveDisabled(t)}`);
  if (!(await t.page.js(`document.querySelector('.settings-rpc-foot')?.innerText ?? ''`)).includes('https')) throw new Error('the refused RPC address must say why (https)');
  await t.check('settings rpc plain http refused');
  await t.click('Discard', { within: '.settings-page', exact: true });

  // First one down, second mainnet, then the devnet one: saved, checked, failed over.
  await t.click('Add endpoint', { within: '.settings-rpc' });
  await t.click('Add endpoint', { within: '.settings-rpc' });
  const list = [DEAD, MAINNET, ...original];
  for (const [i, url] of list.entries()) await t.type(row(i + 1), url);
  await save(t, 'dead + mainnet first');
  const stored = await savedUrls(t);
  if (JSON.stringify(stored) !== JSON.stringify(list)) throw new Error(`saved RPC list ${JSON.stringify(stored)}, want ${JSON.stringify(list)}`);
  await t.click('Check now', { within: '.settings-rpc' });
  await t.until(`(() => { const s = [...document.querySelectorAll('.settings-rpc-list tbody tr .settings-rpc-state')].map((e) => e.textContent.trim());
    return s[0] === 'Down' && s[1] === 'Down' && s.slice(2).some((x) => x === 'Reachable'); })()`, 'dead Down, mainnet Down, devnet Reachable', 90000);
  const checked = await rows(t);
  if (!/not devnet/i.test(checked[1].note)) throw new Error(`mainnet must be shown as not devnet, note: "${checked[1].note}"`);
  await t.check('settings rpc failover checked', { keep: true });

  const before = Date.now();
  const wallet = await t.page.js('window.api.wallet.refreshBalance()', 90000);
  if (!(wallet?.balanceReadAt >= before)) throw new Error(`with the first RPC down and the second on mainnet, the balance read did not land (balanceReadAt ${wallet?.balanceReadAt}, asked at ${before})`);
  const usage = await t.page.js('window.api.settings.rpcUsage()', 15000);
  const main = usage.servers.find((s) => s.host.includes('mainnet'));
  const asked = Object.keys(main?.methods ?? {}).filter((m) => !['getGenesisHash', 'getSlot'].includes(m));
  if (asked.length) throw new Error(`mainnet must never be used for reads, it was asked: ${asked.join(', ')}`);

  // Back to the original list.
  await t.click('Remove endpoint 1', { within: '.settings-rpc' });
  await t.click('Remove endpoint 1', { within: '.settings-rpc' });
  await save(t, 'original list');
  if (JSON.stringify(await savedUrls(t)) !== JSON.stringify(original)) throw new Error(`RPC list after removing the two: ${JSON.stringify(await savedUrls(t))}, want ${JSON.stringify(original)}`);
  await t.check('settings rpc restored');

  // Pages only reached from the sidebar's lower part, plus Activity and CLI.
  for (const label of ['Activity', 'On-Chain Specs', 'System', 'Help', 'CLI']) {
    await t.click(label, { sel: '.nav-item' });
    await t.until(`document.querySelector('.nav-item.active')?.textContent.includes(${JSON.stringify(label)})
      && [...document.querySelectorAll('main h1, main h2')].some((h) => h.getClientRects().length)`, `${label} page open with its heading`, 20000);
    await t.check(`page ${label}`, { keep: label === 'Help' });
    if (label === 'System') await systemLiveSwitch(t);
  }

  // CLI page (still open): Start server, run a read through it (the answer comes back on the stream), Stop server.
  await t.click('Start server', { within: 'main', sel: 'button' });
  await t.until(`[...document.querySelectorAll('main button')].some((b) => b.textContent.includes('Stop server') && b.getClientRects().length)
    && document.querySelector('main')?.textContent.includes('Active in app')`, 'CLI server on (Stop server shown, Active in app)', 20000);
  await t.check('cli server started');
  // Off Windows, "Copy terminal command" (cli.openPowerShell) hands back the client command for the person's own
  // terminal: a success toast shows it, and it names the bundled client script. Windows opens PowerShell (CLI lane).
  if (process.platform !== 'win32') {
    await t.click('Copy terminal command', { within: 'main', sel: 'button' });
    await t.until(`[...document.querySelectorAll('.toast-title')].some((e) => e.textContent.includes('Copied. Paste it into your terminal.')
      && /^node '.*sentinel-node-manager\\.js'$/.test(e.nextElementSibling?.textContent.trim() ?? ''))`,
    'terminal command copied (toast shows node <client script>)', 15000);
    await t.check('cli terminal command copied');
  }
  const linesBefore = await t.page.js(`document.querySelectorAll('.cli-terminal-line[data-kind="ok"]').length`);
  await t.type('.cli-console-prompt input', 'settings.get');
  await t.click('Run', { within: '.cli-console-prompt', sel: 'button' });
  await t.until(`document.querySelectorAll('.cli-terminal-line[data-kind="ok"]').length > ${linesBefore}
    && [...document.querySelectorAll('.cli-terminal-line[data-kind="ok"]')].pop().textContent.includes('rpcUrls')`,
  'settings.get answer streamed back through the CLI server', 30000);
  await t.check('cli command run via server');
  await t.click('Stop server', { within: 'main', sel: 'button' });
  await t.until(`[...document.querySelectorAll('main button')].some((b) => b.textContent.includes('Start server') && b.getClientRects().length)
    && document.querySelector('main')?.textContent.includes('Server off')`, 'CLI server off (Start server shown, Server off)', 20000);
  await t.check('cli server stopped');
}

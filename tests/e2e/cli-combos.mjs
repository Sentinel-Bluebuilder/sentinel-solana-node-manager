#!/usr/bin/env node
// deploy.start in its different forms, then changing commands sent twice at once. Spends test tokens.
//   node tests/e2e/cli-combos.mjs --logins <file.json>
// The file: { "host", "port", "user", "password", "keyFile", "passphrase" } (keyFile is protected by passphrase),
// optional "publicHost" (the address users dial when SSH goes to another one, e.g. 127.0.0.1 on a CI runner) and
// "skipPortCheck": true (a host that takes no inbound traffic).
import fs from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { connectCli, sleep } from '../../scripts/e2e/nm032/nm032-cli.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const L = JSON.parse(await fs.readFile(process.argv[process.argv.indexOf('--logins') + 1], 'utf8'));
const PUB = L.publicHost ?? L.host;
const SKIP = L.skipPortCheck ? ' --skip-port-check' : '';
const BITS = { wireguard: 1, v2ray: 2, openvpn: 4, amneziawg: 8, xray: 16, hysteria2: 32 };
const results = [];
const hide = (t) => [L.password, L.passphrase].reduce((s, x) => s.split(x).join('***'), String(t)).replace(/-----BEGIN[\s\S]*?-----END[^"]*/g, '<key>');
const assert = (c, m) => {
  if (!c) throw new Error(typeof m === 'string' ? m : JSON.stringify(m));
};
async function check(name, fn) {
  const t0 = Date.now();
  let status = 'PASS';
  let detail;
  try {
    detail = await fn();
  } catch (err) {
    status = 'FAIL';
    detail = err.message;
  }
  results.push({ name, status, detail: hide(detail), at: new Date().toISOString() });
  console.log(`  ${status}  ${name}  - ${hide(detail).slice(0, 420)}  (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
}
const cli = await connectCli();
const call = (line, ms = 240_000) => cli.call(line, ms);

async function deploy(line) {
  // After an interrupted run the node is already there: check that one instead of paying for another.
  const moniker = line.match(/--moniker (\S+)/)[1];
  const there = (await call('nodes.list')).find((n) => n.moniker === moniker && !n.removalStage);
  if (there) {
    // The app was restarted and the login was not saved, so it has to be given again.
    await call(`nodes.reconnect --ssh-host ${L.host} --ssh-port ${L.port} --ssh-user ${L.user} --ssh-password ${L.password}`);
    return there.id;
  }
  const { jobId } = await call(line);
  for (let i = 0; i < 180; i += 1) {
    const st = await call(`deploy.status ${jobId}`);
    if (st?.phase === 'done') return st.nodeId ?? (await call('nodes.list')).find((n) => line.includes(`--moniker ${n.moniker} `))?.id;
    if (st?.phase === 'error' || st?.phase === 'cancelled') throw new Error(`deploy ${st.phase}: ${st.log}`);
    await sleep(5_000);
  }
  throw new Error('deploy did not finish in 15 minutes');
}
/** What the user asked for, read back from Solana, not from the app's own record. */
async function onChain(id, want) {
  const c = await call(`nodes.chain ${id}`);
  const bits = want.protocols.reduce((a, p) => a | BITS[p], 0);
  assert(c.prices.perGb === want.gb * 1e6 && c.prices.perHour === want.hr * 1e6 && c.prices.leasePerHour === want.lease * 1e6, c.prices);
  assert(c.protocols === bits, `protocols ${c.protocols}, expected ${bits}`);
  assert(c.country === want.country, `country ${c.country}`);
  assert(c.uri.includes(`//${want.host}:${want.port}`), c.uri);
  return `prices ${c.prices.perGb}/${c.prices.perHour}/${c.prices.leasePerHour}, protocols ${c.protocols}, ${c.country}, ${c.uri}`;
}
async function paid(id, service) {
  await sleep(7_000);
  const r = await call(`nodes.test ${id} --service ${service}`, 420_000);
  assert(r.ok && r.downloadedBytes > 0 && r.revenueAfter > r.revenueBefore, r);
  return `${service}: ${r.downloadedBytes} B, revenue ${r.revenueBefore} -> ${r.revenueAfter}`;
}

// ─── deploy.start ───

let a;
let b;
await check('remote, password login, one protocol, --lease --country --host', async () => {
  a = await deploy(`deploy.start --target remote --moniker combo-a --gb 0.002 --hr 0.001 --lease 0.003 --service v2ray --port 25000 --country DE --host ${PUB} --ssh-host ${L.host} --ssh-port ${L.port} --ssh-user ${L.user} --ssh-password ${L.password}${SKIP}`);
  return `${await onChain(a, { gb: 0.002, hr: 0.001, lease: 0.003, protocols: ['v2ray'], country: 'DE', host: PUB, port: 25000 })} | ${await paid(a, 'v2ray')}`;
});
await sleep(7_000);
await check('remote, login as JSON with a passphrase key, two protocols, --hns --remoteUrl, no --lease', async () => {
  const ssh = JSON.stringify({ host: L.host, port: L.port, username: L.user, privateKey: await fs.readFile(L.keyFile, 'utf8'), passphrase: L.passphrase });
  b = await deploy(`deploy.start --target remote --moniker combo-b --gb 0.004 --hr 0.002 --protocols openvpn,xray --port 25100 --hns --remoteUrl ${PUB} --country FR --ssh '${ssh}'${SKIP}`);
  const n = await call(`nodes.get ${b}`);
  assert(n.handshakeDns === true, 'Handshake is not on');
  return `${await onChain(b, { gb: 0.004, hr: 0.002, lease: 0.002, protocols: ['openvpn', 'xray'], country: 'FR', host: PUB, port: 25100 })} | ${await paid(b, 'openvpn')} | ${await paid(b, 'xray')}`;
});
await check('a second node on ports in use is refused and costs nothing', async () => {
  const before = (await call('nodes.list')).length;
  let reason;
  try {
    await deploy(`deploy.start --target remote --moniker combo-c --gb 0.002 --hr 0.001 --service wireguard --port 25002 --ssh-host ${L.host} --ssh-port ${L.port} --ssh-user ${L.user} --ssh-password ${L.password}${SKIP}`);
  } catch (err) {
    reason = err.message;
  }
  assert(reason, 'it was deployed');
  assert((await call('nodes.list')).length === before, 'a node was added to the list');
  return reason;
});

// ─── the same command twice at once ───

const twice = async (line) => {
  await sleep(7_000);
  const r = await Promise.all([1, 2].map(() => cli.run(line, 600_000)));
  return r.map((x) => {
    let j;
    try {
      j = JSON.parse(x.text || 'null');
    } catch (err) {
      if (!(err instanceof SyntaxError)) throw err;
    }
    return { ok: x.ok && j?.ok !== false, error: x.error || j?.error, body: j };
  });
};
const short = (r) => r.map((x) => (x.ok ? 'done' : `refused: ${x.error}`)).join(' / ');
const oneWorked = (r) => assert(r.some((x) => x.ok), short(r));
await check('nodes.stop twice', async () => {
  const r = await twice(`nodes.stop ${a}`);
  oneWorked(r);
  const s = await call(`nodes.status ${a}`);
  assert(s.answers === false, s);
  return short(r);
});
await check('nodes.start twice', async () => {
  const r = await twice(`nodes.start ${a}`);
  oneWorked(r);
  return `${short(r)} | ${await paid(a, 'v2ray')}`;
});
await check('nodes.restart twice', async () => {
  const r = await twice(`nodes.restart ${a}`);
  oneWorked(r);
  return `${short(r)} | ${await paid(a, 'v2ray')}`;
});
await check('nodes.updatePricing twice', async () => {
  const r = await twice(`nodes.updatePricing --nodeId ${a} --gb 0.005 --hr 0.002 --lease 0.004`);
  oneWorked(r);
  return `${short(r)} | ${await onChain(a, { gb: 0.005, hr: 0.002, lease: 0.004, protocols: ['v2ray'], country: 'DE', host: PUB, port: 25000 })}`;
});
await check('nodes.setProtocol twice', async () => {
  const r = await twice(`nodes.setProtocol ${a} --service wireguard`);
  oneWorked(r);
  return `${short(r)} | ${await paid(a, 'wireguard')}`;
});
await check('nodes.withdraw twice: the revenue is paid out once', async () => {
  const rev = (await call(`nodes.chain ${a}`)).revenue / 1e6;
  assert(rev > 0, 'no revenue to withdraw');
  const w0 = (await call('wallet.refreshBalance')).balanceDVPN;
  const r = await twice(`nodes.withdraw --nodeId ${a}`);
  oneWorked(r);
  await sleep(8_000);
  const w1 = (await call('wallet.refreshBalance')).balanceDVPN;
  const left = (await call(`nodes.chain ${a}`)).revenue;
  assert(left === 0, `revenue left ${left}`);
  assert(w1 - w0 >= rev * 0.99, `wallet ${w0} -> ${w1}, revenue was ${rev}`);
  return `${short(r)} | revenue ${rev}, wallet +${(w1 - w0).toFixed(6)}`;
});
for (const [name, id] of [['combo-a', () => a], ['combo-b', () => b]]) {
  await check(`nodes.remove ${name} twice: one removal`, async () => {
    const r = await twice(`nodes.remove ${id()}`);
    oneWorked(r);
    for (let i = 0; i < 60; i += 1) {
      const n = await call(`nodes.get ${id()}`);
      if (n?.removalStage === 'unbonding') return `${short(r)} | bond unlocks ${n.unbondsAt}`;
      await sleep(5_000);
    }
    throw new Error(`stuck: ${JSON.stringify((await call(`nodes.get ${id()}`))?.removalError)}`);
  });
}
cli.close();
await fs.writeFile(path.join(HERE, 'cli-combos-result.json'), JSON.stringify(results, null, 2));
const bad = results.filter((r) => r.status === 'FAIL').length;
console.log(bad ? `\n${bad} FAILED` : '\nall passed');
process.exit(bad ? 1 : 0);

#!/usr/bin/env node
// ─── Live check: one paid session, start to finish, on a GitHub runner (live-checks.yml, job paid-session) ───
//
//   node tests/e2e/ci-paid-session.mjs --keyfile K --ssh-user U --ssh-key PATH --public-ip IP [--port 47000]
//
// The app runs on this machine with its CLI server on. Through it:
//   1. import the funded devnet key (64-number JSON)              4. remove the node; wait out unbonding; withdraw the bond
//   2. deploy ONE WireGuard node to this machine over SSH,        5. wait out the test channel's grace; sweep it back
//      published at the runner's public IP, prebuilt image       6. check ON CHAIN: node, unbonding and channel accounts
//   3. a paid test session (client container on the same host)      closed, node key empty, wallet got the money back
//
// Sequential, 7 s between transactions. Whatever happens after the deploy, the removal and the sweeps still run: the
// node key exists only in this run's profile, so money left on it when the runner ends is lost.
//
// Env: DEVNET_RPC_URL (optional; the app's first RPC and the verifier), SNM_ASSERT_DELTAS=1 (fail when the wallet lost
// more than fees: only for a wallet no one else spends from), SNM_CI_DEADLINE_MIN (default 220).
import fs from 'node:fs';
import { AppCli, PROGRAM_ID, accountInfo, balances, sleep, waitEndpoint } from './ci-lib.mjs';

const argv = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : dflt;
};
const KEYFILE = opt('keyfile');
const SSH_USER = opt('ssh-user');
const SSH_KEY = opt('ssh-key');
const PUBLIC_IP = opt('public-ip');
const PORT = Number(opt('port', '47000'));
if (!KEYFILE || !SSH_USER || !SSH_KEY || !PUBLIC_IP) {
  console.error('usage: ci-paid-session.mjs --keyfile K --ssh-user U --ssh-key PATH --public-ip IP [--port 47000]');
  process.exit(2);
}
const TX_GAP_MS = 7_000;
const DEADLINE = Date.now() + Number(process.env.SNM_CI_DEADLINE_MIN ?? 220) * 60_000;
/** SOL the run may spend on fees and rent it does not get back (~20 transactions plus priority fees): 0.01 SOL. */
const MAX_SOL_LOSS = 10_000_000;
/** tDVPN the run may lose: the program's fee on what the session paid, far below 0.01 tDVPN. */
const MAX_DVPN_LOSS = 10_000n;

let failed = false;
const results = [];
function record(ok, name, detail = '') {
  results.push({ ok, name, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failed = true;
}
async function step(name, fn) {
  try {
    const detail = await fn();
    record(true, name, detail ?? '');
    return true;
  } catch (err) {
    record(false, name, err.message);
    return false;
  }
}
const assert = (cond, msg) => {
  if (!cond) throw new Error(msg);
};
const left = () => Math.round((DEADLINE - Date.now()) / 60_000);

const cli = new AppCli(await waitEndpoint());
await cli.connect();
const call = (line, ms) => cli.call(line, ms);

// ─── 1. wallet ───
let wallet;
const ok1 = await step('wallet.importKey (funded devnet key)', async () => {
  if (process.env.DEVNET_RPC_URL) {
    await call(`settings.set --json '${JSON.stringify({ rpcUrls: [process.env.DEVNET_RPC_URL, 'https://api.devnet.solana.com'] })}'`);
  }
  wallet = await call(`wallet.importKey --file "${KEYFILE}"`);
  assert(wallet?.address, 'no wallet address back');
  return wallet.address;
});
if (!ok1) finish();
const start = await balances(wallet.address);
console.log(`        · wallet holds ${start.lamports} lamports, ${start.dvpn} base tDVPN`);

// ─── 2. deploy ───
let nodeId;
let node;
const moniker = `ci-${new Date().toISOString().slice(5, 16).replace(/[^0-9]/g, '')}`;
await step(`deploy.start to this runner over SSH (${moniker}, wireguard, ports ${PORT}–${PORT + 4}, prebuilt image)`, async () => {
  const started = await call(
    `deploy.start --target remote --moniker ${moniker} --gb 0.002 --hr 0.001 --lease 0.001 --service wireguard --port ${PORT} ` +
      `--host ${PUBLIC_IP} --skip-port-check --ssh-host 127.0.0.1 --ssh-user ${SSH_USER} --ssh-port 22 --ssh-key-file "${SSH_KEY}"`,
    120_000,
  );
  nodeId = started.nodeId;
  let last = '';
  for (const until = Date.now() + 45 * 60_000; Date.now() < until; await sleep(5_000)) {
    const st = await call(`deploy.status ${started.jobId}`);
    if (!st) continue;
    const line = `${st.phase} ${st.percent}% ${st.message}`;
    if (line !== last) console.log(`        · ${line}`);
    last = line;
    if (st.phase === 'done') return `node ${nodeId}`;
    if (st.phase === 'error' || st.phase === 'cancelled') throw new Error(`deploy ${st.phase}: ${(st.log ?? '').slice(-600)}`);
  }
  throw new Error('deploy did not finish in 45 min');
});
if (nodeId) node = await call(`nodes.get ${nodeId}`).catch(() => null);

if (node?.nodePda) {
  await step('node account is on chain, owned by the program', async () => {
    const a = await accountInfo(node.nodePda);
    assert(a && a.owner === PROGRAM_ID, `node account ${node.nodePda} missing or not the program's`);
    return node.nodePda;
  });

  // ─── 3. paid session ───
  await sleep(TX_GAP_MS);
  await step('nodes.test: paid session through the node (client on the same host)', async () => {
    const r = await call(`nodes.test ${nodeId}`, 900_000);
    for (const s of r.steps ?? []) console.log(`        · ${String(s).slice(0, 160)}`);
    if (!r.ok && r.clientLog) console.log(r.clientLog.split('\n').slice(-40).map((l) => `        | ${l.slice(0, 300)}`).join('\n'));
    assert(r.ok, r.error ?? r.unsupported ?? 'test failed');
    assert(Number(r.downloadedBytes) > 0, 'no bytes through the tunnel');
    assert(Number(r.revenueAfter) > Number(r.revenueBefore), `revenue did not grow (${r.revenueBefore} → ${r.revenueAfter})`);
    return `${r.downloadedBytes} B · revenue ${r.revenueBefore} → ${r.revenueAfter} · channel ${r.channel ?? '?'}`;
  });
}

// ─── 4. removal: always, once a node exists ───
if (nodeId) {
  await sleep(TX_GAP_MS);
  await removeNode();
}

// ─── 5. test channels: the escrow comes back after the 2 h grace ───
if (node?.nodePda) await sweepChannels();

// ─── 6. on chain ───
if (node?.operatorAddress) {
  await step('on chain: node + unbonding closed, node key empty', async () => {
    const k = await balances(node.operatorAddress);
    assert(k.lamports <= 5_000, `node key still holds ${k.lamports} lamports`);
    assert(k.tokenAccounts === 0, `node key still has ${k.tokenAccounts} token account(s)`);
    if (node.nodePda) assert((await accountInfo(node.nodePda)) === null, 'node account still open');
    if (node.unbondingPda) assert((await accountInfo(node.unbondingPda)) === null, 'unbonding account still open');
    return `key ${k.lamports} lamports`;
  });
}
await step('wallet got its money back (fees only)', async () => {
  const end = await balances(wallet.address);
  const sol = start.lamports - end.lamports;
  const dvpn = start.dvpn - end.dvpn;
  const detail = `spent ${sol} lamports, ${dvpn} base tDVPN`;
  if (process.env.SNM_ASSERT_DELTAS === '1') {
    assert(sol <= MAX_SOL_LOSS, `${detail}: more than ${MAX_SOL_LOSS} lamports`);
    assert(dvpn <= MAX_DVPN_LOSS, `${detail}: more than ${MAX_DVPN_LOSS} base tDVPN`);
  }
  return detail;
});
finish();

// ─── helpers ───

async function removeNode() {
  // A final redeem that keeps failing holds the removal up to 15 min before the app goes on by itself
  // (node-manager REDEEM_RETRY_MS), so this waits longer than that before calling it stuck.
  await step('nodes.remove → unbonding', async () => {
    await call(`nodes.remove ${nodeId}`, 120_000);
    const until = Math.min(Date.now() + 30 * 60_000, DEADLINE - 70 * 60_000);
    while (Date.now() < until) {
      await sleep(15_000);
      const n = await call(`nodes.get ${nodeId}`).catch(() => null);
      if (!n) return 'removed already';
      node = { ...node, ...n };
      if (n.removalStage === 'unbonding' || n.removalStage === 'withdraw-bond' || n.removalStage === 'sweep') return `${n.removalStage} until ${n.unbondsAt ?? '?'}`;
    }
    throw new Error(`stuck at ${node.removalStage}${node.removalError ? `: ${node.removalError.message}` : ''}`);
  });
  // Followed to the end whatever the step above said: leaving early leaves the bond and the gas on a node key
  // that exists only in this run's profile, lost when the runner goes.
  await step('bond withdrawn after unbonding, node key swept, node forgotten', async () => {
    let n = await call(`nodes.get ${nodeId}`).catch(() => null);
    let asked = 0;
    while (n && Date.now() < DEADLINE - 10 * 60_000) {
      const due = Date.parse(n.unbondsAt ?? '') || 0;
      if (due > Date.now()) {
        const waitMs = Math.min(due - Date.now() + 60_000, DEADLINE - 10 * 60_000 - Date.now());
        console.log(`        · waiting ${Math.round(waitMs / 60_000)} min for unbonding (${n.removalStage})`);
        await sleep(Math.max(waitMs, 15_000));
      } else {
        // The app finishes a removal itself once the bond unlocks; ask too, in case its timer is slower.
        if (n.removalStage === 'unbonding' && due && Date.now() - asked > 5 * 60_000) {
          asked = Date.now();
          await call(`nodes.withdrawBond ${nodeId}`, 600_000).catch((err) => console.log(`        · withdrawBond: ${err.message}`));
        }
        await sleep(30_000);
      }
      n = await call(`nodes.get ${nodeId}`).catch(() => null);
    }
    assert(!n, `still listed at stage ${n?.removalStage}${n?.removalError ? `: ${n.removalError.message}` : ''} (${left()} min left)`);
    return 'removed';
  });
}

async function sweepChannels() {
  await step('test channel escrow back in the wallet', async () => {
    // node-test starts the close right after the session; the refund can be taken once the grace has passed.
    for (;;) {
      await sleep(TX_GAP_MS);
      const r = await call('nodes.sweepTestChannels', 600_000);
      const st = await call('nodes.testEscrow');
      console.log(`        · sweep: ${JSON.stringify(r).slice(0, 200)} · escrow: ${JSON.stringify(st).slice(0, 160)}`);
      if (!st.channels && !st.refundPending) return 'no test channel holds money';
      assert(Date.now() + 10 * 60_000 < DEADLINE, `channel grace not over before the deadline: ${JSON.stringify(st).slice(0, 200)}`);
      await sleep(10 * 60_000);
    }
  });
}

function finish() {
  cli.close();
  const pass = results.filter((r) => r.ok).length;
  console.log(`\n${pass} passed, ${results.length - pass} failed`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    const lines = ['| | check | detail |', '|---|---|---|', ...results.map((r) => `| ${r.ok ? '✅' : '❌'} | ${r.name} | ${r.detail.replace(/\|/g, '\\|').slice(0, 300)} |`)];
    try {
      fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join('\n')}\n`);
    } catch (err) {
      console.error('job summary not written:', err.message);
    }
  }
  process.exit(failed ? 1 : 0);
}

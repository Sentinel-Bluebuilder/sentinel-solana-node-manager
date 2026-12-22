#!/usr/bin/env node
/**
 * Every CLI command cli-e2e.mjs does not reach: earnings, watched nodes, wallet recovery, saved
 * logins, chain host, several protocols per node, Docker controls, forgetting a lost server and
 * the standalone client (bin/sentinel-node-manager.js).
 *
 * Runs against the RUNNING app, like cli-e2e.mjs, one phase per call, because two steps need the
 * app restarted in between (see --help). Every call is appended to cli-rest-state.json with the
 * reply, recovery phrases removed, so `--phase coverage` can fail on a command nobody ran: the
 * command list is read from the app's own `help`, never from a list kept here.
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { connectCli, sleep } from '../../scripts/e2e/nm032/nm032-cli.mjs';

// ─── options ───

const USAGE = `Usage: node tests/e2e/cli-rest.mjs --phase <name> [options]

Phases, in order (after cli-e2e.mjs --keep):
  read        earnings, watched nodes, wallet scan, saved logins, updater, error handling
  network     reads no other script makes, network checks, this computer's firewall (kept local node)
  more        app password, poll pace, receipts, GitHub check, HNS on/off, test escrow
  protocols   several protocols on the kept local node, paid session on each
  sessions    nodes.session and nodes.closeSession on a paying client that lost its connection
  remote      ssh.test, host key, chain host, remote deploy with several protocols + HNS
              --- restart the app ---
  reconnect   nodes.reconnect --remember, saved logins
  sessionend  Windows only (TEST-LIST A14): stop-nodes-on-quit on, log-off message with server nodes running: the
              app holds it, stops them, exits ($RUNNER_TEMP/app.winpid)   --- start the app ---
  sessionback setting kept, nodes stopped; reconnect, start them again, setting off
              --- stop the app, run --phase lose (edits store.json), start the app ---
  lose        offline: drop the remote node from the app's list
  adopt       nodes.discover, nodes.discovered, nodes.recoveryServers, nodes.adopt
  docker      docker.start / quit / forceQuit (refused with no Docker Desktop), stopAllSentinel, start again
  client      the standalone client: one command, errors, watcher, piped input, agent
  remove      nodes.remove on every node of this app
  bond        waits for the next bond to unlock, nodes.withdrawBond (start it before the 1 h is over)
              --- make the second node's server refuse the login before its bond unlocks ---
  forget      the server is gone: the funds come back, nodes.forgetServer closes the rest
  coverage    every command in \`help\` was run and passed at least once

Options:
  --ssh-host <ip> --ssh-user <name> --ssh-key <file>   second node's server
  --ssh-port <n>                                       its SSH port (default 22)
  --public-host <ip>                                   address clients dial (default: --ssh-host; must be public)
  --port <n>                                           second node's first port (default 23000)
  --watch <address>                                    a node this app does not manage
  --skip-port-check                                    deploy although users cannot reach the server (a CI runner)
  --not-here a.b,c.d                                   coverage: commands proven by another script on a real server
  --refusal-ok a.b,c.d                                 coverage: commands this host must refuse (no router, no inbound)
  --time-gated a.b,c.d                                 coverage: commands that work only after a bond unlocks (not waited for)
  --kept local|remote                                  where cli-e2e --keep left the node (default local). remote: this
                                                       computer has no Linux Docker (a Windows runner, Windows containers);
                                                       the kept node is on the --ssh-host server, docker runs there over SSH
`;
const argv = process.argv.slice(2);
const opt = (n, d) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d;
};
if (argv.includes('--help') || argv.includes('-h')) {
  process.stdout.write(USAGE);
  process.exit(0);
}
const KNOWN = ['phase', 'ssh-host', 'ssh-user', 'ssh-key', 'ssh-port', 'public-host', 'port', 'watch', 'skip-port-check', 'not-here', 'refusal-ok', 'time-gated', 'kept'];
const unknown = argv.filter((a) => a.startsWith('--') && !KNOWN.includes(a.slice(2)));
if (!opt('phase') || unknown.length) {
  process.stderr.write(`${unknown.length ? `Unknown option ${unknown.join(', ')}\n` : ''}${USAGE}`);
  process.exit(2);
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const STATE_FILE = path.join(HERE, 'cli-rest-state.json');
const PHASE = opt('phase');
const SSH = { host: opt('ssh-host'), user: opt('ssh-user'), key: opt('ssh-key'), port: Number(opt('ssh-port', '22')) };
const PUBLIC_HOST = opt('public-host', SSH.host);
const NO_INBOUND = argv.includes('--skip-port-check');
const PORT2 = Number(opt('port', '23000'));
const KEPT = opt('kept', 'local');
if (!['local', 'remote'].includes(KEPT)) {
  process.stderr.write(`--kept must be local or remote\n${USAGE}`);
  process.exit(2);
}
/** No Linux Docker on this computer: every node is on the server, and the local Docker commands must refuse clearly. */
const NO_LOCAL_DOCKER = KEPT === 'remote';
/** The words the app uses when this computer cannot run a node container (no engine, Windows containers, no Desktop). */
const NO_LINUX_DOCKER = /Linux container|not installed|not running|not reachable|Docker/i;
const TX_GAP_MS = 7_000;
const BITS = { wireguard: 1, v2ray: 2, openvpn: 4, amneziawg: 8, xray: 16, hysteria2: 32 };
const sshFlags = () => `--ssh-host ${SSH.host} --ssh-port ${SSH.port} --ssh-user ${SSH.user} --ssh-key-file "${SSH.key}"`;

// ─── state, checks ───

const state = JSON.parse(await fs.readFile(STATE_FILE, 'utf8').catch((err) => {
  if (err.code !== 'ENOENT') throw err;
  return '{"checks":[],"calls":{}}';
}));
const saveState = () => fs.writeFile(STATE_FILE, JSON.stringify(state, null, 2));

const redact = (t) => String(t)
  .replace(/("mnemonic"\s*:\s*)"[^"]*"/gi, '$1"<24 words>"')
  .replace(/\?[^\s'"\\]*key=[^\s'"\\]*/gi, '?***');

let failed = 0;
async function check(name, fn) {
  const t0 = Date.now();
  let status = 'PASS';
  let detail;
  try {
    detail = (await fn()) ?? '';
  } catch (err) {
    // A host that takes no inbound traffic (--skip-port-check, a CI runner) cannot prove what needs it: SKIP when the
    // app itself says the node answers on its host and the block is upstream. Anything else is a FAIL.
    const env = NO_INBOUND && /block is upstream of the host/.test(err.message);
    status = env ? 'SKIP' : 'FAIL';
    detail = env ? `environment: ${err.message}` : err.message;
    if (!env) failed += 1;
  }
  state.checks.push({ phase: PHASE, name, status, detail: redact(detail).slice(0, 400), ms: Date.now() - t0, at: new Date().toISOString() });
  console.log(`  ${status}  ${name}  - ${redact(detail).slice(0, 260)}  (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
  await saveState();
  return status === 'PASS';
}
function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

let cli;
async function run(line, timeoutMs) {
  const r = await cli.run(line, timeoutMs);
  const name = line.split(' ')[0];
  const c = (state.calls[name] ??= { ok: 0, refused: 0, samples: [] });
  let inner = r.ok;
  try {
    const j = JSON.parse(r.text);
    if (j && (j.ok === false || j.started === false || j.quit === false)) inner = false;
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err; // plain-text replies are valid
  }
  if (inner) c.ok += 1;
  else c.refused += 1;
  if (c.samples.length < 6) c.samples.push({ line: redact(line), ok: r.ok, reply: redact(r.ok ? r.text : r.error).slice(0, 3000) });
  return r;
}
async function call(line, timeoutMs) {
  const r = await run(line, timeoutMs);
  if (!r.ok) throw new Error(`${line.split(' ')[0]}: ${r.error}`);
  if (r.text === '(ok — no value)') return undefined;
  try {
    return JSON.parse(r.text);
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
    return r.text;
  }
}
/** Refused: either the command threw, or it answered { ok: false }. Returns the reason. */
async function refused(line, timeoutMs) {
  const r = await run(line, timeoutMs);
  if (!r.ok) return r.error;
  let j;
  try {
    j = JSON.parse(r.text);
  } catch (err) {
    throw new Error(`expected a refusal, got: ${r.text.slice(0, 120)} (${err.message})`);
  }
  assert(j && (j.ok === false || j.error), `expected a refusal, got: ${r.text.slice(0, 160)}`);
  return j.error;
}
const nodes = () => call('nodes.list');
/** The node cli-e2e --keep left (by its id once seen: with --kept remote the server also gets this script's own node). */
const keptNode = async () => {
  const list = await nodes();
  const n = state.keptId
    ? list.find((x) => x.id === state.keptId && !x.removalStage)
    : list.find((x) => x.target === KEPT && !x.removalStage && x.id !== state.remoteId);
  if (n && !state.keptId) {
    state.keptId = n.id;
    await saveState();
  }
  return n;
};
/** The server node this script deploys in --phase remote (never the kept one). */
const remoteNode = async () => (await nodes()).find((n) => n.target === 'remote' && !n.removalStage && n.id !== state.keptId);

async function waitDeploy(jobId) {
  for (let i = 0; i < 180; i += 1) {
    const st = await call(`deploy.status ${jobId}`);
    if (st?.phase === 'done') return st;
    if (st?.phase === 'error' || st?.phase === 'cancelled') throw new Error(`deploy ${st.phase}: ${st.log}`);
    await sleep(5_000);
  }
  throw new Error('deploy did not finish in 15 minutes');
}

async function paidSession(nodeId, service, where = 'host') {
  await sleep(TX_GAP_MS);
  const r = await call(`nodes.test ${nodeId} --client ${where} --service ${service}`, 420_000);
  assert(r.ok, r.error ?? r.unsupported ?? r.blockedUpstream ?? 'session failed');
  assert(r.serviceType === service, `asked for ${service}, the session ran over ${r.serviceType}`);
  assert(r.downloadedBytes > 0 && r.revenueAfter > r.revenueBefore, `bytes ${r.downloadedBytes}, revenue ${r.revenueBefore} -> ${r.revenueAfter}`);
  return `${r.downloadedBytes} B, revenue ${r.revenueBefore} -> ${r.revenueAfter}, client on ${r.clientOn}`;
}

// ─── phases ───

const phases = {
  async read() {
    // Replies kept in the state file, so docs/CLI.md can be compared with what the app really sends.
    await check('every read-only command answers', async () => {
      const id = (await keptNode())?.id;
      assert(id, `no ${KEPT} node kept by cli-e2e --keep`);
      const lines = ['system.report', 'program.status', 'docker.overview', 'settings.get', 'settings.chainHealth', 'wallet.get', 'wallet.refreshBalance',
        'wallet.qrSvg --text x', 'events.list --limit 3', 'deploy.status', 'updater.status', 'nodes.sweepTestChannels --dry-run', `nodes.cleanHostLeftovers --dry-run${NO_LOCAL_DOCKER ? ` ${sshFlags()}` : ''}`, 'system.exportDiagnostics',
        ...['status', 'chain', 'leases', 'inspect', 'daemon', 'sessions', 'positions', 'redemptions', 'logs', 'specs'].map((c) => `nodes.${c} ${id}`), `nodes.exportLogs ${id} --format txt`];
      for (const line of lines) await call(line, 180_000);
      // cli-e2e published them many transactions ago; they must still be found.
      assert((await call(`nodes.specs ${id}`))?.memo?.includes('specs:v1'), 'nodes.specs no longer finds the published specs');
      return `${lines.length} commands`;
    });
    for (const range of ['24h', '7d', '30d', '90d', 'all']) {
      await check(`earnings.summary --range ${range}`, async () => {
        const r = await call(`earnings.summary --range ${range}`);
        assert(r.range === range && Array.isArray(r.bars) && r.hours.length === 24, JSON.stringify(r).slice(0, 160));
        const sum = r.bars.reduce((a, b) => a + b.values.reduce((x, y) => x + y, 0), 0);
        assert(Math.abs(sum - r.earned) < 1e-6, `bars add up to ${sum}, earned says ${r.earned}`);
        return `earned ${r.earned}, lifetime ${r.lifetime}, ${r.bars.length} bars by ${r.bucket}`;
      });
    }
    await check('earnings.summary --split country / none, --nodeId', async () => {
      const n = await keptNode();
      const c = await call('earnings.summary --split country');
      const one = await call(`earnings.summary --split none --nodeId ${n.id}`);
      assert(one.keys.join() === 'all', `keys ${one.keys}`);
      return `country keys [${c.keys}], this node ${one.earned}`;
    });
    await check('earnings.nodes', async () => {
      const r = await call('earnings.nodes --range all');
      assert(Array.isArray(r) && r.length > 0 && r.every((x) => x.trend.length === 12), JSON.stringify(r).slice(0, 160));
      return `${r.length} node(s), ${r.map((x) => x.earned)}`;
    });
    await check('earnings.payouts shows the withdrawal made by cli-e2e', async () => {
      const r = await call('earnings.payouts');
      assert(r.some((p) => p.kind === 'withdraw' && p.txHash), JSON.stringify(r).slice(0, 160));
      return `${r.length} payout(s)`;
    });
    await check('earnings.months', async () => {
      const r = await call('earnings.months');
      assert(r.length > 0 && /^\d{4}-\d{2}$/.test(r[0].month), JSON.stringify(r).slice(0, 160));
      return JSON.stringify(r[0]);
    });
    for (const what of ['earnings', 'payouts', 'months']) {
      await check(`earnings.export --what ${what}`, async () => {
        const r = await call(`earnings.export --what ${what}`);
        const text = await fs.readFile(r.path, 'utf8');
        assert(r.ok && text.split('\n').filter(Boolean).length > 1, `file has no rows: ${text.slice(0, 120)}`);
        return `${path.basename(r.path)}: ${text.split('\n')[0]}`;
      });
    }
    await check('earnings commands refuse a bad range / split / export', async () => [
      await refused('earnings.summary --range 5m'),
      await refused('earnings.summary --split colour'),
      await refused('earnings.export --what everything'),
    ].join(' | '));

    // Run after `cli-e2e.mjs`, so this node has served paid sessions.
    await check('usage.*: every list agrees with usage.summary', async () => {
      const sum = await call('usage.summary --range all');
      const total = Object.values(sum.byPayment).reduce((a, b) => a + b.rx + b.tx, 0);
      assert(total > 0, `no traffic recorded: ${JSON.stringify(sum).slice(0, 160)}`);
      const perNode = (await call('usage.nodes --range all')).reduce((a, b) => a + b.rx + b.tx, 0);
      const perMonth = (await call('usage.months')).reduce((a, b) => a + b.rx + b.tx, 0);
      const sessions = await call('usage.sessions --range all --limit 500');
      const perSession = sessions.rows.reduce((a, b) => a + b.rx + b.tx, 0);
      const users = await call('usage.users --range all --limit 500');
      const perUser = users.rows.reduce((a, b) => a + b.rx + b.tx, users.unnamed.rx + users.unnamed.tx);
      for (const [name, v] of Object.entries({ perNode, perMonth, perUser })) assert(v === total, `${name} ${v}, summary ${total}`);
      if (sessions.total <= 500) assert(perSession === total, `sessions ${perSession}, summary ${total}`);
      return `${total} bytes, ${sessions.total} sessions, ${users.total} users`;
    });
    for (const what of ['usage', 'users', 'sessions', 'months']) {
      await check(`usage.export --what ${what}`, async () => {
        const r = await call(`usage.export --what ${what} --range all`);
        const text = await fs.readFile(r.path, 'utf8');
        assert(r.ok && text.split('\n').filter(Boolean).length > 1, `file has no rows: ${text.slice(0, 120)}`);
        return `${path.basename(r.path)}: ${text.split('\n')[0]}`;
      });
    }
    await check('earnings.payments and earnings.subscriptions', async () => {
      const p = await call('earnings.payments --range all');
      assert(p.total > 0 && p.rows.every((x) => x.type === 'p2p' && x.signature), JSON.stringify(p).slice(0, 160));
      const s = await call('earnings.subscriptions');
      assert(Array.isArray(s.providers) && Array.isArray(s.unleased), JSON.stringify(s).slice(0, 160));
      return `${p.total} payment(s), ${s.providers.length} provider(s)`;
    });
    await check('nodes.setHost: a wrong address changes nothing, a right one works', async () => {
      const n = await keptNode();
      const reason = await refused(`nodes.setHost ${n.id} --host "not a host"`);
      const after = await keptNode();
      assert(JSON.stringify(after.remoteUrl) === JSON.stringify(n.remoteUrl), `address changed to ${after.remoteUrl}`);
      // The same address given again must be accepted, and the node must stay online with it.
      const host = n.remoteUrl.replace(/^https?:\/\//, '').replace(/:\d+$/, '');
      const r = await call(`nodes.setHost ${n.id} --host ${host}`, 300_000);
      assert(r?.ok, JSON.stringify(r));
      // On a host without inbound traffic (--skip-port-check) the app rightly says users cannot connect: the daemon
      // answering is the proof it runs.
      const up = (st) => st.health?.state === 'online' || (NO_INBOUND && st.answers === true);
      for (let i = 0; i < 30 && !up(await call(`nodes.status ${n.id}`)); i++) await sleep(5_000);
      assert(up(await call(`nodes.status ${n.id}`)), 'the node did not come back online');
      assert((await keptNode()).remoteUrl === n.remoteUrl, 'the address changed');
      return `${reason} | same address accepted, node online`;
    });

    // Without --watch, any node on the network this wallet does not own (nodes.network reads them all).
    const foreign = opt('watch') ?? (await (async () => {
      const mine = new Set((await nodes()).map((x) => x.operatorAddress).filter(Boolean));
      const all = await call('nodes.network --force', 120_000);
      const pick = (all.nodes ?? []).find((x) => x.listed && !mine.has(x.owner)) ?? (all.nodes ?? []).find((x) => !mine.has(x.owner));
      return pick?.address;
    })());
    await check('nodes.watch a node this app does not manage', async () => {
      const r = await call(`nodes.watch ${foreign} --label "someone else"`);
      assert(r.address === foreign && r.label === 'someone else' && r.chain?.owner, JSON.stringify(r).slice(0, 200));
      return `owner ${r.chain.owner}`;
    });
    await check('nodes.watched lists it with its chain state', async () => {
      const r = await call('nodes.watched');
      assert(r.length === 1 && r[0].address === foreign && r[0].chain, JSON.stringify(r).slice(0, 200));
      return `${r.length} watched`;
    });
    await check('nodes.chain and nodes.leases take that address', async () => {
      const c = await call(`nodes.chain ${foreign}`);
      const l = await call(`nodes.leases ${foreign}`, 180_000);
      assert(c.owner && Array.isArray(l), 'unexpected shape');
      return `status ${c.status}, ${l.length} lease(s)`;
    });
    await check('nodes.watch refuses its own node, a wallet address and a typo', async () => {
      const own = await keptNode();
      const wallet = (await call('wallet.get')).address;
      return [await refused(`nodes.watch ${own.nodePda}`), await refused(`nodes.watch ${wallet}`), await refused('nodes.watch notanaddress')].join(' | ');
    });
    await check('nodes.unwatch, then nothing is watched', async () => {
      assert((await call(`nodes.unwatch ${foreign}`)).removed === true, 'not removed');
      assert((await call(`nodes.unwatch ${foreign}`)).removed === false, 'removed twice');
      assert((await call('nodes.watched')).length === 0, 'still watched');
      return 'removed once, second call says removed:false';
    });
    await check('nodes.discover: the managed node is not reported as missing', async () => {
      const own = await keptNode();
      const r = await call('nodes.discover', 300_000);
      assert(r.scannedTxs > 0 && r.alreadyManaged >= 1, JSON.stringify(r).slice(0, 200));
      assert(!r.found.some((f) => f.operatorAddress === own.operatorAddress), 'the managed node is in found');
      return `scanned ${r.scannedTxs}, managed ${r.alreadyManaged}, found ${r.found.length}, funded only ${r.fundedOnly}`;
    });
    await check('nodes.discover --wallet reads another wallet and saves nothing', async () => {
      const before = JSON.stringify(await call('nodes.discovered'));
      const own = await keptNode();
      const r = await call(`nodes.discover --wallet ${own.operatorAddress}`, 300_000);
      assert(JSON.stringify(await call('nodes.discovered')) === before, 'the saved list changed');
      return `scanned ${r.scannedTxs}, found ${r.found.length}`;
    });
    await check('nodes.recoveryServers / logins.list', async () => {
      const s = await call('nodes.recoveryServers');
      const l = await call('logins.list');
      assert(Array.isArray(s) && Array.isArray(l), 'not lists');
      return `${s.length} server(s), ${l.length} saved login(s)`;
    });
    await check('logins.forget for a host with no login says removed:false', async () => {
      const r = await call('logins.forget --ssh-host 192.0.2.9');
      assert(r.removed === false, JSON.stringify(r));
      return 'removed:false';
    });
    await check('updater.status / check / install say updates are off', async () => {
      const s = await call('updater.status');
      const c = await call('updater.check');
      const i = await refused('updater.install');
      assert(/disabled/i.test(s.error) && /disabled/i.test(c.error), JSON.stringify(s));
      return i;
    });
    await check('nodes.history for every window, positional and --nodeId', async () => {
      const n = await keptNode();
      const out = [];
      for (const w of ['1h', '24h', '7d', '30d']) out.push((await call(`nodes.history ${n.id} --window ${w}`)).length);
      await call(`nodes.history --nodeId ${n.id} --window 1h`);
      return `samples ${out}`;
    });
    await check('nodes.exportLogs --format log / json / given lines; bad format refused', async () => {
      const n = await keptNode();
      const a = await call(`nodes.exportLogs ${n.id} --format log`);
      const b = await call(`nodes.exportLogs ${n.id} --format json --lines '["one","two"]'`);
      const text = await fs.readFile(b.path, 'utf8');
      JSON.parse(text);
      assert(text.includes('two'), 'given lines not written');
      await fs.access(a.path);
      return refused(`nodes.exportLogs ${n.id} --format pdf`);
    });
    await check('nodes.forgetServer / withdrawBond refused on a running node', async () => {
      const n = await keptNode();
      return `${await refused(`nodes.forgetServer ${n.id}`)} | ${await refused(`nodes.withdrawBond ${n.id}`)}`;
    });
    await check('every command refuses an undeclared flag', async () => {
      const names = await commandNames();
      for (const name of names) {
        const r = await cli.run(`${name} --zz-not-a-flag 1`);
        assert(!r.ok && /Unknown flag/.test(r.error), `${name}: ${r.ok ? 'ran' : r.error}`);
        const h = await cli.run(`help ${name}`);
        assert(h.ok && h.text.startsWith(`${name} — `) && h.text.includes('Usage:'), `help ${name}: ${h.text || h.error}`);
      }
      return `${names.length} commands, each with working help`;
    });
  },

  // The reads and this computer's own firewall commands no other script ran (coverage on Actions, 12-21). Needs the
  // kept local node. The relay commands need a second public server: relay-e2e.mjs, not this file.
  async network() {
    await check('docker.diskSpace', async () => {
      if (NO_LOCAL_DOCKER) {
        const why = await refused('docker.diskSpace', 120_000);
        assert(NO_LINUX_DOCKER.test(why), `refused without saying Docker is missing: ${why}`);
        return `no Linux Docker here, refused clearly: ${why}`;
      }
      const r = await call('docker.diskSpace', 120_000);
      assert(r.images && r.containers && r.volumes && r.buildCache, JSON.stringify(r).slice(0, 200));
      return `${r.images.count ?? '?'} image(s), ${r.containers.count ?? '?'} container(s)`;
    });
    // cli-e2e proves the prune refusal with no Linux Docker, but its call log counts only commands that worked: the
    // coverage phase saw docker.prune as "never run" on Windows (lane 15, run 50893179108). Prove the refusal here too.
    if (NO_LOCAL_DOCKER) {
      await check('docker.prune with no Linux Docker here: refused clearly, nothing touched', async () => {
        const why = await refused('docker.prune', 120_000);
        assert(NO_LINUX_DOCKER.test(why) && !/\b(undefined|TypeError|ENOENT|EPIPE)\b/.test(why), `prune refusal not plain: ${why}`);
        return why;
      });
    }
    await check('inspect.state', async () => {
      const r = await call('inspect.state');
      assert(typeof r.on === 'boolean', JSON.stringify(r));
      return `on=${r.on}`;
    });
    await check('settings.rpcUsage counts the calls of this run', async () => {
      const r = await call('settings.rpcUsage');
      assert(Array.isArray(r.servers) && r.servers.some((s) => s.calls > 0), JSON.stringify(r).slice(0, 200));
      return r.servers.map((s) => `${s.host} ${s.calls}`).join(', ');
    });
    await check('settings.nodesOnOldRpc', async () => {
      const r = await call('settings.nodesOnOldRpc');
      assert(Number.isInteger(r.nodes) && r.nodes >= 0, JSON.stringify(r)); // a count (docs: `{ nodes }`)
      return `${r.nodes} node(s)`;
    });
    await check('poll.show', async () => {
      const r = await call('poll.show');
      assert(Array.isArray(r.jobs) && r.jobs.some((j) => j.job === 'wallet'), JSON.stringify(r).slice(0, 200));
      return `${r.jobs.length} jobs, about ${r.callsPerDay} calls a day`;
    });
    await check('network.status', async () => {
      const r = await call('network.status --fresh', 120_000);
      assert(r.verdict?.code, JSON.stringify(r).slice(0, 200));
      return `${r.verdict.code}${r.verdict.sure === false ? ' (likely)' : ''}`;
    });
    const n = await keptNode();
    await check('network.node and network.checkNode on the kept node', async () => {
      assert(n, `no ${KEPT} node kept by cli-e2e --keep`);
      const a = await call(`network.node ${n.id} --fresh`, 120_000);
      const b = await call(`network.checkNode ${n.id}`, 120_000);
      assert(['open', 'closed', 'unknown'].includes(b.state), JSON.stringify(b).slice(0, 200));
      return `${Object.keys(a).length} facts · port ${b.port} ${b.state}`;
    });
    await check('network.checkPort', async () => {
      const r = await call(`network.checkPort --port ${PORT2 + 7}`, 120_000);
      assert(['open', 'closed', 'unknown'].includes(r.state), JSON.stringify(r).slice(0, 200));
      return `${r.port} ${r.state} (from ${r.from ?? '?'})`;
    });
    await check('network.openPorts then network.closePorts on this computer', async () => {
      const range = `${PORT2 + 20}-${PORT2 + 21}`;
      // These forward ports on the router (UPnP). A host with no router that answers (a CI runner) must get a clear
      // refusal that says what to do, never a crash or a silent success.
      const o = await call(`network.openPorts --ports ${range}`, 120_000);
      const c = await call(`network.closePorts --ports ${range}`, 120_000);
      const noRouter = (x) => x.ok === false && /router|UPnP/i.test(x.error ?? '');
      assert((o.ok && c.ok) || (noRouter(o) && noRouter(c)), `${JSON.stringify(o)} ${JSON.stringify(c)}`);
      return o.ok ? `opened ${o.opened}, closed ${c.closed}` : `no router here, refused clearly: ${o.error}`;
    });
    if (SSH.host) {
      await check('network.checkServer over SSH', async () => {
        const r = await call(`network.checkServer ${sshFlags()} --ports ${PORT2 + 30}-${PORT2 + 31}`, 180_000);
        assert(typeof r.ok === 'boolean', JSON.stringify(r).slice(0, 200));
        return `ok=${r.ok}${r.unproven ? ' (unproven here)' : ''} tcpBlocked ${r.tcpBlocked?.length ?? 0} udpBlocked ${r.udpBlocked?.length ?? 0}`;
      });
    }
  },

  // The app password, poll pace, receipts, the GitHub check, HNS and the test escrow: commands no live script ran
  // (coverage on Actions, 12-21). The password is always removed again, so a later restart does not come up locked.
  async more() {
    const PW1 = 'cli-rest-pass-1';
    const PW2 = 'cli-rest-pass-2';
    let pw = null;
    // Setting, changing or locking signs every command-line client out after its answer: log in again, as a client
    // must (docs/CLI.md), with the password in the hello.
    // Apps before the bye fix (cli-server.ts) kept the old connection as the holder until its socket closed: on a
    // Mac runner the next hello came first and was made a watcher (lane 11, run 50849681426). Retry that for 10 s.
    const relogin = async (password) => {
      await sleep(500);
      cli?.close();
      for (let i = 1; ; i++) {
        try {
          cli = await connectCli(undefined, { password: password ?? undefined });
          return;
        } catch (err) {
          if (i >= 20 || !/CLI server busy/.test(err.message)) throw err;
          await sleep(500);
        }
      }
    };
    try {
      await check('security.status, setPassword, lock, unlock, change, removePassword', async () => {
        const s0 = await call('security.status');
        assert(s0.on === false, `a password is already set: ${JSON.stringify(s0)}`);
        const set = await call(`security.setPassword --password "${PW1}"`);
        pw = PW1;
        assert(set.on === true, `setPassword answered ${JSON.stringify(set)}`);
        await relogin(pw);
        assert((await call('security.status')).on === true, 'not on after a new login');
        assert((await call('security.lock')).locked === true, 'lock did not lock');
        await relogin(pw);
        const lockedOut = await refused('nodes.list');
        assert(/locked/i.test(lockedOut), `a locked app ran nodes.list: ${lockedOut}`);
        const wrong = await refused('security.unlock --password "not-the-password"');
        assert((await call(`security.unlock --password "${PW1}"`)).locked === false, 'the right password did not unlock');
        const noCurrent = await refused(`security.setPassword --password "${PW2}"`);
        assert(noCurrent, 'a new password was taken without the present one');
        assert((await call(`security.setPassword --password "${PW2}" --current-password "${PW1}"`)).on === true, 'change failed');
        pw = PW2;
        await relogin(pw);
        assert(await refused(`security.removePassword --password "${PW1}"`), 'the old password removed it');
        assert((await call(`security.removePassword --password "${PW2}"`)).on === false, 'removePassword did not turn it off');
        pw = null;
        await relogin(null);
        assert((await call('security.status')).on === false, 'still on after removal');
        return `answered before each sign-out; locked: ${lockedOut.slice(0, 60)}; wrong: ${wrong.slice(0, 60)}`;
      });
    } finally {
      if (pw) {
        await relogin(pw).catch((err) => console.log(`  (password cleanup: login failed: ${err.message})`));
        const r = await cli.run(`security.unlock --password "${pw}"`, 30_000);
        const r2 = await cli.run(`security.removePassword --password "${pw}"`, 30_000);
        console.log(`  (password cleanup: unlock ${r.ok}, remove ${r2.ok}${r2.ok ? '' : ` ${r2.error}`})`);
        await relogin(null).catch((err) => console.log(`  (password cleanup: plain login failed: ${err.message})`));
      }
    }
    await check('poll.set, poll.run, poll.watch, poll.reset', async () => {
      const set = await call('poll.set wallet=60');
      assert(set.jobs.find((j) => j.job === 'wallet')?.seconds === 60, JSON.stringify(set).slice(0, 200));
      const ran = await call('poll.run wallet', 120_000);
      assert(Array.isArray(ran) && ran.every((x) => x.ok), JSON.stringify(ran).slice(0, 200));
      const w = await call('poll.watch --seconds 10', 60_000);
      assert(Array.isArray(w.jobs), JSON.stringify(w).slice(0, 200));
      const reset = await call('poll.reset wallet');
      const wallet = reset.jobs.find((j) => j.job === 'wallet');
      assert(wallet && wallet.seconds === wallet.default, JSON.stringify(wallet));
      return `watched ${w.jobs.length} jobs, ${w.runs} runs; wallet back to ${wallet.seconds} s`;
    });
    await check('earnings.fees and earnings.verifyReceipts over the paid sessions of this run', async () => {
      const f = await call('earnings.fees --range all', 120_000);
      assert(f.receipts && Array.isArray(f.bars), JSON.stringify(f).slice(0, 200));
      const v = await call('earnings.verifyReceipts --range 24h', 300_000);
      assert(Number.isFinite(v.from) && Number.isFinite(v.through), JSON.stringify(v).slice(0, 200));
      return `${JSON.stringify(f.receipts).slice(0, 100)} · verified ${JSON.stringify(v).slice(0, 100)}`;
    });
    await check('deploy.capabilities', async () => {
      const r = await call('deploy.capabilities');
      assert(typeof r.multiProtocol === 'boolean' && r.imageTag, JSON.stringify(r));
      return `${r.imageTag} multiProtocol=${r.multiProtocol}`;
    });
    await check('verify.status and verify.run (GitHub check of this build)', async () => {
      const s0 = await call('verify.status');
      assert(s0 && 'checkedAt' in s0, JSON.stringify(s0).slice(0, 200));
      const r = await call('verify.run --force', 180_000);
      // GitHub limits calls without a login per address, and a CI runner shares its address: then every link must say
      // so (unread, rate-limited), never pass or fail on nothing.
      const links = Object.values(r?.proofs ?? {});
      const limited = !r?.checkedAt && links.length > 0 && links.every((x) => x.state === 'unread' && x.code === 'rate-limited');
      assert(r && r.app && (r.checkedAt || limited), JSON.stringify(r).slice(0, 300));
      return r.checkedAt ? `checked ${r.checkedAt}` : `GitHub rate-limited this address: ${links.length} links unread, said so`;
    });
    const n = await keptNode();
    await check('nodes.setHns off then on, on the kept node', async () => {
      assert(n, `no ${KEPT} node kept by cli-e2e --keep`);
      const off = await call(`nodes.setHns ${n.id} off`, 300_000);
      assert(off.ok, JSON.stringify(off));
      await sleep(TX_GAP_MS);
      const on = await call(`nodes.setHns ${n.id} on`, 300_000);
      assert(on.ok, JSON.stringify(on));
      return 'off, on';
    });
    await check('nodes.otherLocal, nodes.sshStatus, nodes.exportKey on the kept node', async () => {
      assert(n, `no ${KEPT} node kept by cli-e2e --keep`);
      const other = await call('nodes.otherLocal');
      assert(Array.isArray(other), JSON.stringify(other));
      const ssh = await call(`nodes.sshStatus ${n.id}`);
      assert(typeof ssh.connected === 'boolean', JSON.stringify(ssh));
      const file = path.join(os.tmpdir(), `cli-rest-key-${Date.now()}.json`);
      try {
        const k = await call(`nodes.exportKey ${n.id} --file "${file}"`);
        assert(k.ok && path.resolve(k.path) === path.resolve(file), JSON.stringify(k));
        const bytes = JSON.parse(await fs.readFile(file, 'utf8'));
        assert(Array.isArray(bytes) && bytes.length === 64, 'not a 64-byte Solana key file');
        const again = await refused(`nodes.exportKey ${n.id} --file "${file}"`);
        assert(again, 'an existing key file was replaced');
      } finally {
        await fs.rm(file, { force: true });
      }
      return `${other.length} port(s) of other wallets · ssh connected=${ssh.connected} · key file written, not replaced`;
    });
    await check('nodes.reapStuck (nothing stuck is fine)', async () => {
      const r = await call('nodes.reapStuck', 300_000);
      return JSON.stringify(r ?? null).slice(0, 120);
    });
    await check('nodes.testEscrow', async () => {
      const r = await call('nodes.testEscrow', 120_000);
      assert(Number.isInteger(r.channels) || Array.isArray(r.channels), JSON.stringify(r).slice(0, 200));
      return JSON.stringify(r).slice(0, 120);
    });
  },

  async protocols() {
    const n = await keptNode();
    await check('nodes.setProtocols wireguard,v2ray,xray -> chain mask 19', async () => {
      const r = await call(`nodes.setProtocols ${n.id} --protocols wireguard,v2ray,xray`, 480_000);
      assert(r.ok, r.error);
      const c = await call(`nodes.chain ${n.id}`);
      assert(c.protocols === BITS.wireguard + BITS.v2ray + BITS.xray, `chain mask ${c.protocols}`);
      const rec = await call(`nodes.get ${n.id}`);
      assert(rec.serviceTypes.join() === 'wireguard,v2ray,xray', `record ${rec.serviceTypes}`);
      return `mask ${c.protocols}, ${rec.portCount ?? 5} ports`;
    });
    for (const p of ['wireguard', 'v2ray', 'xray']) await check(`nodes.test --service ${p} (one of three)`, () => paidSession(n.id, p));
    await check('nodes.test refuses a protocol the node does not serve', () => refused(`nodes.test ${n.id} --service openvpn`, 120_000));
    await check('nodes.setProtocols refuses an unknown protocol', () => refused(`nodes.setProtocols ${n.id} --protocols wireguard,ipsec`));
    await check('nodes.setProtocol (one) on a node serving several: chain and record agree', async () => {
      const r = await call(`nodes.setProtocol ${n.id} --service v2ray`, 480_000);
      assert(r.ok, r.error);
      const c = await call(`nodes.chain ${n.id}`);
      const rec = await call(`nodes.get ${n.id}`);
      const listed = rec.serviceTypes ?? [rec.serviceType];
      assert(c.protocols === BITS.v2ray, `chain mask ${c.protocols}`);
      assert(listed.join() === 'v2ray', `the chain says v2ray only, the app's record says ${listed}`);
      return 'v2ray only, on chain and in the record';
    });
    await check('nodes.test over it', () => paidSession(n.id, 'v2ray'));
    await check('nodes.setProtocols back to wireguard alone', async () => {
      const r = await call(`nodes.setProtocols ${n.id} --protocols wireguard`, 480_000);
      assert(r.ok, r.error);
      const c = await call(`nodes.chain ${n.id}`);
      assert(c.protocols === BITS.wireguard, `chain mask ${c.protocols}`);
      return 'mask 1';
    });
  },

  async sessions() {
    // One connection runs its commands one by one, so a session cannot be read while nodes.test runs.
    // Cut the test's client off mid-session instead: the node keeps its place, as for any lost connection.
    const n = await keptNode();
    assert(n, `no running ${KEPT} node`);
    const service = (n.serviceTypes ?? [n.serviceType])[0];
    // The node's Docker: this computer's, or with --kept remote the server's over SSH (no shell words in the args).
    const docker = (...args) =>
      new Promise((resolve, reject) => {
        const [cmd, full] = NO_LOCAL_DOCKER
          ? ['ssh', ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=accept-new', '-i', SSH.key, '-p', String(SSH.port), `${SSH.user}@${SSH.host}`, 'sudo', '-n', 'docker', ...args]]
          : ['docker', args];
        execFile(cmd, full, { timeout: 30_000, maxBuffer: 16 * 1024 * 1024 }, (err, out, stderr) => (err ? reject(new Error(String(stderr || err.message).slice(0, 300))) : resolve(out.trim())));
      });
    const nodeBox = await docker('ps', '-q', '--filter', `label=sentinel-sol.node-id=${n.id}`);
    assert(nodeBox, 'the node has no container here');
    const open = async () => {
      const r = JSON.parse(await docker('exec', nodeBox, 'sentinel-dvpn', '--home', '/root/.dvpnd/ctl', '--output', 'json', 'node', 'sessions', '--instance', 'n1'));
      return (r.sessions ?? r).filter((x) => x.status !== 'closed');
    };
    /** Only this test's own client: it has the test marker and uses this node's folder. */
    const clientBox = async () => {
      for (const id of (await docker('ps', '-q')).split(/\s+/).filter(Boolean)) {
        const [c] = JSON.parse(await docker('inspect', id).catch(() => '[null]'));
        if (c?.Config.Env.some((e) => e.startsWith('TC=test-client-')) && c.HostConfig.Binds.some((b) => b.includes(n.id))) return id;
      }
      return undefined;
    };
    let sid;
    await check('nodes.sessions and nodes.session show a client whose connection was lost', async () => {
      let over = false;
      const test = run(`nodes.test ${n.id} --service ${service}`, 420_000).finally(() => {
        over = true;
      });
      let box;
      while (!over && !(await open()).length) await sleep(300);
      box = await clientBox();
      assert(box, 'the client was gone before it could be cut off');
      await docker('kill', box);
      const end = JSON.parse((await test).text);
      assert(!end.ok, 'the cut-off test still says ok');
      const list = await call(`nodes.sessions ${n.id}`);
      assert(list.length === 1, `${list.length} sessions listed`);
      sid = list[0].id;
      const one = await call(`nodes.session ${n.id} --id ${sid}`);
      assert(JSON.stringify(one).includes(sid), JSON.stringify(one));
      return `list: ${JSON.stringify(list[0])} | one: ${JSON.stringify(one).slice(0, 400)} | test: ${end.error}`;
    });
    await check('nodes.closeSession frees its place', async () => {
      assert(sid, 'no session to close');
      const r = await call(`nodes.closeSession ${n.id} --id ${sid}`);
      assert(r.ok, r.error);
      assert((await call(`nodes.sessions ${n.id}`)).length === 0, 'still listed after closing');
      assert((await open()).length === 0, 'the node itself still has it open');
      return JSON.stringify(r).slice(0, 300);
    });
    await sleep(TX_GAP_MS);
    await check('the node still serves the next client', () => paidSession(n.id, service));
    await check('an unknown session is refused', async () => `${await refused(`nodes.session ${n.id} --id nope`)} | ${await refused(`nodes.closeSession ${n.id} --id nope`)}`);
  },

  async remote() {
    await check('ssh.test with a key file', async () => {
      const r = await call(`ssh.test --host ${SSH.host} --port ${SSH.port} --username ${SSH.user} --key-file "${SSH.key}"`);
      assert(r.ok, r.message);
      return `${r.osInfo} ${r.latencyMs} ms`;
    });
    await check('ssh.test with a wrong password is refused', async () => {
      const r = await call(`ssh.test --host ${SSH.host} --username ${SSH.user} --port ${SSH.port} --password wrong`, 60_000);
      assert(r.ok === false, 'a wrong password was accepted');
      return r.message;
    });
    await check('ssh.forgetHostKey, then the server can be trusted again', async () => {
      const f = await call(`ssh.forgetHostKey --host ${SSH.host} --port ${SSH.port}`);
      assert(f.ok, JSON.stringify(f));
      const r = await call(`ssh.test --host ${SSH.host} --port ${SSH.port} --username ${SSH.user} --key-file "${SSH.key}"`);
      assert(r.ok, r.message);
      return 'forgotten, reconnected';
    });
    await check('nodes.chainHost: set, show, forget, show', async () => {
      assert((await call('nodes.chainHost')).label === null, 'a chain host was already set');
      const s = await call(`nodes.chainHost ${sshFlags()}`, 600_000);
      assert(s.ok && s.label === `${SSH.user}@${SSH.host}:${SSH.port}`, JSON.stringify(s));
      assert((await call('nodes.chainHost')).label === s.label, 'not shown');
      assert((await call('nodes.chainHost --off')).ok, 'not forgotten');
      assert((await call('nodes.chainHost')).label === null, 'still shown');
      return s.label;
    });
    await check('deploy.start refuses --service with --protocols, and ssh flags without a host', async () => [
      await refused('deploy.start --target local --moniker x --gb 1 --hr 1 --service wireguard --protocols xray --port 25000'),
      await refused('deploy.start --target remote --moniker x --gb 1 --hr 1 --service wireguard --port 25000 --ssh-user root'),
      await refused('deploy.start --target remote --moniker x --gb 1 --hr 1 --service wireguard --port 25000'),
    ].join(' | '));
    const ok = await check('deploy.start --target remote --protocols wireguard,hysteria2 --hns', async () => {
      await sleep(TX_GAP_MS);
      const j = await call(`deploy.start --target remote --moniker cli-rest --gb 0.002 --hr 0.001 --lease 0.003 --protocols wireguard,hysteria2 --port ${PORT2} --host ${PUBLIC_HOST} --country US --hns ${sshFlags()}${argv.includes('--skip-port-check') ? ' --skip-port-check' : ''}`);
      await waitDeploy(j.jobId);
      const all = await call('deploy.status');
      assert(all.some((f) => f.jobId === j.jobId), 'deploy.status without a job id does not list it');
      const c = await call(`nodes.chain ${j.nodeId}`);
      assert(c.protocols === BITS.wireguard + BITS.hysteria2, `chain mask ${c.protocols}`);
      state.remoteId = j.nodeId;
      return `${j.nodeId}, mask ${c.protocols}, country ${c.country}`;
    });
    if (!ok) return;
    const id = state.remoteId;
    await check('nodes.inspect: reachable, TLS pin matches, discoverable', async () => {
      const r = await call(`nodes.inspect ${id}`, 180_000);
      assert(r.reachable && r.tlsPinMatches && r.discoverable, r.guidance ?? r.error ?? JSON.stringify(r).slice(0, 200));
      return 'all three';
    });
    await check('nodes.test --client here --service hysteria2 (client outside the server)', () => paidSession(id, 'hysteria2', 'here'));
    await check('nodes.status: hnsd runs and the node is Online', async () => {
      const r = await call(`nodes.status ${id}`, 180_000);
      assert(r.hnsdRunning === true && (r.reachable || (NO_INBOUND && r.answers === true)), JSON.stringify({ ...r, logTail: undefined }).slice(0, 300));
      return `health ${JSON.stringify(r.health)}, sync ${JSON.stringify(r.hnsSync)}`;
    });
    await check('nodes.cleanHostLeftovers --dry-run on the server spares the live node', async () => {
      const r = await call(`nodes.cleanHostLeftovers --dry-run ${sshFlags()}`, 180_000);
      assert(!r.found.some((f) => f.nodeId === id), 'the live node is listed as a leftover');
      return `${r.host}: ${r.found.length} leftover(s)`;
    });
  },

  async reconnect() {
    await check('after a restart the server node waits for a login', async () => {
      const s = (await call('nodes.recoveryServers')).find((x) => x.host === SSH.host);
      assert(s && s.connected === false && s.listedWaiting >= 1, JSON.stringify(s));
      return JSON.stringify(s);
    });
    await check('nodes.reconnect --remember', async () => {
      const r = await call(`nodes.reconnect ${sshFlags()} --remember`, 180_000);
      assert(r.ok && r.saved === true && r.nodes.includes('cli-rest'), JSON.stringify(r));
      return JSON.stringify(r);
    });
    await check('logins.list shows the login without the secret', async () => {
      const r = await call('logins.list');
      assert(r.length === 1 && r[0].method === 'key' && !/PRIVATE KEY/.test(JSON.stringify(r)), JSON.stringify(r).slice(0, 200));
      return JSON.stringify(r[0]);
    });
    await check('the server node can be managed again', async () => {
      const n = await remoteNode();
      const r = await call(`nodes.daemon ${n.id}`, 120_000);
      return JSON.stringify(r).slice(0, 120);
    });
    await check('logins.forget', async () => {
      const r = await call(`logins.forget --ssh-host ${SSH.host} --ssh-port ${SSH.port}`);
      assert(r.removed === true && (await call('logins.list')).length === 0, 'still saved');
      return 'forgotten';
    });
  },

  // TEST-LIST A14 (Windows): a log-off while server nodes run, with "Stop nodes when the app quits" on. A real log-off
  // would end the runner, so the window gets Windows' own WM_QUERYENDSESSION (win-close-window.ps1 -How endsession).
  // The app must answer "not yet" (0), stop every running node, exit by itself, and log it; the server's containers stop.
  async sessionend() {
    assert(process.platform === 'win32' && process.env.RUNNER_TEMP, 'sessionend runs on a Windows lane (needs $RUNNER_TEMP/app.winpid)');
    const winpid = (await fs.readFile(path.join(process.env.RUNNER_TEMP, 'app.winpid'), 'utf8')).trim();
    const logDir = path.join(process.env.APPDATA, 'sentinel-node-manager-solana', 'logs');
    const logText = async () => (await Promise.all((await fs.readdir(logDir)).filter((f) => f.endsWith('.log')).sort()
      .map((f) => fs.readFile(path.join(logDir, f), 'utf8')))).join('\n');
    const appRuns = () => new Promise((resolve, reject) => execFile('tasklist', ['/FI', `PID eq ${winpid}`, '/NH'], { timeout: 30_000 },
      (err, out) => (err ? reject(err) : resolve(/electron/i.test(out)))));
    let running = [];
    const ok = await check('stop nodes on quit on, server nodes running', async () => {
      await call(`settings.set --json '${JSON.stringify({ stopNodesOnQuit: true })}'`);
      assert((await call('settings.get')).stopNodesOnQuit === true, 'setting not saved');
      running = (await nodes()).filter((n) => n.target === 'remote' && !n.removalStage && (n.status === 'online' || n.status === 'loading'));
      assert(running.length >= 1, 'no server node is running: nothing for the log-off to stop');
      state.sessionEndIds = running.map((n) => n.id);
      return `${running.length} running: ${running.map((n) => n.id).join(', ')}`;
    });
    if (!ok) return;
    const before = (await logText()).split('stopping nodes before quitting').length;
    cli.close();
    cli = undefined;
    await sleep(1_500);
    await check('log-off message: the app holds it, stops every node and exits', async () => {
      const t0 = Date.now();
      const out = await new Promise((resolve, reject) => execFile('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
        path.join(ROOT, 'tests', 'e2e', 'journeys', 'win-close-window.ps1'), '-Title', 'Sentinel Node Manager', '-How', 'endsession'],
      { timeout: 60_000 }, (err, so, se) => (err ? reject(new Error(`${err.message} ${se}`)) : resolve(so))));
      assert(/WM_QUERYENDSESSION answered 0\b/.test(out), `the app agreed to end the session at once, nodes still running: ${out.trim()}`);
      while (await appRuns()) {
        assert(Date.now() - t0 < 90_000, 'the app is still running 90 s after the log-off message');
        await sleep(1_000);
      }
      const text = await logText();
      const after = text.split('stopping nodes before quitting');
      assert(after.length === before + 1, `"stopping nodes before quitting" logged ${after.length - before} time(s) for this log-off`);
      const n = Number(/"nodes":(\d+)/.exec(after[after.length - 1])?.[1]);
      assert(n === running.length, `stopped ${n} node(s), ${running.length} were running`);
      assert(/session ending: quitting[^\n]*"holdForNodes":true/.test(text), 'no "session ending" with holdForNodes in the app log');
      const tail = after[after.length - 1];
      assert(!/node(s)? not stopped|gave up waiting for nodes/.test(tail), `the app log says a node was not stopped: ${(/[^\n]*(not stopped|gave up)[^\n]*/.exec(tail) || [''])[0]}`);
      return `answered 0, exited after ${((Date.now() - t0) / 1000).toFixed(0)} s, ${n} node(s) stopped`;
    });
    await check('the server has no running container of those nodes', async () => {
      const ps = await new Promise((resolve, reject) => execFile('ssh', ['-i', SSH.key, '-p', String(SSH.port), '-o', 'BatchMode=yes',
        '-o', 'StrictHostKeyChecking=no', '-o', `UserKnownHostsFile=${os.devNull}`, `${SSH.user}@${SSH.host}`,
        "sudo -n docker ps --format '{{.Names}}'"], { timeout: 60_000 }, (err, so, se) => (err ? reject(new Error(`${err.message} ${se}`)) : resolve(so))));
      const still = running.filter((n) => ps.includes(n.id));
      assert(!still.length, `still running on the server: ${still.map((n) => n.id).join(', ')}`);
      return `none of ${running.length} running`;
    });
  },

  /** After sessionend and a fresh start: the stopped server nodes come back for the phases after it, setting off again. */
  async sessionback() {
    await check('after the log-off: setting kept, nodes stopped, started again', async () => {
      assert((await call('settings.get')).stopNodesOnQuit === true, 'stop nodes on quit was not kept over the log-off');
      await call(`nodes.reconnect ${sshFlags()}`, 180_000);
      const ids = state.sessionEndIds ?? [];
      assert(ids.length, 'sessionend recorded no nodes');
      for (const id of ids) {
        const n = (await nodes()).find((x) => x.id === id);
        assert(n && n.status !== 'online', `${id} shows ${n?.status ?? 'missing'} after the log-off stopped it`);
        await call(`nodes.start ${id}`, 240_000);
      }
      await call(`settings.set --json '${JSON.stringify({ stopNodesOnQuit: false })}'`);
      return `${ids.length} node(s) started again`;
    });
  },

  async lose() {
    const base = process.platform === 'win32' ? process.env.APPDATA
      : process.platform === 'darwin' ? path.join(os.homedir(), 'Library', 'Application Support')
        : process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
    const dir = path.join(base, 'sentinel-node-manager-solana');
    for (const f of ['store.json', 'store.json.bak']) {
      const file = path.join(dir, f);
      const raw = await fs.readFile(file, 'utf8').catch((err) => {
        if (err.code !== 'ENOENT') throw err;
        return null;
      });
      if (!raw) continue;
      await fs.writeFile(`${file}.before-lose`, raw);
      const s = JSON.parse(raw);
      // With --kept remote the kept node is on the same server and stays: only this script's own server node is lost.
      assert(!NO_LOCAL_DOCKER || state.remoteId, 'no server node was deployed by --phase remote');
      const lost = (n) => n.target === 'remote' && (!NO_LOCAL_DOCKER || n.id === state.remoteId);
      const gone = s.nodes.filter(lost).map((n) => n.id);
      s.nodes = s.nodes.filter((n) => !lost(n));
      for (const id of gone) delete s.nodeBackups[id];
      await fs.writeFile(file, JSON.stringify(s, null, 2));
      console.log(`  ${f}: dropped ${gone.join(', ')}`);
    }
  },

  async adopt() {
    await check('nodes.discover finds the lost node from the wallet', async () => {
      assert(!(await nodes()).some((n) => n.id === state.remoteId), 'the node is still in the list');
      const r = await call('nodes.discover', 300_000);
      const f = r.found.filter((x) => x.host === PUBLIC_HOST);
      assert(f.length === 1, JSON.stringify(r).slice(0, 300));
      state.lostOwner = f[0].operatorAddress;
      return `${f[0].moniker} on ${f[0].host}`;
    });
    await check('nodes.discovered / nodes.recoveryServers offer it', async () => {
      const d = await call('nodes.discovered');
      const s = (await call('nodes.recoveryServers')).find((x) => x.host === PUBLIC_HOST || x.host === SSH.host);
      assert(d.some((x) => x.operatorAddress === state.lostOwner) && s?.discovered === 1, JSON.stringify({ d, s }).slice(0, 300));
      return JSON.stringify(s);
    });
    await check('nodes.adopt with a login the server refuses', async () => {
      const r = await call(`nodes.adopt --ssh-host ${SSH.host} --ssh-port ${SSH.port} --ssh-user ${SSH.user} --ssh-password wrong`, 120_000);
      assert(r.outcome === 'wrong-login' && r.adopted.length === 0, JSON.stringify(r));
      return r.message;
    });
    await check('nodes.adopt brings the node back with its key', async () => {
      const r = await call(`nodes.adopt ${sshFlags()} --remember`, 300_000);
      assert(r.outcome === 'reconnected' && r.adopted.length === 1 && r.saved === true, JSON.stringify(r));
      const n = await remoteNode();
      assert(n.id === state.remoteId && (n.serviceTypes ?? []).join() === 'wireguard,hysteria2', `record ${n.id} ${n.serviceTypes}`);
      assert(!(await call('nodes.discovered')).some((x) => x.operatorAddress === state.lostOwner), 'still listed as found');
      return r.message;
    });
    await check('nodes.revealMnemonic on a recovered node explains there is no phrase', () => refused(`nodes.revealMnemonic ${state.remoteId}`));
    await check('a paid session works on the recovered node', () => paidSession(state.remoteId, 'wireguard'));
  },

  async docker() {
    // Quit/start is proven only where Docker Desktop runs the engine. A Mac runner's engine is colima (no Desktop):
    // there, as on Linux, the three must refuse with a reason and leave the engine running (Mac lane 11, run 50849681426).
    const desktopInstalled = !NO_LOCAL_DOCKER && process.platform !== 'linux' && (await call('docker.overview', 60_000)).desktop?.installed === true;
    const real = desktopInstalled;
    state.noDockerDesktop = !desktopInstalled; // read by the client and coverage phases (other processes)
    await saveState();
    if (NO_LOCAL_DOCKER) {
      await check('docker.start / quit / forceQuit explain themselves with no Docker Desktop here', async () => {
        const a = await call('docker.start');
        const b = await call('docker.quit');
        const c = await call('docker.forceQuit');
        assert(a.started === false && b.quit === false && c.quit === false && a.error && b.error && c.error, `no reason given: ${JSON.stringify({ a, b, c }).slice(0, 300)}`);
        return `${a.error} | ${b.error} | ${c.error}`;
      });
    } else if (!real) {
      await check(`docker.start / quit / forceQuit explain themselves with no Docker Desktop (${process.platform})`, async () => {
        const a = await call('docker.start');
        const b = await call('docker.quit');
        const c = await call('docker.forceQuit');
        assert(a.started === false && b.quit === false && c.quit === false && a.error && b.error && c.error, 'no reason given');
        assert((await call('docker.overview')).reachable, 'Docker went away');
        return `${a.error} | ${b.error} | ${c.error}`;
      });
    } else {
      const reachable = async () => (await call('docker.overview', 60_000)).reachable;
      const until = async (want, minutes) => {
        // By the clock: with a hung Docker each question can take a minute, so counting tries ran for hours.
        const end = Date.now() + minutes * 60_000;
        while (Date.now() < end) {
          if ((await reachable()) === want) return;
          await sleep(5_000);
        }
        throw new Error(`Docker did not become ${want ? 'reachable' : 'unreachable'} in ${minutes} min`);
      };
      for (const stop of ['docker.quit', 'docker.forceQuit']) {
        await check(`${stop} stops Docker Desktop, docker.start brings it back`, async () => {
          assert(await reachable(), 'Docker was not running before the test');
          const q = await call(stop, 120_000);
          assert(q.quit === true, JSON.stringify(q));
          await until(false, 3);
          const s = await call('docker.start', 60_000);
          assert(s.started === true, JSON.stringify(s));
          await until(true, 8);
          return `${JSON.stringify(q).slice(0, 300)}; started again`;
        });
      }
    }
    if (NO_LOCAL_DOCKER) {
      await check('docker.stopAllSentinel with no Linux Docker here: clear answer, the server nodes run on', async () => {
        const list = (await nodes()).filter((n) => !n.removalStage);
        assert(!list.some((n) => n.target === 'local'), 'a local node exists on a computer with no Linux Docker');
        const r = await run('docker.stopAllSentinel', 120_000);
        let reply;
        if (r.ok) reply = JSON.parse(r.text);
        // Nothing of this computer can run: either nothing stopped, or a refusal that says why.
        assert(r.ok ? reply.stopped === 0 && reply.failed === 0 : NO_LINUX_DOCKER.test(r.error), r.ok ? JSON.stringify(reply) : r.error);
        for (const n of list) {
          const st = await call(`nodes.status ${n.id}`, 180_000);
          assert(st.health?.state === 'online' || (NO_INBOUND && st.answers === true), `${n.moniker} stopped: ${JSON.stringify({ ...st, logTail: undefined }).slice(0, 200)}`);
        }
        return `${r.ok ? JSON.stringify(reply) : r.error.slice(0, 160)} · ${list.length} server node(s) still answer`;
      });
      return;
    }
    await check('docker.stopAllSentinel stops this app’s containers, nodes.start brings them back', async () => {
      const list = (await nodes()).filter((n) => !n.removalStage);
      // A container of "someone else" must survive. Counting containers is not enough: the app's own
      // short helper containers come and go during the test.
      const docker = (args) => new Promise((resolve, reject) => {
        execFile('docker', args, { timeout: 60_000 }, (err, out, stderr) => (err ? reject(new Error(stderr || err.message)) : resolve(out.trim())));
      });
      const before = await call('docker.overview');
      const image = before.sentinelContainers.find((c) => c.state === 'running')?.image;
      assert(image, 'no node container is running, so there is nothing to stop');
      const stranger = await docker(['run', '-d', '--rm', '--name', 'cli-rest-stranger', '--entrypoint', '/bin/sleep', image, '600']);
      // Only this computer's nodes: a server node whose server is this same machine (SSH to itself, a CI runner) shows
      // in the overview too, but stopAllSentinel rightly leaves server nodes alone.
      const running = list.filter((n) => n.target === 'local' && n.status !== 'offline').length;
      const r = await call('docker.stopAllSentinel', 120_000);
      assert(r.failed === 0 && r.stopped === running, `${JSON.stringify(r)}, ${running} were running`);
      const alive = await docker(['ps', '-q', '--no-trunc', '--filter', `id=${stranger}`]);
      await docker(['rm', '-f', stranger]).catch((err) => console.log(`  (${err.message})`));
      assert(alive === stranger, 'another container was stopped');
      // This computer's node containers (named after the node id) are all down; a server node on this same machine runs on.
      const localIds = list.filter((n) => n.target === 'local').map((n) => n.id);
      const still = (await call('docker.overview')).sentinelContainers.filter((c) => c.state === 'running' && localIds.some((id) => c.name.includes(id)));
      assert(!still.length, `a node container of this computer is still running: ${still.map((c) => c.name).join(', ')}`);
      for (const n of list) await call(`nodes.start ${n.id}`, 240_000);
      return `stopped ${r.stopped}, started ${list.length}`;
    });
  },

  async client() {
    cli.close();
    cli = undefined;
    await sleep(1_500);
    const bin = path.join(ROOT, 'bin', 'sentinel-node-manager.js');
    const exec = (args, { input, env } = {}) => new Promise((resolve) => {
      const p = execFile(process.execPath, [bin, ...args], { env: { ...process.env, ...env }, timeout: 60_000 }, (err, stdout, stderr) => {
        resolve({ code: err ? err.code : 0, stdout, stderr });
      });
      p.stdin.end(input ?? '');
    });
    await check('--help', async () => {
      const r = await exec(['--help']);
      assert(r.code === 0 && r.stdout.includes('-e "cmd"'), JSON.stringify(r).slice(0, 200));
      return 'exit 0';
    });
    await check('-e runs one command; stdout is only the JSON', async () => {
      const r = await exec(['-e', 'settings.get']);
      assert(r.code === 0 && Array.isArray(JSON.parse(r.stdout).rpcUrls), JSON.stringify(r).slice(0, 200));
      return 'exit 0, stdout parses as JSON';
    });
    await check('-e with a refused command exits 1', async () => {
      const r = await exec(['-e', 'nodes.teleport']);
      assert(r.code === 1 && /Unknown command/.test(r.stdout), JSON.stringify(r).slice(0, 200));
      return r.stdout.trim();
    });
    await check('-e with a failed action ({"ok":false}) exits non-zero', async () => {
      const r = await exec(['-e', 'wallet.send --to nope --amount 1']);
      assert(/"ok": false/.test(r.stdout), r.stdout.slice(0, 200));
      assert(r.code !== 0, 'the reply says ok:false, but the exit code is 0');
      return `exit ${r.code}`;
    });
    if (process.platform === 'linux' || NO_LOCAL_DOCKER || state.noDockerDesktop) {
      await check('-e with a refused Docker Desktop command ({"quit":false}, {"started":false}) exits 1', async () => {
        for (const c of ['docker.quit', 'docker.forceQuit', 'docker.start']) {
          const r = await exec(['-e', c]);
          assert(r.code === 1, `${c}: exit ${r.code}, ${r.stdout.slice(0, 160)}`);
        }
        return 'exit 1, 3 times';
      });
    }
    await check('--agent with piped lines runs them in order', async () => {
      const r = await exec(['--agent'], { input: 'wallet.get\nnodes.watched\nexit\n' });
      assert(r.stdout.indexOf('"address"') >= 0 && r.stdout.lastIndexOf('[]') > r.stdout.indexOf('"address"'), r.stdout.slice(0, 300));
      return `exit ${r.code}, both replies, in order`;
    });
    await check('piped lines without exit still give every reply', async () => {
      const r = await exec([], { input: 'wallet.refreshBalance\nwallet.get\nnodes.watched\n' });
      const n = r.stdout.split('"address"').length - 1;
      assert(n >= 2 && r.stdout.lastIndexOf(']') > r.stdout.lastIndexOf('"address"'), `${n} wallet replies: ${r.stdout.slice(0, 300)}`);
      return `exit ${r.code}, three replies`;
    });
    await check('a second client is read-only and cannot run a command (exit 3)', async () => {
      const holder = await connectCli();
      const r = await exec(['-e', 'wallet.get']);
      holder.close();
      await sleep(1_500);
      assert(r.code === 3, `exit ${r.code}: ${r.stderr.slice(0, 200)}`);
      return 'exit 3';
    });
    await check('no server: exit 2 (no endpoint) and 1 (nothing listening)', async () => {
      const a = await exec(['-e', 'wallet.get'], { env: { HOME: '/nonexistent', APPDATA: '/nonexistent', XDG_CONFIG_HOME: '/nonexistent' } });
      const b = await exec(['-e', 'wallet.get'], { env: { SENTINEL_NODE_MANAGER_CLI_ENDPOINT: process.platform === 'win32' ? '\\\\.\\pipe\\snm-nonexistent' : '/nonexistent.sock' } });
      assert(a.code === 2 && b.code === 1, `exits ${a.code}, ${b.code}`);
      return 'exit 2 and 1';
    });
  },

  async remove() {
    for (const n of (await nodes()).filter((x) => !x.removalStage)) {
      await check(`nodes.remove ${n.moniker}`, async () => {
        await call(`nodes.remove ${n.id}`);
        for (let i = 0; i < 60; i += 1) {
          const r = await call(`nodes.get ${n.id}`);
          if (!r) return 'already gone';
          if (r.removalStage === 'unbonding') return `bond unlocks ${r.unbondsAt}`;
          await sleep(5_000);
        }
        throw new Error(`stuck at ${JSON.stringify((await call(`nodes.get ${n.id}`))?.removalError)}`);
      });
      await sleep(TX_GAP_MS);
    }
    await check('nodes.retryRemoval on a node whose bond is still locked says why it waits', async () => {
      const n = (await nodes()).find((x) => x.removalStage === 'unbonding');
      assert(n, 'no node is unbonding');
      const r = await run(`nodes.retryRemoval ${n.id}`, 120_000);
      // Nothing to do before the unlock: either a quiet no-op or a clear reason, never a crash or a closed record.
      assert(r.ok || /unlock|unbond|bond|wait/i.test(r.error ?? ''), r.error);
      assert((await call(`nodes.get ${n.id}`))?.removalStage, 'the record left removal before its bond unlocked');
      return r.ok ? 'nothing to do yet' : r.error.slice(0, 120);
    });
  },

  async bond() {
    await check('nodes.withdrawBond as soon as the bond unlocks', async () => {
      const waiting = (await nodes()).filter((n) => n.removalStage === 'unbonding').sort((a, b) => Date.parse(a.unbondsAt) - Date.parse(b.unbondsAt));
      assert(waiting.length > 0, 'no node is waiting for its bond');
      let last = '';
      // The app withdraws by itself too: if it was quicker on one node, the next one gets its turn.
      for (const n of waiting) {
        await sleep(Math.max(0, Date.parse(n.unbondsAt) + 15_500 - Date.now()));
        const r = await run(`nodes.withdrawBond ${n.id}`, 600_000);
        const reply = r.ok ? JSON.parse(r.text) : { ok: false, error: r.error };
        if (reply?.ok) return `${n.moniker}: bond back`;
        last = `${n.moniker}: ${reply?.error}`;
        console.log(`  ${last}`);
      }
      throw new Error(last);
    });
  },

  async forget() {
    await check('nodes.forgetServer after the server is gone', async () => {
      const mine = (await nodes()).find((n) => n.target === 'remote' && n.removalStage && (!SSH.host || n.host === SSH.host));
      assert(mine, 'no remote node is being removed');
      let n = mine;
      for (let i = 0; i < 240 && n && !(n.removalStage === 'sweep' && n.pendingHostCleanup); i += 1) {
        await sleep(10_000);
        n = await call(`nodes.get ${mine.id}`);
      }
      assert(n, 'the removal finished by itself: its server still accepted the login');
      assert(n.removalStage === 'sweep' && n.pendingHostCleanup, `waiting at ${n.removalStage}: ${JSON.stringify(n.removalError)}`);
      const r = await call(`nodes.forgetServer ${n.id}`, 120_000);
      assert(r.ok, r.error);
      assert(!(await call(`nodes.get ${n.id}`)), 'the node is still in the list');
      return `${n.moniker} closed; it waited because: ${n.pendingHostCleanup.reason}`;
    });
  },

  async coverage() {
    const names = await commandNames();
    const main = JSON.parse(await fs.readFile(path.join(HERE, 'e2e-calls.json'), 'utf8').catch((err) => {
      if (err.code !== 'ENOENT') throw err;
      return '{}';
    }));
    // These cannot succeed here: a clear refusal is the correct result.
    // --refusal-ok: commands this host must refuse (a CI runner has no UPnP router and takes no inbound traffic).
    const refusalIsRight = new Set(['updater.install', ...(process.platform === 'linux' || NO_LOCAL_DOCKER || state.noDockerDesktop ? ['docker.start', 'docker.quit', 'docker.forceQuit'] : []),
      ...(NO_LOCAL_DOCKER ? ['docker.diskSpace', 'docker.stopAllSentinel', 'docker.prune'] : []),
      ...String(opt('refusal-ok', '')).split(',').filter(Boolean)]);
    // Proven on a real server by another script (relay-e2e.mjs needs a second public machine): named, not dropped.
    const notHere = new Set(String(opt('not-here', '')).split(',').filter(Boolean));
    const timeGated = new Set(String(opt('time-gated', '')).split(',').filter(Boolean));
    for (const name of names) {
      if (notHere.has(name)) {
        console.log(`  SKIP  coverage: ${name}  - proven by another script on a real server (--not-here)`);
        continue;
      }
      if (timeGated.has(name)) {
        console.log(`  SKIP  coverage: ${name}  - works only after a bond unlocks; the campaign does not wait (owner rule 12-21; --time-gated)`);
        continue;
      }
      await check(`coverage: ${name}`, async () => {
        const c = state.calls[name] ?? { ok: 0, refused: 0 };
        const ok = c.ok + (main[name] ?? 0);
        if (ok > 0) return `worked ${ok} time(s)`;
        assert(c.refused > 0, 'never run');
        assert(refusalIsRight.has(name), `only ever refused (${c.refused} time(s)), never seen working`);
        return 'refused with an explanation, as it should be on this system';
      });
    }
    console.log(`  ${names.length} commands in help`);
  },
};

async function commandNames() {
  const h = await cli.run('help');
  return [...h.text.matchAll(/^ {2}([a-z]+\.[A-Za-z]+) /gm)].map((m) => m[1]);
}

// ─── main ───

if (!phases[PHASE]) {
  process.stderr.write(`Unknown phase ${PHASE}\n${USAGE}`);
  process.exit(2);
}
console.log(`cli-rest, phase ${PHASE}`);
if (PHASE !== 'lose') cli = await connectCli(process.env.SENTINEL_NODE_MANAGER_CLI_ENDPOINT);
await phases[PHASE]();
cli?.close();
await saveState();
console.log(failed ? `\n${failed} FAILED` : '\nall passed');
process.exitCode = failed ? 1 : 0;

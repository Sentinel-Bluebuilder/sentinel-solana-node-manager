#!/usr/bin/env node
// The relay end to end, through the running app's CLI: setup, deploy, breaking it, removal. Runs on the "home" machine:
// Linux, or Windows and macOS with Docker Desktop.
//   node tests/e2e/relay-e2e.mjs --env <file.json> [--only login,setup,...]
// The file: { "relay": { host, port, control, logins: { name: "--ssh-user ..." } }, "app": "command that starts, stops or kills the app",
//   "home": home folder, "dataDir": the app's data folder (default: Linux's), "shell": ["bash", "-c"] or ["pwsh", "-NoProfile", "-Command"],
//   "ops": { dockerRestart, dockerStop, dockerStart, vmKill }: commands for that shell (default: systemctl, Linux only),
//   "client": ssh command to the machine of the paying users, "clientKeys": ["c1", ...] }
// Docker's own machine (the host on Linux, the hidden VM of Docker Desktop) is reached with one privileged container.
// `control` is an ssh command that is root on the relay. A provider's firewall is played by a table on the relay
// that drops packets before anything else sees them. Rows named "pay" spend devnet test money.
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { connectCli, sleep } from '../../scripts/e2e/nm032/nm032-cli.mjs';

const arg = (name, fallback) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : fallback);
const E = JSON.parse(await fs.readFile(arg('--env'), 'utf8'));
const ONLY = arg('--only', 'login,setup,interrupt').split(',');
const R = E.relay;
const results = [];
const secrets = (E.secrets ?? []).filter(Boolean);
const hide = (t) => secrets.reduce((s, x) => s.split(x).join('***'), String(t));

// ─── helpers ───

export const assert = (c, m) => {
  if (!c) throw new Error(typeof m === 'string' ? m : JSON.stringify(m));
};
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

async function row(name, fn) {
  const t0 = Date.now();
  let status = 'PASS';
  let detail;
  try {
    detail = await fn();
  } catch (err) {
    status = 'FAIL';
    detail = err.message;
  }
  const seconds = Number(((Date.now() - t0) / 1000).toFixed(1));
  results.push({ name, status, detail: hide(detail ?? ''), seconds });
  console.log(`${status}  ${name}  - ${hide(detail ?? '').slice(0, 420)}  (${seconds}s)`);
}

const sh = (cmd, args, input, ms = 90_000) => new Promise((resolve, reject) => {
  const child = execFile(cmd, args, { timeout: ms, maxBuffer: 1 << 26 }, (err, out, errOut) => (err ? reject(new Error(`${err.message} ${errOut}`)) : resolve(out.trim())));
  if (input !== undefined) child.stdin.end(input);
});
const OS = E.os ?? 'linux';
const DATA = E.dataDir ?? path.join(E.home, '.config/sentinel-node-manager-solana');
const SHELL = E.shell ?? ['bash', '-c'];
const OPS = { dockerRestart: 'sudo systemctl restart docker', dockerStop: 'sudo systemctl stop docker docker.socket', dockerStart: 'sudo systemctl start docker', ...E.ops };
/** Rows that need a Linux home: a program on a port here, the app's store edited by hand. */
const local = (script, ms) => {
  if (OS !== 'linux') throw new Error('this row needs a Linux home');
  return sh('sudo', ['bash', '-s'], script, ms);
};
/** A command of this computer, in the shell the env file names. */
const host = (cmd, ms = 300_000) => sh(SHELL[0], [...SHELL.slice(1), cmd], undefined, ms);
const docker = (...args) => sh('docker', args, undefined, 120_000);
/** Inside Docker's own machine: the host on Linux, Docker Desktop's VM elsewhere. Runs on the node image, which has nft. */
let vmImage;
const vm = async (script) => {
  vmImage ??= E.vmImage ?? (await docker('ps', '-a', '--format', '{{.Image}}')).split('\n').find((i) => /dvpnd/.test(i));
  assert(vmImage, 'no node image here to reach Docker\'s machine with');
  return sh('docker', ['run', '--rm', '-i', '--privileged', '--pid=host', '--net=host', '--entrypoint', 'sh', vmImage, '-s'], script, 120_000);
};
const client = (script, ms = 900_000) => {
  const [cmd, ...args] = E.client.split(' ');
  return sh(cmd, [...args, 'bash', '-s'], script, ms);
};
/** Cut or mend this computer's line to the server, where Docker's traffic leaves. */
const line = (cut) => vm(`nft delete table ip nmline 2>/dev/null || true; ${cut ? `nft add table ip nmline; nft add chain ip nmline f '{ type filter hook forward priority -10; }'; nft add rule ip nmline f ip daddr ${R.host} drop; nft add rule ip nmline f ip saddr ${R.host} drop` : 'true'}`);
const root = (script, ms) => {
  const [cmd, ...args] = R.control.split(' ');
  return sh(cmd, [...args, 'bash', '-s'], script, ms);
};

let cli;
/** Where the app listens: its discovery file (a named pipe on Windows), else Linux's fixed socket. */
const endpoint = async () => {
  try {
    return JSON.parse(await fs.readFile(path.join(DATA, 'cli-endpoint.json'), 'utf8')).endpoint;
  } catch (err) {
    if (OS !== 'linux') throw new Error(`the app's CLI endpoint is not readable: ${err.message}`);
    return path.join(E.home, '.sentinel-node-manager-solana', 'cli.sock');
  }
};
const connect = async () => (cli = await connectCli(await endpoint()));
const call = async (line, ms = 400_000) => {
  if (!cli) await connect();
  return cli.call(line, ms);
};
/** The app's answer, or what it threw: both are an answer to a person. */
const answer = async (line, ms) => call(line, ms).catch((err) => ({ ok: false, error: err.message, threw: true }));
const app = async (verb) => {
  cli?.close();
  cli = undefined;
  await host(E.app.replace('%', verb), 180_000);
};

/** Drops these before the relay's own rules see them, as a provider's firewall does. */
const wall = ({ tcp = '', udp = '' } = {}) => root(`
nft delete table ip nmwall 2>/dev/null || true
${tcp || udp ? `nft -f - <<'N'
table ip nmwall { chain in { type filter hook prerouting priority -400;
${tcp ? `iifname != "lo" iifname != "nmrelay0" tcp dport { ${tcp} } drop` : ''}
${udp ? `iifname != "lo" iifname != "nmrelay0" udp dport { ${udp} } drop` : ''}
}
}
N` : ''}`);

/** Everything a relay could leave on the server. Counters are left out, they change by themselves. */
const serverState = () => root(`
ls /etc/wireguard 2>/dev/null | sed 's/^/file /'
nft list tables 2>/dev/null | grep -v nmwall
iptables -S 2>/dev/null | grep -v '^-P' || true
ufw status 2>/dev/null | grep -i -E 'nmrelay|51820|2000' || true
firewall-cmd --list-all-zones 2>/dev/null | grep -i -E 'nmrelay|51820|2000' || true
systemctl is-enabled wg-quick@nmrelay0 2>/dev/null | sed 's/^/unit /' | grep -v 'disabled\\|not-found' || true
ls -d /sys/class/net/nmrelay0 2>/dev/null || true
`);
const clean = (s) => s.split('\n').filter((l) => l && !/^table ip6? (filter|nat|mangle|raw)$/.test(l)).join('\n');
const homeState = async () => {
  const box = await docker('ps', '-a', '--filter', 'name=^sentinel-relay$', '--format', '{{.Names}} {{.State}}');
  const files = await fs.readdir(path.join(DATA, 'relay')).catch((err) => {
    if (err.code === 'ENOENT') return [];
    throw err;
  });
  return [box, ...files.filter((f) => f !== 'home.key')].filter(Boolean).join('\n');
};
/** A Docker call whose failure is expected and only noted (a container that is already gone). */
const tolerate = (p) => p.catch((err) => console.log(`  (noted: ${hide(err.message).split('\n')[0].slice(0, 160)})`));
const money = async () => {
  const w = await call('wallet.refreshBalance');
  return { sol: w.balanceSOL, dvpn: w.balanceDVPN };
};
const until = async (what, ms, fn, every = 3_000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const v = await fn();
    if (v) return { v, s: Math.round((Date.now() - t0) / 1000) };
    await sleep(every);
  }
  throw new Error(`${what}: not within ${ms / 1000} s`);
};
const at = (login = 'key', port = R.port ?? 22, host = R.host) => `--ssh-host ${host} --ssh-port ${port} ${R.logins[login]}`;
const setup = (login, extra = '') => answer(`relay.setup ${at(login)} ${extra}`);
const status = () => call('relay.status');
async function wipe() {
  await wall();
  if ((await status()).relay) {
    const r = await answer(`relay.remove ${at()}`);
    if (!r.ok) await answer('relay.remove --forget-server');
  }
  await root('systemctl disable -q --now wg-quick@nmrelay0 2>/dev/null; nft delete table ip nmrelay 2>/dev/null; ip link del nmrelay0 2>/dev/null; rm -f /etc/wireguard/nmrelay*; true');
  await tolerate(docker('rm', '-f', 'sentinel-relay'));
}
const nothingLeft = async (before) => {
  const [server, home, st] = [clean(await serverState()), await homeState(), await status()];
  assert(server === before, `left on the server: ${server} | before: ${before}`);
  assert(home === '', `left at home: ${home}`);
  assert(!st.relay, `the app still shows a relay: ${st.state}`);
};

// ─── logins ───

if (ONLY.includes('login')) {
  await wipe();
  const before = clean(await serverState());
  for (const [name, want] of E.loginRows) {
    await row(`login ${name}`, async () => {
      const r = await answer(`relay.checkServer ${R.logins[name] ? at(name) : name}`);
      const said = r.error ?? `ok ${r.os}`;
      assert(want === 'ok' ? r.ok : !r.ok && new RegExp(want, 'i').test(said), `want ${want}, got: ${said} ${JSON.stringify(r.checks?.filter((c) => !c.ok) ?? '')}`);
      return said;
    });
  }
  await row('a check changes nothing on the server', async () => nothingLeft(before));
}

// ─── setup, ports, firewall ───

if (ONLY.includes('setup')) {
  await wipe();
  const before = clean(await serverState());
  await row('setup works, then removal leaves nothing', async () => {
    const t0 = Date.now();
    const r = await setup('key');
    assert(r.ok, r);
    const took = Math.round((Date.now() - t0) / 1000);
    assert((await status()).state === 'working', await status());
    const gone = await answer('relay.remove');
    assert(gone.ok && gone.serverCleaned, gone);
    await nothingLeft(before);
    return `${took} s`;
  });
  for (const [name, closed, want] of [
    ['51820 closed', { udp: '51820' }, /51820/],
    ['only TCP open', { udp: '51820, 20000-20100' }, /51820/],
    ['only UDP open', { tcp: '20000-20100' }, /TCP/],
    ['node UDP closed', { udp: '20000-20100' }, /UDP/],
    ['one end closed', { tcp: '20100', udp: '20100' }, /20100/],
  ]) {
    await row(`provider firewall, ${name}: named, then opened and checked again`, async () => {
      await wipe();
      await wall(closed);
      const r = await setup('key');
      assert(!r.ok && want.test(r.error) && r.relay, r);
      await wall();
      const again = await answer('relay.recheck');
      assert(again.ok, again);
      return r.error;
    });
  }
  await row('the same setup twice, then with other ports', async () => {
    const one = await status();
    const r = await setup('key');
    assert(r.ok && r.relay.setupAt === one.relay.setupAt, r);
    const wide = await setup('key', '--ports 20000-20100,30000-30004');
    assert(wide.ok && wide.relay.ranges.length === 2, wide);
    return 'ok';
  });
  await row('a port taken on the server: TCP, UDP, localhost only', async () => {
    const said = [];
    for (const [cmd, port] of [['python3 -m http.server 20050', 20050], ["python3 -c \"import socket,time;s=socket.socket(2,2);s.bind(('',20060));time.sleep(99)\"", 20060], ['python3 -m http.server -b 127.0.0.1 20070', 20070]]) {
      await wipe();
      await root(`nohup ${cmd} >/dev/null 2>&1 </dev/null & echo $! > /run/nmtest.pid; sleep 1`);
      const r = await setup('key');
      await root('kill $(cat /run/nmtest.pid)');
      assert(!r.ok && r.error.includes(String(port)), r);
      said.push(r.error);
    }
    await nothingLeft(before);
    return said[0];
  });
  for (const bad of ['51800-51900', '80-90', '20004-20000', '1;reboot']) {
    await row(`ports ${bad} are refused`, async () => {
      const r = await setup('key', `--ports ${bad}`);
      assert(!r.ok, r);
      return r.error;
    });
  }
}

// ─── interrupted ───

if (ONLY.includes('interrupt')) {
  await wipe();
  const before = clean(await serverState());
  await row('SSH lost during the port check of a first setup: nothing stays, and the app does not show a relay', async () => {
    await wall({ udp: '20000-20100' }); // makes the check slow enough to hit
    const running = setup('key');
    await until('tunnel', 120_000, async () => /nmrelay0/.test(await root('ls /sys/class/net')), 1_000);
    await until('saved', 60_000, async () => /relay.json/.test(await homeState()), 500);
    await until('check runs', 60_000, async () => Number(await root(`nft list counter ip nmrelay probes | awk '/packets/ {print $2 + 1}'`)) >= 1, 500);
    await sleep(6_000);
    await root("sleep 0; pkill -f 'sshd: .*notty' || true").catch(() => {});
    const r = await running;
    await wall();
    if (r.relay) return `kept, with a reason: ${r.error}`;
    await nothingLeft(before);
    return r.error;
  });
  for (const [name, seen] of [
    ['on the server', async () => /nmrelay.key/.test(await root('ls /etc/wireguard 2>/dev/null || true'))],
    ['starting the helper', async () => /sentinel-relay/.test(await homeState())],
  ]) {
    await row(`app killed while ${name}: starts again, and the setup goes through`, async () => {
      await wipe();
      setup('key').catch(() => {});
      await until(name, 120_000, seen, 300);
      await app('kill');
      await app('start');
      const st = await status();
      const r = await setup('key');
      assert(r.ok, r);
      return `after the start: ${st.state}`;
    });
  }
}

// ─── deploys through the relay: pays only for a node users can reach ───

const deploy = async (name, port, extra = '', protocols = '--service wireguard') => {
  const started = await answer(`deploy.start --target local --moniker ${name} --gb 0.002 --hr 0.001 ${protocols} --port ${port} ${extra}`);
  if (!started.jobId) return { phase: 'refused', log: started.error };
  const { v } = await until('deploy', 900_000, async () => {
    const st = await call(`deploy.status ${started.jobId}`);
    return ['done', 'error', 'cancelled'].includes(st?.phase) ? { ...st, id: started.nodeId } : undefined;
  });
  return v;
};
const list = async () => (await call('nodes.list')).map((n) => n.moniker).sort();
/** Runs a deploy that must be stopped, and compares the wallet to the last unit. */
async function unpaid(name, port, want, extra) {
  const [before, had] = [await money(), await list()];
  const st = await deploy(name, port, extra);
  assert(st.phase !== 'done', `deployed and paid: ${st.message}`);
  assert(want.test(st.log), `unclear: ${st.log}`);
  await sleep(4_000);
  const after = await money();
  assert(same(before, after), { before, after });
  assert(same(had, await list()), 'a record stayed');
  return st.log;
}

if (ONLY.includes('deploy')) {
  await wall();
  if ((await status()).state !== 'working') assert((await setup('key', '--remember')).ok, 'no relay');
  const P = Number(arg('--port', '20000'));
  const block = `${P}-${P + 4}`;
  await row('pay: TCP closed at the provider', async () => {
    await wall({ tcp: block });
    try { return await unpaid('rl-tcp', P, /Nothing was paid/); } finally { await wall(); }
  });
  await row('pay: UDP closed at the provider', async () => {
    await wall({ udp: block });
    try { return await unpaid('rl-udp', P, /UDP.*Nothing was paid/s); } finally { await wall(); }
  });
  await row('pay: relay container stopped', async () => {
    await docker('stop', 'sentinel-relay');
    try { return await unpaid('rl-stop', P, /relay/i, `--host ${R.host}`); } finally { await docker('start', 'sentinel-relay'); await until('tunnel', 60_000, async () => (await status()).state === 'working'); }
  });
  await row('pay: a port outside the range that a service of the server uses is not taken from it', async () => {
    await root('nohup python3 -m http.server 31002 >/dev/null 2>&1 </dev/null & echo $! > /run/nmtest.pid; sleep 1');
    const page = () => fetch(`http://${R.host}:31002/`, { signal: AbortSignal.timeout(5_000) }).then((r) => r.status, (e) => e.message);
    try {
      assert((await page()) === 200, `the service did not answer before: ${await page()}`);
      const said = await unpaid('rl-taken', 31000, /31002/);
      assert((await page()) === 200, `the service of the server is cut off: ${await page()}`);
      return said;
    } finally {
      await root('kill $(cat /run/nmtest.pid)');
    }
  });
  await row('pay: open, address chosen by itself', async () => {
    const st = await deploy('rl-one', P);
    assert(st.phase === 'done' && !st.unreachable, st);
    const n = await call(`nodes.get ${st.id}`);
    assert(n.remoteUrl === R.host, n.remoteUrl);
    return `${st.message}, ${n.remoteUrl}`;
  });
}

/** Which node answers at the public address of the relay: undefined when nobody does. */
const who = (port) => sh('curl', ['-sk', '-m', '5', `https://${R.host}:${port}/v1/metadata`]).then((t) => JSON.parse(t).payload.node, () => undefined);
const relayed = async () => (await call('nodes.list')).filter((n) => n.remoteUrl === R.host && !n.removalStage && n.target === 'local');
const usersIn = async (nodes) => (await Promise.all(nodes.map(async (n) => (await who(n.port)) === n.nodePda))).every(Boolean);
const labels = async (nodes) => Promise.all(nodes.map(async (n) => (await call(`nodes.status ${n.id}`)).health.label));
const lines = async (since) => (await call('events.list --limit 60')).filter((e) => e.timestamp > since && /^Relay/.test(e.title)).map((e) => e.title);

// ─── real use through the relay: every protocol paid by users far away ───

const SIX = ['wireguard', 'amneziawg', 'v2ray', 'xray', 'openvpn', 'hysteria2'];
const box = (n) => n.containerName ?? `sentinel-sol-${n.id.slice(0, 12)}`;

if (ONLY.includes('use')) {
  await wall();
  if ((await status()).state !== 'working') assert((await setup('key', '--remember')).ok, 'no relay');
  const P = Number(arg('--port', '20000'));
  const keys = E.clientKeys ?? ['c1', 'c2'];
  let node = (await relayed()).find((n) => (n.serviceTypes ?? []).length === SIX.length);
  await row('pay: one node with all six protocols through the relay', async () => {
    if (node) return `already there: ${node.moniker}`;
    const before = await money();
    const st = await deploy('rx-all6', P, '', `--protocols ${SIX.join(',')}`);
    assert(st.phase === 'done' && /online/i.test(st.message ?? ''), st.log ?? st);
    const after = await money();
    node = await call(`nodes.get ${st.id}`);
    assert(node.remoteUrl === R.host, node.remoteUrl);
    assert(Math.abs(before.dvpn - after.dvpn - 1) < 1e-6, { before, after });
    return `${st.message}; paid ${(before.dvpn - after.dvpn).toFixed(6)} tDVPN, ${(before.sol - after.sol).toFixed(4)} SOL`;
  });
  assert(node, 'no node to use');
  await row('packet size: WireGuard and AmneziaWG fit the tunnel (1280, no padding)', async () => {
    const got = await docker('exec', box(node), 'sh', '-c', 'grep -hE "^(mtu|s4) " /root/.dvpnd/wireguard/config.toml /root/.dvpnd/amneziawg/config.toml');
    assert(same(got.split('\n').map((l) => l.trim()), ['mtu = 1280', 'mtu = 1280', 's4 = 0']), got);
    return got.replace(/\n/g, ', ');
  });
  for (const [i, proto] of SIX.entries()) {
    await row(`pay: a user far away on ${proto}, 5 MB down and up`, async () => {
      const out = await client(`cd ~ && bash six.sh ${keys[i % keys.length]} ${proto} ${node.nodePda}`);
      const down = /DOWN 206 5000000 [\d.]+ ([\d.]+)/.exec(out);
      const up = /UP 200 5000000 ([\d.]+)/.exec(out);
      assert(/CONNECTED/.test(out) && down && up, out.slice(-600));
      return `down ${(Number(down[1]) / 1e6).toFixed(2)} MB/s, up ${(Number(up[1]) / 1e6).toFixed(2)} MB/s`;
    });
    await sleep(7_000);
  }
  await row('10 users at once, each from an address of their own', async () => {
    const out = await client(`cd ~ && NODE=${node.nodePda} RELAY=${R.host} RELAY_INTERNAL=${R.internal} bash mass.sh 10 wireguard burst own`, 1_200_000);
    const c = /connected (\d+) \(first try (\d+)\)/.exec(out);
    const t = /down ok (\d+).*up ok (\d+)/s.exec(out);
    assert(c && Number(c[1]) === 10 && t && Number(t[1]) === 10 && Number(t[2]) === 10, out.slice(-800));
    return `connected 10 (first try ${c[2]}), all transfers ok; ${(/total down .*/.exec(out) ?? [''])[0]}`;
  });
}

// ─── OpenVPN carried nothing through the relay on Windows: which part drops it? ───

if (ONLY.includes('ovpn')) {
  const keys = E.clientKeys ?? ['c1', 'c2'];
  const node = (await relayed()).find((n) => (n.serviceTypes ?? [n.serviceType]).includes('openvpn'));
  assert(node, 'no OpenVPN node on the relay');
  // Packets the relay's helper and the node could not put together again, and what the user got.
  const counters = async () => {
    const one = async (box) => (await docker('exec', box, 'cat', '/proc/net/snmp')).split('\n').filter((l) => l.startsWith('Ip:'));
    const pick = ([head, vals]) => {
      const h = head.split(/\s+/), v = vals.split(/\s+/);
      return ['ReasmReqds', 'ReasmOKs', 'ReasmFails', 'FragCreates', 'InHdrErrors'].map((k) => `${k} ${v[h.indexOf(k)]}`).join(' ');
    };
    return `helper: ${pick(await one('sentinel-relay'))}; node: ${pick(await one(box(node)))}`;
  };
  const user = async () => {
    const out = await client(`cd ~ && bash six.sh ${keys[0]} openvpn ${node.nodePda}`);
    return `${/DOWN 206 5000000/.test(out) ? 'DATA' : 'NO DATA'} [${(out.match(/^(CONNECTED|DOWN|UP|IF|PROC|LOG) .*/gm) ?? []).join(' | ')}]`;
  };
  await row('openvpn diagnosis: as it is', async () => {
    const before = await counters();
    const got = await user();
    return `${got}; before ${before}; after ${await counters()}`;
  });
  await row('openvpn diagnosis: TCP segments inside the node capped so each tunnel packet fits the relay', async () => {
    // 1160 + 40 bytes of headers + about 70 of OpenVPN and UDP stays under the relay tunnel's 1340.
    const rule = 'nft add table ip nmmss && nft add chain ip nmmss f "{ type filter hook forward priority -150; }" && nft add rule ip nmmss f tcp flags syn tcp option maxseg size set 1160 && echo cap-set';
    const set = await docker('exec', box(node), 'sh', '-c', rule).catch((err) => `cap not set: ${err.message.split('\n')[0]}`);
    const got = await user();
    return `${set.trim()}; ${got}; ${await counters()}`;
  });
  await row('openvpn diagnosis: with the checksum rule of Macs inside the node', async () => {
    const rule = await docker('exec', box(node), 'sh', '-c', 'tc qdisc add dev eth0 clsact 2>&1; tc filter add dev eth0 ingress protocol ip matchall action csum ip4h tcp udp 2>&1; echo rule-set').catch((err) => `rule not set: ${err.message.split('\n')[0]}`);
    const got = await user();
    return `${rule.replace(/\n/g, ' ')}; ${got}; ${await counters()}`;
  });
}

// ─── the end of a run on a rented machine: nodes removed, and the machine stays until every bond is back ───

if (ONLY.includes('finish')) {
  await row('finish: every node removed, and every bond back on this wallet', async () => {
    const before = await money();
    const mine = (await call('nodes.list')).filter((n) => !n.removalStage);
    for (const n of mine) {
      const r = await answer(`nodes.remove ${n.id}`);
      assert(r?.ok !== false, r);
      await sleep(7_000);
    }
    const t = await until('bonds back', 120 * 60_000, async () => (await call('nodes.list')).length === 0, 60_000);
    const after = await money();
    return `${mine.length} nodes, all gone after ${Math.round(t.s / 60)} min; tDVPN ${before.dvpn} -> ${after.dvpn}, SOL ${before.sol} -> ${after.sol}`;
  });
}

// ─── more ways a deploy must not be paid ───

if (ONLY.includes('gate')) {
  const P = Number(arg('--port', '20040'));
  await wall();
  await row('pay: one UDP port of five closed', async () => {
    await wall({ udp: String(P + 3) });
    try { return await unpaid('rg-one', P, new RegExp(`UDP ${P + 3}\\b.*Nothing was paid`, 's')); } finally { await wall(); }
  });
  await row('pay: this connection\'s own address, which is blocked from outside', async () => unpaid('rg-own', P, /Nothing was paid/, `--host ${E.homeIp}`));
  await row('pay: a port a program here uses', async () => {
    await local(`nohup python3 -m http.server ${P + 1} >/dev/null 2>&1 </dev/null & echo $! > /run/nmtest.pid; sleep 1`);
    try { return await unpaid('rg-busy', P, new RegExp(String(P + 1))); } finally { await local('kill $(cat /run/nmtest.pid) || true'); }
  });
  await row('pay: the tunnel service of the server is stopped', async () => {
    await root('systemctl stop wg-quick@nmrelay0');
    try { return await unpaid('rg-stop', P, /Nothing was paid|relay/i, `--host ${R.host}`); } finally { await root('systemctl start wg-quick@nmrelay0'); }
  });
  await row('pay: the rules of the server are gone', async () => {
    await until('tunnel', 240_000, async () => (await status()).state === 'working');
    await root('nft delete table ip nmrelay');
    try { return await unpaid('rg-rules', P, /Nothing was paid|relay/i, `--host ${R.host}`); } finally { assert((await answer('relay.repair')).ok, 'repair'); }
  });
  await row('pay: ports past the end of the range, login not saved', async () => {
    const store = path.join(E.home, '.config/sentinel-node-manager-solana/store.json');
    const logins = await local(`jq -c '.sshVault // {}' '${store}'`);
    const put = async (value) => {
      await app('stop');
      await local(`jq --argjson v '${value}' '.sshVault = $v' '${store}' > /tmp/nmstore && cat /tmp/nmstore > '${store}'; rm -f /tmp/nmstore`);
      await app('start');
    };
    await put('{}');
    try { return await unpaid('rg-login', 20098, /log ?in|saved/i, `--host ${R.host}`); } finally { await put(logins); }
  });
  await row('pay: two deploys at once on the same ports pay for one node at most', async () => {
    const before = await money();
    const had = (await list()).length;
    const both = await Promise.all([deploy('rg-twin-a', P), deploy('rg-twin-b', P)]);
    const done = both.filter((b) => b.phase === 'done').length;
    const after = await money();
    assert(done === 1 && before.dvpn - after.dvpn === 1 && (await list()).length === had + 1, { done, before, after, said: both.map((b) => (b.log ?? '').slice(-200)) });
    return both.map((b) => `${b.phase}: ${(b.message ?? b.log ?? '').slice(-140)}`).join(' | ');
  });
}

/** Never `kill 0`: a stopped container has process number 0, and that ends this test itself. */
const crash = async () => {
  const pid = Number(await docker('inspect', '-f', '{{.State.Pid}}', 'sentinel-relay').catch((err) => console.log(`  (noted: ${err.message.split('\n')[0]})`)));
  if (pid > 1) await vm(`kill -9 ${pid}`);
};

// ─── breaking it: does the app say so, do all places agree, do users come back ───


const PICK = arg('--match') && new RegExp(arg('--match'));
async function broken(name, { hit, undo, heals = true, seen = /not connected|closed/i, backMs = 300_000, quiet = false }) {
  if (PICK && !PICK.test(name)) return;
  await row(`break: ${name}`, async () => {
    const nodes = await relayed();
    await until('healthy before', 240_000, async () => (await status()).state === 'working' && (await usersIn(nodes)) && (await labels(nodes)).every((l) => !/relay/i.test(l)));
    const since = new Date().toISOString();
    const said = [];
    await hit();
    if (!quiet) {
      const a = await until('the app notices', 300_000, async () => (await status()).state !== 'working', 5_000);
      const b = await until('every node says so', 120_000, async () => (await labels(nodes)).every((l) => seen.test(l)), 5_000).catch(async (err) => {
        throw new Error(`${err.message}; the app says ${(await status()).state}, the nodes say ${JSON.stringify(await labels(nodes))}`);
      });
      said.push(`noticed after ${a.s} s (${(await status()).state}), all nodes after ${a.s + b.s} s "${(await labels(nodes))[0]}"`);
    }
    if (undo) await undo();
    if (!heals) {
      const r = await answer('relay.recheck');
      assert(!r.ok && r.error, r);
      said.push(`check says: ${r.error}`);
      const fixed = await answer('relay.repair');
      assert(fixed.ok, fixed);
    }
    const back = await until('users back', backMs, () => usersIn(nodes), 2_000);
    said.push(`users back ${back.s} s ${heals ? 'after the cause was gone, by themselves' : 'after Repair'}`);
    await until('the app agrees again', 240_000, async () => (await status()).state === 'working' && (await labels(nodes)).every((l) => !/relay/i.test(l)), 5_000);
    if (!quiet) {
      await sleep(3_000);
      const wrote = await lines(since);
      for (const n of nodes) {
        const mine = wrote.filter((t) => t.endsWith(`: ${n.moniker}`)).reverse();
        assert(mine.length === 2 && /not connected/.test(mine[0]) && /again/.test(mine[1]), `Activity for ${n.moniker}: ${JSON.stringify(mine)}`);
      }
    }
    return said.join('; ');
  });
}

if (ONLY.includes('break')) {
  const helper = (...verb) => docker(...verb, 'sentinel-relay');
  // Run on its own (no paid use before it), nothing may have set the relay up: do so, with the ports the breaks expect.
  if ((await status()).state !== 'working') {
    const r = await setup('key', '--ports 20000-20100');
    console.log(`  (relay set up for the breaks: ${r.ok ? 'ok' : JSON.stringify(r).slice(0, 200)})`);
  }
  await broken('tunnel service stopped on the server', { hit: () => root('systemctl stop wg-quick@nmrelay0'), heals: false });
  await broken('all firewall rules of the server flushed', { hit: () => root('nft flush ruleset'), heals: false });
  await broken('relay reinstalled (nothing of it left on the server)', { hit: () => root('systemctl disable -q --now wg-quick@nmrelay0; nft delete table ip nmrelay 2>/dev/null; rm -f /etc/wireguard/nmrelay*'), heals: false });
  await broken('provider closes TCP', { hit: () => wall({ tcp: '20000-20100' }), undo: () => wall() });
  await broken('provider closes UDP', { hit: () => wall({ udp: '20000-20100' }), undo: () => wall() });
  await broken('provider closes 51820', { hit: () => wall({ udp: '51820' }), undo: () => wall() });
  await broken('server restarts', { quiet: true, hit: async () => { await root('systemd-run --on-active=1 systemctl reboot').catch(() => {}); await sleep(15_000); } });
  await broken('home line cut for 60 s', { quiet: true, hit: async () => { await line(true); await sleep(60_000); await line(false); } });
  await broken('home line cut for 5 min', { hit: () => line(true), undo: async () => { await sleep(220_000); await line(false); } });
  await broken('helper program crashes', { quiet: true, hit: () => crash() });
  await broken('helper container deleted', { hit: () => helper('rm', '-f'), heals: false });
  await broken('Docker restarts at home', { quiet: true, hit: () => host(OPS.dockerRestart) });
  if (OPS.vmKill) {
    // The nearest thing to a laptop's sleep a rented machine allows: Docker's VM is gone, then comes back.
    // Docker Desktop starts its machine again by itself, often before every node can show the gap: the measure is users back.
    await broken('Docker\'s machine stopped, then started', { quiet: true, hit: () => host(OPS.vmKill), undo: () => host(OPS.dockerStart), backMs: 600_000 });
  }
  await broken('a node restarts', { quiet: true, hit: async () => { const r = await answer(`nodes.restart ${(await relayed())[0].id}`); assert(r?.ok !== false, r); } });
  await broken('nodes swap their container addresses', { quiet: true, hit: async () => {
    const names = (await relayed()).map((n) => n.containerName ?? `sentinel-sol-${n.id.slice(0, 12)}`);
    await docker('stop', '-t', '5', ...names);
    for (const n of [...names].reverse()) {
      await docker('start', n);
      await sleep(1_000);
    }
  } });
  await broken('app closed and opened', { quiet: true, hit: async () => {
    const nodes = await relayed();
    await app('kill');
    // Users must stay in for the whole time the app is closed; when they do not, say what Docker shows.
    const seen = [];
    for (let i = 0; i < 6; i += 1) {
      // One lost answer on the way out and back in is not a user out: three tries before it counts.
      const ins = await Promise.all(nodes.map(async (n) => (await who(n.port)) ?? (await who(n.port)) ?? who(n.port)));
      seen.push(ins.map((x) => (x ? 'in' : 'out')).join(','));
      if (!ins.every(Boolean)) {
        const boxes = await docker('ps', '-a', '--format', '{{.Names}} {{.Status}}').catch((err) => err.message);
        await app('start');
        throw new Error(`users are out while the app is closed: ${seen.join(' ')}; Docker shows ${boxes.replace(/\n/g, ' | ')}`);
      }
      await sleep(5_000);
    }
    await app('start');
  } });
}

// ─── a random walk: whatever happened before, the app and the users agree, and Repair always brings it back ───

if (arg('--walk')) {
  let seed = Number(arg('--walk'));
  const steps = Number(arg('--steps', '60'));
  const rnd = (n) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return Math.floor((seed / 2147483648) * n);
  };
  const cut = line;
  const nodes = await relayed();
  const moves = {
    'close TCP': () => wall({ tcp: '20000-20100' }),
    'close UDP': () => wall({ udp: '20000-20100' }),
    'close 51820': () => wall({ udp: '51820' }),
    'open all': () => wall(),
    'cut the line': () => cut(true),
    'mend the line': () => cut(false),
    'flush the rules': () => root('nft flush ruleset'),
    'stop the tunnel service': () => root('systemctl stop wg-quick@nmrelay0'),
    'start the tunnel service': () => root('systemctl start wg-quick@nmrelay0 || true'),
    'crash the helper': () => crash(),
    'stop the helper': () => tolerate(docker('stop', '-t', '2', 'sentinel-relay')),
    'delete the helper': () => tolerate(docker('rm', '-f', 'sentinel-relay')),
    'restart a node': () => docker('restart', '-t', '3', box(nodes[rnd(nodes.length)])),
    'restart the app': async () => { await app('kill'); await app('start'); },
    check: () => answer('relay.recheck'),
    repair: () => answer('relay.repair'),
    'check and repair at once': () => Promise.all([answer('relay.recheck'), answer('relay.repair')]),
  };
  const names = Object.keys(moves);
  const history = [];
  const before = await money();
  await row(`walk ${arg('--walk')}: ${steps} steps`, async () => {
    for (let i = 0; i < steps; i++) {
      const name = names[rnd(names.length)];
      history.push(name);
      console.log(`${new Date().toISOString().slice(11, 19)} ${i + 1} ${name}`);
      const said = await moves[name]();
      if (said?.ok === true && name === 'check' && !(await root('nft list tables')).includes('nmwall')) assert(await until('users in', 60_000, () => usersIn(nodes)).catch(() => false), `check said ok, users are out. ${history.join(' > ')}`);
      if (said?.ok === false) assert(said.error && !/undefined|\[object|TypeError/.test(said.error), `unclear answer "${said.error}". ${history.join(' > ')}`);
      // Every few steps the app must come to the same answer as the users.
      if (i % 4 === 3) {
        let seen;
        await until('agree', 280_000, async () => {
          // The page of a node is TCP: with UDP closed it loads, and still nobody can use the tunnel protocols.
          const udpShut = /udp dport \{ 20000/.test(await root('nft list table ip nmwall 2>/dev/null || true').then((t) => t.replace(/20000-20100/, '{ 20000')));
          seen = { users: !udpShut && (await usersIn(nodes)), state: (await status()).state };
          return seen.users === (seen.state === 'working');
        }, 6_000).catch(() => { throw new Error(`app and users disagree: ${JSON.stringify(seen)}. ${history.join(' > ')}`); });
      }
      if (i % 12 === 11) {
        await wall();
        await cut(false);
        const r = await answer('relay.repair');
        assert(r.ok, `repair: ${r.error}. ${history.join(' > ')}`);
        await until('users back after repair', 90_000, () => usersIn(nodes)).catch(() => { throw new Error(`users stay out after Repair. ${history.join(' > ')}`); });
        history.push('REPAIRED');
      }
    }
    assert(same(before, await money()), { before, after: await money() });
    return `${history.filter((h) => h === 'REPAIRED').length} repairs, nothing spent`;
  });
  await wall();
  await cut(false);
}

// ─── removal with nodes on the relay. They come back on it afterwards with relay.useFor ───

if (ONLY.includes('remove')) {
  const home = E.homeIp;
  await row('remove: Docker off changes nothing', async () => {
    const nodes = await relayed();
    await host(OPS.dockerStop);
    const r = await answer('relay.remove');
    await host(OPS.dockerStart);
    await until('Docker back', 600_000, () => docker('info', '--format', '{{.OSType}}').then(() => true, () => false), 5_000);
    assert(!r.ok && /Docker/.test(r.error), r);
    await until('users still in', 120_000, () => usersIn(nodes));
    return r.error;
  });
  await row('remove: server does not answer, then only here', async () => {
    const nodes = await relayed();
    await root('systemctl stop ssh ssh.socket 2>/dev/null; (sleep 200; systemctl start ssh) >/dev/null 2>&1 </dev/null &').catch(() => {});
    const r = await answer('relay.remove');
    assert(!r.ok && r.serverFailed, r);
    assert(await usersIn(nodes), 'users were cut off by a removal that did not happen');
    return r.error;
  });
  await row('remove: every node gets this connection\'s address back, on chain too, and nothing stays', async () => {
    const nodes = await relayed();
    await until('server answers', 260_000, () => root('echo yes').catch(() => ''));
    const r = await answer('relay.remove');
    assert(r.ok && r.moved === nodes.length, r);
    for (const n of nodes) {
      const now = await call(`nodes.get ${n.id}`);
      assert(now.remoteUrl === home, `${n.moniker}: ${now.remoteUrl}`);
      const chain = JSON.stringify(await call(`nodes.chain ${n.id}`));
      assert(chain.includes(home) && !chain.includes(R.host), `${n.moniker} on chain: ${chain.slice(0, 200)}`);
      await sleep(7_000);
    }
    await nothingLeft(E.clean ?? '');
    return `${r.moved} nodes moved`;
  });
  await row('remove: set up again, and every node moves back to the relay', async () => {
    const nodes = (await call('nodes.list')).filter((n) => n.remoteUrl === home && !n.removalStage);
    assert((await setup('key', '--remember')).ok, 'no relay');
    for (const n of nodes) {
      const r = await answer(`relay.useFor ${n.id}`);
      assert(r.ok, r);
      await sleep(7_000);
    }
    await until('users in', 120_000, () => usersIn(nodes));
    return `${nodes.length} nodes`;
  });
}

cli?.close();
if (arg('--out')) await fs.writeFile(arg('--out'), JSON.stringify({ at: new Date().toISOString(), results }, null, 2));
const bad = results.filter((r) => r.status === 'FAIL').length;
console.log(`\n${results.length - bad} passed, ${bad} failed`);
process.exit(bad ? 1 : 0);

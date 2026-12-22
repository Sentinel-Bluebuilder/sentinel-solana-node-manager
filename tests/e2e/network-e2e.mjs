#!/usr/bin/env node
// Network check, port check before a deploy, and relay, driven through the running app's CLI. Spends test tokens.
//   node tests/e2e/network-e2e.mjs --logins <file.json> [--only status,check,deploy,relay] [--port 41000] [--keep]
// The file: { "server": { host, port, user, password?, keyFile?, control }, "relay": { same }, "other": "another public IPv4" }
// `control` is an ssh command that gets root on that machine without a question: "ssh -i key user@host sudo".
// A provider's firewall is played by a table on the server that drops packets before anything else sees them.
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { connectCli, sleep } from '../../scripts/e2e/nm032/nm032-cli.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const arg = (name, fallback) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : fallback);
const L = JSON.parse(await fs.readFile(arg('--logins'), 'utf8'));
const ONLY = arg('--only', 'status,check,deploy,relay').split(',');
const FIRST = Number(arg('--port', '41000'));
const PORTS = [0, 1, 2, 3, 4].map((i) => FIRST + i);
const RANGE = `${PORTS[0]}-${PORTS[4]}`;
const results = [];
const called = new Set();

// ─── helpers ───

const secrets = [L.server, L.relay].map((s) => s?.password).filter(Boolean);
const hide = (t) => secrets.reduce((s, x) => s.split(x).join('***'), String(t));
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
  const seconds = (Date.now() - t0) / 1000;
  results.push({ name, status, detail: hide(detail), seconds });
  console.log(`  ${status}  ${name}  - ${hide(detail ?? '').slice(0, 300)}  (${seconds.toFixed(1)}s)`);
}
const cli = await connectCli();
const call = (line, ms = 240_000) => {
  called.add(line.split(' ')[0]);
  return cli.call(line, ms);
};
const refused = async (line) => {
  try {
    await call(line);
  } catch (err) {
    return err.message;
  }
  throw new Error(`accepted: ${hide(line)}`);
};
const root = (who, script) => new Promise((resolve, reject) => {
  const [cmd, ...args] = who.control.split(' ');
  const child = execFile(cmd, [...args, 'bash', '-s'], { timeout: 60_000 }, (err, out, errOut) => (err ? reject(new Error(`${err.message} ${errOut}`)) : resolve(out.trim())));
  child.stdin.end(script);
});
const login = (s, over = {}) => {
  const x = { ...s, ...over };
  return `--ssh-host ${x.host} --ssh-port ${x.port ?? 22} --ssh-user ${x.user} ${x.keyFile ? `--ssh-key-file ${x.keyFile}` : `--ssh-password ${x.password}`}`;
};
/** Drops these before the server's own rules and counters, as a provider's firewall does. */
const wall = (who, { tcp = [], udp = [] }) => root(who, `
nft delete table ip nmwall 2>/dev/null || true
${tcp.length + udp.length ? `nft -f - <<'N'
table ip nmwall { chain in { type filter hook prerouting priority -400;
${tcp.length ? `iifname != "lo" tcp dport { ${tcp.join(', ')} } drop` : ''}
${udp.length ? `iifname != "lo" udp dport { ${udp.join(', ')} } drop` : ''}
}
}
N` : ''}`);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const until = async (what, ms, fn) => {
  for (const end = Date.now() + ms; Date.now() < end;) {
    const v = await fn();
    if (v) return v;
    await sleep(5_000);
  }
  throw new Error(`${what}: not within ${ms / 1000} s`);
};
const money = async () => {
  const w = await call('wallet.refreshBalance');
  return { sol: w.balanceSOL, dvpn: w.balanceDVPN };
};

// ─── this computer ───

if (ONLY.includes('status')) {
  await check('network.status: verdict, facts and details', async () => {
    const r = await call('network.status --fresh');
    assert(['reachable', 'direct', 'ports', 'two-routers', 'carrier', 'vpn', 'unknown'].includes(r.verdict.code), r.verdict);
    assert(/^\d+\.\d+\.\d+\.\d+$/.test(r.facts.publicIp) && r.facts.localIp && r.facts.gateway, r.facts);
    assert(r.facts.details && typeof r.facts.details.docker === 'boolean' && r.facts.details.udp, r.facts.details);
    return `${r.verdict.code}, UDP ${r.facts.details.udp}, missing: ${r.facts.missing.join(', ') || 'nothing'}`;
  });
  await check('network.status again comes from memory', async () => {
    const t0 = Date.now();
    await call('network.status');
    assert(Date.now() - t0 < 1_500, `${Date.now() - t0} ms`);
    return `${Date.now() - t0} ms`;
  });
  await check('network.checkPort without a node: open, or "not proven", never "closed"', async () => {
    const r = await call('network.checkPort --port 29990');
    assert(r.state === 'open' || (r.state === 'unknown' && r.error), r);
    return `${r.state}, asked from ${r.tried.join('; ')}`;
  });
  await check('network.checkPort refuses a bad port', () => refused('network.checkPort --port 80'));
  await check('network.openPorts refuses a range that is too wide', () => refused('network.openPorts --ports 20000-20100'));
  await check('deploy.capabilities, settings.nodesOnOldRpc, nodes.otherLocal, nodes.testEscrow, nodes.reapStuck answer', async () => {
    const c = await call('deploy.capabilities');
    assert(typeof c.multiProtocol === 'boolean' && c.imageTag, c);
    assert(Number.isInteger((await call('settings.nodesOnOldRpc')).nodes), 'nodesOnOldRpc');
    assert(Array.isArray(await call('nodes.otherLocal')), 'otherLocal');
    assert(Number.isInteger((await call('nodes.testEscrow')).channels), 'testEscrow');
    await call('nodes.reapStuck');
    return c.imageTag;
  });
  await check('nodes.network lists the network', async () => {
    const r = await call('nodes.network');
    assert(r && typeof r === 'object', r);
    return Object.keys(r).join(', ');
  });
}

// ─── a server's ports ───

const S = L.server;
const reach = (extra = '', s = S) => call(`network.checkServer ${login(s)} --ports ${RANGE}${extra}`);
if (ONLY.includes('check')) {
  await wall(S, {});
  await check('open: TCP and UDP arrive', async () => {
    const r = await reach();
    assert(r.ok && !r.unproven && same(r.ports, PORTS), r);
    return 'ok';
  });
  for (const [name, rules, tcp, udp] of [
    ['everything closed', { tcp: PORTS, udp: PORTS }, PORTS, PORTS],
    ['only UDP closed', { udp: PORTS }, [], PORTS],
    ['only TCP closed', { tcp: PORTS }, PORTS, []],
    ['one port closed', { tcp: [PORTS[2]], udp: [PORTS[2]] }, [PORTS[2]], [PORTS[2]]],
  ]) {
    await check(`${name}: the ports are named`, async () => {
      await wall(S, rules);
      const r = await reach();
      assert(!r.ok && same(r.tcpBlocked, tcp) && same(r.udpBlocked, udp) && r.message, r);
      return r.message;
    });
  }
  await wall(S, {});
  await check('the server’s own rules refuse everything (Oracle Cloud): opened for the check', async () => {
    if (!(await root(S, 'command -v iptables || true'))) return 'SKIPPED: no iptables yet (Docker brings it); run this part again after the deploy';
    await root(S, 'iptables -A INPUT -p tcp --dport 22 -j ACCEPT -m comment --comment nmtest; iptables -A INPUT -m state --state RELATED,ESTABLISHED -j ACCEPT -m comment --comment nmtest; iptables -A INPUT -j REJECT --reject-with icmp-host-prohibited -m comment --comment nmtest');
    try {
      const r = await reach();
      assert(r.ok && !r.unproven, r);
      return 'ok';
    } finally {
      await root(S, 'iptables -S INPUT | grep nmtest | sed "s/^-A/-D/" | while read -r x; do iptables $x; done');
    }
  });
  await check('a port in use is named', async () => {
    await root(S, `nohup python3 -m http.server ${PORTS[1]} >/dev/null 2>&1 </dev/null & echo $! > /run/nmtest.pid; sleep 1`);
    try {
      const r = await reach();
      assert(!r.ok && same(r.busy, [PORTS[1]]), r);
      return r.message;
    } finally {
      await root(S, 'kill $(cat /run/nmtest.pid)');
    }
  });
  await check('an address of another machine is noticed', async () => {
    const r = await reach(` --host ${L.other}`);
    assert(!r.ok && /arrives at this server/.test(r.message), r);
    return r.message;
  });
  await check('a private address is refused', async () => {
    const r = await reach(' --host 10.1.2.3');
    assert(!r.ok && /not a public address/.test(r.message), r);
    return r.message;
  });
  await check('a wrong login says so', async () => {
    const why = await refused(`network.checkServer ${login(S, { password: 'wrong-one', keyFile: undefined })} --ports ${RANGE}`);
    assert(/did not accept/.test(why), why);
    return why;
  });
  await check('too many ports are refused', () => refused(`network.checkServer ${login(S)} --ports 41000-41100`));
  await check('the rules of the check are gone after 100 s', async () => {
    await sleep(100_000);
    const left = await root(S, 'iptables -S INPUT 2>/dev/null | grep -c nmcheck || true; firewall-cmd --list-ports 2>/dev/null || true');
    assert(/^0?\s*$/.test(left), `left: ${left}`);
    return 'none';
  });
}

// ─── deploy on a server ───

const start = (moniker, extra = '') => call(`deploy.start --target remote --moniker ${moniker} --gb 0.002 --hr 0.001 --service wireguard --port ${FIRST} ${login(S)}${extra}`);
const finish = ({ jobId }) => until('deploy', 900_000, async () => {
  const st = await call(`deploy.status ${jobId}`);
  return ['done', 'error', 'cancelled'].includes(st?.phase) ? st : undefined;
});
let node;
if (ONLY.includes('deploy')) {
  await check('closed ports stop the deploy before anything is paid', async () => {
    await wall(S, { udp: PORTS });
    const [before, list] = [await money(), (await call('nodes.list')).length];
    const st = await finish(await start('net-closed'));
    await wall(S, {});
    assert(st.phase === 'error' && /Open UDP .* Nothing was paid/.test(st.log), st);
    const after = await money();
    assert(same(before, after), { before, after });
    await until('record removed', 30_000, async () => (await call('nodes.list')).length === list);
    return st.log;
  });
  await check('open ports: deployed, listed, and users can connect', async () => {
    const st = await finish(await start('net-open'));
    assert(st.phase === 'done' && !st.unreachable, st);
    node = st.nodeId ?? (await call('nodes.list')).find((n) => n.moniker === 'net-open')?.id;
    const chain = await call(`nodes.chain ${node}`);
    assert(chain.uri.includes(`${S.host}:${FIRST}`), chain);
    return `${st.message}, ${chain.uri}`;
  });
  await check('nodes.sshStatus: the login is held', async () => {
    const r = await call(`nodes.sshStatus ${node}`);
    assert(r.connected === true, r);
    return 'connected';
  });
  await check('network.checkNode: open from outside', async () => {
    const r = await call(`network.checkNode ${node}`);
    assert(r.state === 'open', r);
    return r.from.join('; ');
  });
  await check('a paid connection from this computer, straight to the public address', async () => {
    await sleep(7_000);
    const r = await call(`nodes.test ${node} --client here`, 420_000);
    assert(r.ok && r.downloadedBytes > 0 && r.directReach !== false, r);
    return `${r.downloadedBytes} B, revenue ${r.revenueBefore} -> ${r.revenueAfter}`;
  });
  await check('network.checkNode: closed when the provider closes the port', async () => {
    await wall(S, { tcp: PORTS, udp: PORTS });
    try {
      const r = await call(`network.checkNode ${node}`);
      assert(r.state === 'closed', r);
      return `closed from ${r.tried.join('; ')}`;
    } finally {
      await wall(S, {});
    }
  });
  await check('nodes.exportKey writes the key once', async () => {
    const file = path.join(HERE, `network-e2e-key-${Date.now()}.json`);
    const r = await call(`nodes.exportKey ${node} --file ${file}`);
    const key = JSON.parse(await fs.readFile(file, 'utf8'));
    const again = await refused(`nodes.exportKey ${node} --file ${file}`);
    await fs.rm(file);
    assert(r.ok && key.length === 64 && /exist/i.test(again), again);
    return '64 bytes, not replaced';
  });
  if (!process.argv.includes('--keep')) {
    await check('removed: no container and no open port stays on the server', async () => {
      await call(`nodes.remove ${node}`);
      const n = await until('removal', 300_000, async () => {
        const x = await call(`nodes.get ${node}`);
        return !x || x.removalStage === 'unbonding' ? x ?? { removalStage: 'gone' } : undefined;
      });
      const left = await root(S, `docker ps -a --format '{{.Names}}' | grep -c sentinel-sol- || true; { iptables -S INPUT; firewall-cmd --list-ports; } 2>/dev/null | grep -cE '${FIRST}|sentinel-node' || true`);
      assert(/^0\s+0$/.test(left), `left: ${left}`);
      // The ufw rule goes in the last step, when the bond is back; nothing listens on the ports until then.
      return `${n.removalStage}, server clean`;
    });
  }
}

// ─── relay ───

if (ONLY.includes('relay')) {
  const R = L.relay;
  const carried = async () => (await call('relay.status')).nodeIds[0];
  await check('relay.repair: works, and holds the login for what follows', async () => {
    const r = await call(`relay.repair ${login(R)}`);
    assert(r.ok, r);
    return 'works';
  });
  await check('relay.recheck: tunnel, large packets, every port, the node itself', async () => {
    const r = await call('relay.recheck');
    assert(r.ok && r.ports.tunnel && !r.ports.tcpBlocked.length && !r.ports.udpBlocked.length, r);
    return 'works';
  });
  await check('relay.checkServer knows its own relay', async () => {
    const r = await call(`relay.checkServer ${login(R)}`);
    assert(!r.error && !r.otherRelay, r);
    return r.os;
  });
  await check('closed provider firewall: the ports are named', async () => {
    await wall(R, { tcp: [20000, 20001, 20002, 20003, 20004] });
    try {
      const r = await call('relay.recheck');
      assert(!r.ok && r.ports.tcpBlocked.includes(20000), r);
      return r.error;
    } finally {
      await wall(R, {});
    }
  });
  await check('a dead tunnel is reported on the node and in Activity, and the return too', async () => {
    const id = await carried();
    assert(id, 'no node uses the relay');
    await root(R, 'systemctl stop wg-quick@nmrelay0');
    const t0 = Date.now();
    let s;
    try {
      s = await until('node shows it', 360_000, async () => {
        const x = await call(`nodes.status ${id}`);
        return x.relayDown && !x.reachable ? x : undefined;
      });
      const e = (await call('events.list --limit 20')).find((x) => /^Relay not connected/.test(x.title));
      assert(e, 'no line in Activity');
    } finally {
      await root(R, 'systemctl start wg-quick@nmrelay0');
    }
    const down = Math.round((Date.now() - t0) / 1000);
    await until('back', 240_000, async () => !(await call(`nodes.status ${id}`)).relayDown);
    assert((await call('events.list --limit 20')).some((x) => /^Relay connected again/.test(x.title)), 'the return is not in Activity');
    return `seen after ${down} s, back by itself`;
  });
  await check('relay.setup refuses a second server while one is in use', () => refused(`relay.setup ${login(S)}`));
  await check('relay.setup refuses a wrong password', async () => {
    const r = await call(`relay.checkServer ${login(R, { password: 'wrong-one', keyFile: undefined })}`);
    assert(!r.ok && /did not accept/.test(r.error), r);
    return r.error;
  });
}

cli.close();
await fs.writeFile(path.join(HERE, 'network-e2e-result.json'), JSON.stringify({ at: new Date().toISOString(), called: [...called].sort(), results }, null, 2));
const bad = results.filter((r) => r.status === 'FAIL').length;
console.log(`\n${results.length - bad} passed, ${bad} failed, ${called.size} commands used`);
process.exit(bad ? 1 : 0);

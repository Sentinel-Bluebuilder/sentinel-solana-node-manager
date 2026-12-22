#!/usr/bin/env node
// Every option of every CLI command: left out, without a value, unknown, surplus, bad and allowed values.
// Use an app profile WITHOUT nodes and with an unfunded wallet: nothing here may reach the chain.
//   node tests/e2e/cli-args.mjs            (the app's CLI server must be on)
// The arguments come from docs/CLI.md, which tests/unit/cli-docs.test.ts keeps equal to the registry.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { connectCli } from '../../scripts/e2e/nm032/nm032-cli.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUT = path.join(ROOT, 'tests', 'e2e', 'cli-args-result.json');
const NO_NODE = '00000000-0000-4000-8000-000000000000';
const ADDR = 'EPEAwK8KqtcN4NzeEQGFL7XHCkv8dBL7uzjBMNavNDtL'; // a node address
const WALLET = '9enW4xCJrmytnEC6VsJYPbcT2ng3QTUwUkAHSrKR9Xrj'; // a wallet address
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'cli-args-'));
const file = async (name, text) => {
  const p = path.join(tmp, name);
  await fs.writeFile(p, text, { mode: 0o600 });
  return p.split(path.sep).join('/');
};

// ─── the commands and their arguments, from the reference ───

const docs = (await fs.readFile(path.join(ROOT, 'docs', 'CLI.md'), 'utf8')).replace(/\r\n/g, '\n');
const commands = [...docs.matchAll(/^### `([\w.]+)`\n([\s\S]*?)(?=^#{1,3} |(?![\s\S]))/gm)].map(([, name, body]) => {
  const table = body.split('| Argument | Required | Meaning |')[1]?.split('\n\n')[0] ?? '';
  const args = [...table.matchAll(/^\| `(--)?<?([\w-]+)>?` \| ([^|]+) \| (.*) \|$/gm)].map((m) => ({
    name: m[2], flag: Boolean(m[1]), required: m[3].trim() === 'yes',
  }));
  return { name, args };
});
// Yes/no options, read from the app's own registry (`kind: 'bool'`), so a new one is never taken for an option that
// needs a value (CI 12-21: --memory-hardware and --fresh were missing from a list kept here).
const registry = await fs.readFile(path.join(ROOT, 'src', 'main', 'services', 'cli-registry.ts'), 'utf8');
const BOOL = new Set([...registry.matchAll(/name: '([\w-]+)',\s*kind: 'bool'/g)].map((m) => m[1]));
if (!BOOL.has('dry-run') || !BOOL.has('fresh')) throw new Error(`yes/no options not found in cli-registry.ts (${[...BOOL].join(', ')})`);

// A value that passes the argument check, so that only the argument under test is wrong.
const VALUE = {
  nodeId: NO_NODE, node: NO_NODE, nodeAddress: ADDR, jobId: 'no-such-job', state: 'on', id: 'no-such-session',
  json: "'{}'", mnemonic: '"not a phrase"', file: `"${tmp}/missing.json"`, to: ADDR, amount: '1', text: 'x', target: 'local',
  ports: '41000-41001', password: 'not-the-password', moniker: 'args-test', gb: '0.002', hr: '0.001', port: '20000', host: '192.0.2.1', username: 'nobody', 'ssh-host': '192.0.2.1',
  'node-key': 'separate', job: 'wallet=60', seconds: '10', service: 'wireguard', protocols: 'wireguard,v2ray', format: 'txt', window: '24h',
};

// ─── run and judge ───

const cli = await connectCli();
const results = [];
const UGLY = /getLogs|[Ss]imulation|undefined|TypeError|Cannot read|\[object|ENOENT|EISDIR|at .*\.js:\d+|NaN/;
async function send(line, timeoutMs = 60_000) {
  const t0 = Date.now();
  try {
    const r = await cli.run(line, timeoutMs);
    let body;
    try {
      body = JSON.parse(r.text || 'null');
    } catch (err) {
      if (!(err instanceof SyntaxError)) throw err;
      body = r.text;
    }
    const refused = !r.ok || body?.ok === false;
    return { refused, error: r.error || body?.error || body?.message || '', body, ms: Date.now() - t0 };
  } catch (err) {
    return { refused: false, hung: true, error: err.message, ms: Date.now() - t0 };
  }
}
function record(kind, line, pass, why) {
  const safe = line.split(tmp.split(path.sep).join('/')).join('<tmp>');
  results.push({ kind, line: safe, pass, reply: String(why).slice(0, 400) });
  if (!pass) console.log(`  FAIL  [${kind}] ${safe}\n        ${String(why).slice(0, 300)}`);
}
async function refuse(kind, line, expect) {
  const r = await send(line);
  const clear = r.refused && r.error && !UGLY.test(r.error) && (!expect || expect.test(r.error));
  record(kind, line, Boolean(clear), r.hung ? `no answer: ${r.error}` : r.refused ? r.error : `accepted: ${JSON.stringify(r.body)?.slice(0, 200)}`);
}
async function accept(kind, line, test = () => true) {
  const r = await send(line);
  const good = !r.refused && !r.hung && test(r.body);
  record(kind, line, Boolean(good), r.error || JSON.stringify(r.body) || '(no value)');
  return r.body;
}

// ─── the same five questions for every command ───

// What the arguments need around them: deploy.start one protocol option, --ssh-… options a server and a login.
const around = (c, tested) => {
  const has = (n) => c.args.some((a) => a.name === n);
  const out = [];
  if (c.name === 'deploy.start' && !['service', 'protocols'].includes(tested)) out.push('--service wireguard');
  if (c.name !== 'deploy.start' && has('ssh-password')) {
    if (!c.args.find((a) => a.name === 'ssh-host').required && tested !== 'ssh-host') out.push('--ssh-host 192.0.2.1');
    if (tested !== 'ssh-password') out.push('--ssh-password x');
  }
  return out.length ? ` ${out.join(' ')}` : '';
};
const lineOf = (c, skip) => [c.name, ...c.args.filter((a) => a.required && a.name !== skip).map((a) => (a.flag ? `--${a.name} ${VALUE[a.name]}` : VALUE[a.name]))].join(' ');
for (const c of commands) {
  for (const a of c.args) if (a.required && VALUE[a.name] === undefined) throw new Error(`no sample value for ${c.name} ${a.name}`);
  await refuse('unknown option', `${lineOf(c)} --no-such-option 1`, /Unknown flag/);
  // poll.set/reset/run take any number of jobs: one more is a wrong job, not one too many.
  if (c.name.startsWith('poll.') && c.args.some((a) => a.name === 'job')) await refuse('unknown job', `${c.name} one-too-many`);
  else await refuse('surplus argument', `${c.name} ${c.args.filter((a) => !a.flag).map((a) => VALUE[a.name]).join(' ')} one-too-many`, /Too many arguments/);
  for (const a of c.args) {
    if (a.required) await refuse('missing argument', lineOf(c, a.name) + around(c, a.name), a.flag && c.name !== 'nodes.backupMnemonic' ? new RegExp(a.name, 'i') : undefined);
    if (a.flag && !BOOL.has(a.name)) await refuse('option without a value', `${lineOf(c, a.name)}${around(c, a.name)} --${a.name}`, c.name === 'nodes.backupMnemonic' ? undefined : new RegExp(a.name, 'i'));
    if (BOOL.has(a.name)) await refuse('bad yes/no value', `${lineOf(c)}${around(c, a.name)} --${a.name}=perhaps`, new RegExp(a.name, 'i'));
  }
  // Every node command, nodes.get included, refuses an id the connected wallet does not own (owner 12-14: a wallet
  // sees only its own nodes), with one message.
  // relay.useFor first says that no relay is set up, which is as true and as clear.
  if (c.args.some((a) => a.required && ['nodeId', 'node'].includes(a.name))) await refuse('unknown node id', lineOf(c), c.name === 'relay.useFor' ? undefined : /Node not found in the connected wallet/);
}
await refuse('unknown command', 'nodes.teleport', /Unknown command/);
await refuse('open quote', 'wallet.qrSvg --text "abc', /quote/);

// ─── bad values ───

const badNumber = ['abc', '-1', '1e999'];
const D = 'deploy.start --target local --moniker args-test --gb 0.002 --hr 0.001 --service wireguard --port 20000';
const bad = [
  ...['1h', '30', 'ALL'].flatMap((v) => ['summary', 'nodes', 'payouts', 'export'].map((c) => `earnings.${c} --range ${v}`)),
  'earnings.summary --split planet', 'earnings.export --what everything', `earnings.summary --nodeId ${NO_NODE}`,
  'earnings.payments --range 1h', 'earnings.payments --type cash',
  ...['1h', '30', 'ALL'].flatMap((v) => ['summary', 'nodes', 'users', 'sessions', 'export'].map((c) => `usage.${c} --range ${v}`)),
  'usage.summary --split planet', 'usage.summary --measure weight', 'usage.export --what everything', 'usage.users --sort height', 'usage.sessions --user nonsense',
  ...['summary', 'nodes', 'users', 'sessions', 'months', 'export'].flatMap((c) => ['--payment cash', '--protocol telnet', '--hosting moon', '--country Germany'].map((o) => `usage.${c} ${o}`)),
  ...['users', 'sessions'].flatMap((c) => ['--limit abc', '--limit -5', '--offset abc', '--offset -1'].map((o) => `usage.${c} ${o}`)),
  `nodes.setHost ${NO_NODE} --host 192.0.2.1`, `nodes.setHost ${NO_NODE} --host "not a host"`,
  'poll.set wallet', 'poll.set wallet=abc', 'poll.set wallet=1', 'poll.set wallet=99999', 'poll.set wallet=60 nodes=1', 'poll.set moon=60', 'poll.reset moon', 'poll.run network', 'poll.run moon',
  'poll.watch --seconds 9', 'poll.watch --seconds 3601', 'poll.watch --seconds abc',
  'events.list --limit abc', 'events.list --limit -5',
  ...['2h', '24'].map((v) => `nodes.history ${NO_NODE} --window ${v}`),
  `nodes.exportLogs ${NO_NODE} --format pdf`, `nodes.exportLogs ${NO_NODE} --format txt --lines notjson`,
  `nodes.setHns ${NO_NODE} maybe`, `nodes.setProtocol ${NO_NODE} --service telnet`,
  `nodes.setProtocols ${NO_NODE} --protocols wireguard,telnet`, `nodes.setProtocols ${NO_NODE} --protocols wireguard,wireguard`,
  `nodes.test ${NO_NODE} --client moon`, `nodes.test ${NO_NODE} --service telnet`,
  ...badNumber.flatMap((v) => [`wallet.send --to ${WALLET} --amount ${v}`, `wallet.send --to ${WALLET} --amount 0 --sol ${v}`, `nodes.withdraw --nodeId ${NO_NODE} --amount ${v}`]),
  'wallet.send --to nonsense --amount 1', `wallet.send --to ${WALLET} --amount 0`, `wallet.send --to ${WALLET} --amount 1000`,
  `nodes.withdraw --nodeId ${NO_NODE} --to nonsense`,
  'wallet.restore --mnemonic "abandon abandon abandon"', `wallet.restore --mnemonic "${'abandon '.repeat(12).trim()}"`,
  `wallet.importKey --file "${tmp.split(path.sep).join('/')}"`,
  `wallet.importKey --file "${await file('empty.json', '')}"`, `wallet.importKey --file "${await file('short.json', '[1,2,3]')}"`,
  `wallet.importKey --file "${await file('text.json', 'hello')}"`, `wallet.importKey --file "${await file('object.json', '{"a":1}')}"`,
  `wallet.importKey --file "${await file('mismatch.json', JSON.stringify(Array(64).fill(7)))}"`,
  `wallet.send --to ${ADDR} --amount 1`, 'nodes.watch nonsense',
  ...['--ssh-user root', '--ssh-port 22', '--ssh-password x', '--ssh-key-file /x'].flatMap((o) => [`nodes.cleanHostLeftovers --dry-run ${o}`, `nodes.chainHost ${o}`]),
  'nodes.discover --wallet nonsense', 'ssh.forgetHostKey --host 192.0.2.1 --port 99999',
  'ssh.test --host 192.0.2.1 --username nobody', 'ssh.test --host "bad host" --username nobody --password x',
  ...['0', '70000', 'abc', '22.5'].map((v) => `ssh.test --host 192.0.2.1 --port ${v} --username nobody --password x`),
  ...['ssh.test --host 192.0.2.1 --username nobody --key-file', 'nodes.adopt --ssh-host 192.0.2.1 --ssh-key-file', 'nodes.reconnect --ssh-host 192.0.2.1 --ssh-key-file', 'nodes.chainHost --ssh-host 192.0.2.1 --ssh-key-file'].map((c) => `${c} "${tmp.split(path.sep).join('/')}/missing.pem"`),
  // deploy.start: one wrong thing at a time
  ...badNumber.concat('0').flatMap((v) => [D.replace('--gb 0.002', `--gb ${v}`), D.replace('--hr 0.001', `--hr ${v}`), `${D} --lease ${v}`]),
  ...['80', '70000', '65535', 'abc', '20000.5'].map((v) => D.replace('--port 20000', `--port ${v}`)),
  D.replace('--target local', '--target moon'), D.replace('--service wireguard', '--service telnet'), D.replace(' --service wireguard', ''),
  `${D} --protocols wireguard,v2ray`, D.replace('--service wireguard', '--protocols wireguard,telnet'),
  `${D} --node-key maybe`, `nodes.withdraw --nodeId ${NO_NODE} --amount 0.0000001`, `nodes.withdraw --nodeId ${NO_NODE} --amount 0.1234567`,
  'wallet.send --to 9enW4xCJrmytnEC6VsJYPbcT2ng3QTUwUkAHSrKR9Xrj --amount 0.1234567', 'wallet.send --to 9enW4xCJrmytnEC6VsJYPbcT2ng3QTUwUkAHSrKR9Xrj --amount 0',
  D.replace('args-test', '""'), D.replace('args-test', 'x'.repeat(300)), `${D} --country Germany`, `${D} --country 12`, `${D} --host "not a host"`,
  D.replace('--target local', '--target remote'), `${D.replace('--target local', '--target remote')} --ssh notjson`,
  // settings.set: nothing may change when one field is wrong
  ...['[]', '5', '"x"', 'notjson', '{"noSuchSetting":1}', '{"rpcUrls":"https://a"}', '{"rpcUrls":["ftp://a.b"]}', '{"rpcUrls":["http://example.com"]}', '{"rpcUrls":["nonsense"]}',
    '{"priorityFeeMicroLamports":-1}', '{"priorityFeeMicroLamports":10000001}', '{"priorityFeeMicroLamports":1.5}', '{"nodeImageSource":"disk"}',
    '{"walletRefreshIntervalSec":9}', '{"walletRefreshIntervalSec":601}', '{"nodeRefreshIntervalSec":14}', '{"nodeRefreshIntervalSec":601}', '{"nodeRefreshIntervalSec":"60"}',
    '{"upstreamDir":"/no/such/folder"}', '{"stopNodesOnQuit":"yes"}', '{"stopCliServerOnQuit":1}', '{"minimizeToTrayOnClose":null}', '{"stopNodesOnQuit":true,"walletRefreshIntervalSec":1}'].map((j) => `settings.set --json '${j}'`),
];
const before = JSON.stringify((await send('settings.get')).body);
for (const line of bad) await refuse('bad value', line);
record('bad value', 'settings unchanged after every refusal', JSON.stringify((await send('settings.get')).body) === before, 'compared settings.get before and after');
record('bad value', 'no deploy was started', ((await send('deploy.status')).body ?? []).length === 0, JSON.stringify((await send('deploy.status')).body));

// ─── allowed values ───

for (const v of ['24h', '7d', '30d', '90d', 'all']) {
  await accept('allowed value', `earnings.summary --range ${v}`, (b) => b.range === v);
  for (const c of ['nodes', 'payouts', 'export']) await accept('allowed value', `earnings.${c} --range=${v}`);
}
for (const v of ['24h', '7d', '30d', '90d', 'all']) {
  await accept('allowed value', `usage.summary --range ${v}`, (b) => b.range === v);
  for (const c of ['nodes', 'users', 'sessions', 'export']) await accept('allowed value', `usage.${c} --range=${v}`);
  await accept('allowed value', `earnings.payments --range ${v}`);
}
for (const v of ['payment', 'protocol', 'node', 'hosting', 'country', 'direction', 'none']) await accept('allowed value', `usage.summary --split ${v}`, (b) => b.split === v);
for (const v of ['data', 'time']) await accept('allowed value', `usage.summary --measure ${v}`, (b) => b.measure === v);
for (const v of ['usage', 'users', 'sessions', 'months']) await accept('allowed value', `usage.export --what ${v}`);
for (const v of ['data', 'time', 'sessions', 'nodes', 'first', 'last']) await accept('allowed value', `usage.users --sort ${v} --up`);
for (const c of ['summary', 'nodes', 'users', 'sessions', 'months', 'export']) await accept('allowed value', `usage.${c} --payment subscription,gb,hour,unknown --protocol wireguard,xray --hosting local --country FR,IN`);
for (const v of ['p2p', 'subscription']) await accept('allowed value', `earnings.payments --type ${v}`);
for (const v of ['payment', 'hosting', 'country', 'none']) await accept('allowed value', `earnings.summary --split ${v}`);
for (const v of ['earnings', 'payouts', 'months', 'p2p', 'subscription', 'leases']) await accept('allowed value', `earnings.export --what ${v}`);
const pace = (b, job) => b.jobs?.find((j) => j.job === job);
await accept('allowed value', 'poll.set wallet=90 nodes=180', (b) => pace(b, 'wallet')?.seconds === 90 && pace(b, 'nodes')?.seconds === 180);
await accept('allowed value', 'poll.reset wallet', (b) => pace(b, 'wallet')?.seconds === pace(b, 'wallet')?.default && pace(b, 'nodes')?.seconds === 180);
await accept('allowed value', 'poll.reset', (b) => b.jobs?.every((j) => j.seconds === j.default));
// A timer that happens to be running right now says so: ask again until it has finished.
for (const v of ['', ' wallet', ' nodes', ' wallet nodes']) {
  for (let i = 0; i < 20 && /running right now/.test((await send(`poll.run${v}`)).error ?? ''); i += 1) await new Promise((r) => setTimeout(r, 1500));
  await accept('allowed value', `poll.run${v}`, (b) => Array.isArray(b) && b.every((j) => j.ok));
}
await accept('allowed value', 'poll.watch --seconds 10 --hidden', (b) => Array.isArray(b.jobs));
await accept('allowed value', 'settings.rpcUsage', (b) => Array.isArray(b.servers));
await accept('allowed value', 'events.list --limit 1', (b) => b.length <= 1);
await accept('allowed value', 'events.list --limit 5000', Array.isArray);
for (const s of ['--dry-run', '--dry-run=true', '--dry-run=1', '--dry-run=yes']) await accept('allowed value', `nodes.cleanHostLeftovers ${s}`);
await accept('allowed value', `nodes.watch ${ADDR} --label ${'x'.repeat(65)}`, (b) => b.label?.length === 64);
await accept('allowed value', `nodes.unwatch ${ADDR}`, (b) => b.removed === true);
await accept('nothing to remove', `nodes.unwatch ${ADDR}`, (b) => b.removed === false);
await accept('nothing to remove', 'logins.forget --ssh-host 192.0.2.1', (b) => b.removed === false);
const restore = JSON.parse(before);
// A Docker socket the app accepts must exist: Docker's own where there is one, else the app's CLI socket, a real Unix
// socket on any Mac or Linux (macOS runners have no Docker; cli-os.yml 12-21).
const unixSocket = (await fs.stat('/var/run/docker.sock').then(() => true, () => false))
  ? '/var/run/docker.sock'
  : path.join(os.homedir(), '.sentinel-node-manager-solana', 'cli.sock');
for (const [k, values] of Object.entries({
  priorityFeeMicroLamports: [0, 10000000], nodeImageSource: ['source', 'prebuilt'], dockerSocket: [process.platform === 'win32' ? '//./pipe/docker_engine' : unixSocket, ''],
  walletRefreshIntervalSec: [10, 600, 60], nodeRefreshIntervalSec: [15, 600, 60], stopNodesOnQuit: [true, false], stopCliServerOnQuit: [false, true],
  minimizeToTrayOnClose: [false, true], seenOnboarding: [true], trayHintShown: [true],
})) {
  for (const v of values) {
    await accept('allowed value', `settings.set --json '${JSON.stringify({ [k]: v })}'`);
    const now = (await send('settings.get')).body?.[k];
    record('allowed value', `settings.get shows ${k} = ${JSON.stringify(v)}`, now === v || (v === '' && !now), `shows ${JSON.stringify(now)}`);
  }
  if (restore[k] !== undefined) await send(`settings.set --json '${JSON.stringify({ [k]: restore[k] })}'`);
}
for (const n of [12, 15, 18, 21, 24]) {
  // The all-zero phrase of each length is public test data from BIP39; its wallets hold nothing of ours.
  const last = { 12: 'about', 15: 'address', 18: 'agent', 21: 'admit', 24: 'art' }[n];
  const phrase = `${'abandon '.repeat(n - 1)}${last}`;
  await send('wallet.logout');
  const a = await accept('allowed value', `wallet.restore --mnemonic "${phrase}"`, (b) => typeof b.address === 'string');
  await send('wallet.logout');
  await accept('allowed value', `wallet.restore --mnemonic "  ${phrase.toUpperCase().replace(/ /g, '   ')} "`, (b) => b.address === a?.address);
}
await send('wallet.logout');
await accept('allowed value', 'wallet.create', (b) => b.mnemonic?.split(' ').length === 24);
for (const c of commands) await accept('help', `help ${c.name}`, (b) => String(b).includes(`Usage: ${c.name}`));

// ─── result ───

cli.close();
await fs.rm(tmp, { recursive: true });
await fs.writeFile(OUT, JSON.stringify(results, null, 2));
const fails = results.filter((r) => !r.pass).length;
console.log(`${commands.length} commands, ${results.length} checks, ${results.length - fails} pass, ${fails} fail. Replies: ${path.relative(ROOT, OUT)}`);
process.exit(fails ? 1 : 0);

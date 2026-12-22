#!/usr/bin/env node
// K4 (memory/TEST-LIST.md): the shape of every read-only CLI answer (field names and their types), compared with the
// baseline of this OS from the last release candidate. A field that disappears or changes type breaks a script that
// reads the CLI's JSON: that fails. A new field is fine and is listed. No baseline yet: the shapes are written and the
// run passes, so the first run of a release candidate makes the baseline.
//   node tests/e2e/cli-shapes.mjs [--os linux|windows|mac]      (the app's CLI server must be on; no nodes needed)
import fs from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { connectCli } from '../../scripts/e2e/nm032/nm032-cli.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const osArg = process.argv.indexOf('--os');
const OS = osArg >= 0 ? process.argv[osArg + 1] : { linux: 'linux', win32: 'windows', darwin: 'mac' }[process.platform];
const OUT = path.join(ROOT, 'tests', 'e2e', `cli-shapes-${OS}.json`);
const BASE = path.join(ROOT, 'tests', 'e2e', 'cli-shapes', `${OS}.json`);

// Read-only commands that take no argument. Ones that act (start, quit, prune, create, logout, run, reset, repair,
// remove, recheck, export, discover, sweep, reap, clean, lock, check, install) are left out on purpose.
const READS = [
  'system.report', 'program.status', 'network.status', 'relay.status', 'docker.overview', 'docker.diskSpace',
  'settings.get', 'inspect.state', 'settings.chainHealth', 'settings.rpcUsage', 'poll.show', 'security.status',
  'wallet.get', 'events.list', 'earnings.summary', 'earnings.nodes', 'earnings.payouts', 'earnings.payments',
  'earnings.fees', 'earnings.subscriptions', 'earnings.months', 'usage.summary', 'usage.nodes', 'usage.users',
  'usage.sessions', 'usage.months', 'deploy.capabilities', 'verify.status', 'updater.status', 'nodes.list',
  'nodes.testEscrow', 'nodes.otherLocal', 'nodes.network', 'nodes.discovered', 'nodes.recoveryServers',
  'nodes.chainHost', 'nodes.watched', 'logins.list',
];

/** Field path -> type. Arrays use their first element ("[]"); an empty array says only "array". */
function shape(value, at = '$', out = {}) {
  if (value === null) out[at] = 'null';
  else if (Array.isArray(value)) {
    out[at] = 'array';
    if (value.length) shape(value[0], `${at}[]`, out);
  } else if (typeof value === 'object') {
    out[at] = 'object';
    for (const [k, v] of Object.entries(value)) shape(v, `${at}.${k}`, out);
  } else out[at] = typeof value;
  return out;
}

const cli = await connectCli();
const now = {};
const refused = {};
for (const cmd of READS) {
  const r = await cli.run(cmd, 120_000);
  if (!r.ok) {
    refused[cmd] = String(r.error).slice(0, 160);
    continue;
  }
  let value = r.text;
  try {
    value = r.text === '(ok — no value)' ? undefined : JSON.parse(r.text);
  } catch (err) {
    if (process.env.CLI_SHAPES_DEBUG) console.error(`${cmd}: plain text (${err.message})`);
  }
  now[cmd] = value === undefined ? { $: 'none' } : shape(value);
}
cli.close?.();
await fs.writeFile(OUT, JSON.stringify({ os: OS, shapes: now, refused }, null, 2));
console.log(`${Object.keys(now).length} answers read, ${Object.keys(refused).length} refused (${Object.keys(refused).join(', ') || 'none'}); written ${path.relative(ROOT, OUT)}`);

let base;
try {
  base = JSON.parse(await fs.readFile(BASE, 'utf8'));
} catch (err) {
  if (err.code !== 'ENOENT') throw err;
  console.log(`no baseline for ${OS} yet (${path.relative(ROOT, BASE)}): this run's shapes become it once committed`);
  process.exit(0);
}
const broken = [];
const added = [];
for (const [cmd, was] of Object.entries(base.shapes)) {
  const is = now[cmd];
  if (!is) {
    broken.push(`${cmd}: answered before, now ${refused[cmd] ? `refused (${refused[cmd]})` : 'not read'}`);
    continue;
  }
  for (const [p, type] of Object.entries(was)) {
    // A field under an array that is empty now cannot be compared.
    const parentArray = p.lastIndexOf('[]') > 0 ? p.slice(0, p.lastIndexOf('[]')) : null;
    if (!(p in is)) {
      if (parentArray && is[parentArray] === 'array' && !Object.keys(is).some((k) => k.startsWith(`${parentArray}[]`))) continue;
      // A field that was null may be absent when it has no value; one that had a value must stay.
      if (type !== 'null') broken.push(`${cmd}: ${p} (${type}) is gone`);
    } else if (is[p] !== type && type !== 'null' && is[p] !== 'null') broken.push(`${cmd}: ${p} was ${type}, now ${is[p]}`);
  }
  for (const p of Object.keys(is)) if (!(p in was)) added.push(`${cmd}: ${p}`);
}
if (added.length) console.log(`new fields (fine): ${added.length}\n  ${added.slice(0, 40).join('\n  ')}`);
if (broken.length) {
  console.log(`FAIL: ${broken.length} field(s) gone or changed type since the baseline:\n  ${broken.join('\n  ')}`);
  process.exit(1);
}
console.log(`PASS: every field of the ${OS} baseline is still there with its type`);

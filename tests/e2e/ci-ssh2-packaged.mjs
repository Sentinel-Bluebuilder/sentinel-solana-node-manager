#!/usr/bin/env node
// ─── Live check: ssh2 loads and connects inside the PACKAGED Linux app (live-checks.yml, job packaged-ssh2) ───
//
//   node tests/e2e/ci-ssh2-packaged.mjs <packaged-binary> --ssh-user U --ssh-key PATH
//
// Starts the packaged app under the caller's display (xvfb-run), with its CLI server on and a fresh profile
// ($XDG_CONFIG_HOME), and has it log in to this machine over SSH with `ssh.test`. That runs ssh2 from app.asar in the
// app's own main process: the fuses forbid running the binary as plain Node.js, so this is the way to load it there.
// Nothing touches a wallet or the chain.
// It then opens the usage database (`earnings.summary`) and checks that SQLite loaded in the checkpoint thread too
// (checkpoint-thread.ts: a worker thread that requires better-sqlite3 from inside the packaged app).
import { spawn } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { AppCli, sleep, waitEndpoint } from './ci-lib.mjs';

const argv = process.argv.slice(2);
const opt = (name) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
};
const exe = argv[0];
const user = opt('ssh-user');
const key = opt('ssh-key');
if (!exe || !user || !key) {
  console.error('usage: ci-ssh2-packaged.mjs <packaged-binary> --ssh-user U --ssh-key PATH');
  process.exit(2);
}

const env = { ...process.env, SNM_AUTO_START_CLI: '1', SNM_AUTO_START_CLI_TOKEN: 'i-understand-this-opens-a-local-control-channel' };
delete env.ELECTRON_RUN_AS_NODE;
// --no-sandbox: the runner has no setuid chrome-sandbox helper in the unpacked folder.
const app = spawn(exe, ['--no-sandbox'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
let log = '';
app.stdout.on('data', (d) => { log += d; });
app.stderr.on('data', (d) => { log += d; });
app.on('error', (err) => { log += `\nspawn: ${err.message}`; });

let failed = false;
try {
  const cli = new AppCli(await waitEndpoint());
  await cli.connect();
  const r = await cli.call(`ssh.test --host 127.0.0.1 --port 22 --username ${user} --key-file "${key}"`, 120_000);
  console.log(`ssh.test: ok=${r.ok} · ${r.message}${r.osInfo ? ` · ${r.osInfo}` : ''}`);
  if (!r.ok) throw new Error(`ssh.test failed: ${r.message}`);
  if (/ssh2|Cannot find module|asar/i.test(r.message)) throw new Error(`ssh2 did not load: ${r.message}`);
  console.log('PASS  ssh2 loads and logs in from the packaged app');
  // The first read opens the database and starts the thread; the line is written at the next look, a second on.
  for (let i = 0; i < 2; i++) {
    await cli.call('earnings.summary', 60_000).catch((err) => console.log(`earnings.summary: ${err.message}`));
    await sleep(1_500);
  }
  cli.close();
  const logs = path.join(process.env.XDG_CONFIG_HOME ?? '', 'sentinel-node-manager-solana', 'logs');
  let appLog = '';
  for (let i = 0; i < 20 && !/checkpoints in a background thread|checkpoint thread/.test(appLog); i++) {
    await sleep(500);
    try {
      appLog = readdirSync(logs).filter((f) => f.endsWith('.log')).map((f) => readFileSync(path.join(logs, f), 'utf8')).join('\n');
    } catch (err) {
      appLog = '';
      if (i === 19) console.log(`app log not readable: ${err.message}`);
    }
  }
  const lines = appLog.split('\n').filter((l) => /checkpoint/.test(l));
  for (const l of lines) console.log(`app.log: ${l}`);
  if (!lines.some((l) => /checkpoints in a background thread/.test(l))) throw new Error('the checkpoint thread did not load SQLite in the packaged app');
  console.log('PASS  the checkpoint thread loads SQLite in the packaged app');
} catch (err) {
  failed = true;
  console.error(`FAIL  ${err.message}`);
} finally {
  app.kill('SIGTERM');
  for (let i = 0; i < 20 && app.exitCode === null && app.signalCode === null; i++) await sleep(500);
  if (app.exitCode === null && app.signalCode === null) app.kill('SIGKILL');
  if (failed || /Cannot find module 'ssh2'|Error: .*\.node/.test(log)) {
    console.log('── app output (last 4000 chars) ──');
    console.log(log.slice(-4000));
  }
  if (/Cannot find module 'ssh2'/.test(log)) failed = true;
}
process.exit(failed ? 1 : 0);

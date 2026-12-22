import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// ─── The measuring hook never changes what the app does (tools/rpc-load/app-count.cjs) ───
// eff5 50898002810: the connection counter threw on Node's normalized [options, cb] form, and the app measured on
// every local lane said "Docker is not running". This runs real connections of each form through the hook, in a
// child Node with a stub electron module, and checks they work and are counted.

const HOOK = path.resolve('tools/rpc-load/app-count.cjs');

function runWithHook(script: string): { out: string; counts: Record<string, unknown> } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'app-count-hook-'));
  try {
    fs.mkdirSync(path.join(dir, 'node_modules', 'electron'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'node_modules', 'electron', 'index.js'), `const noop = () => {};
module.exports = { app: { isReady: () => true, whenReady: () => new Promise(() => {}), on: noop, getPath: () => ${JSON.stringify(dir)}, getAppMetrics: () => [] },
  ipcMain: { handle: noop, on: noop }, powerMonitor: { getSystemIdleTime: () => 0 }, BrowserWindow: { getAllWindows: () => [] } };`);
    fs.copyFileSync(HOOK, path.join(dir, 'app-count.cjs'));
    fs.writeFileSync(path.join(dir, 'main.js'), script);
    const countFile = path.join(dir, 'counts.json');
    const out = execFileSync(process.execPath, ['-r', './app-count.cjs', 'main.js'], {
      cwd: dir, encoding: 'utf8', timeout: 60_000, env: { ...process.env, SNM_COUNT_FILE: countFile },
    });
    return { out, counts: JSON.parse(fs.readFileSync(countFile, 'utf8')) };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('measuring hook', () => {
  it('lets every connection form through and counts it (socket path, port + host, options, normalized args)', () => {
    const pipe = process.platform === 'win32' ? `\\\\.\\pipe\\hook-test-${process.pid}` : path.join(os.tmpdir(), `hook-test-${process.pid}.sock`);
    const { out, counts } = runWithHook(`
const http = require('http'); const net = require('net'); const fs = require('fs');
const PIPE = ${JSON.stringify(pipe)};
try { if (process.platform !== 'win32') fs.unlinkSync(PIPE); } catch (e) { if (e.code !== 'ENOENT') throw e; }
const srv = http.createServer((q, r) => r.end('pong')).listen(PIPE, async () => {
  const answer = await new Promise((ok, no) => http.request({ socketPath: PIPE, path: '/_ping' }, (res) => { let b = ''; res.on('data', (d) => b += d); res.on('end', () => ok(b)); }).on('error', no).end());
  const tcp = net.createServer((c) => c.end('x')).listen(0, '127.0.0.1', async () => {
    const port = tcp.address().port;
    const forms = [() => net.connect(port, '127.0.0.1'), () => net.connect({ port, host: '127.0.0.1' }), () => net.createConnection(port), () => new net.Socket().connect(port, '127.0.0.1')];
    for (const f of forms) await new Promise((ok, no) => { const s = f(); s.on('data', () => {}); s.on('close', ok); s.on('error', no); });
    tcp.close(); srv.close();
    console.log('ANSWER ' + answer);
    setTimeout(() => process.exit(0), 100);
  });
});`);
    expect(out).toContain('ANSWER pong');
    const conns = counts.connsByHost as Record<string, number>;
    expect(Object.keys(conns).some((k) => k.startsWith('socket:'))).toBe(true);
    expect(Object.values(conns).reduce((a, n) => a + n, 0)).toBeGreaterThanOrEqual(5);
    expect(Object.keys(conns).join(' ')).not.toContain('[object');
  });

  it('lets programs start, promisified or not, and counts them', () => {
    const { out, counts } = runWithHook(`
const cp = require('child_process'); const util = require('util');
(async () => {
  const a = await util.promisify(cp.execFile)(process.execPath, ['-e', 'process.stdout.write("one")']);
  const b = cp.execFileSync(process.execPath, ['-e', 'process.stdout.write("two")'], { encoding: 'utf8' });
  console.log('RAN ' + a.stdout + ' ' + b);
  setTimeout(() => process.exit(0), 100);
})();`);
    expect(out).toContain('RAN one two');
    expect(Object.keys(counts.procsByCaller as object).length).toBeGreaterThanOrEqual(2);
  });
});

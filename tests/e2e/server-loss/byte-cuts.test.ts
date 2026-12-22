import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import net from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// ─── The connection cut at every point of a write and of a container recreate ───
// The real SSH runtime against a real server; a proxy on this machine hangs up after N bytes, for N from the
// first byte to the last. Afterwards the server holds all old files or all new ones, and a container.
//   SNM_HOST=1.2.3.4 SNM_USER=me SNM_KEY=/path/key npx vitest run --config tests/e2e/server-loss/vitest.config.ts byte-cuts

vi.mock('electron', () => ({ app: { getPath: () => `${process.env.TMPDIR ?? '/tmp'}/snm-cuts-e2e`, isPackaged: true }, BrowserWindow: { getAllWindows: () => [] }, safeStorage: { isEncryptionAvailable: () => true } }));

const { openRuntime } = await import('../../../src/main/services/node-runtime');

const host = process.env.SNM_HOST!;
const username = process.env.SNM_USER!;
const keyFile = process.env.SNM_KEY!;
const ID = '00000000-0000-4000-8000-0000000000e3';
const NAME = `sentinel-sol-${ID.slice(0, 12)}`;
const IMAGE = 'snm-fake-node:1';
const HOME = `/home/${username}/.dvpnd-nodes/${ID}`;
const STEPS = Number(process.env.SNM_CUT_STEPS ?? 60);

const control = (cmd: string): Promise<string> =>
  new Promise((resolve, reject) =>
    execFile('ssh', ['-i', keyFile, '-o', 'StrictHostKeyChecking=accept-new', '-o', 'BatchMode=yes', `${username}@${host}`, cmd], { timeout: 120_000 }, (err, out, stderr) =>
      err ? reject(new Error(stderr || err.message)) : resolve(out.trim()),
    ),
  );

/** In front of the server's SSH: hangs up once `cutAfter` bytes went to the server. Counts what went. */
async function proxy(cutAfter = Infinity): Promise<{ port: number; sent: () => number; close: () => void }> {
  const open = new Set<net.Socket>();
  let sent = 0;
  const server = net.createServer((c) => {
    open.add(c);
    c.on('error', () => undefined);
    const up = net.connect(22, host);
    open.add(up);
    up.on('error', () => c.destroy());
    c.on('data', (d) => {
      if (sent + d.length > cutAfter) {
        up.write(d.subarray(0, Math.max(0, cutAfter - sent)));
        sent = cutAfter;
        c.destroy();
        up.end();
        return;
      }
      sent += d.length;
      up.write(d);
    });
    up.on('data', (d) => c.write(d));
    c.on('close', () => up.destroy());
    up.on('close', () => c.destroy());
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    port: (server.address() as net.AddressInfo).port,
    sent: () => sent,
    close: () => {
      for (const s of open) s.destroy();
      server.close();
    },
  };
}

const runtime = (port: number) =>
  openRuntime({ id: ID, target: 'remote', host, runtimeId: undefined, imageTag: IMAGE }, { host: '127.0.0.1', port, username, privateKey: readFileSync(keyFile, 'utf8') });

/** Runs `job` through a proxy that cuts after `bytes`; the error, if any. The connection itself may also fail. */
async function through(bytes: number, job: (rt: Awaited<ReturnType<typeof runtime>>) => Promise<unknown>): Promise<{ sent: number; error?: string }> {
  const p = await proxy(bytes);
  try {
    const rt = await runtime(p.port);
    try {
      await job(rt);
      return { sent: p.sent() };
    } finally {
      await rt.close().catch(() => undefined);
    }
  } catch (err) {
    return { sent: p.sent(), error: (err as Error).message };
  } finally {
    p.close();
  }
}

/** Byte counts from the start of the login to past the end of the job. */
async function cuts(job: (rt: Awaited<ReturnType<typeof runtime>>) => Promise<unknown>): Promise<number[]> {
  const whole = await through(Infinity, job);
  expect(whole.error).toBeUndefined();
  const login = (await through(Infinity, async () => undefined)).sent;
  const span = whole.sent - login;
  return [...Array(STEPS + 1)].map((_, i) => login + Math.round((span * i) / STEPS));
}

beforeAll(async () => {
  await control(
    `mkdir -p ~/fake && cd ~/fake && printf '%s\\n' '#!/bin/sh' '[ "$1" = init ] && { echo "--api-addrs"; exit 0; }' 'exec sleep 3600' > dvpnd && chmod +x dvpnd && printf '%s\\n' 'FROM alpine:3.20' 'COPY dvpnd /usr/local/bin/dvpnd' 'ENTRYPOINT ["/usr/local/bin/dvpnd"]' > Dockerfile && sudo docker rmi -f ${IMAGE} >/dev/null 2>&1; sudo docker build -q -t ${IMAGE} . >/dev/null && sudo mkdir -p ${HOME}`,
  );
}, 300_000);
afterAll(async () => {
  await control(`sudo rm -rf ${HOME}; sudo docker rm -f ${NAME} >/dev/null 2>&1; sudo find /tmp -maxdepth 1 -name '.snm-*' -delete; true`);
}, 60_000);

describe('a write of three files that belong together', () => {
  it('leaves all old files or all new ones, wherever the connection goes', async () => {
    const files = (v: string) => Object.fromEntries(['a.toml', 'sub/b.toml', 'c.toml'].map((f) => [f, `${v}\n${'x'.repeat(6000)}\n`]));
    await control(`sudo mkdir -p ${HOME}/sub; for f in a.toml sub/b.toml c.toml; do printf 'v0\\n' | sudo tee ${HOME}/$f >/dev/null; done`);
    const points = await cuts((rt) => rt.writeFiles(files('v0')));
    const seen = new Map<string, number>();
    for (const [i, bytes] of points.entries()) {
      const next = `v${i + 1}`;
      const r = await through(bytes, (rt) => rt.writeFiles(files(next)));
      const now = (await control(`for f in a.toml sub/b.toml c.toml; do sudo head -1 ${HOME}/$f; done`)).split('\n');
      const kinds = [...new Set(now)];
      expect({ bytes, now }).toEqual({ bytes, now: [kinds[0], kinds[0], kinds[0]] });
      const outcome = kinds[0] === next ? 'new' : 'old';
      seen.set(`${outcome}${r.error ? ', error' : ''}`, (seen.get(`${outcome}${r.error ? ', error' : ''}`) ?? 0) + 1);
      // Told "done" only when it is.
      if (!r.error) expect(outcome).toBe('new');
      // The next write after a cut works and is complete.
      await control(`for f in a.toml sub/b.toml c.toml; do printf 'v%s\\n' ${i + 1} | sudo tee ${HOME}/$f >/dev/null; done`);
    }
    console.info('write cuts:', Object.fromEntries(seen));
    expect(seen.has('old, error')).toBe(true);
  }, 1_800_000);
});

describe('a container recreated by the app', () => {
  it('is never left without a container, wherever the connection goes', async () => {
    await control(`sudo docker rm -f ${NAME} >/dev/null 2>&1; sudo docker run -d --name ${NAME} --label gen=old ${IMAGE} >/dev/null`);
    const points = await cuts((rt) => rt.startContainer([41090]));
    const seen = new Map<string, number>();
    for (const bytes of points) {
      await control(`sudo docker rm -f ${NAME} >/dev/null 2>&1; sudo docker run -d --name ${NAME} --label gen=old ${IMAGE} >/dev/null`);
      const r = await through(bytes, (rt) => rt.startContainer([41090]));
      // What the server does with a command whose connection is gone takes a moment.
      await new Promise((ok) => setTimeout(ok, 4_000));
      const state = await control(`sudo docker inspect -f '{{.State.Running}} {{index .Config.Labels "gen"}}' ${NAME} 2>/dev/null || echo none`);
      const outcome = state === 'true old' ? 'old' : /^true( <no value>)?$/.test(state) ? 'new' : state;
      seen.set(`${outcome}${r.error ? ', error' : ''}`, (seen.get(`${outcome}${r.error ? ', error' : ''}`) ?? 0) + 1);
      expect({ bytes, state: outcome }).toEqual({ bytes, state: expect.stringMatching(/^(old|new)$/) });
      if (!r.error) expect(outcome).toBe('new');
    }
    console.info('recreate cuts:', Object.fromEntries(seen));
  }, 1_800_000);
});

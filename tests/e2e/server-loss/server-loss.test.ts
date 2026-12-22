import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import net from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// ─── The real SSH runtime against a real server that breaks in real ways ───
// Not part of `npm test`: it needs a throwaway Ubuntu server with Docker and a login with sudo.
//   SNM_HOST=1.2.3.4 SNM_USER=me SNM_KEY=/path/key npx vitest run --config tests/e2e/server-loss/vitest.config.ts
// Faults are set over a second connection (the ssh program) and always taken back.

vi.mock('electron', () => ({ app: { getPath: () => `${process.env.TMPDIR ?? '/tmp'}/snm-loss-e2e`, isPackaged: true }, BrowserWindow: { getAllWindows: () => [] }, safeStorage: { isEncryptionAvailable: () => true } }));

const { openRuntime } = await import('../../../src/main/services/node-runtime');
const { connectClient, uploadBuffer } = await import('../../../src/main/services/ssh');
const { serverLooksGone } = await import('../../../src/main/services/host-liveness');

const host = process.env.SNM_HOST!;
const username = process.env.SNM_USER!;
const keyFile = process.env.SNM_KEY!;
const ID = '00000000-0000-4000-8000-0000000000e2';
const creds = (port = 22, at = host) => ({ host: at, port, username, privateKey: readFileSync(keyFile, 'utf8') });
const open = () => openRuntime({ id: ID, target: 'remote', host, runtimeId: undefined, imageTag: 'alpine:3.20' }, creds());
const NAME = `sentinel-sol-${ID.slice(0, 12)}`;

/** A command over the control connection. */
const control = (cmd: string): Promise<string> =>
  new Promise((resolve, reject) =>
    execFile('ssh', ['-i', keyFile, '-o', 'StrictHostKeyChecking=accept-new', '-o', 'BatchMode=yes', `${username}@${host}`, cmd], { timeout: 120_000 }, (err, out, stderr) => (err ? reject(new Error(stderr || err.message)) : resolve(out.trim()))),
  );
const container = (): Promise<string> => control(`sudo docker rm -f ${NAME} >/dev/null 2>&1; sudo docker run -d --name ${NAME} alpine:3.20 sleep 3600`);
const took = async (job: Promise<unknown>): Promise<{ ms: number; error?: string; value?: unknown }> => {
  const at = Date.now();
  return job.then((value) => ({ ms: Date.now() - at, value }), (err: Error) => ({ ms: Date.now() - at, error: err.message }));
};

/** A port on this machine in front of the server's SSH: it can go silent or hang up after some bytes. */
async function proxy(mode: { silentAfter?: number; cutAfter?: number; mute?: boolean }): Promise<{ port: number; close: () => void }> {
  const open = new Set<net.Socket>();
  const server = net.createServer((c) => {
    open.add(c);
    c.on('error', () => undefined);
    if (mode.mute) return;
    const up = net.connect(22, host);
    open.add(up);
    up.on('error', () => c.destroy());
    let sent = 0;
    c.on('data', (d) => {
      sent += d.length;
      if (mode.cutAfter !== undefined && sent > mode.cutAfter) return void (c.destroy(), up.destroy());
      if (mode.silentAfter !== undefined && sent > mode.silentAfter) return; // swallowed: the far side never hears it
      up.write(d);
    });
    up.on('data', (d) => c.write(d));
    c.on('close', () => up.destroy());
    up.on('close', () => c.destroy());
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    port: (server.address() as net.AddressInfo).port,
    close: () => {
      for (const s of open) s.destroy();
      server.close();
    },
  };
}

beforeAll(async () => {
  await control('sudo docker pull -q alpine:3.20');
}, 120_000);
afterAll(async () => {
  await control(`sudo rm -rf ~/.dvpnd-nodes/${ID}; sudo docker rm -f ${NAME} >/dev/null 2>&1 || true`);
}, 60_000);

describe('Docker on the server', () => {
  it('answers: a running container is seen, removed, and then gone', async () => {
    await container();
    const rt = await open();
    expect(await rt.isRunning(true)).toBe(true);
    await rt.removeContainer();
    expect(await rt.isRunning(true)).toBe(false);
    await rt.removeContainer(); // a second time is no error
    await rt.close();
  }, 120_000);

  it('hangs (dockerd frozen): an error within its limit, never "not running"', async () => {
    await container();
    const rt = await open();
    await control('sudo pkill -STOP -x dockerd');
    try {
      const run = await took(rt.isRunning(true));
      expect(run.error).toMatch(/within 30 s/);
      const rm = await took(rt.removeContainer());
      expect(rm.error).toMatch(/within 60 s/);
      expect(rm.ms).toBeLessThan(70_000);
    } finally {
      await control('sudo pkill -CONT -x dockerd');
    }
    await rt.close();
  }, 180_000);

  it('is stopped: removing the container is an error', async () => {
    const rt = await open();
    await control('sudo systemctl stop docker.socket docker');
    try {
      expect((await took(rt.removeContainer())).error).toMatch(/docker rm failed/);
      await expect(rt.isRunning(true)).rejects.toThrow(/docker/i);
    } finally {
      await control('sudo systemctl start docker.socket docker');
    }
    await rt.close();
  }, 120_000);

  it('is not installed: nothing runs there, and the removal goes on', async () => {
    const rt = await open();
    await control('sudo mv /usr/bin/docker /usr/bin/docker.away');
    try {
      await rt.removeContainer();
      expect(await rt.isRunning(true)).toBe(false);
    } finally {
      await control('sudo mv /usr/bin/docker.away /usr/bin/docker');
    }
    await rt.close();
  }, 60_000);
});

describe('the disk of the server', () => {
  it('a node folder that cannot be deleted is an error, and the key is still reported', async () => {
    const rt = await open();
    await rt.prepare();
    await rt.writeFile('ctl/keys/owner.json', '[1]');
    await control(`sudo chattr -R +i ~/.dvpnd-nodes/${ID}`);
    try {
      await expect(rt.removeFile('ctl/keys/owner.json')).rejects.toThrow(/could not remove/);
      await expect(rt.removeHome()).rejects.toThrow(/could not remove the node directory/);
    } finally {
      await control(`sudo chattr -R -i ~/.dvpnd-nodes/${ID}`);
    }
    await rt.removeHome();
    expect(await control(`sudo ls ~/.dvpnd-nodes | grep -c ${ID} || true`)).toBe('0');
    await rt.close();
  }, 60_000);

  it('is full: writing a file is an error', async () => {
    const rt = await open();
    await control(`sudo mkdir -p ~/.dvpnd-nodes/${ID} && sudo mount -t tmpfs -o size=64k tmpfs ~/.dvpnd-nodes/${ID}`);
    try {
      expect((await took(rt.writeFile('big', 'x'.repeat(200_000)))).error).toMatch(/No space left/);
    } finally {
      await control(`sudo umount ~/.dvpnd-nodes/${ID}`);
    }
    await rt.close();
  }, 60_000);
});

describe('the connection', () => {
  it('is cut while a command runs: an error, not an answer', async () => {
    const rt = await open();
    const running = took(rt.runOnce(['sleep'], ['20'], { timeoutMs: 60_000 }));
    await new Promise((r) => setTimeout(r, 3_000));
    // Every SSH session of this login, the one of the runtime included; this command's own goes with it.
    await control('sudo pkill -KILL -f "sshd.*@notty"').catch(() => undefined);
    const r = await running;
    expect(r.error).toMatch(/was lost|Not connected/);
    expect(r.ms).toBeLessThan(15_000);
    await expect(rt.isRunning()).rejects.toThrow();
    await expect(rt.removeHome()).rejects.toThrow();
  }, 120_000);

  it.each([
    ['goes silent', { silentAfter: 400_000 }, /stopped taking the upload|connection was lost/],
    ['is cut', { cutAfter: 400_000 }, /connection was lost/],
  ] as const)('%s in the middle of an upload: an error within the limit', async (how, mode, message) => {
    const p = await proxy(mode);
    const client = await connectClient(creds(p.port, '127.0.0.1'));
    const r = await took(uploadBuffer(client, `/tmp/snm-loss-${Date.now()}`, Buffer.alloc(2_000_000)));
    expect(r.error).toMatch(message);
    expect(r.ms).toBeLessThan(how === 'is cut' ? 10_000 : 170_000);
    client.destroy();
    p.close();
  }, 200_000);

  it('accepts and says nothing: the login gives up', async () => {
    const p = await proxy({ mute: true });
    const r = await took(connectClient(creds(p.port, '127.0.0.1')));
    expect(r.error).toMatch(/does not answer over SSH/);
    expect(r.ms).toBeLessThan(60_000);
    p.close();
  }, 90_000);
});

describe('is the server gone?', () => {
  it('not while SSH greets; yes at an address nobody answers', async () => {
    expect(await serverLooksGone({ host, nodePort: 41099, sshPort: 22, tlsSha256: 'ab' })).toBe(false);
    expect(await serverLooksGone({ host: '192.0.2.1', nodePort: 41099, sshPort: 22, tlsSha256: 'ab' })).toBe(true);
  }, 120_000);
});

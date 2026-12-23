import { Client, type ClientChannel, type ConnectConfig } from 'ssh2';
import crypto from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import type { HostCapacity, SSHCredentials, SSHTestResult } from '../../shared/types';
import { log } from './logger';
import { rememberHostKey, knownHostKey } from './host-keys';
import { withTimeout } from './host-liveness';
import { SSH_CONNECT_ATTEMPTS, sshConnectError, sshConnectRetryable } from './validate';
import { STILL_UPDATING } from './relay-scripts';

/**
 * SSH helpers used by the remote deploy pipeline and remote node control.
 *
 *   • testSSHConnection — opens a handshake and runs `uname`.
 *   • runRemote — executes a command, streaming chunks back through onData.
 *   • uploadFile — transfers a string via SFTP instead of shell here-doc, so
 *     config payloads with special chars can't be reinterpreted by the shell.
 *   • shellQuote — safe assembler for commands that mix fixed words + user
 *     values; we strictly use this instead of string interpolation.
 */

/** A node needs root on its server: the login is root, or may use sudo without a password. */
export const noSudoError = (): Error => new Error('Passwordless sudo is required for non-root SSH deploys. Configure NOPASSWD sudo for this user or connect as root.');

export async function testSSHConnection(creds: SSHCredentials, includeCapacity = false, newServer = false): Promise<SSHTestResult> {
  const start = Date.now();
  const expected = await knownHostKey(creds.host, creds.port || 22);
  const config = buildConnectConfig(creds, expected);

  return new Promise<SSHTestResult>((resolve) => {
    const client = new Client();
    let settled = false;
    const finish = (result: SSHTestResult) => {
      if (settled) return;
      settled = true;
      try {
        client.end();
      } catch (err) {
        log.debug('ssh test client end failed', { err: (err as Error).message });
      }
      resolve(result);
    };

    client.on('ready', () => {
      client.exec('uname -a || ver', (err, stream) => {
        if (err) {
          const error = err.message;
          finish({ ok: false, message: `Connected, but the server did not run a command: ${error}` });
          return;
        }
        let buf = '';
        stream
          .on('close', async () => {
            // For a new node the login alone is not enough. An existing node said so when it was deployed.
            if (newServer) {
              const may = await runRemote(client, '[ "$(id -u)" = 0 ] || sudo -n true', undefined, { timeoutMs: 15_000 }).catch((error: unknown) => error as Error);
              if (may instanceof Error) return finish({ ok: false, message: may.message });
              if (may.code !== 0) return finish({ ok: false, message: noSudoError().message });
            }
            const result: SSHTestResult = { ok: true, message: 'Connection successful', osInfo: buf.trim() || 'unknown', latencyMs: Date.now() - start };
            if (includeCapacity && !settled) {
              try {
                result.capacity = await withTimeout(readRemoteCapacity(client), 6000, 'SSH capacity');
              } catch (error) {
                log.debug('SSH capacity unavailable', { error: String(error) });
              }
            }
            finish(result);
          })
          .on('data', (c: Buffer) => (buf += c.toString('utf8')))
          .stderr.on('data', (c: Buffer) => (buf += c.toString('utf8')));
      });
    });

    client.on('error', (err) => finish({ ok: false, message: sshConnectError(creds.host, creds.port || 22, err, newServer).message }));

    try {
      client.connect(config);
    } catch (err) {
      // A key file the library cannot use fails here, before any connection.
      finish({ ok: false, message: sshConnectError(creds.host, creds.port || 22, err as Error, newServer).message });
    }
  });
}

/** Read the host first so its figures survive an unavailable or slow Docker engine. */
async function readRemoteCapacity(client: Client): Promise<HostCapacity> {
  // printf preserves the position of fields that the kernel omits.
  const command = String.raw`printf '%s\n' "$(nproc)" "$(awk '/^MemTotal:/ {print $2; exit}' /proc/meminfo)" "$(awk -F ': *' '/^model name/ {print $2; exit}' /proc/cpuinfo)"
docker info --format '{{.NCPU}}|{{.MemTotal}}'`;
  const { stdout } = await runRemote(client, command, undefined, { timeoutMs: 5000 });
  const [cores, memoryKb, model, engine = ''] = stdout.split(/\r?\n/);
  const [dockerCores, dockerBytes] = engine.split('|');
  const positive = (raw: string | undefined, divisor = 1) => {
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? Math.round(n / divisor) : undefined;
  };
  return { cpuModel: model?.trim() || undefined, hostCores: positive(cores), hostMemoryMb: positive(memoryKb, 1024),
    dockerCores: positive(dockerCores), dockerMemoryMb: positive(dockerBytes, 1024 * 1024) };
}

/**
 * Modern algorithm allowlist. ssh2's defaults still include legacy KEX
 * (e.g. `diffie-hellman-group1-sha1`) and ciphers (`3des-cbc`); we forbid
 * those so a malicious or misconfigured server can't downgrade us. These
 * sets cover every server OpenSSH ≥ 7.x supports.
 *
 * `chacha20-poly1305@openssh.com` is intentionally omitted: Electron's
 * BoringSSL does not expose the `chacha20` cipher under the name
 * `crypto.getCiphers()` returns, so ssh2 filters it out of its supported
 * list. Asking for it explicitly throws "Unsupported algorithm" before
 * the handshake even starts. The remaining AES-GCM / AES-CTR ciphers
 * are mandatory for any RFC-compliant SSH server.
 */
const SSH_ALGORITHMS = {
  kex: [
    'curve25519-sha256',
    'curve25519-sha256@libssh.org',
    'ecdh-sha2-nistp256',
    'ecdh-sha2-nistp384',
    'ecdh-sha2-nistp521',
    'diffie-hellman-group14-sha256',
    'diffie-hellman-group16-sha512',
  ],
  cipher: [
    'aes128-gcm@openssh.com',
    'aes256-gcm@openssh.com',
    'aes128-ctr',
    'aes192-ctr',
    'aes256-ctr',
  ],
  hmac: ['hmac-sha2-256-etm@openssh.com', 'hmac-sha2-512-etm@openssh.com', 'hmac-sha2-256', 'hmac-sha2-512'],
  serverHostKey: ['ssh-ed25519', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'rsa-sha2-512', 'rsa-sha2-256'],
} as const;

export function buildConnectConfig(
  creds: SSHCredentials,
  expectedSha256: string | null,
): ConnectConfig {
  const port = creds.port || 22;
  const base: ConnectConfig = {
    host: creds.host,
    port,
    username: creds.username,
    readyTimeout: 12_000,
    keepaliveInterval: 15_000,
    keepaliveCountMax: 3,
    algorithms: SSH_ALGORITHMS as unknown as ConnectConfig['algorithms'],
    // TOFU host-key check.
    //   • First contact (expectedSha256=null): record fingerprint, allow.
    //   • Subsequent connect with matching key: allow.
    //   • Subsequent connect with DIFFERENT key: BLOCK (return false).
    // The verifier is sync — the caller pre-loads expectedSha256 before
    // we get here. Returning false aborts the SSH handshake; the user
    // recovers by calling forgetHostKey() after manual verification.
    hostVerifier: (key: Buffer | string) => {
      let sha256 = '';
      try {
        const buf = typeof key === 'string' ? Buffer.from(key, 'base64') : key;
        sha256 = crypto.createHash('sha256').update(buf).digest('base64');
      } catch (err) {
        log.warn('SSH hostVerifier hash failed — refusing connection', { err: String(err) });
        return false;
      }
      if (expectedSha256 && expectedSha256 !== sha256) {
        log.warn('SSH host key mismatch — connection refused', {
          host: creds.host,
          port,
          expected: expectedSha256,
          got: sha256,
        });
        return false;
      }
      // First contact OR matched: persist the fingerprint and allow.
      // rememberHostKey is fire-and-forget (we already trust the key for
      // this connection because we just verified it).
      void rememberHostKey(creds.host, port, sha256).catch((err) =>
        log.debug('rememberHostKey failed', { err: String(err) }),
      );
      return true;
    },
  };
  if (creds.privateKey && creds.privateKey.trim()) {
    base.privateKey = creds.privateKey;
    if (creds.passphrase) base.passphrase = creds.passphrase;
  } else if (creds.password) {
    base.password = creds.password;
  }
  return base;
}

export interface RunRemoteOptions {
  /**
   * Hard timeout in ms. When exceeded, the SSH stream is closed; the call
   * resolves with code=124 ("timeout"). Without this, a hung remote
   * command (eg. dockerd not responding to a `docker build`) leaves the
   * deploy spinning forever. Default: undefined (no timeout — preserves
   * legacy callers that pass a raw 4-arg signature).
   */
  timeoutMs?: number;
  /**
   * Abort signal — when fired we close the stream and resolve with
   * code=-1. Used by `cancelDeploy` to actually unblock a running
   * remote step.
   */
  signal?: AbortSignal;
  stdin?: string;
  /**
   * Leave stdin open after `stdin` is written; the command ends by itself. `docker system dial-stdio` cancels the
   * request it is carrying when its input closes first ("context canceled", seen live 2026-12-16).
   */
  keepStdinOpen?: boolean;
}

export interface RemoteResult {
  code: number;
  stdout: string;
  stderr: string;
  /** The connection broke before the command ended: nothing is known about what it did. */
  lost?: true;
}

export function runRemote(
  client: Client,
  command: string,
  onData?: (chunk: string) => void,
  stdinOrOpts?: string | RunRemoteOptions,
): Promise<RemoteResult> {
  const opts: RunRemoteOptions =
    typeof stdinOrOpts === 'string'
      ? { stdin: stdinOrOpts }
      : stdinOrOpts ?? {};
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    // A packet can end in the middle of a letter. A config read here is written back, so the letter must survive.
    const outText = new StringDecoder('utf8');
    const errText = new StringDecoder('utf8');
    let channel: ClientChannel | undefined;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
    };
    const finish = (code: number, lost = false) => {
      if (settled) return;
      cleanup();
      stdout += outText.end();
      stderr += errText.end();
      resolve({ code, stdout, stderr, ...(lost ? { lost } : {}) });
    };
    const tryClose = (stream?: ClientChannel) => {
      try {
        stream?.close();
      } catch (err) {
        log.debug('ssh stream close failed', { err: (err as Error).message });
      }
    };
    const fail = (error: Error) => {
      if (settled) return;
      cleanup();
      reject(error);
      tryClose(channel);
    };
    const onAbort = () => {
      finish(-1);
      tryClose(channel);
    };
    if (opts.signal?.aborted) return onAbort();
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    if (typeof opts.timeoutMs === 'number' && opts.timeoutMs > 0) {
      timer = setTimeout(() => {
        finish(124);
        tryClose(channel);
      }, opts.timeoutMs);
    }
    try {
      client.exec(command, (err, stream) => {
        if (err) return fail(err);
        stream.on('error', fail);
        if (settled) return tryClose(stream);
        channel = stream;
        stream
          .on('close', (code?: number | null, signal?: string) => finish(code ?? 255, code == null && !signal))
          .on('data', (chunk: Buffer) => {
            if (settled) return;
            const text = outText.write(chunk);
            stdout += text;
            onData?.(text);
          })
          .stderr.on('data', (chunk: Buffer) => {
            if (settled) return;
            const text = errText.write(chunk);
            stderr += text;
            onData?.(text);
          });
        if (opts.stdin !== undefined) {
          // Credentials passed on stdin stay off the command line.
          stream.stdin.write(opts.stdin);
          if (!opts.keepStdinOpen) stream.stdin.end();
        }
      });
    } catch (err) {
      fail(err as Error);
    }
  });
}

const UPLOAD_LIMIT_MS = 60_000;
/** 20 KB/s: slower than this is a stalled server, not a slow one. */
const UPLOAD_MIN_BYTES_PER_MS = 20;

/**
 * SFTP upload. Each call opens its own SFTP session (an SSH channel) and MUST
 * end it: sshd caps channels per connection (MaxSessions, default 10), and a
 * deploy writes a dozen files over one connection — leaked sessions surface as
 * "Channel open failure: open failed".
 */
async function uploadBytes(client: Client, remotePath: string, content: Buffer, mode: number): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    let late = false;
    // ssh2 says nothing to an upload whose connection is cut.
    const onCut = () => {
      clearTimeout(timer);
      reject(new Error(`The connection was lost while ${remotePath} was uploaded.`));
    };
    client.once('close', onCut);
    // Without a limit a server that stalled here held its caller, and the job that checks every node, for good.
    const limitMs = UPLOAD_LIMIT_MS + content.length / UPLOAD_MIN_BYTES_PER_MS;
    const timer = setTimeout(() => {
      late = true;
      client.off('close', onCut);
      reject(new Error(`The server stopped taking the upload of ${remotePath} (no end in ${Math.round(limitMs / 1000)} s).`));
    }, limitMs);
    client.sftp((err, sftp) => {
      if (err) {
        clearTimeout(timer);
        client.off('close', onCut);
        reject(err);
        return;
      }
      if (late) return void sftp.end();
      const done = (e?: Error) => {
        clearTimeout(timer);
        client.off('close', onCut);
        try {
          sftp.end();
        } catch (endErr) {
          log.debug('sftp end failed', { err: (endErr as Error).message });
        }
        if (e) reject(e);
        else resolve();
      };
      const stream = sftp.createWriteStream(remotePath, { mode });
      stream.once('close', () => done());
      stream.once('error', (e: Error) => done(e));
      stream.end(content);
    });
  });
}

export async function uploadFile(
  client: Client,
  remotePath: string,
  content: string,
  mode: number = 0o644,
): Promise<void> {
  await uploadBytes(client, remotePath, Buffer.from(content, 'utf8'), mode);
}

/** Binary-safe SFTP upload (build-context tarballs). */
export async function uploadBuffer(
  client: Client,
  remotePath: string,
  content: Buffer,
  mode: number = 0o644,
): Promise<void> {
  await uploadBytes(client, remotePath, content, mode);
}

/**
 * POSIX single-quote each argument for a remote bash/sh command line.
 *
 * NOT shell-quote's `quote()`: for an argument containing both ' and " it
 * switches to double quotes and escapes `!` as `\!`, and bash keeps that
 * backslash inside double quotes — so `! grep -q …` in a script became the
 * command `\!` and every remote multi-line script silently misbehaved.
 * Single quotes pass every byte through; a literal ' is written as '\''.
 */
export function shellQuote(parts: string[]): string {
  return parts
    .map((p) => (/^[A-Za-z0-9_\/.:=@%+,-]+$/.test(p) ? p : `'${p.replace(/'/g, `'\\''`)}'`))
    .join(' ');
}

/**
 * Open an SSH connection. A handshake that stalls or is reset is retried (Q0341);
 * every other failure is returned at once, explained by sshConnectError.
 */
export async function connectClient(creds: SSHCredentials, signal?: AbortSignal): Promise<Client> {
  const port = creds.port || 22;
  for (let attempt = 1; ; attempt++) {
    const client = new Client();
    // For the whole life of the client: ssh2 reports a second error after a failed login and one when a connection
    // drops later, and an 'error' event nobody listens to is an uncaught exception.
    client.on('error', (err) => log.debug('ssh connection error', { host: creds.host, err: err.message }));
    const expected = await knownHostKey(creds.host, port);
    signal?.throwIfAborted();
    let onAbort: (() => void) | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        client.once('ready', () => resolve());
        client.once('error', reject);
        client.once('close', () => reject(new Error('SSH connection closed before the handshake completed.')));
        onAbort = () => {
          reject(signal?.reason);
          client.destroy();
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        client.connect(buildConnectConfig(creds, expected));
      });
    } catch (err) {
      try {
        client.end();
      } catch (endErr) {
        log.debug('ssh client end after failed connect', { err: (endErr as Error).message });
      }
      const e = err as Error;
      signal?.throwIfAborted();
      if (attempt < SSH_CONNECT_ATTEMPTS && sshConnectRetryable(e.message)) {
        log.warn('ssh handshake failed; retrying', { host: creds.host, port, attempt, err: e.message });
        await new Promise((r) => setTimeout(r, 1_000 * attempt * attempt));
        continue;
      }
      throw sshConnectError(creds.host, port, e);
    } finally {
      if (onAbort) signal?.removeEventListener('abort', onAbort);
    }
    return client;
  }
}

/** Connect + run + disconnect with a callback. */
export async function withSSH<T>(
  creds: SSHCredentials,
  fn: (client: Client) => Promise<T>,
): Promise<T> {
  const client = await connectClient(creds);
  try {
    return await fn(client);
  } finally {
    try {
      client.end();
    } catch (err) {
      log.debug('ssh client end failed', { err: (err as Error).message });
    }
  }
}

/** Runs a script as root: directly, or through sudo without a password. Returns what it printed. */
export async function runAsRoot(client: Client, script: string, timeoutMs: number): Promise<string> {
  const r = await runRemote(client, '[ "$(id -u)" = 0 ] && exec sh -s; exec sudo -n sh -s', undefined, { stdin: script, timeoutMs });
  if (r.code === 124) throw new Error('The server did not finish in time. Try again.');
  if (/sudo: .*password/i.test(r.stderr)) throw noSudoError();
  if (r.code !== 0) {
    log.warn('server command failed', { code: r.code, err: r.stderr.slice(-800) });
    throw new Error(serverStepMessage(`${r.stdout}\n${r.stderr}`, r.code));
  }
  return r.stdout;
}

/** Lines the app's own root scripts print for the person (relay-scripts.ts); anything else on stderr is a tool's. */
const OWN_LINES: readonly string[] = [STILL_UPDATING.message];

/**
 * P1-1: a failed root step (relay, opening ports, reading the network) in words. It used to show the last line of
 * stderr as it came: apt's or nft's own text ("E: Unable to locate package wireguard-tools"). The server's output is
 * in the log (runAsRoot); the person reads the cause and what to do.
 */
export function serverStepMessage(output: string, exit: number): string {
  // Named `code` for the catalogue: the window's languages already translate "The server refused a step: {code}".
  const code = output.trim().split('\n').pop()?.trim() ?? '';
  if (OWN_LINES.includes(code)) return `The server refused a step: ${code}`;
  if (/No space left on device|ENOSPC|have enough free space/i.test(output)) return 'The server is out of disk space. Free some space on it (old Docker images, logs), then try again.';
  if (/Read-only file system/i.test(output)) return 'The disk on the server is read-only, so nothing can be written there. Fix the server\'s disk (it may need a check and a reboot), then try again.';
  if (/Temporary failure resolving|Could not resolve host|Name or service not known/i.test(output)) return 'The server cannot look up internet addresses (DNS). Fix the server\'s DNS settings, then try again.';
  return `A step on the server failed (exit code ${exit}). The server's own words are in the app's log. Check the server's disk, network and packages, then try again.`;
}

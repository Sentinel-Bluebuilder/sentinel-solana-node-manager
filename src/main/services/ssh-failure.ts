// ─── SSH failure classes ───
// Shared by Reconnect (adopt.ts, per-server outcome) and the status poll (node-manager.ts, Q0598).
// Its own module so node-manager can use it without importing adopt.ts, which imports node-manager.
import type { RecoveryHostOutcome } from '../../shared/types';

export function classifySshFailure(message: string): RecoveryHostOutcome {
  if (/All configured authentication methods failed|authentication|did not accept this login|permission denied|bad passphrase|Cannot parse privateKey|This key file|for this key file/i.test(message)) return 'wrong-login';
  if (/Host denied|host key|verification failed|fingerprint/i.test(message)) return 'host-key-changed';
  if (/does not answer over SSH|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|Timed out|ECONNRESET/i.test(message)) return 'not-answering';
  return 'error';
}

/**
 * v0.3.3: what the user reads for a login the server refused. The SSH library says "All configured
 * authentication methods failed", which tells a user nothing; the raw text stays in app.log.
 */
export function wrongLoginMessage(raw: string): string {
  return keyFileMessage(raw) ?? 'The server did not accept this username and password or key. If this server uses a different login, select just it and try again.';
}

/** What is wrong with the key file itself, or undefined when it is something else. */
export function keyFileMessage(raw: string): string | undefined {
  if (/This key file|for this key file/.test(raw)) return raw; // already in words (validate.ts sshConnectError)
  if (/bad passphrase/i.test(raw)) return 'The passphrase for this key file is wrong.';
  if (/no passphrase given/i.test(raw)) return 'This key file has a passphrase. Enter it and try again.';
  if (/Cannot parse privateKey/i.test(raw)) return 'This key file could not be read. Choose your private key (not the .pub file).';
  return undefined;
}

/**
 * Q0598: whether a failed host probe proves the node cannot be serving. Only a server node whose
 * server does not answer at all: a wrong login, a changed host key or a missing login say nothing
 * about the node, which may well be running.
 */
export function hostProbeMeansDown(target: 'local' | 'remote', message: string): boolean {
  return target === 'remote' && classifySshFailure(message) === 'not-answering';
}

/** A refused login in words; everything else says itself what is wrong. */
export function plainError(err: unknown): string {
  const raw = (err as Error).message;
  return keyFileMessage(raw) ?? (classifySshFailure(raw) === 'wrong-login' ? 'The server did not accept this username and password or key. Check them and try again.' : raw);
}

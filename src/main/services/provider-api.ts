import { createHash, createPublicKey, verify } from 'node:crypto';
import dns from 'node:dns';
import https from 'node:https';
import net from 'node:net';
import type { TLSSocket } from 'node:tls';
import { PublicKey } from '@solana/web3.js';
import { PROGRAM_ID } from './chain';
import { hasGrant, type ProviderAccount } from './chain-read';
import { isPublicIPv4 } from './validate';

/**
 * Asks a provider which nodes are in its plans. The chain holds the plans and the leases but not which node
 * belongs to which plan: only the provider's own server knows. Anyone can open a provider account with any
 * address in it, so the answer is untrusted: HTTPS to public addresses only, no redirects, a small size
 * limit, the signature checked against the provider's keys on chain, and the certificate it signed pinned.
 */

const TIMEOUT_MS = 8_000;
const MAX_BYTES = 1_000_000;
const MAX_PLANS = 200;
const CLOCK_SKEW_S = 300;
/** auth.DomainProviderMetadata of the Go SDK the node image is built from (sentinel-official/sentinel-solana). */
const DOMAIN = createHash('sha256').update('sentinel-dvpn/provider-metadata/v1').digest();
const ED25519_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

/** A public internet address. A provider must not be able to send requests into the operator's own network. */
export function isPublicAddress(ip: string): boolean {
  if (net.isIPv4(ip)) return isPublicIPv4(ip);
  // Global unicast only (2000::/3), without the ranges that wrap or tunnel another address.
  return net.isIPv6(ip) && /^[23][0-9a-f]{3}:/i.test(ip) && !/^(2001:0{0,3}:|2001::|2001:0?db8:|2002:)/i.test(ip);
}

const lookupPublic: net.LookupFunction = (host, options, done) => {
  dns.lookup(host, { ...options, all: true }, (err, list) => {
    const found = err ? [] : list.filter((a) => isPublicAddress(a.address));
    if (err || !found.length) return done(err ?? new Error(`${host} is not a public address.`), '', 0);
    if (options.all) return (done as unknown as (e: null, l: dns.LookupAddress[]) => void)(null, found);
    return done(null, found[0].address, found[0].family);
  });
};

interface Answer {
  body: string;
  /** SHA-256 of the server's certificate, as hex. */
  fingerprint: string;
}

export type Fetch = (url: URL, pin?: string) => Promise<Answer>;

const fetchPublic: Fetch = (url, pin) =>
  new Promise((resolve, reject) => {
    const host = url.hostname.replace(/^\[|\]$/g, '');
    // A literal address is never looked up, so it is checked here.
    if (url.protocol !== 'https:' || (net.isIP(host) && !isPublicAddress(host))) return reject(new Error('The provider has no public HTTPS address.'));
    // Providers use self-signed certificates: what makes this one right is that the provider signed its fingerprint.
    const req = https.get(url, { agent: false, rejectUnauthorized: false, lookup: lookupPublic, headers: { accept: 'application/json' } }, (res) => {
      const raw = (res.socket as TLSSocket).getPeerCertificate().raw;
      const fingerprint = raw ? createHash('sha256').update(raw).digest('hex') : '';
      if (pin !== undefined && fingerprint !== pin) return req.destroy(new Error('The provider answered with another certificate than the one it signed.'));
      if (res.statusCode !== 200) return req.destroy(new Error(`The provider answered with status ${res.statusCode}.`));
      const parts: Buffer[] = [];
      let size = 0;
      res.on('data', (part: Buffer) => {
        size += part.length;
        if (size > MAX_BYTES) req.destroy(new Error('The answer of the provider is too large.'));
        else parts.push(part);
      });
      res.on('end', () => resolve({ body: Buffer.concat(parts).toString('utf8'), fingerprint }));
      res.on('error', reject);
    });
    const timer = setTimeout(() => req.destroy(new Error('The provider did not answer in time.')), TIMEOUT_MS);
    req.on('close', () => clearTimeout(timer));
    req.on('error', reject);
  });

interface Metadata {
  version: number;
  provider: string;
  owner: string;
  operator: string;
  program_id: string;
  issued_at: number;
  expires_at: number;
  api: { tls_sha256: string };
}

/** The provider's signed description of itself; throws unless it is valid now and signed by a key the provider allows. */
export async function checkMetadata(body: string, provider: ProviderAccount, now: number, granted: typeof hasGrant = hasGrant): Promise<Metadata> {
  const envelope = JSON.parse(body) as { payload?: Metadata; signature?: string; signer?: string };
  const { payload: m, signature, signer } = envelope;
  // The signature covers the payload's exact bytes, so they are cut from the answer and not written again.
  const from = body.indexOf('{"payload":');
  const to = body.lastIndexOf(',"signature":');
  if (!m || typeof signature !== 'string' || typeof signer !== 'string' || from !== 0 || to < 0) throw new Error('The answer of the provider is not signed.');
  const digest = createHash('sha256').update(body.slice('{"payload":'.length, to)).digest();
  const key = createPublicKey({ key: Buffer.concat([ED25519_PREFIX, new PublicKey(signer).toBuffer()]), format: 'der', type: 'spki' });
  if (!verify(null, Buffer.concat([DOMAIN, digest]), key, Buffer.from(signature, 'base64'))) throw new Error('The signature of the provider is wrong.');
  const at = now / 1000;
  if (m.version !== 1 || m.provider !== provider.address || m.owner !== provider.owner || m.operator !== signer || m.program_id !== PROGRAM_ID) {
    throw new Error('The answer belongs to another provider.');
  }
  if (at >= m.expires_at || m.issued_at > at + CLOCK_SKEW_S) throw new Error('The answer of the provider is out of date.');
  if (signer !== provider.owner && !(await granted(provider.owner, signer, provider.address, now))) throw new Error('The answer is signed by a key the provider did not allow.');
  return m;
}

const isKey = (v: unknown): v is string => typeof v === 'string' && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(v);

/**
 * The nodes (chain addresses) in each of the provider's `plans`. The plans come from the chain: the signed
 * description names them too, but it is renewed only once an hour. Throws when the provider cannot be asked or believed.
 */
export async function askPlanNodes(provider: ProviderAccount, plans: readonly string[], now = Date.now(), fetch: Fetch = fetchPublic): Promise<Map<string, string[]>> {
  const base = new URL(provider.uri);
  const first = await fetch(new URL('/v1/metadata', base));
  const m = await checkMetadata(first.body, provider, now);
  const pin = String(m.api?.tls_sha256 ?? '').toLowerCase();
  if (!pin || first.fingerprint !== pin) throw new Error('The provider answered with another certificate than the one it signed.');
  const out = new Map<string, string[]>();
  for (const plan of plans.slice(0, MAX_PLANS)) {
    const { body } = await fetch(new URL(`/v1/plans/${plan}/nodes`, base), pin);
    const nodes = (JSON.parse(body) as { nodes?: Array<{ node?: unknown }> }).nodes;
    out.set(plan, (Array.isArray(nodes) ? nodes : []).map((n) => n?.node).filter(isKey));
  }
  return out;
}

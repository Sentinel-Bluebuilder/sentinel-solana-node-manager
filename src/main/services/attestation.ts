import { bundleFromJSON } from '@sigstore/bundle';
import { TrustedRoot } from '@sigstore/protobuf-specs';
import { Verifier, toSignedEntity, toTrustMaterial } from '@sigstore/verify';
import { uncompress } from 'snappyjs';
import type { BuildProvenance } from '../../shared/github-verify';
import publicRoot from './sigstore-root.json';

// ─── Was this file built by our release workflow on GitHub? ───
// The check `gh attestation verify` makes: the signature leads to Sigstore's public root, is in the public
// log, and its certificate names our repository, workflow, tag and a GitHub machine. Everything shown comes
// from the verified certificate, never from the unsigned parts of the answer. See docs/GITHUB-VERIFY.md.

const ISSUER = 'https://token.actions.githubusercontent.com';
const PROVENANCE = 'https://slsa.dev/provenance/v1';
const IN_TOTO = 'application/vnd.in-toto+json';
const MAX_BUNDLE = 4_000_000;

/** Fulcio certificate fields, 1.3.6.1.4.1.57264.1.N (sigstore/fulcio docs/oid-info.md). */
const FIELD = { signer: 9, runner: 11, repoUri: 12, commit: 13, ref: 14, repoId: 15, run: 21 } as const;

export interface ExpectedBuild {
  repoUrl: string;
  repoId: string;
  workflow: string;
  /** The exact tag: an older genuine file must not pass as this release. */
  tag: string;
}

export class AttestationError extends Error {
  constructor(readonly code: 'bad-signature' | 'wrong-builder', message: string) {
    super(message);
  }
}

/** GitHub stores bundles snappy-compressed. The size in the header is checked before anything is unpacked. */
export function unpackBundle(raw: Uint8Array): unknown {
  let bytes = raw;
  if (raw[0] !== 0x7b) {
    let size = 0;
    for (let i = 0, shift = 1; ; i++, shift *= 128) {
      if (i > 4 || i >= raw.length) throw new Error('damaged bundle');
      size += (raw[i] & 0x7f) * shift;
      if (raw[i] < 0x80) break;
    }
    if (size > MAX_BUNDLE) throw new Error('the bundle is too large');
    bytes = uncompress(raw);
  }
  return JSON.parse(Buffer.from(bytes).toString('utf8'));
}

/** DER UTF8String, as Fulcio writes fields 8 to 22. */
function utf8String(value: Uint8Array): string | null {
  if (value[0] !== 0x0c) return null;
  let at = 2;
  let length = value[1];
  if (length & 0x80) {
    const n = length & 0x7f;
    if (n < 1 || n > 2) return null;
    length = 0;
    for (; at < 2 + n; at++) length = length * 256 + value[at];
  }
  return value.length === at + length ? Buffer.from(value.subarray(at)).toString('utf8') : null;
}

/** What the bundle says it is about. Only sorts other statements out: the signature is checked afterwards. */
export function isBuildStatement(json: unknown): boolean {
  const payload = (json as { dsseEnvelope?: { payload?: unknown } } | null)?.dsseEnvelope?.payload;
  if (typeof payload !== 'string') return false;
  return (JSON.parse(Buffer.from(payload, 'base64').toString('utf8')) as { predicateType?: string }).predicateType === PROVENANCE;
}

let verifier: Verifier | undefined;
function publicVerifier(): Verifier {
  // Defaults: one log entry, one certificate log proof, one timestamp.
  return (verifier ??= new Verifier(toTrustMaterial(TrustedRoot.fromJSON(publicRoot))));
}

export function verifyProvenance(json: unknown, sha256: string, want: ExpectedBuild, check: Verifier = publicVerifier()): BuildProvenance {
  let bundle: ReturnType<typeof bundleFromJSON>;
  let identity: ReturnType<Verifier['verify']>['identity'];
  try {
    bundle = bundleFromJSON(json);
    identity = check.verify(toSignedEntity(bundle)).identity;
  } catch (err) {
    throw new AttestationError('bad-signature', (err as Error).message);
  }

  const field = (n: number): string => {
    const hit = identity?.oids?.find((o) => o.oid?.id.join('.') === `1.3.6.1.4.1.57264.1.${n}`);
    return (hit && utf8String(hit.value)) ?? '';
  };
  const ref = `refs/tags/${want.tag}`;
  const workflow = `${want.repoUrl}/${want.workflow}@${ref}`;
  const must = (what: string, got: string | undefined, expected: string): void => {
    if (got !== expected) throw new AttestationError('wrong-builder', `${what}: expected ${expected}, got ${got || 'nothing'}`);
  };
  must('issuer', identity?.extensions?.issuer, ISSUER);
  must('workflow', identity?.subjectAlternativeName, workflow);
  must('signer', field(FIELD.signer), workflow);
  must('repository', field(FIELD.repoUri), want.repoUrl);
  must('repository id', field(FIELD.repoId), want.repoId);
  must('tag', field(FIELD.ref), ref);
  must('machine', field(FIELD.runner), 'github-hosted');
  const commit = field(FIELD.commit);
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new AttestationError('wrong-builder', 'the certificate names no commit');

  if (bundle.content.$case !== 'dsseEnvelope' || bundle.content.dsseEnvelope.payloadType !== IN_TOTO) {
    throw new AttestationError('bad-signature', 'not a build statement');
  }
  const statement = JSON.parse(Buffer.from(bundle.content.dsseEnvelope.payload).toString('utf8')) as {
    predicateType?: string;
    subject?: { name?: string; digest?: { sha256?: string } }[];
  };
  if (statement.predicateType !== PROVENANCE) throw new AttestationError('bad-signature', `statement about ${statement.predicateType}`);
  const subjects = (statement.subject ?? []).flatMap((s) => (s.name && s.digest?.sha256 ? [{ name: s.name, sha256: s.digest.sha256 }] : []));
  if (!subjects.some((s) => s.sha256 === sha256)) throw new AttestationError('bad-signature', 'the statement is about other files');

  const entry = bundle.verificationMaterial.tlogEntries[0];
  const seconds = Number(entry?.integratedTime ?? 0);
  return {
    commit,
    ref,
    workflow,
    runUrl: field(FIELD.run),
    runner: 'github-hosted',
    issuer: ISSUER,
    logIndex: entry?.logIndex ?? '',
    signedAt: seconds > 0 ? new Date(seconds * 1000).toISOString() : null,
    subjects,
  };
}

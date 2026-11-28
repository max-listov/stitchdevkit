import { readBoundedRegularFile } from './bounded-file.ts';
import { canonicalDigest } from './canonical-json.ts';
import { presenceOf } from './fs-presence.ts';
import { parseJsonOrNull } from './json-text.ts';
import {
  type ReleaseOriginManifest,
  ReleaseOriginManifestContentSchema,
  ReleaseOriginManifestSchema,
  type ReleaseOriginReadOutcome,
  ReleaseOriginRevocationContentSchema,
  ReleaseOriginRevocationSchema,
  signedContentOf,
} from './release-origin-contract.ts';
import {
  releaseOriginKeyId,
  verifyReleaseOriginValue,
} from './release-origin-identity.ts';
import { originRevocationPath } from './release-origin-storage.ts';

/**
 * One origin file, in the four states a reader must not merge: nothing there (`absent`), a
 * file that is not what it must be (`corrupt`: not a bounded regular file, not JSON), a read
 * the operating system refused (`unreadable`: permissions, I/O, a link where a file belongs),
 * and the parsed content. Corruption is a verdict about the bytes; unreadable is no verdict.
 */
type OriginJson =
  | { status: 'absent' }
  | { status: 'ok'; value: unknown }
  | { status: 'corrupt' }
  | { status: 'unreadable'; reason: string };

export async function readOriginJson(file: string): Promise<OriginJson> {
  const read = await presenceOf(() => readBoundedRegularFile(file));
  if (read.status === 'absent') return { status: 'absent' };
  if (read.status === 'unavailable') {
    const failure = read.cause;
    /* Only a failure the operating system reported has an errno; the bounded-file refusal does not. */
    return failure instanceof Error &&
      'code' in failure &&
      typeof failure.code === 'string'
      ? { status: 'unreadable', reason: failure.message }
      : { status: 'corrupt' };
  }
  const value = parseJsonOrNull(read.value);
  return value === null ? { status: 'corrupt' } : { status: 'ok', value };
}

/** The outcome that says a file of the origin could not be read, which is not the same as it being damaged. */
export function unreadableOutcome(
  version: string | null,
  object: string,
  reason: string,
): ReleaseOriginReadOutcome {
  return { status: 'unreadable', version, object, reason };
}

/** Verify signed manifest metadata before a carrier downloads its object selection. */
export function verifyReleaseOriginManifestIdentity(input: {
  raw: unknown;
  publicKeyPem: string;
  requestedVersion: string | null;
}): ReleaseOriginManifest | ReleaseOriginReadOutcome {
  const parsed = ReleaseOriginManifestSchema.safeParse(input.raw);
  if (!parsed.success) {
    return { status: 'corrupt-manifest', version: input.requestedVersion };
  }
  const manifest = parsed.data;
  const expectedKeyId = releaseOriginKeyId(input.publicKeyPem);
  if (manifest.producer.keyId !== expectedKeyId) {
    return {
      status: 'identity-mismatch',
      expectedKeyId,
      observedKeyId: manifest.producer.keyId,
    };
  }
  /* The known fields must be valid; the digest and the signature cover every field written. */
  if (!ReleaseOriginManifestContentSchema.safeParse(manifest).success)
    return { status: 'corrupt-manifest', version: manifest.version };
  const content = signedContentOf(input.raw, ['releaseDigest', 'signature']);
  if (canonicalDigest(content) !== manifest.releaseDigest) {
    return { status: 'corrupt-manifest', version: manifest.version };
  }
  const signed = { ...content, releaseDigest: manifest.releaseDigest };
  if (!verifyReleaseOriginValue(signed, manifest.signature, input.publicKeyPem)) {
    return { status: 'invalid-signature', version: manifest.version };
  }
  if (input.requestedVersion && manifest.version !== input.requestedVersion) {
    return { status: 'corrupt-manifest', version: input.requestedVersion };
  }
  return manifest;
}

export async function readReleaseOriginRevocation(input: {
  originRoot: string;
  manifest: ReleaseOriginManifest;
  publicKeyPem: string;
}): Promise<ReleaseOriginReadOutcome | null> {
  const read = await readOriginJson(
    originRevocationPath(input.originRoot, input.manifest.version),
  );
  if (read.status === 'absent') return null;
  if (read.status === 'unreadable')
    return unreadableOutcome(input.manifest.version, 'revocation', read.reason);
  if (read.status === 'corrupt') {
    return { status: 'corrupt-manifest', version: input.manifest.version };
  }
  const parsed = ReleaseOriginRevocationSchema.safeParse(read.value);
  if (!parsed.success) {
    return { status: 'corrupt-manifest', version: input.manifest.version };
  }
  const revocation = parsed.data;
  ReleaseOriginRevocationContentSchema.parse(revocation);
  const content = signedContentOf(read.value, ['signature']);
  if (
    revocation.version !== input.manifest.version ||
    revocation.releaseDigest !== input.manifest.releaseDigest ||
    revocation.producer.keyId !== input.manifest.producer.keyId ||
    !verifyReleaseOriginValue(content, revocation.signature, input.publicKeyPem)
  ) {
    return { status: 'invalid-signature', version: input.manifest.version };
  }
  return {
    status: 'revoked',
    version: revocation.version,
    reason: revocation.reason,
    revokedAt: revocation.revokedAt,
  };
}

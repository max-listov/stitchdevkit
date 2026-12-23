import { createPublicKey, sign, verify } from 'node:crypto';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { readBoundedRegularFile } from '../../../../src/bounded-file.ts';
import { sha256Hex } from '../../../../src/canonical-json.ts';
import { lstatOrNull } from '../../../../src/fs-presence.ts';
import { parseJsonOrNull } from '../../../../src/json-text.ts';
import { Sha256HexSchema, UtcInstantSchema } from '../../../../src/wire-primitives.ts';
import { describeFailure } from '../../terminal/failure-text.ts';
import { NodeUpdateRefusal } from './refusal.ts';
import { isSignedByReleaseKey } from './release-signature.ts';

export const RELEASE_KEYS_FILE = 'release-keys.json';
export const RELEASE_KEYS_SIG_FILE = 'release-keys.json.sig';
export const RELEASE_KEY_RING_FLOOR_FILE = 'release-key-ring-floor.json';

/**
 * Default offline root Ed25519 public key PEM for signed `release-keys.json`.
 * Remains `null` until an operator pins an offline root key; nodes supply one via
 * `rootPublicKeyFile` (`devkit source --github-releases <repo> --root-public-key <file>`).
 */
export const DEFAULT_GITHUB_RELEASE_ROOT_PUBLIC_KEY_PEM: string | null = null;

const KEY_RING_FLOOR_MAX_BYTES = 64 * 1024;
const GITHUB_REPOSITORY_PATTERN = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

function assertEd25519PublicKeyPem(pem: string): string {
  const key = createPublicKey(pem);
  if (key.asymmetricKeyType !== 'ed25519') {
    throw new Error(
      `expected ed25519 public key, got ${key.asymmetricKeyType ?? 'unknown'}`,
    );
  }
  return String(key.export({ type: 'spki', format: 'pem' })).trim();
}

const ReleaseSigningKeyEntrySchema = z
  .strictObject({
    keyId: z.string().min(1).max(128),
    publicKeyPem: z.string().includes('BEGIN PUBLIC KEY'),
    notBefore: UtcInstantSchema,
    notAfter: UtcInstantSchema,
    status: z.enum(['active', 'revoked']),
  })
  .superRefine((entry, context) => {
    if (Date.parse(entry.notBefore) >= Date.parse(entry.notAfter)) {
      context.addIssue({
        code: 'custom',
        path: ['notAfter'],
        message: 'notAfter must be strictly after notBefore',
      });
    }
    try {
      assertEd25519PublicKeyPem(entry.publicKeyPem);
    } catch (error) {
      context.addIssue({
        code: 'custom',
        path: ['publicKeyPem'],
        message: error instanceof Error ? error.message : String(error),
      });
    }
  });

export const ReleaseKeyRingSchema = z
  .strictObject({
    schema: z.literal('stitch-release-keys/v1'),
    tool: z.literal('stitchdevkit'),
    repository: z.string().regex(GITHUB_REPOSITORY_PATTERN),
    version: z.number().int().positive(),
    issuedAt: UtcInstantSchema,
    expiresAt: UtcInstantSchema,
    keys: z.array(ReleaseSigningKeyEntrySchema).min(1).max(64),
    revokedKeyIds: z.array(z.string().min(1).max(128)).max(256).default([]),
  })
  .superRefine((ring, context) => {
    if (Date.parse(ring.issuedAt) >= Date.parse(ring.expiresAt)) {
      context.addIssue({
        code: 'custom',
        path: ['expiresAt'],
        message: 'expiresAt must be strictly after issuedAt',
      });
    }
    const seen = new Set<string>();
    for (const [index, entry] of ring.keys.entries()) {
      if (seen.has(entry.keyId)) {
        context.addIssue({
          code: 'custom',
          path: ['keys', index, 'keyId'],
          message: `duplicate keyId: ${entry.keyId}`,
        });
      }
      seen.add(entry.keyId);
    }
  });
export type ReleaseKeyRing = z.infer<typeof ReleaseKeyRingSchema>;

const ReleaseKeyRingFloorSchema = z.strictObject({
  schema: z.literal('stitch-release-key-ring-floor/v1'),
  repository: z.string().regex(GITHUB_REPOSITORY_PATTERN),
  rootKeyFingerprint: Sha256HexSchema,
  version: z.number().int().positive(),
  ringSha256: Sha256HexSchema,
  verifiedKeyId: z.string().min(1).max(128),
  recordedAt: UtcInstantSchema,
});
type ReleaseKeyRingFloor = z.infer<typeof ReleaseKeyRingFloorSchema>;

export const ReleaseKeyRingStatusSchema = z.strictObject({
  version: z.number().int().positive(),
  verifiedKeyId: z.string().min(1).max(128),
  rootKeyFingerprint: Sha256HexSchema,
  recordedAt: UtcInstantSchema,
});
type ReleaseKeyRingStatus = z.infer<typeof ReleaseKeyRingStatusSchema>;

export interface VerifiedReleaseKeyRing {
  readonly ring: ReleaseKeyRing;
  readonly ringSha256: string;
  readonly rootKeyFingerprint: string;
}

/** Sign canonical `release-keys.json` bytes with an offline Ed25519 root private key. */
export function signReleaseKeyRing(input: {
  ring: ReleaseKeyRing;
  rootPrivateKeyPem: string;
}): { ringText: string; signatureBytes: Uint8Array } {
  const validated = ReleaseKeyRingSchema.parse(input.ring);
  const ringText = `${JSON.stringify(validated, null, 2)}\n`;
  const signatureBytes = new Uint8Array(
    sign(null, Buffer.from(ringText, 'utf8'), input.rootPrivateKeyPem),
  );
  return { ringText, signatureBytes };
}

/** Fail-closed read of `<stateRoot>/release-key-ring-floor.json` for update verification. */
export async function readReleaseKeyRingFloor(
  stateRoot: string,
): Promise<ReleaseKeyRingFloor | null> {
  const filePath = path.join(path.resolve(stateRoot), RELEASE_KEY_RING_FLOOR_FILE);
  const stat = await lstatOrNull(filePath);
  if (stat === null) return null;
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new NodeUpdateRefusal('source-verification', {
      qualifier: 'key-ring-floor-unreadable',
      cause: new Error(`${filePath} must be a regular file`),
    });
  }
  try {
    const raw = await readBoundedRegularFile(filePath, KEY_RING_FLOOR_MAX_BYTES);
    return ReleaseKeyRingFloorSchema.parse(parseJsonOrNull(raw));
  } catch (error) {
    throw new NodeUpdateRefusal('source-verification', {
      qualifier: 'key-ring-floor-unreadable',
      cause: error,
    });
  }
}

/** Non-throwing read of the key-ring floor for `devkit status` observation. */
export async function inspectReleaseKeyRingStatus(stateRoot: string): Promise<{
  keyRing: ReleaseKeyRingStatus | null;
  keyRingFailure?: string;
}> {
  try {
    const floor = await readReleaseKeyRingFloor(stateRoot);
    if (floor === null) return { keyRing: null };
    return {
      keyRing: ReleaseKeyRingStatusSchema.parse({
        version: floor.version,
        verifiedKeyId: floor.verifiedKeyId,
        rootKeyFingerprint: floor.rootKeyFingerprint,
        recordedAt: floor.recordedAt,
      }),
    };
  } catch (error) {
    return { keyRing: null, keyRingFailure: describeFailure(error) };
  }
}

/** Persist the verified key-ring anti-rollback floor atomically after an applied update. */
export async function writeReleaseKeyRingFloor(
  stateRoot: string,
  floor: ReleaseKeyRingFloor,
): Promise<void> {
  const validated = ReleaseKeyRingFloorSchema.parse(floor);
  const filePath = path.join(path.resolve(stateRoot), RELEASE_KEY_RING_FLOOR_FILE);
  await writeFileAtomic(filePath, `${JSON.stringify(validated, null, 2)}\n`, {
    mode: 0o644,
  });
}

/**
 * Verify `release-keys.json` bytes against `release-keys.json.sig` using the trusted offline
 * root Ed25519 key, enforcing repository binding, validity window, and anti-rollback floor.
 */
export function verifySignedReleaseKeyRing(input: {
  ringBytes: Uint8Array;
  signatureBytes: Uint8Array;
  rootPublicKeyPem: string;
  repository: string;
  now?: Date;
  floor?: ReleaseKeyRingFloor | null;
}): VerifiedReleaseKeyRing {
  let canonicalRootPem: string;
  try {
    canonicalRootPem = assertEd25519PublicKeyPem(input.rootPublicKeyPem);
  } catch (error) {
    throw new NodeUpdateRefusal('source-verification', {
      qualifier: 'invalid-public-key',
      cause: error,
    });
  }

  let signatureValid = false;
  try {
    signatureValid = verify(
      null,
      input.ringBytes,
      createPublicKey(canonicalRootPem),
      input.signatureBytes,
    );
  } catch (error) {
    throw new NodeUpdateRefusal('source-verification', {
      qualifier: 'invalid-key-ring-signature',
      cause: error,
    });
  }
  if (!signatureValid) {
    throw new NodeUpdateRefusal('source-verification', {
      qualifier: 'invalid-key-ring-signature',
    });
  }

  let ring: ReleaseKeyRing;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(input.ringBytes);
    ring = ReleaseKeyRingSchema.parse(JSON.parse(text));
  } catch (error) {
    throw new NodeUpdateRefusal('source-verification', {
      qualifier: 'invalid-key-ring',
      cause: error,
    });
  }

  if (ring.repository !== input.repository) {
    throw new NodeUpdateRefusal('source-verification', {
      qualifier: 'key-ring-repository-mismatch',
      cause: new Error(
        `release-keys.json targets ${ring.repository}, expected ${input.repository}`,
      ),
    });
  }

  const nowMs = (input.now ?? new Date()).getTime();
  if (nowMs < Date.parse(ring.issuedAt)) {
    throw new NodeUpdateRefusal('source-verification', {
      qualifier: 'key-ring-not-yet-valid',
    });
  }
  if (nowMs > Date.parse(ring.expiresAt)) {
    throw new NodeUpdateRefusal('source-verification', {
      qualifier: 'key-ring-expired',
    });
  }

  const ringSha256 = sha256Hex(input.ringBytes);
  const rootKeyFingerprint = sha256Hex(canonicalRootPem);

  if (input.floor) {
    if (
      input.floor.repository !== input.repository ||
      input.floor.rootKeyFingerprint !== rootKeyFingerprint
    ) {
      throw new NodeUpdateRefusal('source-verification', {
        qualifier: 'key-ring-root-mismatch',
      });
    }
    if (
      ring.version < input.floor.version ||
      (ring.version === input.floor.version && ringSha256 !== input.floor.ringSha256)
    ) {
      throw new NodeUpdateRefusal('source-verification', {
        qualifier: 'key-ring-rollback',
        cause: new Error(
          `release-keys.json version ${ring.version} (${ringSha256}) violates floor version ${input.floor.version} (${input.floor.ringSha256})`,
        ),
      });
    }
  }

  return { ring, ringSha256, rootKeyFingerprint };
}

/**
 * Verify `SHA256SUMS` + `SHA256SUMS.sig` against an already verified key ring, returning the
 * matching active `keyId` or failing closed with the exact refusal qualifier (`key-revoked`,
 * `key-expired`, `key-not-yet-valid`, or `invalid-signature`).
 */
export function selectVerifiedReleaseSigningKey(input: {
  sumsBytes: Uint8Array;
  signatureBytes: Uint8Array;
  verifiedRing: VerifiedReleaseKeyRing;
  now?: Date;
}): { keyId: string; publicKeyPem: string } {
  const nowMs = (input.now ?? new Date()).getTime();
  const revoked = new Set(input.verifiedRing.ring.revokedKeyIds);
  let matchedRefusal: 'key-revoked' | 'key-not-yet-valid' | 'key-expired' | null = null;

  for (const entry of input.verifiedRing.ring.keys) {
    let valid = false;
    try {
      valid = isSignedByReleaseKey({
        signedBytes: input.sumsBytes,
        signatureBytes: input.signatureBytes,
        publicKey: createPublicKey(entry.publicKeyPem),
      });
    } catch {
      // tolerates: non-matching candidate key in ring; another key may still verify the signature.
      valid = false;
    }
    if (!valid) continue;
    if (entry.status === 'revoked' || revoked.has(entry.keyId)) {
      matchedRefusal ??= 'key-revoked';
      continue;
    }
    if (nowMs < Date.parse(entry.notBefore)) {
      matchedRefusal ??= 'key-not-yet-valid';
      continue;
    }
    if (nowMs > Date.parse(entry.notAfter)) {
      matchedRefusal ??= 'key-expired';
      continue;
    }
    return { keyId: entry.keyId, publicKeyPem: entry.publicKeyPem };
  }

  throw new NodeUpdateRefusal('source-verification', {
    qualifier: matchedRefusal ?? 'invalid-signature',
  });
}

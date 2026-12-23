import { createPublicKey, type KeyObject, sign } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import {
  DEFAULT_GITHUB_RELEASE_ROOT_PUBLIC_KEY_PEM,
  RELEASE_KEYS_SIG_FILE,
  selectVerifiedReleaseSigningKey,
  type VerifiedReleaseKeyRing,
  verifySignedReleaseKeyRing,
} from '../packages/sdk/release/src/node/update/release-key-ring.ts';
import { isSignedByReleaseKey } from '../packages/sdk/release/src/node/update/release-signature.ts';

/**
 * Which key may sign a public release: the pinned public key, or a key of the signed release key
 * ring bound to the repository, and the signing key's public half must be that key. The release
 * directory and its assets are verified against it in `publication-release-verification.ts`.
 */

export interface LoadedVerifiedReleaseKeyRing {
  readonly ringBytes: Uint8Array;
  readonly ringSignatureBytes: Uint8Array;
  readonly verifiedRing: VerifiedReleaseKeyRing;
  readonly rootPublicKeyPem: string;
}

export interface ReleaseVerificationOptions {
  readonly repository: string;
  readonly pinnedPublicKeyPem?: string;
  readonly rootPublicKeyPem?: string;
  readonly now?: Date;
}

export function assertValidNow(now?: Date): void {
  if (now !== undefined && Number.isNaN(now.getTime())) {
    throw new Error('publication-guard-invalid-now: now must be a valid Date');
  }
}

export function exportEd25519SpkiPem(pem: string, kind: 'public' | 'signing'): string {
  const code = `publication-guard-invalid-${kind}-key`;
  let key: KeyObject;
  try {
    key = createPublicKey(pem);
  } catch (error) {
    throw new Error(`${code}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (key.asymmetricKeyType !== 'ed25519') {
    throw new Error(
      `${code}: expected ed25519 ${kind} key, got ${key.asymmetricKeyType ?? 'unknown'}`,
    );
  }
  return String(key.export({ type: 'spki', format: 'pem' })).trim();
}

export function verifyPinnedReleaseSignature(
  sumsBytes: Uint8Array,
  signatureBytes: Uint8Array,
  pinnedPublicKeyPem: string,
): void {
  const canonicalPem = exportEd25519SpkiPem(pinnedPublicKeyPem, 'public');
  let valid = false;
  try {
    valid = isSignedByReleaseKey({
      signedBytes: sumsBytes,
      signatureBytes,
      publicKey: createPublicKey(canonicalPem),
    });
  } catch (error) {
    throw new Error(
      `publication-guard-invalid-signature: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!valid) {
    throw new Error(
      'publication-guard-invalid-signature: SHA256SUMS.sig failed verification against the pinned public key',
    );
  }
}

export function resolveAuthorizedReleasePublicKey(input: {
  defaultPublicKeyPem: string;
  pinnedPublicKeyPem?: string;
  privateKeyPem?: string;
  loadedRing: LoadedVerifiedReleaseKeyRing | null;
  now?: Date;
}): string {
  assertValidNow(input.now);
  if (input.pinnedPublicKeyPem !== undefined && input.loadedRing !== null) {
    throw new Error(
      'publication-guard-conflicting-key-options: pinned publicKeyPem cannot be combined with release key ring options',
    );
  }
  const effectivePinned = input.pinnedPublicKeyPem ?? input.defaultPublicKeyPem;
  if (input.privateKeyPem === undefined) {
    return exportEd25519SpkiPem(effectivePinned, 'public');
  }
  const derivedPem = exportEd25519SpkiPem(input.privateKeyPem, 'signing');
  if (input.loadedRing !== null) {
    const probeBytes = new Uint8Array([0]);
    selectVerifiedReleaseSigningKey({
      sumsBytes: probeBytes,
      signatureBytes: new Uint8Array(sign(null, probeBytes, input.privateKeyPem)),
      verifiedRing: input.loadedRing.verifiedRing,
      now: input.now,
    });
    return derivedPem;
  }
  const canonicalPinned = exportEd25519SpkiPem(effectivePinned, 'public');
  if (derivedPem !== canonicalPinned) {
    throw new Error(
      'publication-guard-signing-key-mismatch: signing key public half does not match the pinned public key',
    );
  }
  return canonicalPinned;
}

/**
 * Resolve the Ed25519 root public key used to verify `release-keys.json.sig`.
 * Fails closed whenever neither an explicit key nor a pinned default root key is available.
 */
export function resolvePublicationRootPublicKeyPem(rootPublicKeyPem?: string): string {
  const resolved = rootPublicKeyPem ?? DEFAULT_GITHUB_RELEASE_ROOT_PUBLIC_KEY_PEM;
  if (resolved === null) {
    throw new Error(
      `publication-guard-root-public-key-required: verifying ${RELEASE_KEYS_SIG_FILE} requires --root-pubkey when no default root public key is pinned`,
    );
  }
  return resolved;
}

/**
 * Read and cryptographically verify `release-keys.json` + `release-keys.json.sig`,
 * bound to the target publication repository.
 */
export async function loadVerifiedReleaseKeyRing(
  input: Pick<ReleaseVerificationOptions, 'repository' | 'rootPublicKeyPem' | 'now'> & {
    keyRingPath?: string;
    keyRingSignaturePath?: string;
  },
): Promise<LoadedVerifiedReleaseKeyRing | null> {
  assertValidNow(input.now);
  if (input.keyRingPath === undefined && input.keyRingSignaturePath === undefined) {
    if (input.rootPublicKeyPem !== undefined) {
      throw new Error(
        'publication-guard-incomplete-key-ring-options: rootPublicKeyPem requires both keyRingPath and keyRingSignaturePath',
      );
    }
    return null;
  }
  if (!input.keyRingPath || !input.keyRingSignaturePath) {
    throw new Error('publication-guard-incomplete-key-ring-options');
  }
  const rootPublicKeyPem = resolvePublicationRootPublicKeyPem(input.rootPublicKeyPem);
  const [ringBuffer, ringSigBuffer] = await Promise.all([
    readFile(input.keyRingPath),
    readFile(input.keyRingSignaturePath),
  ]);
  const ringBytes = new Uint8Array(ringBuffer);
  const ringSignatureBytes = new Uint8Array(ringSigBuffer);
  const verifiedRing = verifySignedReleaseKeyRing({
    ringBytes,
    signatureBytes: ringSignatureBytes,
    rootPublicKeyPem,
    repository: input.repository,
    now: input.now,
  });
  return { ringBytes, ringSignatureBytes, verifiedRing, rootPublicKeyPem };
}

/** Validate key-ring / pinned-key options and signing key authority before staging artifacts. */
export async function prepareReleaseSigningAuthority(
  input: ReleaseVerificationOptions & {
    defaultPublicKeyPem: string;
    privateKeyPem?: string;
    keyRingPath?: string;
    keyRingSignaturePath?: string;
  },
): Promise<LoadedVerifiedReleaseKeyRing | null> {
  assertValidNow(input.now);
  if (
    input.pinnedPublicKeyPem !== undefined &&
    (input.keyRingPath !== undefined ||
      input.keyRingSignaturePath !== undefined ||
      input.rootPublicKeyPem !== undefined)
  ) {
    throw new Error(
      'publication-guard-conflicting-key-options: pinned publicKeyPem cannot be combined with release key ring options',
    );
  }
  const loadedRing = await loadVerifiedReleaseKeyRing(input);
  resolveAuthorizedReleasePublicKey({ ...input, loadedRing });
  return loadedRing;
}

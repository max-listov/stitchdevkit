import { createPublicKey, type KeyObject } from 'node:crypto';
import { NodeUpdateRefusal } from './refusal.ts';
import { isSignedByReleaseKey } from './release-signature.ts';

/**
 * What a signed GitHub Release proves about its assets: `SHA256SUMS` is signed by an Ed25519 key,
 * and only after the signature holds is a listed digest trusted. The key itself, its default and
 * its key ring are chosen by the release source (`source-github-releases.ts`).
 */

const SHA256_LINE_PATTERN = /^([a-f0-9]{64})[ \t]+\*?([^\r\n]+)$/;

/** Parse a verified `SHA256SUMS` file and reject unsafe filenames or conflicting duplicates. */
export function parseSignedSha256Sums(sumsText: string): Map<string, string> {
  const entries = new Map<string, string>();
  for (const rawLine of sumsText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = SHA256_LINE_PATTERN.exec(line);
    if (!match?.[1] || !match[2]) {
      throw new NodeUpdateRefusal('source-verification', {
        qualifier: 'invalid-checksums',
      });
    }
    const digest = match[1];
    const name = match[2];
    if (name.includes('/') || name.includes('\\') || name.includes('..')) {
      throw new NodeUpdateRefusal('source-verification', {
        qualifier: 'invalid-checksums',
      });
    }
    const previous = entries.get(name);
    if (previous !== undefined && previous !== digest) {
      throw new NodeUpdateRefusal('source-verification', {
        qualifier: 'invalid-checksums',
      });
    }
    entries.set(name, digest);
  }
  return entries;
}

/** Parse and validate an Ed25519 SPKI public key PEM before trusting any signature against it. */
export function assertEd25519PublicKeyPem(pem: string): KeyObject {
  try {
    const key = createPublicKey(pem);
    if (key.asymmetricKeyType !== 'ed25519') {
      throw new Error(`expected ed25519 key, got ${key.asymmetricKeyType ?? 'unknown'}`);
    }
    return key;
  } catch (error) {
    throw new NodeUpdateRefusal('source-verification', {
      qualifier: 'invalid-public-key',
      cause: error,
    });
  }
}

/** Verify the Ed25519 signature of `SHA256SUMS` before trusting any listed checksum. */
export function verifyGithubReleaseChecksums(input: {
  sumsBytes: Uint8Array;
  signatureBytes: Uint8Array;
  publicKeyPem: string;
}): Map<string, string> {
  let valid = false;
  try {
    valid = isSignedByReleaseKey({
      signedBytes: input.sumsBytes,
      signatureBytes: input.signatureBytes,
      publicKey: createPublicKey(input.publicKeyPem),
    });
  } catch (error) {
    throw new NodeUpdateRefusal('source-verification', {
      qualifier: 'invalid-signature',
      cause: error,
    });
  }
  if (!valid) {
    throw new NodeUpdateRefusal('source-verification', {
      qualifier: 'invalid-signature',
    });
  }
  const text = new TextDecoder('utf-8', { fatal: true }).decode(input.sumsBytes);
  return parseSignedSha256Sums(text);
}

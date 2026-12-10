import { createHash } from 'node:crypto';
import { canonicalJson } from './canonical-serialization.ts';

/** Streaming SHA-256 hasher selecting Bun's native implementation when running under Bun. */
export interface Sha256Hasher {
  update(bytes: string | Uint8Array): void;
  digestHex(): string;
}

/** Creates a streaming SHA-256 hasher compatible with both Bun and Node ESM runtimes. */
export function createSha256Hasher(): Sha256Hasher {
  if (typeof Bun !== 'undefined') {
    const hasher = new Bun.CryptoHasher('sha256');
    return {
      update: (bytes) => {
        hasher.update(bytes);
      },
      digestHex: () => hasher.digest('hex'),
    };
  }
  const hasher = createHash('sha256');
  return {
    update: (bytes) => {
      hasher.update(bytes);
    },
    digestHex: () => hasher.digest('hex'),
  };
}

/** The SHA-256 of `bytes` as 64 lower-case hexadecimal characters: the one spelling of a digest. */
export function sha256Hex(bytes: string | Uint8Array): string {
  if (typeof Bun !== 'undefined') {
    const hasher = new Bun.CryptoHasher('sha256');
    hasher.update(bytes);
    return hasher.digest('hex');
  }
  return createHash('sha256').update(bytes).digest('hex');
}

/** SHA-256 over the canonical form, for every signature in this package. */
export function canonicalDigest(value: unknown): string {
  return sha256Hex(canonicalJson(value));
}

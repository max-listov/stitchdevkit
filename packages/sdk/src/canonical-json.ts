import { createHash } from 'node:crypto';
import { canonicalJson } from './canonical-serialization.ts';

/** The SHA-256 of `bytes` as 64 lower-case hexadecimal characters: the one spelling of a digest. */
export function sha256Hex(bytes: string | Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** SHA-256 over the canonical form, for every signature in this package. */
export function canonicalDigest(value: unknown): string {
  return sha256Hex(canonicalJson(value));
}

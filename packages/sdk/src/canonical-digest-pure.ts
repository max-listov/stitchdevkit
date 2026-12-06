import { canonicalJson } from './canonical-serialization.ts';
import { sha256HexPure } from './sha256-pure.ts';

/** Pure browser-safe synchronous SHA-256 over canonical JSON serialization. */
export function canonicalDigestPure(value: unknown): string {
  return sha256HexPure(canonicalJson(value));
}

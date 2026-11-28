import { canonicalJson as serializeCanonicalJson } from 'stitchkit/primitives';
import { CANONICAL_JSON_LIMITS } from './canonical-json-policy.ts';

/** Finite signed-envelope policy shared by Node and browser consumers. */
export function canonicalJson(value: unknown): string {
  return serializeCanonicalJson(value, CANONICAL_JSON_LIMITS);
}

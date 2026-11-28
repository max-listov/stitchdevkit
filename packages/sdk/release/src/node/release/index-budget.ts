import { setImmediate } from 'node:timers/promises';
import { CanonicalJsonError } from 'stitchkit/primitives';
import { CANONICAL_JSON_LIMITS } from '../../../../src/canonical-json-policy.ts';

/** Aggregate bounds do not reset when an index is encoded one record at a time. */
export async function assertIndexEncodingBounds(value: unknown): Promise<void> {
  const pending = [{ value, depth: 0 }];
  let nodes = 0;
  while (pending.length) {
    const entry = pending.pop();
    if (!entry) break;
    if (++nodes > CANONICAL_JSON_LIMITS.maxNodes) throw new CanonicalJsonError('nodes');
    if (entry.depth > CANONICAL_JSON_LIMITS.maxDepth)
      throw new CanonicalJsonError('depth');
    if (typeof entry.value === 'object' && entry.value !== null) {
      // This is the schema-validated index, not arbitrary caller JSON. Actual
      // canonical value validation/encoding still belongs to StitchKit.
      const children: unknown[] = Array.isArray(entry.value)
        ? entry.value
        : Object.values(entry.value);
      for (const child of children)
        pending.push({ value: child, depth: entry.depth + 1 });
    }
    if (nodes % 1024 === 0) await setImmediate();
  }
}

export function boundedIndexBytes(bytes: string): string {
  if (Buffer.byteLength(bytes) > CANONICAL_JSON_LIMITS.maxBytes)
    throw new CanonicalJsonError('bytes');
  return bytes;
}

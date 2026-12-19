import { CANONICAL_JSON_LIMITS } from './canonical-json-policy.ts';

/**
 * Why `canonicalJson` refused a value. `depth`, `nodes` and `bytes` are the
 * configured limits being exceeded; `cycle`, `negative-zero` and `not-json`
 * say the value is not finite plain JSON data.
 */
export type CanonicalJsonRefusal =
  'cycle' | 'negative-zero' | 'depth' | 'nodes' | 'bytes' | 'not-json';

const REFUSAL_MESSAGES: Record<CanonicalJsonRefusal, string> = {
  cycle: 'Value contains a cycle',
  'negative-zero': 'Value contains -0, which JSON cannot carry',
  depth: 'Value is nested deeper than maxDepth',
  nodes: 'Value has more nodes than maxNodes',
  bytes: 'Value is longer than maxBytes in UTF-8',
  'not-json':
    'Expected bounded plain JSON: dense arrays, finite numbers, plain objects, no accessors',
};

/**
 * A `TypeError` whose `reason` tells an exceeded limit from a value that is not
 * plain JSON data. Kept dependency-free so browser-safe contract entrypoints
 * never pull runtime packages outside `zod`.
 */
export class CanonicalJsonLimitError extends TypeError {
  readonly reason: CanonicalJsonRefusal;

  constructor(reason: CanonicalJsonRefusal) {
    super(REFUSAL_MESSAGES[reason]);
    this.reason = reason;
    this.name = 'CanonicalJsonError';
  }
}

const MAX_ARRAY_LENGTH = 2 ** 32 - 1;

function jsonStringSize(text: string, budget: number): number {
  if (text.length + 2 > budget) return budget + 1;
  let bytes = 2;
  for (let index = 0; index < text.length && bytes <= budget; index += 1) {
    const unit = text.charCodeAt(index);
    if (unit === 34 || unit === 92) {
      bytes += 2;
    } else if (unit < 32) {
      bytes +=
        unit === 8 || unit === 9 || unit === 10 || unit === 12 || unit === 13 ? 2 : 6;
    } else if (unit < 128) {
      bytes += 1;
    } else if (unit < 2048) {
      bytes += 2;
    } else if (unit >= 55296 && unit <= 56319) {
      const next = text.charCodeAt(index + 1);
      if (next >= 56320 && next <= 57343) {
        bytes += 4;
        index += 1;
      } else {
        bytes += 6;
      }
    } else if (unit >= 56320 && unit <= 57343) {
      bytes += 6;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function compareCodeUnits(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function serializeCanonicalJson(
  value: unknown,
  limits: { maxDepth: number; maxNodes: number; maxBytes: number },
): { ok: true; text: string } | { ok: false; refusal: CanonicalJsonRefusal } {
  let refusal: CanonicalJsonRefusal | undefined;
  const refuse = (reason: CanonicalJsonRefusal): false => {
    refusal ??= reason;
    return false;
  };
  const ancestors = new Set<object>();
  const parts: string[] = [];
  let nodes = 0;
  let bytes = 0;
  const charge = (amount: number): boolean => {
    bytes += amount;
    return bytes <= limits.maxBytes || refuse('bytes');
  };
  const emitString = (text: string): boolean => {
    const remaining = limits.maxBytes - bytes;
    if (text.length + 2 > remaining) return refuse('bytes');
    let cleanAscii = true;
    for (let index = 0; index < text.length; index += 1) {
      const unit = text.charCodeAt(index);
      if (unit < 32 || unit >= 128 || unit === 34 || unit === 92) {
        cleanAscii = false;
        break;
      }
    }
    if (cleanAscii) {
      if (!charge(text.length + 2)) return false;
      parts.push(`"${text}"`);
      return true;
    }
    if (!charge(jsonStringSize(text, remaining))) return false;
    parts.push(JSON.stringify(text));
    return true;
  };

  const visit = (item: unknown, depth: number): boolean => {
    if (++nodes > limits.maxNodes) return refuse('nodes');
    if (depth > limits.maxDepth) return refuse('depth');
    if (item === null) {
      if (!charge(4)) return false;
      parts.push('null');
      return true;
    }
    if (typeof item === 'string') {
      return emitString(item);
    }
    if (typeof item === 'boolean') {
      if (!charge(item ? 4 : 5)) return false;
      parts.push(item ? 'true' : 'false');
      return true;
    }
    if (typeof item === 'number') {
      if (!Number.isFinite(item)) return refuse('not-json');
      if (Object.is(item, -0)) return refuse('negative-zero');
      const serialized = String(item);
      if (!charge(serialized.length)) return false;
      parts.push(serialized);
      return true;
    }
    if (typeof item !== 'object') return refuse('not-json');
    if (ancestors.has(item)) return refuse('cycle');
    const array = Array.isArray(item);
    const prototype: unknown = Object.getPrototypeOf(item);
    if (
      array
        ? prototype !== Array.prototype
        : prototype !== Object.prototype && prototype !== null
    ) {
      return refuse('not-json');
    }
    if (array) {
      const lengthDescriptor = Object.getOwnPropertyDescriptor(item, 'length');
      if (!lengthDescriptor || !('value' in lengthDescriptor)) return refuse('not-json');
      const capturedLength: unknown = lengthDescriptor.value;
      if (
        typeof capturedLength !== 'number' ||
        !Number.isInteger(capturedLength) ||
        capturedLength < 0 ||
        capturedLength > MAX_ARRAY_LENGTH
      ) {
        return refuse('not-json');
      }
      if (capturedLength > limits.maxNodes - nodes) return refuse('nodes');
      if (Math.max(2, capturedLength * 2 + 1) > limits.maxBytes - bytes) {
        return refuse('bytes');
      }
      const keys = Reflect.ownKeys(item);
      if (keys.length !== capturedLength + 1) return refuse('not-json');
      if (!charge(2)) return false;
      parts.push('[');
      ancestors.add(item);
      try {
        for (let index = 0; index < capturedLength; index += 1) {
          const descriptor = Object.getOwnPropertyDescriptor(item, index);
          if (!descriptor?.enumerable || !('value' in descriptor)) {
            return refuse('not-json');
          }
          if (index > 0) {
            if (!charge(1)) return false;
            parts.push(',');
          }
          if (!visit(descriptor.value, depth + 1)) return false;
        }
      } finally {
        ancestors.delete(item);
      }
      parts.push(']');
      return true;
    }
    const keys = Reflect.ownKeys(item);
    if (keys.length > limits.maxNodes - nodes) return refuse('nodes');
    if (!charge(2)) return false;
    const entries: Array<[string, unknown]> = [];
    for (const memberKey of keys) {
      if (typeof memberKey !== 'string') return refuse('not-json');
      const descriptor = Object.getOwnPropertyDescriptor(item, memberKey);
      if (!descriptor?.enumerable || !('value' in descriptor)) {
        return refuse('not-json');
      }
      const memberValue: unknown = descriptor.value;
      if (memberValue === undefined) {
        if (++nodes > limits.maxNodes) return refuse('nodes');
        continue;
      }
      entries.push([memberKey, memberValue]);
    }
    entries.sort((left, right) => compareCodeUnits(left[0], right[0]));
    parts.push('{');
    ancestors.add(item);
    try {
      for (let index = 0; index < entries.length; index += 1) {
        const entry = entries[index];
        if (!entry) continue;
        if (index > 0) {
          if (!charge(1)) return false;
          parts.push(',');
        }
        if (!emitString(entry[0]) || !charge(1)) return false;
        parts.push(':');
        if (!visit(entry[1], depth + 1)) return false;
      }
    } finally {
      ancestors.delete(item);
    }
    parts.push('}');
    return true;
  };

  try {
    return visit(value, 0)
      ? { ok: true, text: parts.join('') }
      : { ok: false, refusal: refusal ?? 'not-json' };
  } catch {
    // tolerates: hostile proxies or throwing property traps are refused as non-JSON data.
    return { ok: false, refusal: 'not-json' };
  }
}

/** Finite signed-envelope canonical JSON serializer shared by Node and browser consumers. */
export function canonicalJson(value: unknown): string {
  const result = serializeCanonicalJson(value, CANONICAL_JSON_LIMITS);
  if (!result.ok) throw new CanonicalJsonLimitError(result.refusal);
  return result.text;
}

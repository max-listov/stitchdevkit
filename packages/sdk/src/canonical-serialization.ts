import { CANONICAL_JSON_LIMITS } from './canonical-json-policy.ts';

/**
 * Why `canonicalJson` refused a value. `depth`, `nodes` and `bytes` are the
 * configured limits being exceeded; `cycle`, `negative-zero` and `not-json`
 * say the value is not finite plain JSON data.
 */
export type CanonicalJsonRefusal =
  | 'cycle'
  | 'negative-zero'
  | 'depth'
  | 'nodes'
  | 'bytes'
  | 'not-json';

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

const ARRAY_INDEX_RE = /^(0|[1-9][0-9]*)$/;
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

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function canonicalText(value: unknown): string | undefined {
  if (Array.isArray(value)) {
    return `[${Array.from(value, (item) => canonicalText(item) ?? 'null').join(',')}]`;
  }
  if (!isPlainRecord(value)) return JSON.stringify(value);
  const members: string[] = [];
  for (const key of Object.keys(value).sort(compareCodeUnits)) {
    const text = canonicalText(value[key]);
    if (text !== undefined) members.push(`${JSON.stringify(key)}:${text}`);
  }
  return `{${members.join(',')}}`;
}

function snapshotJsonData(
  value: unknown,
  limits: { maxDepth: number; maxNodes: number; maxBytes: number },
): { ok: true; value: unknown } | { ok: false; refusal: CanonicalJsonRefusal } {
  let refusal: CanonicalJsonRefusal | undefined;
  const refuse = (reason: CanonicalJsonRefusal): false => {
    refusal ??= reason;
    return false;
  };
  const ancestors = new Set<object>();
  let nodes = 0;
  let bytes = 0;
  const charge = (amount: number): boolean => {
    bytes += amount;
    return bytes <= limits.maxBytes || refuse('bytes');
  };
  const chargeText = (text: string): boolean =>
    charge(jsonStringSize(text, limits.maxBytes - bytes));

  const visit = (
    item: unknown,
    depth: number,
    target: Record<string, unknown> | unknown[] | undefined,
    key: string | undefined,
  ): boolean => {
    if (++nodes > limits.maxNodes) return refuse('nodes');
    if (depth > limits.maxDepth) return refuse('depth');
    let captured: unknown = item;
    if (item === null) {
      if (!charge(4)) return false;
    } else if (typeof item === 'string') {
      if (!chargeText(item)) return false;
    } else if (typeof item === 'boolean') {
      if (!charge(item ? 4 : 5)) return false;
    } else if (typeof item === 'number') {
      if (!Number.isFinite(item)) return refuse('not-json');
      if (Object.is(item, -0)) return refuse('negative-zero');
      if (!charge(String(item).length)) return false;
    } else {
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
      let length = 0;
      if (array) {
        const descriptor = Object.getOwnPropertyDescriptor(item, 'length');
        if (!descriptor || !('value' in descriptor)) return refuse('not-json');
        const capturedLength: unknown = descriptor.value;
        if (
          typeof capturedLength !== 'number' ||
          !Number.isInteger(capturedLength) ||
          capturedLength < 0 ||
          capturedLength > MAX_ARRAY_LENGTH
        ) {
          return refuse('not-json');
        }
        length = capturedLength;
        if (length > limits.maxNodes - nodes) return refuse('nodes');
        if (Math.max(2, length * 2 + 1) > limits.maxBytes - bytes) return refuse('bytes');
      }
      const keys = Reflect.ownKeys(item);
      if (keys.length > limits.maxNodes - nodes + (array ? 1 : 0)) {
        return refuse('nodes');
      }
      if (array && keys.length !== length + 1) return refuse('not-json');
      if (!charge(2)) return false;
      const copy: Record<string, unknown> | unknown[] | undefined = target
        ? array
          ? []
          : {}
        : undefined;
      ancestors.add(item);
      try {
        let members = 0;
        for (const memberKey of keys) {
          if (array && memberKey === 'length') continue;
          if (typeof memberKey !== 'string') return refuse('not-json');
          if (array && (!ARRAY_INDEX_RE.test(memberKey) || Number(memberKey) >= length)) {
            return refuse('not-json');
          }
          const descriptor = Object.getOwnPropertyDescriptor(item, memberKey);
          if (!descriptor?.enumerable || !('value' in descriptor)) {
            return refuse('not-json');
          }
          const memberValue: unknown = descriptor.value;
          if (!array && memberValue === undefined) {
            if (++nodes > limits.maxNodes) return refuse('nodes');
            continue;
          }
          if (members++ > 0 && !charge(1)) return false;
          if (!array && (!chargeText(memberKey) || !charge(1))) return false;
          if (!visit(memberValue, depth + 1, copy, memberKey)) return false;
        }
        captured = copy;
      } finally {
        ancestors.delete(item);
      }
    }
    if (target && key !== undefined) {
      Object.defineProperty(target, key, {
        value: captured,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    return true;
  };

  const snapshot: { value?: unknown } = {};
  try {
    return visit(value, 0, snapshot, 'value')
      ? { ok: true, value: snapshot.value }
      : { ok: false, refusal: refusal ?? 'not-json' };
  } catch {
    // tolerates: hostile proxies or throwing property traps are refused as non-JSON data.
    return { ok: false, refusal: 'not-json' };
  }
}

/** Finite signed-envelope canonical JSON serializer shared by Node and browser consumers. */
export function canonicalJson(value: unknown): string {
  const result = snapshotJsonData(value, CANONICAL_JSON_LIMITS);
  if (!result.ok) throw new CanonicalJsonLimitError(result.refusal);
  return canonicalText(result.value) ?? 'undefined';
}

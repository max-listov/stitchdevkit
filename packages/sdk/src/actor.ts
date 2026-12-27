import { z } from 'zod';

const AgentActorShape = {
  kind: z.literal('agent'),
  harness: z.string().trim().min(1).max(64),
  model: z.string().trim().min(1).max(128).nullable(),
  address: z.string().trim().min(1).max(160).nullable(),
  title: z.string().trim().min(1).max(160).nullable(),
};

const HumanActorShape = {
  kind: z.literal('human'),
  name: z.string().trim().min(1).max(128),
};

const CiActorShape = {
  kind: z.literal('ci'),
  provider: z.string().trim().min(1).max(64),
  actor: z.string().trim().min(1).max(128).nullable(),
  workflow: z.string().trim().min(1).max(160).nullable(),
  runId: z.string().trim().min(1).max(64).nullable(),
};

const UnknownActorShape = {
  kind: z.literal('unknown'),
};

/**
 * Who initiated a release, publication, run, or application control operation.
 *
 * Kept browser-safe so dashboards, journals and CLI parsers share one vocabulary.
 * Read-tolerant to unknown additive fields so older readers can consume records from newer
 * releases; CLI and emitter paths enforce `StrictActorSchema` on writes.
 * Unknown fields stay `null` rather than being invented: a harness that does not expose its
 * active model records `model: null`, and an unidentified environment records `{ kind: 'unknown' }`.
 */
export const ActorSchema = z.discriminatedUnion('kind', [
  z.object(AgentActorShape),
  z.object(HumanActorShape),
  z.object(CiActorShape),
  z.object(UnknownActorShape),
]);
export type Actor = z.infer<typeof ActorSchema>;

/** Strict producer-side actor contract enforced by CLI spec parsing and emitters. */
export const StrictActorSchema = z.discriminatedUnion('kind', [
  z.strictObject(AgentActorShape),
  z.strictObject(HumanActorShape),
  z.strictObject(CiActorShape),
  z.strictObject(UnknownActorShape),
]);

/** The actor of a record after one more word about it: a named actor is not forgotten for an unknown one. */
export function knownActor(
  earlier: Actor | undefined,
  later: Actor | undefined,
): Actor | undefined {
  if (later === undefined) return earlier;
  return earlier !== undefined && earlier.kind !== 'unknown' && later.kind === 'unknown'
    ? earlier
    : later;
}

/** Where an actor is found, for a line that names it: its address before its kind; `null` when nothing identified it. */
export function actorAddress(actor: Actor | null): string | null {
  if (actor === null || actor.kind === 'unknown') return null;
  if (actor.kind === 'human') return actor.name;
  if (actor.kind === 'ci') return actor.actor ?? actor.provider;
  return actor.address ?? actor.title ?? actor.harness;
}

const ALLOWED_SPEC_KEYS = new Set([
  'kind',
  'harness',
  'model',
  'address',
  'title',
  'name',
  'provider',
  'actor',
  'workflow',
  'runId',
]);

function nullableField(value: string | undefined): string | null {
  if (value === undefined) return null;
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
}

/**
 * Parse a CLI or environment `--actor` / `DEVKIT_ACTOR` value into an `Actor`.
 *
 * Accepts:
 * - JSON matching `ActorSchema` (recommended when values contain commas or punctuation);
 * - `unknown`;
 * - `human:<name>`;
 * - comma-separated `key=value` pairs (split on the first `=`), inferring `kind` when `harness`,
 *   `provider` or `name` is supplied.
 */
export function parseActorSpec(raw: string): Actor {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new Error('actor-invalid: actor specification must not be empty');
  }
  if (trimmed.startsWith('{')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (error) {
      throw new Error(
        `actor-invalid: malformed JSON actor specification: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return StrictActorSchema.parse(parsed);
  }
  if (trimmed === 'unknown') return { kind: 'unknown' };
  if (trimmed.startsWith('human:')) {
    return StrictActorSchema.parse({
      kind: 'human',
      name: trimmed.slice('human:'.length).trim(),
    });
  }
  const fields = new Map<string, string>();
  for (const token of trimmed.split(',')) {
    const part = token.trim();
    if (part.length === 0) continue;
    const eq = part.indexOf('=');
    if (eq <= 0) {
      throw new Error(
        `actor-invalid: expected JSON, "unknown", "human:<name>", or key=value pairs (got "${part}")`,
      );
    }
    const key = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (!ALLOWED_SPEC_KEYS.has(key)) {
      throw new Error(`actor-invalid: unknown key "${key}"`);
    }
    fields.set(key, value);
  }
  const kind =
    fields.get('kind') ??
    (fields.has('harness')
      ? 'agent'
      : fields.has('provider')
        ? 'ci'
        : fields.has('name')
          ? 'human'
          : undefined);
  const assertAllowedKeysForKind = (
    targetKind: string,
    allowed: ReadonlySet<string>,
  ): void => {
    for (const key of fields.keys()) {
      if (key === 'kind' || allowed.has(key)) continue;
      throw new Error(
        `actor-invalid: key "${key}" is not allowed for actor kind "${targetKind}"`,
      );
    }
  };
  if (kind === 'agent') {
    assertAllowedKeysForKind('agent', new Set(['harness', 'model', 'address', 'title']));
    return StrictActorSchema.parse({
      kind: 'agent',
      harness: fields.get('harness') ?? '',
      model: nullableField(fields.get('model')),
      address: nullableField(fields.get('address')),
      title: nullableField(fields.get('title')),
    });
  }
  if (kind === 'human') {
    assertAllowedKeysForKind('human', new Set(['name']));
    return StrictActorSchema.parse({
      kind: 'human',
      name: fields.get('name') ?? '',
    });
  }
  if (kind === 'ci') {
    assertAllowedKeysForKind('ci', new Set(['provider', 'actor', 'workflow', 'runId']));
    return StrictActorSchema.parse({
      kind: 'ci',
      provider: fields.get('provider') ?? '',
      actor: nullableField(fields.get('actor')),
      workflow: nullableField(fields.get('workflow')),
      runId: nullableField(fields.get('runId')),
    });
  }
  if (kind === 'unknown') {
    assertAllowedKeysForKind('unknown', new Set());
    return { kind: 'unknown' };
  }
  throw new Error(
    `actor-invalid: cannot determine actor kind from "${trimmed.slice(0, 80)}"`,
  );
}

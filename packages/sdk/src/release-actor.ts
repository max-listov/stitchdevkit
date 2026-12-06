import { z } from 'zod';

const AgentReleaseActorShape = {
  kind: z.literal('agent'),
  harness: z.string().trim().min(1).max(64),
  model: z.string().trim().min(1).max(128).nullable(),
  address: z.string().trim().min(1).max(160).nullable(),
  title: z.string().trim().min(1).max(160).nullable(),
};

const HumanReleaseActorShape = {
  kind: z.literal('human'),
  name: z.string().trim().min(1).max(128),
};

const CiReleaseActorShape = {
  kind: z.literal('ci'),
  provider: z.string().trim().min(1).max(64),
  actor: z.string().trim().min(1).max(128).nullable(),
  workflow: z.string().trim().min(1).max(160).nullable(),
  runId: z.string().trim().min(1).max(64).nullable(),
};

const UnknownReleaseActorShape = {
  kind: z.literal('unknown'),
};

/**
 * Who initiated a release or publication.
 *
 * Kept browser-safe so dashboards, journals and CLI parsers share one vocabulary.
 * Read-tolerant to unknown additive fields so older readers can consume journals from newer
 * releases; CLI and emitter paths enforce `StrictReleaseActorSchema` on writes.
 * Unknown fields stay `null` rather than being invented: a harness that does not expose its
 * active model records `model: null`, and an unidentified environment records `{ kind: 'unknown' }`.
 */
export const ReleaseActorSchema = z.discriminatedUnion('kind', [
  z.object(AgentReleaseActorShape),
  z.object(HumanReleaseActorShape),
  z.object(CiReleaseActorShape),
  z.object(UnknownReleaseActorShape),
]);
export type ReleaseActor = z.infer<typeof ReleaseActorSchema>;

/** Strict producer-side actor contract enforced by CLI spec parsing and emitters. */
export const StrictReleaseActorSchema = z.discriminatedUnion('kind', [
  z.strictObject(AgentReleaseActorShape),
  z.strictObject(HumanReleaseActorShape),
  z.strictObject(CiReleaseActorShape),
  z.strictObject(UnknownReleaseActorShape),
]);

/** 1-based attempt number for reaching a verified release on a target. */
export const ReleaseAttemptNumberSchema = z.number().int().min(1).max(10_000);
export type ReleaseAttemptNumber = z.infer<typeof ReleaseAttemptNumberSchema>;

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
 * Parse a CLI or environment `--actor` / `DEVKIT_RELEASE_ACTOR` value into a `ReleaseActor`.
 *
 * Accepts:
 * - JSON matching `ReleaseActorSchema` (recommended when values contain commas or punctuation);
 * - `unknown`;
 * - `human:<name>`;
 * - comma-separated `key=value` pairs (split on the first `=`), inferring `kind` when `harness`,
 *   `provider` or `name` is supplied.
 */
export function parseReleaseActorSpec(raw: string): ReleaseActor {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new Error('release-actor-invalid: actor specification must not be empty');
  }
  if (trimmed.startsWith('{')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (error) {
      throw new Error(
        `release-actor-invalid: malformed JSON actor specification: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return StrictReleaseActorSchema.parse(parsed);
  }
  if (trimmed === 'unknown') return { kind: 'unknown' };
  if (trimmed.startsWith('human:')) {
    return StrictReleaseActorSchema.parse({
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
        `release-actor-invalid: expected JSON, "unknown", "human:<name>", or key=value pairs (got "${part}")`,
      );
    }
    const key = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (!ALLOWED_SPEC_KEYS.has(key)) {
      throw new Error(`release-actor-invalid: unknown key "${key}"`);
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
        `release-actor-invalid: key "${key}" is not allowed for actor kind "${targetKind}"`,
      );
    }
  };
  if (kind === 'agent') {
    assertAllowedKeysForKind('agent', new Set(['harness', 'model', 'address', 'title']));
    return StrictReleaseActorSchema.parse({
      kind: 'agent',
      harness: fields.get('harness') ?? '',
      model: nullableField(fields.get('model')),
      address: nullableField(fields.get('address')),
      title: nullableField(fields.get('title')),
    });
  }
  if (kind === 'human') {
    assertAllowedKeysForKind('human', new Set(['name']));
    return StrictReleaseActorSchema.parse({
      kind: 'human',
      name: fields.get('name') ?? '',
    });
  }
  if (kind === 'ci') {
    assertAllowedKeysForKind('ci', new Set(['provider', 'actor', 'workflow', 'runId']));
    return StrictReleaseActorSchema.parse({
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
    `release-actor-invalid: cannot determine actor kind from "${trimmed.slice(0, 80)}"`,
  );
}

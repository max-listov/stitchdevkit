import { z } from 'zod';
import { RuntimeCapabilitySchema } from '../target/plan.ts';

export const RUNTIME_OWNER_CONTRACT_VERSION = 3;

const RuntimeOwnerOperationCapabilityShape = {
  id: z.enum(['open', 'logs', 'restart', 'force']),
  status: z.enum(['supported', 'unsupported']),
  targets: z.array(RuntimeCapabilitySchema.shape.target),
  reason: z.string().min(1).nullable(),
};

const RuntimeOwnerCapabilityLimitsSchema = z.strictObject({
  definitions: z.number().int().positive(),
  actions: z.number().int().positive(),
  parallel: z.number().int().positive(),
});

const RuntimeOwnerCapabilityShape = {
  schema: z.literal('runtime-owner-capabilities/v2'),
  contractVersion: z.literal(RUNTIME_OWNER_CONTRACT_VERSION),
  nodeId: z.string().min(1),
  bootId: z.string().min(1),
  externalClose: z.boolean(),
  drivers: z.array(RuntimeCapabilitySchema),
  operations: z.array(z.strictObject(RuntimeOwnerOperationCapabilityShape)),
  limits: RuntimeOwnerCapabilityLimitsSchema,
};

/** What a node must produce: exactly the declared keys, so a typo is a failure. */
export const RuntimeOwnerCapabilitySchema = z.strictObject(RuntimeOwnerCapabilityShape);

/**
 * What a reader accepts: the same values, and a key it does not know dropped.
 *
 * A node and the consumer reading it upgrade on different clocks — that is not a
 * defect to be scheduled away, it is the arrangement. So an additive field on the
 * newer side must cost the older reader that field and nothing else. Strict
 * parsing here cost whole nodes: `streams` was added to the pm2 driver in 0.123.0,
 * a consumer vendored one wave earlier rejected the entire answer with
 * "Unrecognized key: 'streams'", and its panel showed two live nodes as
 * unavailable with no state, no buttons and no definitions — while both nodes were
 * answering every request. Only the nodes with a pm2 driver disappeared, because
 * only they carried the new field, which is why the version numbers looked
 * innocent.
 *
 * The same rule and the same reason already govern the observation index
 * (`node/observation/release-exporter.ts`, `readState`): unknown KEYS are
 * tolerated, unknown VALUES are not. A wrong value is corruption, and corruption
 * must stay fatal; a field this reader has never heard of is a version gap.
 */
export const RuntimeOwnerCapabilityReadSchema = z.object({
  ...RuntimeOwnerCapabilityShape,
  externalClose: z.boolean().default(false),
  drivers: z.array(z.object(RuntimeCapabilitySchema.shape)),
  operations: z.array(z.object(RuntimeOwnerOperationCapabilityShape)),
});

/**
 * Which keys a newer writer added, so the reader can say so instead of guessing.
 *
 * Dropping a field silently is the other half of the same defect: the operator
 * sees a capability disappear and looks for a broken node. One notice naming the
 * keys points at the version gap instead.
 */
export function unknownRuntimeOwnerCapabilityKeys(value: unknown): string[] {
  const known = new Set(Object.keys(RuntimeOwnerCapabilityShape));
  const driverKeys = new Set(Object.keys(RuntimeCapabilitySchema.shape));
  const operationKeys = new Set(Object.keys(RuntimeOwnerOperationCapabilityShape));
  if (typeof value !== 'object' || value === null) return [];
  const answer: Record<string, unknown> = { ...value };
  const found = new Set<string>();
  for (const key of Object.keys(answer)) if (!known.has(key)) found.add(key);
  const collect = (entries: unknown, keys: Set<string>, label: string) => {
    if (!Array.isArray(entries)) return;
    for (const entry of entries) {
      if (typeof entry !== 'object' || entry === null) continue;
      for (const key of Object.keys(entry)) {
        if (!keys.has(key)) found.add(`${label}.${key}`);
      }
    }
  };
  collect(answer.drivers, driverKeys, 'drivers');
  collect(answer.operations, operationKeys, 'operations');
  return [...found].sort();
}

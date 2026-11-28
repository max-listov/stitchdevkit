import { z } from 'zod';
import { Sha256HexSchema, UtcInstantSchema } from '../../../src/index.ts';

export const RetentionArtifactClassSchema = z.enum([
  'release',
  'worktree',
  'origin-object',
  'prepare-cache',
  'build-cache',
  'gate-cache',
  'evidence',
]);

export type RetentionArtifactClass = z.infer<typeof RetentionArtifactClassSchema>;

const RetentionPinReasonSchema = z.enum([
  'active-release',
  'rollback-generation',
  'unresolved-invocation',
  'process-binding',
  'operator-retention',
  'minimum-generation',
]);

type RetentionPinReason = z.infer<typeof RetentionPinReasonSchema>;

/**
 * How closely a release tree must hold still while it is measured.
 *
 * Deletion eligibility decides this, not liveness. A protected generation is
 * never removed, so churn inside it is evidence rather than a failure — and a
 * rollback generation whose framework cache moved once failed the whole
 * maintenance intent with `tree-changed-during-inventory`, blocking removal
 * planning for every older root that genuinely was eligible.
 *
 * Anything with no pin is a deletion candidate and stays strict: bytes we are
 * about to remove must be exactly the bytes we measured.
 */
export function retentionInventoryMode(
  pins: readonly RetentionPinReason[],
): 'strict' | 'live-pinned' {
  return pins.length === 0 ? 'strict' : 'live-pinned';
}

const ByteBudgetSchema = z
  .strictObject({
    highBytes: z.number().int().nonnegative(),
    lowBytes: z.number().int().nonnegative(),
  })
  .refine((budget) => budget.lowBytes <= budget.highBytes, {
    error: 'retention low byte budget must not exceed high byte budget',
  });

/**
 * What a node lets any project keep of its releases, whatever the project declares.
 *
 * The number a project declares is its wish; a node's disk is a fact. Where both speak the smaller
 * stands, so a project that declares four on a node that holds two keeps two, and the report says so.
 * One means the window holds the serving release alone; a generation a pin holds (a rollback target the
 * runtime manifest names, a process bound to it) stays and is reported.
 *
 * The node states it in `release-retention.json` beside its profile, not in the profile: every engine of
 * every project on the node reads the profile strictly, and a field only the newest engine knows would
 * stop the releases of the rest.
 */
export const NodeReleaseRetentionSchema = z.strictObject({
  schema: z.literal('release-retention/v1'),
  maxGenerations: z.number().int().min(1).max(10),
});

/** The file beside the node profile that holds it. */
export const NODE_RELEASE_RETENTION_FILE = 'release-retention.json';

export const CapacityRetentionPolicySchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    rollbackGenerations: z.number().int().min(1).max(10).default(1),
    evidenceTtlDays: z.number().int().min(1).max(365).default(30),
    minimumFreeBytes: z.number().int().nonnegative(),
    /**
     * Free space below which a release must not be started at all.
     *
     * Separate from `minimumFreeBytes`, which means "reclaim down to at least
     * this much free". One declared number cannot hold both jobs: a project
     * that declared the reclaim threshold would begin having releases refused
     * for a reason it never asked for. Optional, so a project that does not
     * declare it keeps the behaviour it has always had.
     */
    minimumStartFreeBytes: z.number().int().nonnegative().optional(),
    highUsedPercent: z.number().min(1).max(99),
    lowUsedPercent: z.number().min(1).max(99),
    classBudgets: z.record(RetentionArtifactClassSchema, ByteBudgetSchema),
  })
  .refine((policy) => policy.lowUsedPercent < policy.highUsedPercent, {
    error: 'retention low watermark must be below high watermark',
  });

export type CapacityRetentionPolicy = z.infer<typeof CapacityRetentionPolicySchema>;

const RetentionArtifactIdSchema = z.string().regex(/^[a-z0-9][a-z0-9._:-]{0,127}$/);

export const RetentionArtifactSchema = z
  .strictObject({
    artifactId: RetentionArtifactIdSchema,
    class: RetentionArtifactClassSchema,
    bytes: z.number().int().nonnegative(),
    digest: Sha256HexSchema,
    createdAt: UtcInstantSchema,
    owner: z.enum(['owned', 'ambiguous']),
    lifecycle: z.enum(['retained', 'eligible']),
    pins: z.array(RetentionPinReasonSchema),
  })
  .superRefine((artifact, context) => {
    const pins = [...new Set(artifact.pins)].sort();
    if (
      pins.length !== artifact.pins.length ||
      pins.some((pin, index) => pin !== artifact.pins[index])
    ) {
      context.addIssue({
        code: 'custom',
        path: ['pins'],
        message: 'retention pins must be unique and canonically sorted',
      });
    }
  });

export type RetentionArtifact = z.infer<typeof RetentionArtifactSchema>;

export const CapacitySchema = z
  .strictObject({
    totalBytes: z.number().int().positive(),
    freeBytes: z.number().int().nonnegative(),
  })
  .refine((capacity) => capacity.freeBytes <= capacity.totalBytes, {
    error: 'free bytes cannot exceed total bytes',
  });

const PlanItemSchema = RetentionArtifactSchema.extend({
  action: z.enum(['retain', 'delete']),
  reason: z.enum([
    'hard-pin',
    'minimum-retention',
    'ambiguous-owner',
    'expired-generation',
    'class-budget',
    'capacity-pressure',
    'not-required',
  ]),
}).strict();

export const CapacityRetentionPlanSchema = z.strictObject({
  schema: z.literal('capacity-retention-plan/v1'),
  planId: z.string().regex(/^rgp1_[0-9a-f]{64}$/),
  inventoryDigest: Sha256HexSchema,
  policyDigest: Sha256HexSchema,
  status: z.enum(['ready', 'blocked-pins', 'ambiguous-owner', 'insufficient-headroom']),
  capacity: CapacitySchema,
  targetFreeBytes: z.number().int().nonnegative(),
  requiredReclaimBytes: z.number().int().nonnegative(),
  plannedReclaimBytes: z.number().int().nonnegative(),
  deficitBytes: z.number().int().nonnegative(),
  items: z.array(PlanItemSchema).max(10_000),
});

export type CapacityRetentionPlan = z.infer<typeof CapacityRetentionPlanSchema>;

/**
 * An artifact whose pin holds part of the shortfall, named so it can be acted on.
 *
 * What the report used to say was `removed 0`, which reads as "there was
 * nothing to remove". What was true is that there was something, the planner
 * had already decided it, and pins elsewhere in the inventory made the total
 * fall short of the target. A shortfall is a fact about particular artifacts,
 * and stating the number without naming them leaves `df` as the only place to
 * learn what is holding the disk.
 */
const RetentionDeficitHolderSchema = z.strictObject({
  artifactId: RetentionArtifactIdSchema,
  class: RetentionArtifactClassSchema,
  bytes: z.number().int().nonnegative(),
  pins: z.array(RetentionPinReasonSchema).min(1),
});

export type RetentionDeficitHolder = z.infer<typeof RetentionDeficitHolderSchema>;

/** Largest holders are the actionable ones; `deficitHolderCount` keeps the rest countable. */
export const MAX_NAMED_DEFICIT_HOLDERS = 32;

export const CapacityRetentionResultSchema = z
  .strictObject({
    schema: z.literal('capacity-retention-result/v1'),
    planId: z.string().regex(/^rgp1_[0-9a-f]{64}$/),
    status: z.enum([
      'completed',
      'blocked-pins',
      'stale-plan',
      'ambiguous-owner',
      'insufficient-headroom',
      'partial',
    ]),
    /**
     * How many artifacts the plan decided to delete, whatever became of them.
     *
     * Absent from results written before it existed, and defaulted rather than
     * required for exactly that reason. It is the denominator `removedArtifacts`
     * never had: zero removals out of zero planned is an idle disk, zero out of
     * eight is the failure this field exists to make unspeakable in silence.
     */
    plannedArtifacts: z.number().int().nonnegative().default(0),
    removedArtifacts: z.number().int().nonnegative(),
    removedBytes: z.number().int().nonnegative(),
    absentArtifacts: z.number().int().nonnegative(),
    /** Bytes the plan could not reach, carried from the plan that was executed. */
    deficitBytes: z.number().int().nonnegative().default(0),
    deficitHolders: z
      .array(RetentionDeficitHolderSchema)
      .max(MAX_NAMED_DEFICIT_HOLDERS)
      .default([]),
    deficitHolderCount: z.number().int().nonnegative().default(0),
    failedArtifactId: z.string().nullable(),
    failure: z
      .strictObject({
        operation: z.enum(['revalidate', 'remove']),
        artifactId: RetentionArtifactIdSchema,
        expectedIdentity: Sha256HexSchema,
        observedIdentity: Sha256HexSchema.nullable(),
        cause: z.string().min(1),
      })
      .nullable()
      .default(null),
    /**
     * Every artifact whose removal was refused, with its cause.
     *
     * One refusal used to end the run: the first release that could not be
     * removed left every later one in place, and the cause was dropped on the
     * way to the report, so a node held five generations while its cleanup log
     * said only `partial` and a sha. Removal now goes on past a refusal and
     * names each one; `failure` stays the first of them.
     */
    refusals: z
      .array(
        z.strictObject({
          artifactId: RetentionArtifactIdSchema,
          cause: z.string().min(1),
        }),
      )
      .max(10_000)
      .default([]),
  })
  .superRefine((result, context) => {
    if (result.deficitHolders.length > result.deficitHolderCount) {
      context.addIssue({
        code: 'custom',
        path: ['deficitHolderCount'],
        message: 'retention deficit holder count must cover the named holders',
      });
    }
    if (result.status === 'completed' && result.deficitBytes > 0) {
      context.addIssue({
        code: 'custom',
        path: ['status'],
        message:
          'retention-result-overstated: a run that left a byte deficit did not complete its plan',
      });
    }
    if (
      result.status === 'completed' &&
      result.plannedArtifacts > 0 &&
      result.removedArtifacts === 0 &&
      result.absentArtifacts === 0
    ) {
      context.addIssue({
        code: 'custom',
        path: ['status'],
        message:
          'retention-result-silent: a plan that decided to delete and removed nothing cannot report completion',
      });
    }
  });

export type CapacityRetentionResult = z.infer<typeof CapacityRetentionResultSchema>;

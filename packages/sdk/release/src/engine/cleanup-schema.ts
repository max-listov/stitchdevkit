import { z } from 'zod';
import { GitShaSchema, Sha256HexSchema } from '../../../src/wire-primitives.ts';
import {
  CapacityRetentionPlanSchema,
  CapacityRetentionResultSchema,
} from '../release/capacity-retention-contract.ts';
import { ReleaseTreeInventoryStatusSchema } from './release-retention-inventory.ts';

const CleanupOperationSchema = z.enum([
  'inventory',
  'release-removal',
  'interrupted-candidates',
  'temporary-link',
  'prepare-cache',
  'runtime-state',
]);
export type CleanupOperation = z.infer<typeof CleanupOperationSchema>;

const CleanupOperationTimingSchema = z.object({
  id: CleanupOperationSchema,
  durationMs: z.number().int().nonnegative(),
});

const CleanupCandidateResultSchema = z.object({
  sha: z.string().min(1),
  classification: z.enum([
    'retained',
    'active',
    'manifest-active',
    'manifest-rollback',
    'process-bound',
    'registered-clean',
    'registered-unsafe',
    'orphaned-sealed',
    'unknown',
    'corrupt',
    'ambiguous',
    'absent',
  ]),
  strategy: z.enum(['keep', 'git-worktree-remove', 'filesystem-remove', 'none']),
  outcome: z.enum(['retained', 'removed', 'refused', 'absent']),
  reason: z.string().min(1),
});

export const CleanupReleaseInventoryEvidenceSchema = z.strictObject({
  artifactId: GitShaSchema,
  status: ReleaseTreeInventoryStatusSchema,
  bytes: z.number().int().nonnegative(),
  digest: Sha256HexSchema.nullable().default(null),
  logicalBytes: z.number().int().nonnegative().default(0),
  exclusiveBytes: z.number().int().nonnegative().default(0),
  sharedBytes: z.number().int().nonnegative().default(0),
  entries: z.number().int().nonnegative(),
  source: z.enum(['measured', 'durable-index']).default('measured'),
});

/**
 * Whether the declared generation bound actually held, and what it cost if not.
 *
 * `retainedReleases` used to be a bound only when nothing went wrong. Every
 * failed activation pinned its own generation forever, so a project declaring
 * three could hold eight — and the only way to find out was to look at the
 * disk, because cleanup reported a 0.0s no-op and a list of items each of which
 * looked individually justified. A ceiling that silently is not one is worse
 * than no ceiling, so the verdict is stated: what was declared, what is held,
 * and for every generation above the line, which pin holds it and why.
 */
const CleanupRetentionVerdictSchema = z.strictObject({
  declaredGenerations: z.number().int().nonnegative(),
  /** What the node held at most, when it named a ceiling; the smaller of the two is the bound. */
  nodeCeiling: z.number().int().positive().nullish(),
  keptGenerations: z.number().int().nonnegative(),
  status: z.enum(['honoured', 'exceeded']),
  extraGenerations: z
    .array(
      z.strictObject({
        sha: z.string().min(1),
        pins: z.array(z.string().min(1)),
        reason: z.string().min(1),
      }),
    )
    .default([]),
});
export type CleanupRetentionVerdict = z.infer<typeof CleanupRetentionVerdictSchema>;

const CleanupInventoryClassSchema = z.enum([
  'release-root',
  'prepare-cache',
  'build-cache',
  'gate-cache',
  'evidence',
  'capacity',
  'dependency-store',
]);
const CleanupInventoryClassEvidenceSchema = z.strictObject({
  class: CleanupInventoryClassSchema,
  durationMs: z.number().int().nonnegative(),
  artifacts: z.number().int().nonnegative(),
  bytes: z.number().int().nonnegative().nullable(),
  measuredArtifacts: z.number().int().nonnegative(),
  reusedArtifacts: z.number().int().nonnegative(),
});
export type CleanupInventoryClassEvidence = z.infer<
  typeof CleanupInventoryClassEvidenceSchema
>;

export const CleanupReportSchema = z
  .object({
    mode: z.enum(['completed', 'deferred']).default('completed'),
    intentId: z.uuid().nullable().default(null),
    /**
     * Whether completed durable cleanup published a maintenance-evidence index.
     *
     * Receipts and attempts are read across writer generations: suites before
     * the reference existed never wrote the key, and node readers keep parsing
     * receipts written by a runner the node does not control. Absent therefore
     * reads as null — the exact fact the writer of that generation meant — and
     * a present value is still bound to its shape. Demanding the key again is
     * a deliberate cutover once no deployed writer omits it, not a silent
     * default.
     */
    evidenceReference: z
      .string()
      .regex(/^nmr1_[A-Za-z0-9_-]{43}$/)
      .nullable()
      .default(null),
    inspectedReleases: z.number().int().nonnegative(),
    retainedReleases: z.number().int().nonnegative(),
    removedReleases: z.number().int().nonnegative(),
    interruptedCandidatesRemoved: z.number().int().nonnegative(),
    temporaryLinkRemoved: z.boolean(),
    retainedPrepareCacheEntries: z.number().int().nonnegative().default(0),
    removedPrepareCacheEntries: z.number().int().nonnegative().default(0),
    removedRunnerDirectories: z.number().int().nonnegative().default(0),
    removedStaleBuildStaging: z.number().int().nonnegative().default(0),
    removedAttemptLogs: z.number().int().nonnegative().default(0),
    removedInvocationPointers: z.number().int().nonnegative().default(0),
    removedSnapshotRefs: z.number().int().nonnegative().default(0),
    removedReleaseInventoryIndexes: z.number().int().nonnegative().optional(),
    removedDependencyObjects: z.number().int().nonnegative().default(0),
    removedDependencyRefs: z.number().int().nonnegative().default(0),
    /**
     * Manifests removed from the reuse index, which nothing counted before because
     * nothing collected them: `evidence` was never walked, so the number was always
     * zero and never said so.
     */
    removedDependencyEvidence: z.number().int().nonnegative().default(0),
    retainedDependencyObjects: z.number().int().nonnegative().default(0),
    releaseInventoryEvidence: z
      .array(CleanupReleaseInventoryEvidenceSchema)
      .max(10_000)
      .default([]),
    inventoryClasses: z.array(CleanupInventoryClassEvidenceSchema).optional(),
    /**
     * Release roots reclaimed because nothing ever served from them.
     *
     * Named rather than folded into `removedReleases`, because the two are
     * different facts and only one of them used to be impossible: a generation
     * ages out, while a checkout that never activated was taking a generation
     * slot it could never be rolled back into. A reader who sees the count move
     * has no way to tell which happened. Absent from reports written before it
     * existed, so it defaults rather than being required.
     */
    reclaimedUnservedReleases: z.array(z.string().min(1)).max(10_000).default([]),
    /* Absent in reports written before the verdict existed; never absent now. */
    retention: CleanupRetentionVerdictSchema.nullable().default(null),
    capacityPlan: CapacityRetentionPlanSchema.nullable().default(null),
    capacityResult: CapacityRetentionResultSchema.nullable().default(null),
    candidates: z.array(CleanupCandidateResultSchema).default([]),
    /*
     * A stored report carries the operations its engine ran, so historical
     * evidence may list fewer than the current canon. Any report must match a
     * prefix of the canonical order.
     */
    operations: z
      .array(CleanupOperationTimingSchema)
      .min(4)
      .max(CleanupOperationSchema.options.length),
  })
  .superRefine((report, context) => {
    const expected = CleanupOperationSchema.options;
    for (const [index, operation] of report.operations.entries()) {
      if (operation.id !== expected[index]) {
        context.addIssue({
          code: 'custom',
          path: ['operations', index, 'id'],
          message: `cleanup operation ${index + 1} must be ${expected[index]}`,
        });
      }
    }
  });
export type CleanupReport = z.infer<typeof CleanupReportSchema>;

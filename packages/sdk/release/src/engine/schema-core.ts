import { z } from 'zod';
import { GateToolIdentitySchema } from '../../../src/gate-tool-identity.ts';
import {
  GitShaSchema,
  Sha256HexSchema,
  UtcInstantSchema,
} from '../../../src/wire-primitives.ts';
import { SourceGateOperationSchema } from '../build/source-gate-timing.ts';

/** Operator-owned correlation identity. It is evidence only, never release policy. */
export const ReleaseInvocationIdSchema = z.uuid();
export type ReleaseInvocationId = z.infer<typeof ReleaseInvocationIdSchema>;

export const ReleaseCommandSchema = z.enum([
  'auto',
  'prewarm',
  'deploy',
  'bootstrap',
  'rehearse',
  'rollback',
  'verify',
]);

export const ReleaseStageSchema = z.enum([
  'sync',
  'prepare',
  'preflight',
  'candidate',
  'migrate',
  'content',
  'seed',
  /**
   * Gates whose verdict needs a prepared database, run once it is one.
   *
   * A separate stage rather than a second pass of `prepare`, because the point
   * of it is the position: these gates were meaningless before `migrate` and
   * `seed` and blocked the release from reaching them.
   */
  'database-gates',
  'build',
  'activate',
  'verify',
  'cleanup',
]);
export type ReleaseStage = z.infer<typeof ReleaseStageSchema>;

export const ReleaseStageTimingSchema = z.object({
  id: ReleaseStageSchema,
  startedAt: UtcInstantSchema,
  finishedAt: UtcInstantSchema,
  durationMs: z.number().int().nonnegative(),
  /** The stage's named operations in the order they began; `outer/inner` is a part of `outer`. */
  operations: z
    .array(
      z.object({ id: z.string().min(1), durationMs: z.number().int().nonnegative() }),
    )
    .default([]),
  /** What the stage's commands waited for a build slot, summed; not work of any of them. */
  commandWaitMs: z.number().int().nonnegative().default(0),
  /** The part of the stage during which no named operation and no command was running. */
  unaccountedMs: z.number().int().nonnegative().default(0),
});
export type ReleaseStageTiming = z.infer<typeof ReleaseStageTimingSchema>;

/**
 * Proof that this release's gates already executed on a disposable bench inside
 * the same transport run that is now driving the production transaction.
 *
 * The bench must be cold by construction — a hosted CI runner with an exact-SHA
 * checkout and a frozen install — never by declaration; a locally produced file
 * cannot bind to the transport run id and is refused. `gates` lists the gate ids
 * that ran; the sentinel `project-gate` names the full monolithic project gate,
 * which covers any plan.
 */
const HostedGateProvenanceSchema = z.object({
  kind: z.literal('github-actions'),
  runId: z.string().min(1),
  runAttempt: z.string().min(1),
  repository: z.string().min(1),
  workflowRef: z.string().min(1),
});

const DirectGateProvenanceSchema = z.object({
  kind: z.literal('direct-operator'),
  runId: z.string().min(1),
  invocationId: ReleaseInvocationIdSchema,
  executor: z.literal('operator-node'),
  /**
   * The green run of the same tree this release counted instead of running its source gates
   * again (`findSourceGateProof`). Absent when this invocation ran them.
   */
  reusedFrom: z
    .object({ runId: z.string().min(1), recordedAt: UtcInstantSchema })
    .optional(),
});

const TransportGateProvenanceSchema = z.discriminatedUnion('kind', [
  HostedGateProvenanceSchema,
  DirectGateProvenanceSchema,
]);

const HostedTransportGateEvidenceSchema = z.object({
  schemaVersion: z.literal(2),
  sha: GitShaSchema,
  gates: z.array(z.string().min(1)).min(1),
  timing: z.object({
    id: z.literal('source-gates'),
    startedAt: UtcInstantSchema,
    finishedAt: UtcInstantSchema,
    durationMs: z.number().int().nonnegative(),
  }),
  provenance: HostedGateProvenanceSchema,
});

const DirectTransportGateEvidenceSchema = z.object({
  schemaVersion: z.literal(3),
  sha: GitShaSchema,
  gates: z.array(z.string().min(1)).min(1),
  timing: z.object({
    id: z.literal('source-gates'),
    startedAt: UtcInstantSchema,
    finishedAt: UtcInstantSchema,
    durationMs: z.number().int().nonnegative(),
    operations: z.array(SourceGateOperationSchema).optional(),
  }),
  sourceDigest: Sha256HexSchema,
  gatePlanDigest: Sha256HexSchema,
  runnerSha256: Sha256HexSchema,
  toolIdentity: GateToolIdentitySchema,
  provenance: DirectGateProvenanceSchema,
  evidenceDigest: Sha256HexSchema,
});

const IssuedTransportGateEvidenceSchema = DirectTransportGateEvidenceSchema.extend({
  schemaVersion: z.literal(4),
  provenance: TransportGateProvenanceSchema,
});

export const TransportGateEvidenceSchema = z.discriminatedUnion('schemaVersion', [
  HostedTransportGateEvidenceSchema,
  DirectTransportGateEvidenceSchema,
  IssuedTransportGateEvidenceSchema,
]);
export type TransportGateEvidence = z.infer<typeof TransportGateEvidenceSchema>;

export const ReleaseGateEvidenceSchema = z.discriminatedUnion('mode', [
  z.object({
    mode: z.literal('executed'),
    reason: z.string().min(1),
    gates: z.array(z.string().min(1)),
    /**
     * A hosted run that also gated this revision, kept as what it is.
     *
     * A `build-in-place` build depends on this machine, so gates that ran on a
     * hosted checkout of the same revision covered a different build and cannot
     * stand as this release's evidence. Dropping the record of them would lose
     * something real, though: the run exists, it passed, and it is bound to this
     * revision. It is written down as a witness rather than as authority, which
     * is the distinction the release contract draws everywhere else.
     */
    witness: TransportGateProvenanceSchema.optional(),
    /**
     * Gates that declared they read the database, and ran after it was prepared.
     *
     * Listed apart from `gates` because *when* they ran is the whole point:
     * before this, every gate ran in `prepare`, so a data-dependent one failed
     * ahead of the stage that would have made it pass and the release could
     * never reach it. Recorded rather than skipped — evidence with a quietly
     * dropped gate is the same defect as evidence claiming a run that did not
     * happen.
     */
    databaseGates: z.array(z.string().min(1)).default([]),
  }),
  z.object({
    mode: z.literal('transport-executed'),
    reason: z.string().min(1),
    gates: z.array(z.string().min(1)).min(1),
    provenance: TransportGateProvenanceSchema,
  }),
  z.object({
    mode: z.literal('split-executed'),
    reason: z.string().min(1),
    sourceGates: z.array(z.string().min(1)).min(1),
    targetGates: z.array(z.string().min(1)),
    databaseGates: z.array(z.string().min(1)).default([]),
    provenance: TransportGateProvenanceSchema,
    sourceDigest: Sha256HexSchema,
    gatePlanDigest: Sha256HexSchema,
    runnerSha256: Sha256HexSchema,
    fallbackReason: z.string().min(1).nullable(),
  }),
  /**
   * Gates passed on these exact bytes, elsewhere.
   *
   * This used to be spelled `executed` with an empty gate list, which claimed a
   * run that this record did not contain. The manifest beside the artifact
   * proves the bytes are the ones that were packed and says nothing at all
   * about anything having been run over them; reading integrity as quality is
   * how a release with zero executed gates came to look like every other one.
   *
   * A separate mode, because the difference is real and an operator has to be
   * able to see it: the gates are named, and so is the fact that this node ran
   * none of them.
   */
  z.object({
    mode: z.literal('artifact-receipt'),
    reason: z.string().min(1),
    gates: z.array(z.string().min(1)).min(1),
    /** The artifact identity the receipt is bound to. */
    artifactDigest: Sha256HexSchema,
    /** The files the gates ran on; absent from a result written before receipts named them. */
    contentDigest: Sha256HexSchema.optional(),
    ranOn: z.object({
      platform: z.string().min(1),
      arch: z.string().min(1),
      runtimeVersion: z.string().min(1),
    }),
    completedAt: UtcInstantSchema,
  }),
]);
export type ReleaseGateEvidence = z.infer<typeof ReleaseGateEvidenceSchema>;

/*
 * Reporting, not a gate: stages stay the primary unit, this is their
 * decomposition. A consumer once read a 74.4s prepare stage as a 74.4s
 * install and optimised the wrong thing; the answer belongs in the result.
 */
export const CommandWorkSummarySchema = z
  .object({
    count: z.number().int().nonnegative(),
    totalDurationMs: z.number().int().nonnegative(),
    totalWaitMs: z.number().int().nonnegative().default(0),
    unmeasuredCount: z.number().int().positive().optional(),
  })
  .default({ count: 0, totalDurationMs: 0, totalWaitMs: 0 });
export type CommandWorkSummary = z.infer<typeof CommandWorkSummarySchema>;

export const MeasuredCommandTimingSchema = z.object({
  stage: z.string().nullable(),
  command: z.string(),
  startedAt: UtcInstantSchema,
  finishedAt: UtcInstantSchema,
  /** Work from admission to exit. */
  durationMs: z.number().int().nonnegative(),
  waitMs: z.number().int().nonnegative().default(0),
  exitCode: z.number().int().nullable(),
});
export type MeasuredCommandTiming = z.infer<typeof MeasuredCommandTimingSchema>;
export const SlowestCommandsSchema = z.array(MeasuredCommandTimingSchema).default([]);

/* The gate executed either way; this only records whether its tool was warm. */
export const GateCacheEvidenceSchema = z
  .array(
    z.object({
      id: z.string().min(1),
      hit: z.boolean(),
      skipped: z.literal('full-plan').optional(),
    }),
  )
  .default([]);

/*
 * A build cache is exact, restored from its nearest earlier entry, or cold.
 * `restoredFrom` names the entry a miss was warmed from, so a fast build after
 * a dependency change reads as that and not as a hit.
 */
/** How a build cache's bytes reached their place: no file written, or some copied. */
const BuildCacheTransferSchema = z.object({
  transfer: z.enum(['linked', 'copied']),
  files: z.number().int().nonnegative(),
  bytes: z.number().int().nonnegative(),
  /** Of those, the files declared written in place: copied whatever `transfer` says. */
  inPlace: z
    .object({
      files: z.number().int().nonnegative(),
      bytes: z.number().int().nonnegative(),
    })
    .optional(),
});

export const BuildCacheEvidenceSchema = z
  .array(
    z.object({
      id: z.string().min(1),
      hit: z.boolean(),
      restoredFrom: Sha256HexSchema.optional(),
      restore: BuildCacheTransferSchema.optional(),
      save: BuildCacheTransferSchema.optional(),
    }),
  )
  .default([]);

const WorkspaceSyncStatusSchema = z.enum([
  'synced',
  'skipped-dirty',
  'skipped-missing',
  'skipped-branch',
  'skipped-snapshot',
  'failed',
]);

const WorkspaceSyncDetailSchema = z.object({
  reason: z.enum([
    'synced',
    'dirty',
    'missing',
    'branch-mismatch',
    'snapshot',
    'command-failed',
    'unexpected-failure',
  ]),
  observedAt: UtcInstantSchema,
  statusLines: z.array(z.string()).max(20),
  statusLineCount: z.number().int().nonnegative(),
  exitCode: z.number().int().nullable(),
  stderr: z.string().max(4_096).nullable(),
  workspaceHead: GitShaSchema.nullable(),
  requestedSha: GitShaSchema.nullable(),
  previousSuccessfulSync: z
    .object({ sha: GitShaSchema, syncedAt: UtcInstantSchema })
    .nullable(),
  previousOutcome: z
    .object({
      status: z.enum([
        'synced',
        'skipped-dirty',
        'skipped-missing',
        'skipped-branch',
        'skipped-snapshot',
        'failed',
      ]),
      reason: z.string().min(1),
      observedAt: UtcInstantSchema,
    })
    .nullable(),
});

export const WorkspaceSyncOutcomeSchema = z.object({
  schemaVersion: z.literal(2),
  status: WorkspaceSyncStatusSchema,
  detail: WorkspaceSyncDetailSchema,
});
export type WorkspaceSyncOutcome = z.infer<typeof WorkspaceSyncOutcomeSchema>;

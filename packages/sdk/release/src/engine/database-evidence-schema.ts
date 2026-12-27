import { z } from 'zod';
import { ReleaseMigrationsAuditSchema } from '../../../src/release-observability.ts';
import {
  GitShaSchema,
  Sha256HexSchema,
  UtcInstantSchema,
} from '../../../src/wire-primitives.ts';
import { ProcessStopEvidenceSchema } from '../process/process-activation-stop.ts';
import { ReleaseProcessSnapshotSchema } from '../process/process-binding.ts';

const MaintenanceProcessQuiescenceSchema = z.object({
  entries: z.record(
    z.string().min(1),
    z.object({ snapshot: ReleaseProcessSnapshotSchema }),
  ),
});

export const MigrationSafetyEvidenceSchema = z.object({
  migration: z.string().min(1),
  basis: z.enum(['sql-scan', 'maintenance-verdict', 'compatibility-verdict']),
  reason: z.string().min(1).nullable(),
  compatibility: z
    .enum(['legacy-undetermined', 'online-compatible', 'maintenance-required'])
    .default('legacy-undetermined'),
  sha256: Sha256HexSchema.nullable().default(null),
});

const DatabaseMaintenanceInspectionSchema = z.object({
  surface: z.enum(['active', 'inactive']),
  processes: z.record(z.string().min(1), z.enum(['running', 'stopped'])),
  details: z.string(),
});

export const DatabaseTransitionPlanSchema = z.object({
  strategy: z.enum(['legacy', 'online', 'maintenance']),
  pendingMigrations: z.array(z.string().min(1)),
  pendingFingerprint: Sha256HexSchema.nullable(),
  safety: z.array(MigrationSafetyEvidenceSchema),
  maintenanceCapabilityId: z.string().min(1).nullable(),
  processes: z.array(z.string().min(1)),
});

export type DatabaseTransitionPlan = z.infer<typeof DatabaseTransitionPlanSchema>;

const DatabaseMaintenanceOperationSchema = z.object({
  id: z.enum([
    'enter',
    'quiesce',
    'backup',
    'verify-backup',
    'migration-start',
    'migrated',
    'activated',
    'verified',
    'exit',
    'recover-before-mutation',
    'acknowledge-operator-recovery',
    'manual-required',
  ]),
  observedAt: UtcInstantSchema,
  /** When the step began; absent from a record written before steps were timed, and for a mark. */
  startedAt: UtcInstantSchema.optional(),
});

export const DatabaseBackupRetentionEvidenceSchema = z.strictObject({
  kept: z.array(GitShaSchema),
  removed: z.array(GitShaSchema),
  /** `sha` is null when the pass failed as a whole rather than at one backup. */
  failures: z.array(
    z.strictObject({ sha: GitShaSchema.nullable(), reason: z.string().min(1) }),
  ),
});

export type DatabaseBackupRetentionEvidence = z.infer<
  typeof DatabaseBackupRetentionEvidenceSchema
>;

/** Stable journal facts; opaque process payloads never authorize execution. */
export const DatabaseMaintenanceJournalSchema = z.object({
  processQuiescence: z.unknown().optional(),
  processQuiescenceFailure: z.unknown().optional(),
  capabilityId: z.string().min(1),
  status: z.enum([
    'planned',
    'entered',
    'quiesced',
    'backup-created',
    'backup-verified',
    'migration-started',
    'migrated',
    'activated',
    'verified',
    'exited',
    'recovered',
    'manual-required',
  ]),
  processes: z.array(z.string().min(1)),
  pendingMigrations: z.array(z.string().min(1)).min(1),
  compatibility: z.array(MigrationSafetyEvidenceSchema).min(1),
  initialInspection: DatabaseMaintenanceInspectionSchema,
  lastInspection: DatabaseMaintenanceInspectionSchema,
  backup: z
    .object({
      id: z.string().min(1),
      digest: Sha256HexSchema,
    })
    .nullable(),
  startedAt: UtcInstantSchema,
  updatedAt: UtcInstantSchema,
  interruptionStartedAt: UtcInstantSchema.nullable(),
  interruptionFinishedAt: UtcInstantSchema.nullable(),
  interruptionMs: z.number().int().nonnegative().nullable(),
  mutationStartedAt: UtcInstantSchema.nullable(),
  verification: z
    .strictObject({
      sha: GitShaSchema,
      protectedAt: UtcInstantSchema,
      public: z.strictObject({
        status: z.enum(['pending', 'passed', 'failed']),
        checkedAt: UtcInstantSchema.nullable(),
        failure: z.string().min(1).nullable(),
      }),
    })
    .optional(),
  recovery: z
    .enum([
      'none',
      'restored-before-mutation',
      'manual-required',
      'verified-after-mutation',
      'verified-without-mutation',
      'operator-restored',
    ])
    .default('none'),
  operations: z.array(DatabaseMaintenanceOperationSchema).default([]),
  failure: z.string().min(1).nullable(),
  /**
   * What the verified release did with the backups of earlier windows: the releases kept, those
   * removed, and each backup that should have gone and stayed, with its cause. Absent before the
   * retention ran, and for a capability that keeps its backups itself.
   */
  backupRetention: DatabaseBackupRetentionEvidenceSchema.optional(),
});

export type DatabaseMaintenanceJournal = z.infer<typeof DatabaseMaintenanceJournalSchema>;

export const DatabaseMaintenanceEvidenceSchema = DatabaseMaintenanceJournalSchema.extend({
  processQuiescence: MaintenanceProcessQuiescenceSchema.optional(),
  processQuiescenceFailure: z
    .strictObject({
      recoveryAllowed: z.boolean(),
      stops: z.array(ProcessStopEvidenceSchema).max(256),
      resourceClosures: z.array(z.json()).max(256),
    })
    .optional(),
});

export type DatabaseMaintenanceEvidence = z.infer<
  typeof DatabaseMaintenanceEvidenceSchema
>;

/*
 * `ordering` and `safety` default rather than require: attempts and receipts
 * written by suites that predate them must stay readable during retention.
 */
export const DatabaseMutationEvidenceSchema = z.object({
  mode: z.enum(['executed', 'skipped-no-impact']),
  strategy: z.enum(['legacy', 'online', 'maintenance']).default('legacy'),
  ordering: z
    .enum(['build-before-migrate', 'migrate-before-build'])
    .default('build-before-migrate'),
  stageEntered: z.boolean(),
  pendingDetected: z.boolean(),
  pendingFingerprint: Sha256HexSchema.nullable(),
  migrationsApplied: z.boolean(),
  /**
   * Where the pre-migration snapshot went, beside what was applied.
   *
   * "What do I restore" and "what was applied" are one question asked twice,
   * and a reader who has to join two records to answer it does that at the
   * worst moment there is. Null when the project declares no restore point, or
   * when nothing was pending and there was nothing to protect against.
   */
  restorePoint: z.string().min(1).nullable().default(null),
  safety: z.array(MigrationSafetyEvidenceSchema).nullable().default(null),
  /**
   * The maintenance an attempt or a result archived, read as the journal reads it: its process
   * proofs are opaque. They were judged when the release ran, by the rules of the engine that ran
   * it, and an archive is history a node keeps for its retention — never a proof that authorizes
   * anything now.
   */
  maintenance: DatabaseMaintenanceJournalSchema.nullable().default(null),
  transition: DatabaseTransitionPlanSchema.nullable().default(null),
  seedExecuted: z.boolean(),
  mutationPossible: z.boolean(),
  /** Exact migration audit verdict (applied names/count, verified zero, not-applicable or not-measured). */
  migrations: ReleaseMigrationsAuditSchema.optional(),
});

export type DatabaseMutationEvidence = z.infer<typeof DatabaseMutationEvidenceSchema>;

export const ContentMutationEvidenceSchema = z.object({
  capabilityId: z.string().min(1),
  desiredFingerprint: Sha256HexSchema,
  previousFingerprint: Sha256HexSchema,
  finalFingerprint: Sha256HexSchema,
  changes: z.array(z.string().min(1)),
  overwriteScopes: z.array(z.string().min(1)),
  backup: z
    .object({
      id: z.string().min(1),
      digest: Sha256HexSchema,
    })
    .nullable(),
  mutationApplied: z.boolean(),
});

export type ContentMutationEvidence = z.infer<typeof ContentMutationEvidenceSchema>;

export const ContentMutationProgressEvidenceSchema = z.object({
  status: z.enum(['planned', 'backup-complete', 'applying', 'verified']),
  capabilityId: z.string().min(1),
  desiredFingerprint: Sha256HexSchema,
  previousFingerprint: Sha256HexSchema,
  changes: z.array(z.string().min(1)),
  overwriteScopes: z.array(z.string().min(1)),
  backup: z
    .object({
      id: z.string().min(1),
      digest: Sha256HexSchema,
    })
    .nullable(),
});

export type ContentMutationProgressEvidence = z.infer<
  typeof ContentMutationProgressEvidenceSchema
>;

export type MigrationSafetyEvidence = z.infer<typeof MigrationSafetyEvidenceSchema>;

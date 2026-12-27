import { ProcessInstanceSchema } from 'stitchkit/process';
import { z } from 'zod';
import {
  GitShaSchema,
  Sha256HexSchema,
  UtcInstantSchema,
} from '../../../src/wire-primitives.ts';
import {
  DatabaseMaintenanceEvidenceSchema,
  DatabaseMaintenanceJournalSchema,
} from '../engine/database-evidence-schema.ts';
import { ReleaseVerificationSchema } from '../engine/evidence-schema.ts';
import { ReleaseProcessSnapshotMapSchema } from '../process/process-binding.ts';

/** The provider proves the retained backup and actual post-migration schema. */
export const DatabaseMaintenanceRecoveryValidationSchema = z.strictObject({
  backup: DatabaseMaintenanceEvidenceSchema.shape.backup.unwrap(),
  appliedMigrations: z.array(z.string().min(1)).min(1),
  schemaDigest: Sha256HexSchema,
  expectedSchemaDigest: Sha256HexSchema,
});
export type DatabaseMaintenanceRecoveryValidation = z.infer<
  typeof DatabaseMaintenanceRecoveryValidationSchema
>;

/** The provider authenticates the backup and compares all protected database state, including data. */
export const DatabaseMaintenanceUnchangedValidationSchema = z.strictObject({
  backup: DatabaseMaintenanceEvidenceSchema.shape.backup.unwrap(),
  snapshotDigest: Sha256HexSchema,
  databaseDigest: Sha256HexSchema,
});
export type DatabaseMaintenanceUnchangedValidation = z.infer<
  typeof DatabaseMaintenanceUnchangedValidationSchema
>;

/** An owner-authorized restoration observed after an external operator action, without a database equality claim. */
export const DatabaseMaintenanceOperatorValidationSchema = z.strictObject({
  backup: DatabaseMaintenanceEvidenceSchema.shape.backup.unwrap(),
  sourceDigest: Sha256HexSchema,
  operatorReceipt: z.strictObject({
    relativePath: z.string().min(1),
    digest: Sha256HexSchema,
  }),
  operationId: z.uuid(),
  restoredAt: UtcInstantSchema,
  approval: z.literal('owner-authorized-external-recovery'),
  databaseEquality: z.literal('not-established'),
});
export type DatabaseMaintenanceOperatorValidation = z.infer<
  typeof DatabaseMaintenanceOperatorValidationSchema
>;

export interface DatabaseMaintenanceOperatorInput {
  source: DatabaseMaintenanceRecoverySource;
  backup: DatabaseMaintenanceOperatorValidation['backup'];
  operatorReceipt: { relativePath: string; digest: string; value: unknown };
}

export const DatabaseMaintenanceRecoverySourceSchema = z
  .strictObject({
    sha: GitShaSchema,
    attemptId: z.uuid(),
    maintenanceDigest: Sha256HexSchema,
    attemptDigest: Sha256HexSchema,
    /** Absent exactly when the failed release directory was already gone (`retiredRelease`). */
    metadataDigest: Sha256HexSchema.optional(),
    /** Recovery proven from the retained attempt and rehearsal, not from the failed release's metadata. */
    retiredRelease: z.literal(true).optional(),
    rehearsalDigest: Sha256HexSchema,
    /** The retained predecessor, before any candidate start or current switch. */
    servingSha: GitShaSchema.optional(),
    servingMetadataDigest: Sha256HexSchema.optional(),
    /** A refused command may have crossed the conservative marker without changing the database. */
    boundary: z.literal('command-refusal').optional(),
  })
  .superRefine((value, context) => {
    if (
      (value.servingSha === undefined) !== (value.servingMetadataDigest === undefined) ||
      value.servingSha === value.sha ||
      (value.metadataDigest === undefined) !== (value.retiredRelease === true) ||
      (value.retiredRelease === true && value.servingSha === undefined) ||
      (value.boundary !== undefined &&
        (value.servingSha === undefined || value.retiredRelease === true))
    )
      context.addIssue({
        code: 'custom',
        message:
          'Pre-activation recovery requires a distinct serving SHA and its metadata digest; a retired release carries no metadata digest and requires a serving SHA',
      });
  });
export type DatabaseMaintenanceRecoverySource = z.infer<
  typeof DatabaseMaintenanceRecoverySourceSchema
>;

/** Native activation payloads in a completed receipt are archived bytes, never restart authority. */
export const DatabaseMaintenanceRecoveryVerificationJournalSchema =
  ReleaseVerificationSchema.omit({
    processActivation: true,
  }).extend({ processActivation: z.unknown().nullable() });

export const DatabaseMaintenanceRecoveryReceiptJournalSchema = z
  .strictObject({
    schema: z.literal('database-maintenance-recovery/v1'),
    recoveryId: z.uuid(),
    source: DatabaseMaintenanceRecoverySourceSchema,
    status: z.enum(['verified', 'failed']),
    startedAt: UtcInstantSchema,
    finishedAt: UtcInstantSchema,
    database: z
      .union([
        DatabaseMaintenanceRecoveryValidationSchema,
        DatabaseMaintenanceUnchangedValidationSchema,
        DatabaseMaintenanceOperatorValidationSchema,
      ])
      .nullable(),
    maintenance: DatabaseMaintenanceJournalSchema.nullable(),
    verification: DatabaseMaintenanceRecoveryVerificationJournalSchema.nullable(),
    /** Fresh, authenticated instances of the manually restored serving predecessor. */
    servingProcessSnapshots: ReleaseProcessSnapshotMapSchema.optional(),
    servingProcessInstances: z
      .record(z.string().min(1), ProcessInstanceSchema)
      .optional(),
    failure: z.string().min(1).nullable(),
    digest: Sha256HexSchema,
  })
  .superRefine((receipt, context) => {
    if (
      receipt.database !== null &&
      (receipt.source.boundary === 'command-refusal') !==
        ('databaseDigest' in receipt.database || 'operatorReceipt' in receipt.database)
    )
      context.addIssue({
        code: 'custom',
        path: ['database'],
        message: 'Recovery database proof must match its recorded migration boundary',
      });
  });
/** Current execution writes require native v2 proofs; archive readers retain original payload bytes. */
export const DatabaseMaintenanceRecoveryReceiptSchema =
  DatabaseMaintenanceRecoveryReceiptJournalSchema.safeExtend({
    maintenance: DatabaseMaintenanceEvidenceSchema.nullable(),
    verification: ReleaseVerificationSchema.nullable(),
  });

export type DatabaseMaintenanceRecoveryReceipt = z.infer<
  typeof DatabaseMaintenanceRecoveryReceiptSchema
>;

export const DatabaseMaintenanceRecoveryResultSchema = z.strictObject({
  databaseMaintenanceRecovery: DatabaseMaintenanceRecoveryReceiptSchema,
});

export const DatabaseMaintenanceRecoveryPointerSchema = z.strictObject({
  recoveryId: z.uuid(),
  receiptDigest: Sha256HexSchema.nullable(),
  verification: DatabaseMaintenanceEvidenceSchema.shape.verification,
  updatedAt: UtcInstantSchema,
});

/** What a dry run proves before the recovery enters maintenance; it writes nothing. */
const DatabaseMaintenanceRecoveryPreviewSchema = z
  .strictObject({
    source: DatabaseMaintenanceRecoverySourceSchema,
    servingSha: GitShaSchema,
    pendingMigrations: z.array(z.string().min(1)),
    databaseReady: z.literal(true),
    /** Readiness here is for predecessor recovery, never candidate activation. */
    unchangedValidation: DatabaseMaintenanceUnchangedValidationSchema.optional(),
    operatorValidation: DatabaseMaintenanceOperatorValidationSchema.optional(),
  })
  .superRefine((preview, context) => {
    if (
      (preview.source.boundary === 'command-refusal') !==
        (preview.unchangedValidation !== undefined ||
          preview.operatorValidation !== undefined) ||
      (preview.unchangedValidation !== undefined &&
        preview.operatorValidation !== undefined)
    )
      context.addIssue({
        code: 'custom',
        path: ['unchangedValidation'],
        message:
          'Command refusal recovery preview requires exactly one unchanged or operator recovery proof',
      });
  });
export type DatabaseMaintenanceRecoveryPreview = z.infer<
  typeof DatabaseMaintenanceRecoveryPreviewSchema
>;

/** What closing a maintenance left open before its migration proved, or would prove on a dry run. */
const DatabaseMaintenancePreMutationRecoverySchema = z.strictObject({
  schema: z.literal('database-maintenance-premutation-recovery/v1'),
  sha: GitShaSchema,
  attemptId: z.uuid(),
  servingSha: GitShaSchema,
  pendingMigrations: z.array(z.string().min(1)),
  status: z.enum(['recovered', 'would-recover']),
});
export type DatabaseMaintenancePreMutationRecovery = z.infer<
  typeof DatabaseMaintenancePreMutationRecoverySchema
>;

export const DatabaseMaintenancePreMutationRecoveryResultSchema = z.strictObject({
  databaseMaintenancePreMutationRecovery: DatabaseMaintenancePreMutationRecoverySchema,
});

export const DatabaseMaintenanceRecoveryPreviewResultSchema = z.strictObject({
  databaseMaintenanceRecoveryPreview: DatabaseMaintenanceRecoveryPreviewSchema,
});
